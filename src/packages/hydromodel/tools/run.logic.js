// @ts-check
/**
 * `hydro_calibrate` / `hydro_simulate` / `hydro_evaluate` 的纯逻辑层（specs/15 §2.2–§2.4）。
 *
 * 三个工具共用一个 Python 脚本（`python/model_run.py`）：它们的数据通道、单位折算、
 * 模型调用适配完全一样，拆成三个脚本只会让三份代码慢慢漂移。
 *
 * 本文件不 import `@deepseek-ai/dsh-tools`（`defineTool` 在注册层），依赖通过 `deps`
 * 注入，因此可以在没有任何宿主服务的环境下单测。
 */
import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path'

import { ERROR_CODES, HydroToolError } from '../../../bridge/errors.js'
import { modelFrequency, warmupDefault, depthUnit, calendarError, minimumDays, supportsSource } from '../clock.js'
import { isFloodEventDataset, TIME_UNITS } from '../../../data/readers.js'
import {
  CALIBRATABLE_MODEL_IDS,
  ALGORITHMS,
  LOSSES,
  defaultAlgorithmParams,
  nParamsOf,
  speuBudgetProblem,
  speuBudgetWarning,
} from '../models.js'

/** 率定产物类（`src/artifacts/classes.js`）。 */
export const CALIBRATION_CLASS = 'calibration'
/** 模拟产物类。 */
export const SIMULATION_CLASS = 'simulation'

/** 率定的产物 kind（槽位 `<model>-<algorithm>`）。 */
export const CALIBRATION_KIND = 'run'
export const SIMULATE_KIND = 'series'

const DEFAULT_LOSS = 'NSE'
const DEFAULT_ALGORITHM = 'SCE_UA'
function runStep(model, external, source, ...periods) {
  const step = modelFrequency(model, external, source)
  if (source && !supportsSource(step, source)) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '数据步长不能生成 ' + step + ' 的完整输入。')
  for (const period of periods) {
    const error = calendarError(period, step)
    if (error) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, error)
  }
  return step
}
const DEFAULT_METRICS = ['NSE', 'KGE', 'RMSE']
const SUPPORTED_METRICS = ['NSE', 'KGE', 'RMSE', 'Bias', 'ubRMSE', 'Corr', 'R2', 'FHV', 'FLV']
const ALGORITHM_IDS = ALGORITHMS.map((item) => item.id)

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const INSTALL_HINT =
  'uv pip install --python <插件venv>/bin/python --no-deps hydromodel==0.4.0 numba==0.68.1 llvmlite==0.50.0 spotpy==1.6.7'
const ENSURE_HINT = '先调用 hydro_workspace {action:"ensure"} 准备运行环境；或跑 hydro_model {action:"check"} 看缺什么。'

/**
 * precise 档的超时上限（毫秒，默认 6 小时）。
 *
 * precise 上限 10 万次评估、慢模型可能跑几小时；沿用 fast 的 30 分钟会在中途
 * SIGKILL、信封丢失、staging 被 bridge 清掉，几小时计算全废（审阅 P0-4）。
 */
const PRECISE_CALIBRATE_TIMEOUT_MS = 21_600_000

/**
 * 按档位选率定超时上限。
 *
 * fast/custom 用 `config.calibrateTimeoutMs`（默认 30 分钟，与 fast「约 30 分钟
 * 模型求值」的预算设计对齐，正常几秒到几分钟收敛，超时只兜跑飞的进程）；
 * precise 至少给 6 小时。用户把 `calibrateTimeoutMs` 调得更大时两档都放宽。
 *
 * @param {string} preset
 * @param {any} config
 * @returns {number}
 */
export function calibrateTimeoutFor(preset, config) {
  const base = Number(config?.calibrateTimeoutMs ?? 1_800_000)
  const safeBase = Number.isFinite(base) && base > 0 ? base : 1_800_000
  if (preset === 'precise') return Math.max(safeBase, PRECISE_CALIBRATE_TIMEOUT_MS)
  return safeBase
}

/** @typedef {{workers: number, limit: string|null, freeMemBytes?: number}} WorkerPlan */
/**
 * @typedef {object} RunDeps
 * @property {any} config
 * @property {any} io
 * @property {{ status?: () => Promise<any> }} [env]
 * @property {{ python?: string|null, script?: string|null }} [paths]
 * @property {(options: any) => Promise<any>} [invokePython]
 * @property {{ get?: (id: string) => Promise<any>, list?: () => Promise<any> }} [datasets]
 * @property {{ find?: Function, newStaging?: Function, commit?: Function }} [artifacts]
 * @property {ReturnType<typeof import('../external-models.js').createExternalModels>} [externalModels]
 * @property {AbortSignal} [signal] - 取消信号（面板任务用）；aborted 时不起子进程、批量不再起剩余流域。
 * @property {(progress: Record<string, any>) => void} [onProgress]
 * @property {(plan: WorkerPlan) => void} [onWorkerPlan]
 * @property {{ cpuCount?: number, freeMemBytes?: number, readCpuTimes?: () => {idle: number, total: number} }} [system]
 * @property {() => number} [now]
 */

/* ------------------------------------------------------------------ *
 * 通用校验
 * ------------------------------------------------------------------ */

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {readonly string[]} allowed
 * @returns {string}
 */
function readEnum(value, field, allowed) {
  if (value === undefined || value === null) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `缺少参数 ${field}。`, {
      details: { allowed },
    })
  }
  const text = String(value).trim()
  if (!allowed.includes(text)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `未知的 ${field} "${text}"。`, {
      details: { allowed, hint: `可用：${allowed.join(', ')}。` },
    })
  }
  return text
}

/**
 * 日期区间：两元素、`YYYY-MM-DD`、起点不晚于终点。
 * @param {unknown} value
 * @param {string} field
 * @returns {[string, string]}
 */
export function readPeriod(value, field) {
  if (value === undefined || value === null) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `缺少参数 ${field}（"起 始日","结束日"）。`)
  }
  if (!Array.isArray(value) || value.length !== 2) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} 必须是 [起始日, 结束日]。`)
  }
  const [start, end] = value.map((item) => String(item).trim())
  for (const item of [start, end]) {
    if (!DATE_PATTERN.test(item)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} 的日期必须是 YYYY-MM-DD，收到 "${item}"。`)
    }
    const parsed = new Date(`${item}T00:00:00Z`)
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== item) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} 里有不存在的日期 "${item}"。`)
    }
  }
  if (start > end) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} 的起始日 ${start} 晚于结束日 ${end}。`)
  }
  return /** @type {[string, string]} */ ([start, end])
}

function daysBetween(start, end) {
  const from = new Date(`${start}T00:00:00Z`).getTime()
  const to = new Date(`${end}T00:00:00Z`).getTime()
  return Math.round((to - from) / 86_400_000) + 1
}

function positiveInteger(value, field, fallback, minimum) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number < minimum) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} 必须是 ≥ ${minimum} 的整数，收到 ${JSON.stringify(value)}。`)
  }
  return number
}

function positiveNumber(value, field) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} 必须是正数，收到 ${JSON.stringify(value)}。`)
  }
  return number
}

/**
 * 读取「部分参数范围」覆盖项（`{x1: [100, 800], x3: [10, 120]}`）。
 *
 * 用户要的是「只改几个参数的范围，其余保持上游默认」，而上游
 * `read_model_param_dict(file, strict=True)` 要求文件里该模型的 `param_name` 与
 * `param_range` **完全对齐**（缺一个就抛 `ParamRangeConfigError`）。两者冲突，
 * 所以这里只做形状校验，**合并交给 Python 侧**——它手里才有 `MODEL_PARAM_DICT`
 * 的权威参数名与默认范围，参数名写错时能给出「可用参数是哪些」。
 *
 * 面板也要用它：入口处就把形状错的参数范围拒掉，而不是建了任务再在后台失败。
 *
 * @param {unknown} raw 用户输入
 * @returns {Record<string, [number, number]> | null}
 */
export function readParamRanges(raw) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'paramRanges 必须是对象，形如 {"x1": [100, 800]}。',
      { details: { hint: '键是参数名，值是两个数的数组（下限、上限）；没列出的参数保持默认范围。' } },
    )
  }
  /** @type {Record<string, [number, number]>} */
  const ranges = {}
  for (const [name, value] of Object.entries(raw)) {
    const key = String(name).trim()
    if (key === '') {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'paramRanges 里不能有空参数名。')
    }
    if (!Array.isArray(value) || value.length !== 2) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `paramRanges.${key} 必须是 [下限, 上限] 两个数，收到 ${JSON.stringify(value)}。`,
      )
    }
    const low = Number(value[0])
    const high = Number(value[1])
    if (!Number.isFinite(low) || !Number.isFinite(high)) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `paramRanges.${key} 的下限和上限都必须是有限数字，收到 ${JSON.stringify(value)}。`,
      )
    }
    if (!(low < high)) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `paramRanges.${key} 的下限必须小于上限（收到 ${low} 与 ${high}）。`,
        { details: { hint: '下限等于上限会让该参数被钉死，上游会直接拒绝这份范围。' } },
      )
    }
    ranges[key] = [low, high]
  }
  return Object.keys(ranges).length === 0 ? null : ranges
}

/**
 * 参数范围文件的 sha256（进复用键）。
 *
 * 曾经这里恒为 `null`，于是「同一流域同一个模型、只换了范围文件」会命中旧产物，
 * 用户以为新范围生效了、其实拿的是旧参数——静默错比报错难查得多。
 *
 * @param {string} path 绝对路径
 * @param {Record<string, any>} io 注入的 io（`fs.readFileBytes` 优先）
 * @returns {Promise<string>}
 */
async function hashFile(path, io) {
  try {
    if (typeof io?.fs?.readFileBytes === 'function') {
      const bytes = await io.fs.readFileBytes(path)
      return `sha256:${createHash('sha256').update(Buffer.from(bytes)).digest('hex')}`
    }
    if (typeof io?.fs?.readFile === 'function') {
      const text = await io.fs.readFile(path)
      return `sha256:${createHash('sha256').update(String(text), 'utf8').digest('hex')}`
    }
  } catch (error) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `读不到 paramRangeFile：${path}（${describeError(error)}）。`,
    )
  }
  throw new HydroToolError(ERROR_CODES.INTERNAL, '产物复用需要读文件内容，但 io.fs 既不提供 readFileBytes 也不提供 readFile。')
}

/* ------------------------------------------------------------------ *
 * 环境 / 接线 / 数据集
 * ------------------------------------------------------------------ */

async function assertReady(deps) {
  let status
  try {
    status = await deps.env?.status?.()
  } catch (error) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, `读取环境状态失败：${describeError(error)}`)
  }
  if (status?.ready !== true) {
    throw new HydroToolError(ERROR_CODES.ENV_NOT_READY, '运行环境还没准备好，无法率定。', {
      details: { hint: ENSURE_HINT, status: status ?? null },
    })
  }
}

function wiring(deps) {
  const python = deps.paths?.python
  const script = deps.paths?.script
  if (typeof deps.invokePython !== 'function' || typeof python !== 'string' || python === '' || typeof script !== 'string' || script === '') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '率定能力未接线（缺少解释器或脚本路径）。', {
      details: { hint: '这是插件装配问题，请报告。' },
    })
  }
  return { python, script }
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把登记表里的数据集解析成 reader 通道参数。
 * @param {RunDeps} deps
 * @param {unknown} dataset
 * @returns {Promise<{id: string, reader: string, uri: string, timeUnits: string[]|null, updatedAt: string|null}>}
 */
async function resolveDataset(deps, dataset) {
  const id = String(dataset ?? '').trim()
  if (id === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '缺少参数 dataset（已登记的数据集 id）。', {
      details: { hint: '用 hydro_dataset {action:"list"} 看已登记的数据集。' },
    })
  }
  if (deps.datasets === undefined || typeof deps.datasets.get !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '数据集层未接线。')
  }
  const record = await deps.datasets.get(id)
  if (record === null || record === undefined) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `数据集 "${id}" 还没登记。`, {
      details: { hint: '先用 hydro_dataset {action:"register_local"} 登记，或用 {action:"list"} 看已有数据集。' },
    })
  }
  const reader = typeof record.reader === 'string' ? record.reader : ''
  const uri = typeof record.path === 'string' ? record.path : ''
  if (reader === '' || uri === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `数据集 "${id}" 的登记信息不完整（缺 reader 或 path）。`, {
      details: { hint: '重新登记一次即可修复（{action:"register_local"}）。' },
    })
  }
  return {
    id,
    reader,
    uri,
    kind: record.kind,
    timeUnits: Array.isArray(record.timeUnits) ? record.timeUnits.map(String) : null,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
  }
}

function readableRoots(config) {
  const roots = []
  if (config === null || config === undefined) return roots
  for (const key of ['cacheRoot', 'artifactsDir', 'dataRoot']) {
    const value = config[key]
    if (typeof value === 'string' && value !== '') roots.push(value)
  }
  return roots
}

function isWithin(root, target) {
  const rel = relative(resolvePath(root), resolvePath(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

async function resolveRunModel(input, deps) {
  if (input?.modelRef === undefined) return { model: readEnum(input?.model, 'model', CALIBRATABLE_MODEL_IDS), external: null }
  if (!deps.externalModels) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '模型接入服务不可用。')
  const external = await deps.externalModels.get(input.modelRef)
  if (input.model !== undefined && input.model !== external.id) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '模型名称与选择的快照不一致。')
  }
  return { model: external.id, external }
}

const PROGRESS_PREFIX = 'HYDROSYSTEM_PROGRESS '

function calibrationProgressReader(report) {
  let incomplete = ''
  return (chunk) => {
    const lines = (incomplete + chunk).split('\n')
    incomplete = lines.pop().slice(-32768)
    for (const line of lines) {
      if (!line.startsWith(PROGRESS_PREFIX)) continue
      let event
      try {
        event = JSON.parse(line.slice(PROGRESS_PREFIX.length))
      } catch {
        continue
      }
      if (!isPlainObject(event) || !['optimizing', 'writing'].includes(event.phase)) continue
      const fields = {}
      for (const key of ['evaluations', 'plannedEvaluations', 'warmupSteps']) {
        if (Number.isSafeInteger(event[key]) && event[key] >= 0) fields[key] = event[key]
      }
      if (isPlainObject(event.parameterRanges)) fields.parameterRanges = event.parameterRanges
      report(event.phase, fields)
    }
  }
}

/* ------------------------------------------------------------------ *
 * calibrate
 * ------------------------------------------------------------------ */

/**
 * @param {any} input
 * @param {RunDeps} deps
 * @returns {Promise<any>}
 */
/**
 * 单个流域的率定（batch 与单次调用共用这一条路径）。
 *
 * 单独抽出来的理由：批量就是"把同一个流域的流程跑 N 遍"，
 * 任何分叉（复用判定、警告透传、发散不入库）都只应有一份实现。
 *
 * @param {string} basinId
 * @param {any} input
 * @param {import('./run.logic.js').RunDeps} deps
 * @returns {Promise<any>}
 */
async function calibrateOne(basinId, input, deps) {
  const report = (phase, fields = {}) => deps.onProgress?.({ basinId, phase, ...fields })
  report('reading')
  const { model, external } = await resolveRunModel(input, deps)
  const algorithm = input?.algorithm === undefined ? DEFAULT_ALGORITHM : readEnum(input.algorithm, 'algorithm', ALGORITHM_IDS)
  const step = runStep(model, external, input.timeUnit, input.trainPeriod, input.testPeriod)
  const [MIN_TRAIN_DAYS, MIN_TEST_DAYS] = minimumDays(step)
  if ((external || step !== '1D') && (algorithm !== 'SCE_UA' || input.paramRangeFile !== undefined)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '接入模型与非日步长模型使用 SCE-UA，参数范围请通过 paramRanges 调整。')
  }
  const loss = input?.loss === undefined ? DEFAULT_LOSS : readEnum(input.loss, 'loss', LOSSES.map((item) => item.id))
  const trainPeriod = readPeriod(input?.trainPeriod, 'trainPeriod')
  const testPeriod = readPeriod(input?.testPeriod, 'testPeriod')
  const warmupLength = positiveInteger(input?.warmupLength, 'warmupLength', external?.warmupSteps ?? warmupDefault(step), 0)
  const trainDays = daysBetween(trainPeriod[0], trainPeriod[1])
  const testDays = daysBetween(testPeriod[0], testPeriod[1])
  if (trainDays < MIN_TRAIN_DAYS) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `训练期只有 ${trainDays} 天，至少要 ${MIN_TRAIN_DAYS} 天（预热期在训练期之外，不占用训练期）。`,
      { details: { trainDays, hint: '把 trainPeriod 放宽，或换一个更长的时间范围。' } },
    )
  }
  if (testDays < MIN_TEST_DAYS) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `测试期只有 ${testDays} 天，至少要 ${MIN_TEST_DAYS} 天。`)
  }
  if (testPeriod[0] <= trainPeriod[1]) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `测试期必须晚于训练期（训练期到 ${trainPeriod[1]}，测试期从 ${testPeriod[0]} 开始）。`,
      { details: { hint: '两段重叠会让评估结果偏乐观。' } },
    )
  }

  const dataset = await resolveDataset(deps, input?.dataset)
  if (isFloodEventDataset(dataset)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '场次洪水率定暂未支持，正在开发。')
  }

  const nParams = external ? external.parameters.length : nParamsOf(model)
  const givenParams = isPlainObject(input?.algorithmParams) ? { ...input.algorithmParams } : {}
  // 没显式给 preset 但给了 algorithmParams → 视为 custom：用户写参数就是要用，
  // 不能因为漏了 preset 就被档位换算默默覆盖掉。
  const preset =
    input?.preset === undefined || input?.preset === null || input?.preset === ''
      ? Object.keys(givenParams).length > 0
        ? 'custom'
        : 'fast'
      : readPreset(input.preset)
  if (preset === 'custom' && Object.keys(givenParams).length === 0) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'preset=custom 需要同时给 algorithmParams（否则没有可用的算法设置）。',
      {
        details: {
          hint: '要么去掉 preset（默认 fast，按 30 分钟预算自动换算），要么把 rep/ngs 之类显式写进 algorithmParams。',
        },
      },
    )
  }
  // fast/precise 的算法参数由 Python 按"本机单次模拟耗时 + 时间预算"换算，
  // 这里不下发用户值，避免两套来源打架（用户值只在 custom 档生效）。
  const algorithmParams = preset === 'custom' ? givenParams : {}
  // 预算"合法"与"够用"是两件事：rep 只够 1–2 轮时上游跑完 burn-in 就停，
  // 返回的是初始种群里最好的那个（真机踩过：两个不同流域给出完全相同的参数）。
  const budgetWarning =
    preset === 'custom'
      ? speuBudgetWarning(algorithm, nParams, {
          ...defaultAlgorithmParams(algorithm, nParams),
          ...algorithmParams,
        })
      : null
  if (preset === 'custom' && algorithm === 'SCE_UA') {
    const budgetProblem = speuBudgetProblem(algorithm, nParams ?? 0, algorithmParams)
    if (budgetProblem !== null && Object.keys(algorithmParams).length > 0) {
      // 只在对用户显式给了 algorithmParams 时拦：默认值由 defaultAlgorithmParams 保证
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, budgetProblem, {
        details: {
          hint: 'SCE-UA 的 burn-in 会先评估 (2×参数数+1)×ngs 个个体；rep 不够就退化成纯抽样（上游不报错）。',
          algorithmParams,
        },
      })
    }
  }

  if (!external && model === 'dhf') {
    const length = input?.mainRiverLength === undefined ? null : positiveNumber(input.mainRiverLength, 'mainRiverLength')
    if (length === null) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        'dhf 模型需要主河道长度 mainRiverLength（km）。',
        { details: { hint: '流域面积由数据集读取；请提供该流域的主河道长度，用于计算汇流时间。' } },
      )
    }
  }

  const paramRangeFile = input?.paramRangeFile === undefined ? null : String(input.paramRangeFile)
  if (paramRangeFile !== null && paramRangeFile.trim() === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'paramRangeFile 不能是空字符串。')
  }
  const paramRanges = readParamRanges(input?.paramRanges)
  const timeUnit = input?.timeUnit === undefined ? null : readEnum(input.timeUnit, 'timeUnit', TIME_UNITS)

  await assertReady(deps)
  const { python, script } = wiring(deps)

  const params = {
    op: 'calibrate',
    model,
    algorithm,
    preset,
    loss,
    basinId,
    trainPeriod,
    testPeriod,
    warmupLength,
    algorithmParams,
    reader: dataset.reader,
    uri: dataset.uri,
    timeUnits: dataset.timeUnits,
    ...(timeUnit === null ? {} : { timeUnit }),
    qc: input?.qc !== false,
    metrics: SUPPORTED_METRICS,
  }
  if (input?.basinArea !== undefined) params.basinArea = Number(input.basinArea)
  if (input?.mainRiverLength !== undefined) params.mainRiverLength = Number(input.mainRiverLength)
  if (paramRangeFile !== null) params.paramRangeFile = paramRangeFile
  if (paramRanges !== null) params.paramRanges = paramRanges
  if (input?.allowNegativeFlow === true) params.allowNegativeFlow = true
  if (external) {
    params.dataset = dataset.id
    params.modelRef = external.modelRef
    params.externalModel = { source: external.source, manifest: external.manifest }
  }

  const storeParams = {
    clockVersion: 2, modelFrequency: step,
    dataset: dataset.id,
    basinId,
    model,
    algorithm,
    preset,
    loss,
    warmupLength,
    trainPeriod,
    testPeriod,
    qc: params.qc,
    algorithmParams,
    paramRangeFileSha256: paramRangeFile === null ? null : await hashFile(paramRangeFile, deps.io),
    datasetRecordUpdatedAt: dataset.updatedAt,
    ...(timeUnit === null ? {} : { timeUnit }),
  }
  // 只在真的给了覆盖范围时才进键：否则老产物（键里没有这个字段）全部失配，
  // 用户每次都会"重新率定"，等于把复用关掉。
  if (paramRanges !== null) storeParams.paramRanges = paramRanges
  if (external) {
    storeParams.modelRef = external.modelRef
    storeParams.basinArea = params.basinArea ?? null
    storeParams.allowNegativeFlow = params.allowNegativeFlow === true
  }
  if (!external && model === 'dhf') {
    storeParams.basinArea = params.basinArea ?? null
    storeParams.mainRiverLength = params.mainRiverLength
  }
  // 内置模型显式给了 basinArea 覆盖时也要进复用键，否则同一流域换面积会误命中旧产物。
  if (!external && model !== 'dhf' && params.basinArea !== undefined) storeParams.basinArea = params.basinArea
  const artifacts = deps.artifacts
  if (input?.reuse !== false && input?.force !== true && artifacts !== undefined && typeof artifacts.find === 'function') {
    const found = await artifacts.find({
      class: CALIBRATION_CLASS,
      kind: `${model}-${algorithm}`,
      dataset: dataset.id,
      basins: [basinId],
      params: storeParams,
      inputs: [],
    })
    if (found?.hit === true && isPlainObject(found.meta)) {
      const extra = isPlainObject(found.meta.extra) ? found.meta.extra : {}
      const result = isPlainObject(extra.result) ? extra.result : null
      // 旧版本曾把"发散"的结果也入库（参数全是 null）。那种产物不能复用：
      // 它会把一次本该重跑的诊断永久钉死成"成功但没有参数"。
      const usable = result !== null && result.diverged !== true && hasFiniteParam(result.bestParams)
      if (usable) {
        const artifactId = String(found.meta.artifactId ?? found.dir ?? '')
        const notice = `命中已有率定产物（${artifactId}），输入完全一致，跳过率定。想强制重算就传 force:true。`
        // 「已删除采样中间库」是上一次真跑时的动作记录，复用时再念一遍只会让人
        // 以为这次也跑了。其他警告（填充值、单位折算、低分提示）照旧保留。
        const kept = (Array.isArray(result.warnings) ? result.warnings : []).filter(
          (item) => !String(item).includes('采样中间库'),
        )
        const warnings = [...kept, notice]
        if (budgetWarning !== null) warnings.push(budgetWarning)
        report('saved', { artifactId })
        return shapeCalibration(
          { ...result, warnings },
          { ...found.meta, dir: found.dir ?? found.meta.dir },
          true,
        )
      }
    }
  }

  if (artifacts === undefined || typeof artifacts.newStaging !== 'function' || typeof artifacts.commit !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '产物库未接线（率定需要落产物）。')
  }
  const staging = await artifacts.newStaging()
  let data
  let envelopeWarnings = []
  try {
    if (deps.onProgress) params.reportProgress = true
    const response = await deps.invokePython({
      python,
      script,
      operation: 'hydromodel-calibrate',
      params,
      options: {
        artifactDir: staging.dir,
        timeoutMs: calibrateTimeoutFor(preset, deps.config),
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        ...(deps.onProgress ? { onStderr: calibrationProgressReader(report) } : {}),
      },
    })
    data = isPlainObject(response?.data) ? response.data : {}
    // 警告在信封顶层（`{ok,data,artifacts,warnings}`），不在 data 里——读错层会让
    // "流域可能缺积雪模块"这类提示凭空消失（真机踩过）。
    envelopeWarnings = Array.isArray(response?.warnings) ? response.warnings.map(String) : []
  } catch (error) {
    await cleanup(staging)
    throw asToolError(error, '率定脚本执行失败')
  }

  const files = Array.isArray(data.files) ? data.files.filter(isPlainObject) : []
  if (files.length === 0) {
    await cleanup(staging)
    throw new HydroToolError(ERROR_CODES.UPSTREAM_ERROR, '率定没有产出任何文件。')
  }
  const result = {
    model: String(data.model ?? model),
    ...(external ? { modelRef: external.modelRef, testPeriod } : {}),
    algorithm: String(data.algorithm ?? algorithm),
    preset: typeof data.preset === 'string' ? data.preset : preset,
    basinId: String(data.basinId ?? basinId),
    bestParams: isPlainObject(data.bestParams) ? data.bestParams : {},
    bestParamsNormalized: isPlainObject(data.bestParamsNormalized) ? data.bestParamsNormalized : null,
    bestParamsRaw: isPlainObject(data.bestParamsRaw) ? data.bestParamsRaw : null,
    objectiveValue: numberOrNull(data.objectiveValue),
    diverged: data.diverged === true,
    metrics: metricsOrNull(data.metrics),
    warmupWindow: isPlainObject(data.warmupWindow) ? data.warmupWindow : null,
    evalWindow: isPlainObject(data.evalWindow) ? data.evalWindow : null,
    nValid: Number.isInteger(data.nValid) ? data.nValid : null,
    timeUnit: typeof data.timeUnit === 'string' ? data.timeUnit : null,
    stepHours: numberOrNull(data.stepHours),
    parameterNames: Array.isArray(data.parameterNames) ? data.parameterNames.map(String) : [],
    // 档位换算的账本原样透传：单次耗时、预算、真实评估次数、是否收敛。
    evaluationBudget: isPlainObject(data.evaluationBudget) ? data.evaluationBudget : null,
    warnings: envelopeWarnings,
  }

  // 发散（目标函数 NaN/Inf）时不能入库：一份"参数全是 null"的产物以后会被
  // 当成可用结果喂给 evaluate，比不给结果更糟。
  if (result.diverged === true) {
    await cleanup(staging)
    report('failed')
    result.warnings = [
      ...result.warnings,
      '率定发散了：目标函数算不出有限值，参数不可用，所以没有保存这次结果。',
    ]
    result.hints = [
      '换一个目标函数（例如 NSE 或 RMSE）再试；或把 algorithmParams.rep 调大。',
      '如果反复发散，先用 hydro_qc {action:"check"} 看训练期的缺测与异常值——观测里的填充值/负值过多时目标函数会变得没有意义。',
    ]
    return shapeCalibration({ ...result, artifactId: null }, null, false)
  }

  report('writing')
  let meta
  try {
    meta = await artifacts.commit({
      stagingDir: staging.dir,
      class: CALIBRATION_CLASS,
      kind: `${model}-${algorithm}`,
      dataset: dataset.id,
      basins: [basinId],
      params: storeParams,
      inputs: [],
      payloads: files.map((file) => payloadOf(file)),
      extra: { result },
      force: input?.force === true,
    })
  } catch (error) {
    await cleanup(staging)
    throw new HydroToolError(ERROR_CODES.INTERNAL, `率定产物写入失败：${describeError(error)}`, {
      details: { hint: '产物库目录可能不可写；可用 hydro_workspace {action:"prune", dryRun:true} 体检。' },
    })
  }
  // 复用只认「完全相同的输入」；差一个字段就重新率定是对的，但用户有权知道
  // 「库里已经有一份几乎一样的产物，差在哪」。否则他会以为每次都在白跑。
  const nearMiss = await nearMissNote(
    deps,
    storeParams,
    dataset.id,
    basinId,
    typeof meta?.artifactId === 'string' ? meta.artifactId : null,
  )
  if (nearMiss !== null) result.warnings = [...result.warnings, nearMiss]
  if (budgetWarning !== null) result.warnings = [...result.warnings, budgetWarning]
  report('saved', { artifactId: meta?.artifactId })
  return shapeCalibration(result, meta, false)
}

function basenameOf(path) {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index >= 0 ? path.slice(index + 1) : path
}

function numberOrNull(value) {
  // 注意：`Number(null)` 是 0、`Number('')` 也是 0——上游算不出目标函数时给的就是
  // null，若直接 Number() 会把"算不出来"显示成"目标函数等于 0"，看起来像完美拟合。
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function metricsOrNull(value) {
  /** @type {Record<string, number|null>} */
  const out = {}
  for (const name of SUPPORTED_METRICS) {
    out[name] = isPlainObject(value) ? numberOrNull(value[name]) : null
  }
  return out
}

/**
 * 把 Python 返回的 `files[]` 变成产物库认的载荷声明。
 *
 * 关键点：**不要给没报字节数的载荷补 0**。产物库会拿声明值和磁盘实际大小核对，
 * 补 0 会让每次提交都失败（真机踩过：`声明 0，实际 504066`）。省略即"不校验"。
 */
function payloadOf(file) {
  /** @type {{name: string, bytes?: number}} */
  const payload = { name: basenameOf(String(file.path ?? file.name ?? '')) }
  const bytes = Number(file.bytes)
  if (Number.isFinite(bytes) && bytes >= 0) payload.bytes = bytes
  return payload
}

function artifactsFromMeta(meta) {
  // 产物库的 meta 用 `files` 存载荷清单（name/bytes），不是 `payloads`——那是提交入参的名字。
  if (!isPlainObject(meta) || !Array.isArray(meta.files)) return []
  return meta.files
    .filter((item) => isPlainObject(item))
    .map((item) => ({
      name: String(item.name ?? ''),
      path: typeof meta.dir === 'string' ? join(meta.dir, String(item.name ?? '')) : String(item.name ?? ''),
      bytes: Number(item.bytes ?? 0),
    }))
}

/**
 * 复用键的中文字段名（只用于提示，不参与计算）。
 */
const STORE_FIELD_LABELS = {
  dataset: '数据集',
  basinId: '流域',
  model: '模型',
  algorithm: '算法',
  loss: '目标函数',
  warmupLength: '预热步数',
  trainPeriod: '训练期',
  testPeriod: '测试期',
  qc: '是否先质检',
  preset: '率定档位',
  algorithmParams: '算法参数',
  paramRangeFileSha256: '参数范围文件',
  paramRanges: '自定义参数范围',
  datasetRecordUpdatedAt: '登记表版本',
}

/**
 * 字段是否相同（结构相等，**不受键顺序影响**）。
 *
 * 曾经的实现是 `JSON.stringify(a) === JSON.stringify(b)`：产物库里存的是
 * canonicalize 之后的对象（键按字母序），而内存里的 `algorithmParams` 还是用户
 * 传入的顺序（rep/ngs/kstop），于是"算法参数"被误报成差异——用户看到
 * 「但算法参数不同，所以重新率定」，而他根本没改参数。这类假差异比不报更糟：
 * 它让人怀疑整个复用判定。
 */
function sameField(left, right) {
  const normalize = (value) => {
    if (Array.isArray(value)) return value.map(normalize)
    if (isPlainObject(value)) {
      /** @type {Record<string, unknown>} */
      const sorted = {}
      for (const key of Object.keys(value).sort()) sorted[key] = normalize(value[key])
      return sorted
    }
    return value ?? null
  }
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right))
}

/**
 * 找出「同数据集、同流域、同模型算法、但输入不完全相同」的已有率定产物。
 *
 * 返回一句可以直接给用户看的中文说明，或 null。读不到 meta（损坏/权限）时安
 * 静返回 null —— 提示是附加值，不能因为它让率定失败。
 */
async function nearMissNote(deps, storeParams, datasetId, basinId, exclude) {
  const artifacts = deps.artifacts
  if (artifacts === undefined || typeof artifacts.list !== 'function') return null
  const readFile = deps.io?.fs?.readFile
  if (typeof readFile !== 'function') return null
  let items = []
  try {
    const listed = await artifacts.list({
      className: CALIBRATION_CLASS,
      dataset: datasetId,
      basin: basinId,
      limit: 20,
    })
    items = Array.isArray(listed?.items) ? listed.items : []
  } catch {
    return null
  }
  const kind = `${storeParams.model}-${storeParams.algorithm}`
  let best = null
  for (const item of items) {
    if (String(item?.kind ?? '') !== kind) continue
    // 刚提交的这份自己会出现在 list 里，不能把"自己"当成"库里的近似产物"。
    if (exclude !== null && String(item?.artifactId ?? '') === exclude) continue
    let previous = null
    try {
      const text = await readFile(join(String(item.path ?? ''), 'meta.json'), 'utf8')
      const meta = JSON.parse(String(text))
      previous = isPlainObject(meta?.params) ? meta.params : null
    } catch {
      previous = null
    }
    if (previous === null) continue
    // dataset 不在 meta.params 里（它属于槽位路径），比较它必然"不同"，会给出假提示。
    const different = Object.keys(storeParams)
      .filter((key) => key !== 'dataset')
      .filter((key) => !sameField(previous[key], storeParams[key]))
    if (different.length === 0) continue
    if (best === null || different.length < best.different.length) best = { item, different }
  }
  if (best === null) return null
  const names = best.different.map((key) => STORE_FIELD_LABELS[key] ?? key).join('、')
  return `库里已有一份同流域同模型的率定产物（${String(best.item.artifactId ?? '')}），但${names}不同，所以这次重新率定。如果只想用那份结果，直接把它喂给 hydro_evaluate 即可。`
}

function hasFiniteParam(parameters) {
  if (!isPlainObject(parameters)) return false
  return Object.values(parameters).some((value) => typeof value === 'number' && Number.isFinite(value))
}

function shapeCalibration(result, meta, reused) {
  return {
    action: 'calibrate',
    state: 'done',
    model: result.model,
    ...(result.modelRef ? { modelRef: result.modelRef } : {}),
    algorithm: result.algorithm,
    preset: result.preset ?? null,
    basinId: result.basinId,
    bestParams: result.bestParams,
    // 可空字段一律显式给 null：schema 里它们是 oneOf[T,null]，缺键会让宿主
    // 校验失败（复用路径尤其容易漏，因为旧产物里可能没有这些字段）。
    bestParamsNormalized: result.bestParamsNormalized ?? null,
    bestParamsRaw: result.bestParamsRaw ?? null,
    objectiveValue: result.objectiveValue ?? null,
    diverged: result.diverged === true,
    metrics: result.metrics ?? metricsOrNull(null),
    warmupWindow: result.warmupWindow ?? null,
    evalWindow: result.evalWindow ?? null,
    nValid: result.nValid ?? null,
    timeUnit: result.timeUnit ?? null,
    stepHours: result.stepHours ?? null,
    parameterNames: result.parameterNames ?? [],
    // 档位换算的"账本"：单次耗时、预算、真实评估次数、是否收敛。
    // 评估次数与机器无关（说明这个流域有多难），乘 evalSeconds 才是要等多久。
    evaluationBudget: result.evaluationBudget ?? null,
    artifactId: typeof meta?.artifactId === 'string' ? meta.artifactId : null,
    artifacts: artifactsFromMeta(meta),
    reused: reused === true,
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
    hints: Array.isArray(result.hints) ? result.hints : [],
  }
}

async function cleanup(staging) {
  try {
    await staging?.cleanup?.()
  } catch {
    /* 清理失败不影响主流程 */
  }
}

function asToolError(error, prefix) {
  if (error instanceof HydroToolError) return error
  const code = error?.code
  const details = error?.details ?? {}
  if (typeof code === 'string' && Object.values(ERROR_CODES).includes(code)) {
    return new HydroToolError(code, describeError(error), { details })
  }
  return new HydroToolError(ERROR_CODES.INTERNAL, `${prefix}：${describeError(error)}`)
}

/* ------------------------------------------------------------------ *
 * simulate
 * ------------------------------------------------------------------ */

/**
 * @param {any} input
 * @param {RunDeps} deps
 * @param {{ evaluate?: boolean }} [options]
 * @returns {Promise<any>}
 */

// ----------------------------------------------------------------------
// 多流域率定（batch）
// ----------------------------------------------------------------------

/** 并行度上限。实测 8 并发仍有 5.5× 加速，但单次 CPU 时间已经涨 43%（发热/带宽）。 */
export const DEFAULT_PARALLEL_CAP = 8
/** 一次调用最多几个流域：再多就该分批跑，避免一个调用挂几个小时。 */
export const MAX_BATCH_BASINS = 32
/** 每个率定进程的峰值内存按 512 MB 估（实测 gr4j 424 MB）。 */
const BYTES_PER_WORKER = 512 * 1024 * 1024
/** 给宿主与系统留的余量。 */
const MEMORY_RESERVE_BYTES = 2 * 1024 * 1024 * 1024
const RESOURCE_SAMPLE_MS = 3000

/**
 * 算出这次跑几个进程。
 *
 * 用户的问题其实是"以后多流域并行会不会按本机 CPU 自动定"——会，但只看 CPU 不够：
 * 每个率定进程约 424 MB 常驻，内存吃紧时开 15 个会把机器拖进 swap。
 * 所以取三者最小：核数-1（留一个给 DSH 自己）、可用内存能容纳的进程数、效率上限 8。
 *
 * @param {{basinCount:number, parallel?:any, cpuCount?:number|null, freeMemBytes?:number|null}} spec
 * @returns {number}
 */
export function resolveWorkers(spec) {
  return calibrationWorkerPlan(spec).workers
}

function calibrationWorkerPlan(spec) {
  const basins = Math.max(1, Math.floor(Number(spec.basinCount) || 1))
  const requested = spec.parallel
  if (requested === 'off' || requested === 1) return { workers: 1, limit: 'manual' }
  if (typeof requested === 'number' && Number.isFinite(requested)) {
    const wanted = Math.max(1, Math.min(MAX_BATCH_BASINS, Math.floor(requested)))
    return { workers: Math.min(basins, wanted), limit: 'manual' }
  }
  const cpu = Number(spec.cpuCount)
  const byCpu = Number.isFinite(cpu) && cpu > 0 ? Math.max(1, Math.floor(cpu) - 1) : 1
  const free = Number(spec.freeMemBytes)
  const byMemory = Number.isFinite(free) && free > 0
    ? Math.max(1, Math.floor((free - MEMORY_RESERVE_BYTES) / BYTES_PER_WORKER))
    : DEFAULT_PARALLEL_CAP
  const workers = Math.min(basins, byCpu, byMemory, DEFAULT_PARALLEL_CAP)
  const limit = byMemory === workers && workers < Math.min(basins, byCpu, DEFAULT_PARALLEL_CAP)
    ? 'memory' : byCpu === workers && workers < Math.min(basins, DEFAULT_PARALLEL_CAP) ? 'cpu' : null
  return { workers, limit, ...(limit === 'memory' ? { freeMemBytes: free } : {}) }
}

/**
 * @param {RunDeps['system']} system
 * @param {number} basinCount
 * @param {RunDeps['onWorkerPlan']} [report]
 */
export function adaptiveWorkerPlan(system, basinCount, report) {
  if (!system?.readCpuTimes || !(system.cpuCount > 2) || basinCount < 2) return null
  const { cpuCount, readCpuTimes } = system
  const ceiling = Math.min(basinCount, cpuCount - 1, DEFAULT_PARALLEL_CAP)
  let previous = readCpuTimes()
  /** @type {WorkerPlan} */
  let plan = { workers: 1, limit: 'load' }
  report?.(plan)
  return function refresh(running) {
    const current = readCpuTimes()
    const elapsed = current.total - previous.total
    const idle = current.idle - previous.idle
    previous = current
    // 当前空闲量已经扣除了在跑的任务，只用它判断还能增开多少。
    const idleSlots = elapsed > 0 && idle >= 0 && idle <= elapsed
      ? Math.floor(cpuCount * idle / elapsed - 1) : 0
    const byCpu = Math.max(1, running + idleSlots)
    const free = system.freeMemBytes
    const byMemory = typeof free === 'number' && Number.isFinite(free)
      ? Math.max(1, running + Math.floor((free - MEMORY_RESERVE_BYTES) / BYTES_PER_WORKER))
      : 1
    const capacity = Math.min(ceiling, byCpu, byMemory)
    // 给刚启动的 Python 进程留一个采样周期来申请内存、进入计算阶段。
    const workers = Math.min(capacity, plan.workers + 1)
    const limit = capacity === ceiling ? null : byMemory === capacity ? 'memory' : 'load'
    if (workers !== plan.workers || limit !== plan.limit) {
      plan = { workers, limit, ...(limit === 'memory' ? { freeMemBytes: free } : {}) }
      report?.(plan)
    }
    return workers
  }
}

/** 率定档位：fast（默认，时间优先）/ precise（质量优先）/ custom（用户给参数）。 */
export const CALIBRATION_PRESETS = Object.freeze(['fast', 'precise', 'custom'])

export function readPreset(raw) {
  if (raw === undefined || raw === null || raw === '') return 'fast'
  const value = String(raw)
  if (!CALIBRATION_PRESETS.includes(value)) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `preset 只能是 ${CALIBRATION_PRESETS.join(' / ')}，收到 ${JSON.stringify(raw)}。`,
      { details: { hint: '不传就是 fast：按 30 分钟预算自动换算评估次数。' } },
    )
  }
  return value
}

/** `parallel` 参数：'auto'（默认）/ 'off'（串行）/ 正整数（显式进程数）。 */
export function readParallel(raw) {
  if (raw === undefined || raw === null || raw === 'auto') return 'auto'
  if (raw === false || raw === 'off' || raw === 'serial') return 'off'
  if (raw === true) return 'auto'
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 1 || value > MAX_BATCH_BASINS || Math.floor(value) !== value) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `parallel 只能是 "auto"、"off" 或 1–${MAX_BATCH_BASINS} 的整数，收到 ${JSON.stringify(raw)}。`,
      { details: { hint: '不确定就不传：默认按本机核数与内存自动决定；parallel:"off" 回到串行。' } },
    )
  }
  return Math.floor(value)
}

/**
 * 要率定的流域列表：`basins` 优先，否则 `basinId`。
 *
 * 两者同时给是**错误**而不是"合并"——用户很可能以为 basinId 会追加进去，
 * 结果发现少了/多了流域，比报错难查得多。
 */
export function readBasins(input, limit = MAX_BATCH_BASINS) {
  const hasList = input?.basins !== undefined && input?.basins !== null
  const hasSingle = input?.basinId !== undefined && input?.basinId !== null && String(input.basinId).trim() !== ''
  if (hasList && hasSingle) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'basinId 与 basins 只能给一个：要么单流域 basinId，要么多流域 basins 数组。',
      { details: { hint: '多流域请把流域 id 放进 basins: ["01013500","02202600"]。' } },
    )
  }
  if (!hasList) {
    if (!hasSingle) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '缺少参数 basinId（要率定的流域 id）或 basins（多流域）。', {
        details: { hint: '用 hydro_catalog {action:"object_ids"} 看这个数据集有哪些流域。' },
      })
    }
    return [String(input.basinId).trim()]
  }
  if (!Array.isArray(input.basins)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'basins 必须是流域 id 的数组。')
  }
  /** @type {Set<string>} */
  const seen = new Set()
  for (const item of input.basins) {
    const id = String(item ?? '').trim()
    if (id === '') {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'basins 里不能有空字符串。')
    }
    seen.add(id)
  }
  if (seen.size === 0) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'basins 不能是空数组。')
  }
  if (seen.size > limit) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `一次最多 ${limit} 个流域（收到 ${seen.size} 个），请分批跑。`,
      { details: { hint: '大批量可用 hydro_calibrate 的 action:"submit" 提交后台任务。' } },
    )
  }
  return [...seen]
}

/**
 * 按当前并行上限派发任务，结果按输入顺序返回。降低上限时等待已有任务自然结束。
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} initialLimit
 * @param {(item: T, index: number) => Promise<R>} worker
 * @param {AbortSignal} [signal]
 * @param {(running: number) => number} [refreshLimit]
 * @returns {Promise<{results: R[], peak: number}>}
 */
export function runWithLimit(items, initialLimit, worker, signal, refreshLimit) {
  const results = new Array(items.length)
  let next = 0
  let running = 0
  let peak = 0
  let limit = initialLimit
  return new Promise((resolve, reject) => {
    let failed = false
    let failure
    const timer = refreshLimit ? setInterval(() => {
      if (!signal?.aborted) {
        try {
          limit = refreshLimit(running)
        } catch (error) {
          failed = true
          failure = error
        }
      }
      dispatch()
    }, RESOURCE_SAMPLE_MS) : null

    function dispatch() {
      while (!failed && !signal?.aborted && running < limit && next < items.length) {
        const index = next++
        running++
        peak = Math.max(peak, running)
        worker(items[index], index).then(
          result => { results[index] = result },
          error => { failed = true; failure = error },
        ).then(() => {
          running--
          dispatch()
        })
      }
      if (failed || signal?.aborted || next === items.length) {
        if (timer !== null) clearInterval(timer)
        if (running === 0) {
          if (failed) reject(failure)
          else resolve({ results, peak })
        }
      }
    }

    dispatch()
  })
}

function batchItemFromResult(basinId, result) {
  if (result?.diverged === true) {
    return { ...batchItemFromError(basinId, new HydroToolError(ERROR_CODES.UPSTREAM_ERROR, '率定发散，结果未保存。')),
      warnings: result.warnings ?? [], hints: result.hints ?? [], evaluationBudget: result.evaluationBudget ?? null }
  }
  return {
    basinId,
    ok: true,
    state: result?.state ?? null,
    preset: result?.preset ?? null,
    bestParams: isPlainObject(result?.bestParams) ? result.bestParams : null,
    metrics: isPlainObject(result?.metrics) ? result.metrics : null,
    artifactId: typeof result?.artifactId === 'string' ? result.artifactId : null,
    evaluationBudget: result?.evaluationBudget ?? null,
    reused: result?.reused === true,
    warnings: Array.isArray(result?.warnings) ? result.warnings : [],
    hints: Array.isArray(result?.hints) ? result.hints : [],
    error: null,
  }
}

function batchItemFromError(basinId, error) {
  const code = typeof error?.code === 'string' ? error.code : ERROR_CODES.INTERNAL
  const message = error instanceof Error ? error.message : String(error ?? '未知错误')
  return {
    basinId,
    ok: false,
    state: null,
    preset: null,
    bestParams: null,
    metrics: null,
    artifactId: null,
    evaluationBudget: null,
    reused: false,
    warnings: [],
    hints: [],
    error: { code, message },
  }
}

/** 取消时尚未起跑的流域：不是失败，是被用户停掉（审阅 P0-3）。 */
function batchItemCancelled(basinId) {
  return {
    basinId,
    ok: false,
    state: 'cancelled',
    preset: null,
    bestParams: null,
    metrics: null,
    artifactId: null,
    evaluationBudget: null,
    reused: false,
    warnings: [],
    hints: [],
    error: { code: ERROR_CODES.INTERNAL, message: '任务已取消，这个流域未完成率定。', cancelled: true },
  }
}

/**
 * 多流域率定：一次调用里按 parallel 跑多个流域。
 *
 * 为什么不让 agent 直接并发调用这个工具：那样每个调用各自抢产物库写锁、
 * 各自判断并发度，最后同时起来 N 个进程把 CPU 打满。batch 把并发关在一个调用里，
 * 自动按资源负载调整并行度，手动按指定数量执行。某个流域失败不影响其它流域。
 */
export async function handleCalibrateBatch(input, deps) {
  const basins = readBasins(input)
  if (input?.modelRef !== undefined && basins.length > 1) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '接入模型每次率定一个流域。')
  }
  const parallel = readParallel(input?.parallel)
  const workerPlan = calibrationWorkerPlan({
    basinCount: basins.length,
    parallel,
    cpuCount: deps.system?.cpuCount,
    freeMemBytes: deps.system?.freeMemBytes,
  })
  const refreshLimit = parallel === 'auto' ? adaptiveWorkerPlan(deps.system, basins.length, deps.onWorkerPlan) : null
  if (!refreshLimit) deps.onWorkerPlan?.(workerPlan)
  const startedAt = typeof deps.now === 'function' ? deps.now() : Date.now()
  const { results, peak } = await runWithLimit(basins, refreshLimit ? 1 : workerPlan.workers, async (basinId) => {
    // 取消后不再起子进程（审阅 P0-3）：先于 calibrateOne 检查。
    if (deps.signal?.aborted === true) return batchItemCancelled(basinId)
    try {
      return batchItemFromResult(basinId, await calibrateOne(basinId, input, deps))
    } catch (error) {
      if (deps.signal?.aborted === true) return batchItemCancelled(basinId)
      deps.onProgress?.({ basinId, phase: 'failed' })
      // 单个流域失败是**数据问题**（流域不存在、全是负值、数据太短），
      // 不该让另外 9 个流域的结果一起丢掉。
      return batchItemFromError(basinId, error)
    }
  }, deps.signal, refreshLimit ?? undefined)
  // runWithLimit 取消后不再取新任务，未排到的槽位是空洞 → 补成「已取消」。
  // 用 Array.from 而非 .map：稀疏数组的 .map 会跳过空洞，留下 undefined。
  const items = Array.from({ length: basins.length }, (_, index) => results[index] ?? batchItemCancelled(basins[index]))
  return summarizeCalibration(items, peak, parallel, startedAt, deps)
}

/** 按批执行一个后台任务，已完成的批次可在任务结束前查看。 */
export async function handleCalibrationQueue(input, deps, onBatch) {
  const basins = readBasins(input, Infinity)
  const parallel = readParallel(input?.parallel)
  const startedAt = typeof deps.now === 'function' ? deps.now() : Date.now()
  // 接入模型复用单流域执行约束，在队列里逐个运行。
  const batchSize = input.modelRef === undefined ? MAX_BATCH_BASINS : 1
  const items = []
  let workers = 0
  for (let offset = 0; offset < basins.length && !deps.signal?.aborted; offset += batchSize) {
    const batch = await handleCalibrateBatch({ ...input, basins: basins.slice(offset, offset + batchSize) }, deps)
    items.push(...batch.items)
    workers = Math.max(workers, batch.workers)
    const result = summarizeCalibration([...items], workers, parallel, startedAt, deps)
    await onBatch(result, batch.items)
  }
  for (const basinId of basins.slice(items.length)) items.push(batchItemCancelled(basinId))
  return summarizeCalibration(items, workers, parallel, startedAt, deps)
}

function summarizeCalibration(items, workers, parallel, startedAt, deps) {
  const finishedAt = typeof deps.now === 'function' ? deps.now() : Date.now()
  // 取消时可能一个流域都还没起跑（peak=0）；对外仍报至少 1 个 worker，
  // 避免出现 workers:0 / parallel:"auto(0)" 这种读起来像配置错误的数字。
  const workerCount = workers > 0 ? workers : 1
  const cancelled = deps.signal?.aborted === true
  const succeeded = items.filter((item) => item.ok).length
  const cancelledCount = items.filter((item) => item.state === 'cancelled').length
  const failed = items.length - succeeded - cancelledCount
  const state = cancelled
    ? 'cancelled'
    : (failed === 0 ? 'done' : (succeeded === 0 ? 'failed' : 'partial'))
  const warnings = []
  if (cancelled) warnings.push('率定已取消：尚未起跑的流域没有起子进程，已跑完的流域结果仍已入库。')
  if (failed > 0) warnings.push(`${failed} 个流域没有跑成功，逐条见 items[].error；成功的流域结果已入库。`)
  return {
    action: 'calibrate',
    mode: 'batch',
    state,
    workers: workerCount,
    parallel: parallel === 'auto' ? `auto(${workerCount})` : String(parallel),
    items,
    summary: {
    requested: items.length,
      succeeded,
      failed,
      cancelled: cancelledCount,
      workers: workerCount,
      wallSeconds: Math.max(0, Math.round((finishedAt - startedAt) / 1000)),
    },
    warnings,
    hints: [],
  }
}

/**
 * `hydro_calibrate` 的入口：单流域走原路径，多流域走 batch。
 *
 * 单流域保持原样（返回体与以前完全一致），这样 14 个工具的老用法、
 * 老产物、老测试都不用动——batch 是纯增量能力。
 */
export async function handleCalibrate(input, deps) {
  const basins = readBasins(input)
  if (basins.length === 1) return calibrateOne(basins[0], input, deps)
  return handleCalibrateBatch({ ...input, basins }, deps)
}

export async function handleSimulate(input, deps, options = {}) {
  const fromCalibrationInput = input?.fromCalibration === undefined ? null : String(input.fromCalibration)
  const calibrationFile = fromCalibrationInput === null ? null : calibrationPath(fromCalibrationInput, deps)
  // period 可以省略——省略时由脚本从率定产物的测试期里恢复（evaluate 的常见用法）。
  const period = input?.period === undefined && fromCalibrationInput !== null
    ? null
    : readPeriod(input?.period, 'period')
  const basinId = String(input?.basinId ?? '').trim()
  if (basinId === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '缺少参数 basinId（要模拟的流域 id）。')
  }


  const parameters = isPlainObject(input?.parameters) ? { ...input.parameters } : null
  const fromCalibration = fromCalibrationInput
  if ((parameters === null) === (fromCalibration === null)) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'parameters 与 fromCalibration 必须给一个（不能都给，也不能都不给）。',
      { details: { hint: '率定过的模型用 fromCalibration 指向 calibration.json；临时试算用 parameters。' } },
    )
  }
  const recovered = fromCalibration === null ? null : options.calibration ?? await readCalibrationContract(fromCalibration, deps)
  if (fromCalibration !== null && input.modelRef !== undefined && input.modelRef !== recovered?.modelRef) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '所选快照与率定产物里的模型版本不一致。')
  }
  const { model, external } = await resolveRunModel({ ...input, modelRef: recovered?.modelRef ?? input.modelRef }, deps)
  const timeUnit = input.timeUnit !== undefined ? readEnum(input.timeUnit, 'timeUnit', TIME_UNITS)
    : TIME_UNITS.includes(recovered?.requestedTimeUnit) ? recovered.requestedTimeUnit : null
  const step = runStep(model, external, timeUnit, period)
  if (recovered?.requestedTimeUnit && recovered.requestedTimeUnit !== timeUnit) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请选择率定时使用的数据步长。')
  }
  const unit = input.unit === undefined ? depthUnit(step) : readEnum(input.unit, 'unit', [depthUnit(step), 'm^3/s'])
  const warmupFallback = Number.isSafeInteger(recovered?.warmupWindow?.requested)
    ? recovered.warmupWindow.requested : external?.warmupSteps ?? warmupDefault(step)
  const warmupLength = positiveInteger(input?.warmupLength, 'warmupLength', warmupFallback, 0)

  await assertReady(deps)
  const { python, script } = wiring(deps)
  const dataset = await resolveDataset(deps, input?.dataset)


  // 指标清单必须进请求体与复用键：否则「只算 3 个指标」的产物会被「要 9 个指标」
  // 的调用直接复用，返回里剩下 6 项全是 null（真机踩过）。
  const metrics = options.evaluate === true ? readMetrics(input?.metrics) : DEFAULT_METRICS
  const params = {
    op: options.evaluate === true ? 'evaluate' : 'simulate',
    model,
    basinId,
    period,
    warmupLength,
    reader: dataset.reader,
    uri: dataset.uri,
    timeUnits: dataset.timeUnits,
    ...(timeUnit === null ? {} : { timeUnit }),
    unit,
    metrics,
  }
  if (parameters !== null) params.parameters = parameters
  if (calibrationFile !== null) params.fromCalibration = calibrationFile
  if (input?.basinArea !== undefined) params.basinArea = Number(input.basinArea)
  if (input?.allowNegativeFlow === true) params.allowNegativeFlow = true
  if (external) {
    params.modelRef = external.modelRef
    params.externalModel = { source: external.source, manifest: external.manifest }
  }
  if (params.basinArea === undefined && typeof recovered?.basinArea === 'number') params.basinArea = recovered.basinArea
  if (!external && model === 'dhf') {
    const riverLength = input?.mainRiverLength ?? recovered?.mainRiverLength
    if (riverLength !== undefined) params.mainRiverLength = positiveNumber(riverLength, 'mainRiverLength')
  }

  const artifacts = deps.artifacts
  const storeParams = {
    clockVersion: 2, modelFrequency: step,
    dataset: dataset.id, basinId, model, period, warmupLength, unit, parameters, fromCalibration, metrics,
    ...(timeUnit === null ? {} : { timeUnit }),
  }
  if (external) {
    storeParams.modelRef = external.modelRef
    storeParams.basinArea = params.basinArea ?? null
    storeParams.allowNegativeFlow = params.allowNegativeFlow === true
    storeParams.datasetRecordUpdatedAt = dataset.updatedAt
  }
  if (!external && model === 'dhf') {
    storeParams.basinArea = params.basinArea ?? null
    storeParams.mainRiverLength = params.mainRiverLength ?? null
    storeParams.datasetRecordUpdatedAt = dataset.updatedAt
  }
  if (!external && model !== 'dhf' && params.basinArea !== undefined) storeParams.basinArea = params.basinArea
  if (input?.reuse !== false && input?.force !== true && artifacts !== undefined && typeof artifacts.find === 'function') {
    const found = await artifacts.find({
      class: SIMULATION_CLASS,
      kind: SIMULATE_KIND,
      dataset: dataset.id,
      basins: [basinId],
      params: storeParams,
      inputs: [],
    })
    if (found?.hit === true && isPlainObject(found.meta)) {
      const extra = isPlainObject(found.meta.extra) ? found.meta.extra : {}
      if (isPlainObject(extra.result)) {
        return shapeSimulation({ ...extra.result, op: params.op }, { ...found.meta, dir: found.dir ?? found.meta.dir }, true)
      }
    }
  }

  if (artifacts === undefined || typeof artifacts.newStaging !== 'function' || typeof artifacts.commit !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '产物库未接线（模拟需要落产物）。')
  }
  const staging = await artifacts.newStaging()
  let data
  let envelopeWarnings = []
  try {
    const response = await deps.invokePython({
      python,
      script,
      operation: params.op === 'evaluate' ? 'hydromodel-evaluate' : 'hydromodel-simulate',
      params,
      options: {
        artifactDir: staging.dir,
        timeoutMs: calibrateTimeoutFor('fast', deps.config),
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      },
    })
    data = isPlainObject(response?.data) ? response.data : {}
    envelopeWarnings = Array.isArray(response?.warnings) ? response.warnings.map(String) : []
  } catch (error) {
    await cleanup(staging)
    throw asToolError(error, '模拟脚本执行失败')
  }
  const files = Array.isArray(data.files) ? data.files.filter(isPlainObject) : []
  if (files.length === 0) {
    await cleanup(staging)
    throw new HydroToolError(ERROR_CODES.UPSTREAM_ERROR, '模拟没有产出任何文件。')
  }
  const result = {
    model: String(data.model ?? model),
    ...(external ? { modelRef: external.modelRef } : {}),
    basinId: String(data.basinId ?? basinId),
    period: isPlainObject(data.period) ? data.period : { start: period[0], end: period[1] },
    unit: typeof data.unit === 'string' ? data.unit : unit,
    rows: Number.isInteger(data.rows) ? data.rows : 0,
    warmupSteps: Number.isInteger(data.warmupSteps) ? data.warmupSteps : null,
    parameters: isPlainObject(data.parameters) ? data.parameters : {},
    metrics: metricsOrNull(data.metrics),
    qsim: Array.isArray(data.qsim) ? data.qsim.filter(isPlainObject) : null,
    warnings: envelopeWarnings,
  }
  let meta
  try {
    meta = await artifacts.commit({
      stagingDir: staging.dir,
      class: SIMULATION_CLASS,
      kind: SIMULATE_KIND,
      dataset: dataset.id,
      basins: [basinId],
      params: storeParams,
      inputs: [],
      payloads: files.map((file) => payloadOf(file)),
      extra: { result },
      force: input?.force === true,
    })
  } catch (error) {
    await cleanup(staging)
    throw new HydroToolError(ERROR_CODES.INTERNAL, `模拟产物写入失败：${describeError(error)}`)
  }
  return shapeSimulation(result, meta, false)
}

function readMetrics(value) {
  if (value === undefined || value === null) return DEFAULT_METRICS
  if (!Array.isArray(value) || value.length === 0) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'metrics 必须是非空数组。', { details: { allowed: SUPPORTED_METRICS } })
  }
  const items = value.map((item) => String(item))
  for (const item of items) {
    if (!SUPPORTED_METRICS.includes(item)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `未知指标 "${item}"。`, { details: { allowed: SUPPORTED_METRICS } })
    }
  }
  return items
}

/**
 * 读率定产物里的 `calibration.json`，把评估需要的上下文捞回来。
 *
 * 只做"缺什么补什么"：用户显式给了的值优先。读不到就返回 null，
 * 后续由 `handleSimulate` 用标准错误提示缺哪个参数。
 * @param {string} path
 * @param {RunDeps} deps
 */
function calibrationPath(path, deps) {
  const absolute = isAbsolute(path) ? path : resolvePath(deps?.workingRoot ?? process.cwd(), path)
  const roots = readableRoots(deps.config)
  if (roots.length > 0 && !roots.some((root) => isWithin(root, absolute))) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `fromCalibration 不在插件产物库里：${absolute}`,
      { details: { readableRoots: roots, hint: '用 hydro_calibrate 返回的 artifacts[].path。' } },
    )
  }
  return absolute
}

async function readCalibrationContract(path, deps) {
  try {
    const absolute = calibrationPath(path, deps)
    const text = await deps.io.fs.readFile(absolute)
    const parsed = JSON.parse(String(text))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function shapeSimulation(result, meta, reused) {
  return {
    action: result.op === 'evaluate' ? 'evaluate' : 'simulate',
    state: 'done',
    model: result.model,
    ...(result.modelRef ? { modelRef: result.modelRef } : {}),
    basinId: result.basinId,
    period: result.period ?? { start: '', end: '' },
    unit: result.unit ?? 'mm/d',
    rows: Number.isInteger(result.rows) ? result.rows : 0,
    warmupSteps: result.warmupSteps ?? null,
    parameters: result.parameters ?? {},
    metrics: result.metrics ?? metricsOrNull(null),
    qsim: Array.isArray(result.qsim) ? result.qsim : null,
    artifactId: typeof meta?.artifactId === 'string' ? meta.artifactId : null,
    artifacts: artifactsFromMeta(meta),
    reused: reused === true,
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
    hints: [],
  }
}

/**
 * `hydro_evaluate`：用率定结果在验证期跑一遍并算指标。
 * @param {any} input
 * @param {RunDeps} deps
 * @returns {Promise<any>}
 */
export async function handleEvaluate(input, deps) {
  if (input?.fromCalibration === undefined || String(input.fromCalibration).trim() === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '缺少参数 fromCalibration（率定产物里的 calibration.json）。', {
      details: { hint: 'hydro_calibrate 返回的 artifacts[].path 里就有它。' },
    })
  }
  // 率定产物里已经记了 model / dataset / basinId / testPeriod，用户只用指一份文件就够了。
  const recovered = await readCalibrationContract(input.fromCalibration, deps)
  if (recovered === null && ((input.model === undefined && input.modelRef === undefined) ||
    input.dataset === undefined || input.basinId === undefined)) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `读不到率定产物 ${input.fromCalibration}，所以不知道用哪个模型/数据集/流域。`,
      {
        details: {
          hint: '路径要指向 hydro_calibrate 产出的 calibration.json；也可以显式给 model、dataset、basinId 三个参数。',
        },
      },
    )
  }
  const merged = {
    ...input,
    model: input.model ?? recovered?.model,
    dataset: input.dataset ?? recovered?.dataset,
    basinId: input.basinId ?? recovered?.basinId,
    period: input.period ?? recovered?.testPeriod,
  }
  const result = await handleSimulate(merged, deps, { evaluate: true, calibration: recovered })
  // 复用 simulate 的执行路径，但对模型要如实报出叫的是 evaluate（否则用户以为
  // 自己选错了工具）。
  return { ...result, action: 'evaluate' }
}

/** 三个工具共用的描述尾巴（与 `DECISION_GUIDE` 一起进 description）。 */
export const RUN_DESCRIPTION_TAIL = [
  '- calibrate：在训练期率定，产物是参数 + 指标（永久保留）。',
  '- simulate：用参数（或率定结果）跑流量序列。',
  '- evaluate：用率定参数在验证期跑一遍并算指标。',
  '- 单位：模型内部一律「毫米/时间步」；观测是 m³/s 时按流域面积折算，缺面积会明确报 UNIT_MISMATCH。',
].join('\n')
/** `hydro_calibrate` 的描述。 */
export const CALIBRATE_DESCRIPTION = [
  '在训练期率定水文模型参数，返回最佳参数与训练期指标。',
  '用户说"率定一下这个流域""调参""哪个参数组合最好"时用它。',
  '典型流程：hydro_model list/describe 选模型 → 本工具率定 → hydro_evaluate 在验证期评估。',
  '- 数据从已登记的数据集读（dataset + basinId），不需要先导出文件。',
  '- 训练期与测试期都要给：日和小时模型训练期 ≥365 天，测试期 ≥30 天。月、年模型按整月或整年，训练至少 12 个月或 2 年。非日模型只用 SCE-UA。',
  '- 模型族都没有积雪模块：雪主导流域（frac_snow 高）的 NSE 会天然很低。先用 hydro_catalog {action:"attributes", variables:["frac_snow"]} 看一眼，别把模型能力边界当成率定失败。',
  '- 喀斯特、大裂隙或强地下蓄水的流域（退水极慢、基流占比高）同样拟合不上：这类流域需要能表达地下水库的模型。判断办法是先拿一份已知不错的模拟序列用 hydro_diagnose 算一遍作对照，再决定是换流域还是换模型。',
  '- algorithm 默认 SCE_UA（稳健）；GA 需要额外依赖；scipy 更快但容易陷局部极值。',
  '- preset 默认 fast（时间优先）：先量一次单次模拟耗时，把 30 分钟换算成评估次数，机器快就多跑几次；precise 质量优先（上限 10 万次评估，跑到收敛判据自己停，慢模型可能几小时）；custom 用 algorithmParams 里你给的参数。用户只说要"率定一下"就用默认 fast，不要追问档位。',
  '- 返回体里的 evaluationBudget 会写明：轮数 loops、每轮评估 perLoop、计划评估次数 plannedEvaluations、'
    + '真实评估次数 evaluations、是否收敛 converged。评估次数与机器无关（说明这个流域有多难）；'
    + 'predictedSeconds 只是「模型求值」部分的预计耗时，不含读数据与进程启动，别拿它当总墙钟。',
  '- 产物永久保留（同参数命中会直接复用，force:true 可强制重算）。',
  '- 多个流域：用 basins:["a","b"] 一次运行。默认按 CPU 负载与空闲内存动态调整后续启动的流域，已开始的流域继续运行。parallel:1 或 parallel:"off" 始终串行，其他整数指定固定进程数。某个流域失败不影响其它。',
  '- 真正的多进程并行发生在一次调用内部；默认不允许 agent 在一轮里并发调用本工具，要那样做必须显式传 allowConcurrentCalls:true（会自己抢 CPU，只在你确认机器够用时要）。',
  RUN_DESCRIPTION_TAIL,
].join('\n')

/** `hydro_simulate` 的描述。 */
export const SIMULATE_DESCRIPTION = [
  '用给定参数（或率定结果）在指定时段跑一遍水文模型，得到模拟流量序列。',
  '用户说"用这组参数跑一下""看看模拟过程线""换成验证期模拟"时用它。',
  '- parameters 与 fromCalibration 二选一：前者临时试算，后者接率定产物。',
  '- unit 默认对应模型步长的径流深；要 m³/s 时给 basinArea。',
  '- 结果序列超过 200 点只落产物、不回显逐点值（避免把响应撑爆）。',
  RUN_DESCRIPTION_TAIL,
].join('\n')

/** `hydro_evaluate` 的描述。 */
export const EVALUATE_DESCRIPTION = [
  '用率定得到的参数在验证期跑一遍，并算出 NSE/KGE/RMSE 等指标。',
  '用户说"验证一下""在测试期表现如何""算一下 NSE"时用它。',
  '- fromCalibration 指向 hydro_calibrate 产物里的 calibration.json（artifacts[].path）。',
  '- period 省略时用率定时登记的测试期。',
  '- 指标口径与 hydro_diagnose 完全一致（同一个上游函数）。',
  RUN_DESCRIPTION_TAIL,
].join('\n')
