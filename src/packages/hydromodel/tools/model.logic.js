// @ts-check
/**
 * tools/model.logic.js — `hydro_model` 的**纯逻辑**（specs/15 §2.1）。
 *
 * 分层同 hydroutils 的六个工具：本文件零第三方依赖、不碰 IO，
 * `model.js` 只放 `defineTool` 与参数 DSL，`python/model_info.py` 读上游真实清单。
 *
 * 职责：
 *   1. `list`：把 14 个模型 / 3 种算法 / 6 个目标函数告诉用户（**不起子进程**，
 *      静态常量见 `../models.js`；漂移由 `test/python/test_model_info.py` 交叉校验）；
 *   2. `describe`：可率定模型问上游要参数名与范围（唯一的真相来源）；
 *   3. `check`：探依赖，**永不因环境未就绪而失败**——它就是用来回答「还差什么」的。
 *
 * @module dsh-hydrosystem/packages/hydromodel/tools/model.logic
 */

import { ERROR_CODES, HydroToolError, isHydroToolError } from '../../../bridge/errors.js'
import {
  ALGORITHMS,
  CALIBRATABLE_MODEL_IDS,
  LOSSES,
  MODELS,
  defaultAlgorithmParams,
  nParamsOf,
} from '../models.js'
import { externalModelDetails } from '../external-models.js'

/** 环境不可用时的自救入口。 */
const ENSURE_HINT = "调用 hydro_workspace({action:'ensure'}) 准备 Python 环境。"

/** 合法 action。 @type {readonly ('list'|'describe'|'check')[]} */
export const MODEL_ACTIONS = Object.freeze(/** @type {const} */ (['list', 'describe', 'check']))

/**
 * 并发标记：三个 action 都只读（`check` 只起一个探针进程，不写盘）。
 * @type {Readonly<Record<string, boolean>>}
 */
export const MODEL_CONCURRENCY = Object.freeze({ list: true, describe: true, check: true })

export const MODEL_DESCRIPTION_TAIL = [
  '三个动作：',
  '- list：有哪些模型、哪些率定算法、哪些目标函数（不需要装环境，立刻返回）。',
  '- describe：某个模型的参数名与取值范围（率定前必须看一眼）。',
  '- check：率定依赖是否齐全（numba / spotpy / scipy；deap 只影响 GA 算法）。',
  '典型流程：list → describe → hydro_calibrate → hydro_simulate → hydro_evaluate。',
].join('\n')

/**
 * 查询模型目录。
 * @param {Record<string, unknown>} args
 * @param {{
 *   env?: {status?: () => Promise<unknown>},
 *   paths?: {python?: string, script?: string},
 *   invokePython?: (call: {python?: string, script: string, params: Record<string, unknown>, options?: Record<string, unknown>}) => Promise<{data?: unknown, warnings?: unknown}>,
 *   externalModels?: ReturnType<typeof import('../external-models.js').createExternalModels>,
 * }} deps
 * @returns {Promise<Record<string, unknown>>}
 */
export async function handleModelAction(args, deps) {
  const action = readAction(args)
  if (action === 'list') {
    const result = listAction()
    const external = deps.externalModels ? await deps.externalModels.list() : []
    if (external.length === 0) return result
    return { ...result, models: result.models.concat(external.map((entry) => ({
      id: entry.id, timeUnits: entry.timeUnits, nParams: entry.nParams, calibratable: entry.calibratable,
      excludedReason: null, summary: entry.summary, modelRef: entry.modelRef, version: entry.version,
    }))), hints: [...result.hints, '已接入模型用 modelRef 查询、模拟和率定（SCE-UA）。'] }
  }
  if (action === 'check') return checkAction(deps)
  return describeAction(args, deps)
}

/**
 * @param {Record<string, unknown>} args
 * @returns {'list'|'describe'|'check'}
 */
function readAction(args) {
  const raw = args.action
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'action 必填，取 list / describe / check 之一。', {
      details: { hint: MODEL_ACTIONS.join(' / ') },
    })
  }
  const action = raw.trim()
  if (!MODEL_ACTIONS.includes(/** @type {any} */ (action))) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `未知 action「${action}」。`, {
      details: { actions: [...MODEL_ACTIONS], hint: `可用动作：${MODEL_ACTIONS.join(' / ')}。` },
    })
  }
  return /** @type {'list'|'describe'|'check'} */ (action)
}

function listAction() {
  const models = MODELS.map((entry) => ({
    id: entry.id,
    nParams: entry.nParams,
    timeUnits: [...entry.timeUnits],
    calibratable: entry.calibratable,
    excludedReason: entry.excludedReason,
    summary: entry.summary,
  }))
  // 默认算法参数随模型不同（SCE-UA 的 rep 由参数个数推导），list 里给出「以哪个模型为例」
  // 的默认值容易误导，所以只报算法默认值本身，rep 留给 describe / calibrate 现算。
  const algorithms = ALGORITHMS.map((entry) => ({
    id: entry.id,
    name: entry.name,
    params: { ...entry.params },
    summary: entry.summary,
  }))
  const losses = LOSSES.map((entry) => ({ ...entry }))
  const hints = [
    `${CALIBRATABLE_MODEL_IDS.length} 个内置模型可直接率定；另有 ${MODELS.length - CALIBRATABLE_MODEL_IDS.length} 个内置模型列出不可率定的原因（excludedReason）。`,
    '不知道选哪个：日值中文流域常用 xaj；想快速试算先用 gr4j（单次模拟约 2ms）。',
    "下一步：hydro_model {action:'describe', model:'<id>'} 看参数范围。",
  ]
  return { action: 'list', models, algorithms, losses, hints }
}

/**
 * @param {Record<string, unknown>} args
 * @param {Parameters<typeof handleModelAction>[1]} deps
 */
async function describeAction(args, deps) {
  if (args.modelRef !== undefined) {
    if (!deps.externalModels) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '模型接入服务不可用。')
    const entry = externalModelDetails(await deps.externalModels.get(args.modelRef))
    if (args.model !== undefined && args.model !== entry.id) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '模型名称与选择的快照不一致。')
    }
    return {
      action: 'describe', model: entry.id, modelRef: entry.modelRef, version: entry.version,
      nParams: entry.nParams, calibratable: true, excludedReason: null, parameters: entry.parameters,
      timeUnits: entry.timeUnits, warnings: [], hints: ['此版本支持 ' + entry.frequency + '、单流域和 SCE-UA。'],
    }
  }
  const raw = args.model
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'describe 需要 model 参数（例如 "xaj"）。', {
      details: { models: CALIBRATABLE_MODEL_IDS.slice() },
    })
  }
  const model = raw.trim()
  const entry = MODELS.find((item) => item.id === model)
  if (!entry) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `上游没有名为「${model}」的模型。`, {
      details: { available: MODELS.map((item) => item.id) },
    })
  }
  if (!entry.calibratable) {
    // 不可率定的模型**不查上游**：参数表本来就不存在，起一个 1.5 秒的进程只为
    // 拿到一个我们已经知道是空的列表没有意义（也避免把候选能力说成可用）。
    return {
      action: 'describe',
      model,
      nParams: entry.nParams,
      calibratable: false,
      excludedReason: entry.excludedReason,
      parameters: [],
      warnings: [`${model} 不参与率定：${entry.summary}。`],
      hints: [
        entry.excludedReason === 'output-unit-m3s'
          ? '该模型直接输出 m³/s，与插件的深度/时间步口径不同，换算需要额外参数，故 v1 不暴露。'
          : '上游没有它的参数范围表，强行率定会在取参数时崩。',
        `可率定的模型：${CALIBRATABLE_MODEL_IDS.join('、')}。`,
      ],
    }
  }

  // 先确认环境就绪（env.status 会把 venv 解释器写进 runtime.python），再读 paths.python；
  // 顺序反了会在进程内首次 describe 时读到空解释器、误报「未接线」。
  await assertEnvironmentReady(deps)
  const { python, script } = assertWiring(deps)
  /** @type {{data?: any, warnings?: unknown}} */
  let result
  try {
    result = await deps.invokePython({ python, script, params: { op: 'describe', model }, options: { timeoutMs: 120_000 } })
  } catch (error) {
    throw translatePythonError(error, `读取 ${model} 的参数范围失败`)
  }
  const data = isPlainObject(result?.data) ? result.data : {}
  const parameters = Array.isArray(data.parameters)
    ? data.parameters.map((item) => ({
      name: String(item.name),
      min: Number(item.min),
      max: Number(item.max),
    }))
    : []
  if (parameters.length === 0) {
    throw new HydroToolError(
      ERROR_CODES.UPSTREAM_ERROR,
      `上游没有返回 ${model} 的参数范围（该模型可能不支持率定）。`,
      { details: { model } },
    )
  }
  const warnings = toWarnings(result?.warnings)
  const defaults = defaultAlgorithmParams('SCE_UA', parameters.length)
  return {
    action: 'describe',
    model,
    nParams: parameters.length,
    timeUnits: [...entry.timeUnits],
    calibratable: entry.calibratable,
    excludedReason: entry.excludedReason,
    parameters,
    warnings,
    hints: !entry.calibratable ? [entry.summary, '当前不能用日值直接模拟或率定。'] : [
      `参数顺序即上游率定向量的顺序（${parameters.map((item) => item.name).join(' → ')}），插件不做排序。`,
      `默认 SCE-UA 预算：ngs=${defaults.ngs}、rep=${defaults.rep}（必须满足 (2×${parameters.length}+1)×ngs ≤ rep）。`,
    ],
  }
}

/**
 * @param {Parameters<typeof handleModelAction>[1]} deps
 */
async function checkAction(deps) {
  if (typeof deps.env?.status !== 'function') {
    return {
      action: 'check',
      ready: false,
      imports: [],
      missing: [],
      hints: ['环境层未接线，无法探测率定依赖。', ENSURE_HINT],
    }
  }
  /** @type {any} */
  let status
  try {
    status = await deps.env.status()
  } catch (error) {
    return {
      action: 'check',
      ready: false,
      imports: [],
      missing: [],
      hints: [`读取环境状态失败：${summarizeError(error)}。`, ENSURE_HINT],
    }
  }
  if (!isPlainObject(status) || status.ready !== true) {
    return {
      action: 'check',
      ready: false,
      imports: [],
      missing: [],
      hints: ['Python 环境尚未就绪，率定依赖无从探测。', ENSURE_HINT],
    }
  }
  const { python, script } = assertWiring(deps)
  /** @type {{data?: any, warnings?: unknown}} */
  let result
  try {
    result = await deps.invokePython({ python, script, params: { op: 'check' }, options: { timeoutMs: 120_000 } })
  } catch (error) {
    throw translatePythonError(error, '探测率定依赖失败')
  }
  const data = isPlainObject(result?.data) ? result.data : {}
  const imports = Array.isArray(data.imports)
    ? data.imports.map((item) => ({
      name: String(item.name),
      ok: item.ok === true,
      optional: item.optional === true,
      problem: item.problem === null || item.problem === undefined ? null : String(item.problem),
    }))
    : []
  const missing = Array.isArray(data.missing) ? data.missing.map(String) : []
  const ready = data.ready === true
  const hints = []
  if (!ready) {
    hints.push(`缺少必需依赖：${missing.join('、')}。这是可选能力，缺失不影响数据域与绘图/质检工具。`)
    hints.push('装法：uv pip install --python <venv>/bin/python --no-deps hydromodel==0.4.0 numba llvmlite spotpy。')
  } else {
    hints.push('率定依赖齐全。GA 算法还需要 deap（可选，未装时 GA 会被拒绝并提示）。')
  }
  return { action: 'check', ready, imports, missing, hints }
}

/** @param {Record<string, unknown>} args */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function assertEnvironmentReady(deps) {
  if (typeof deps.env?.status !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      '无法确认 Python 环境状态：环境层未接线（缺少 deps.env.status）。',
      { details: { hint: ENSURE_HINT } },
    )
  }
  /** @type {any} */
  let status
  try {
    status = await deps.env.status()
  } catch (error) {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      `无法确认 Python 环境是否就绪：${summarizeError(error)}。`,
      { cause: error, details: { hint: ENSURE_HINT } },
    )
  }
  if (isPlainObject(status) && status.ready === true) return
  const hints = Array.isArray(status?.hints) ? status.hints.map(String) : []
  hints.push(ENSURE_HINT)
  throw new HydroToolError(
    ERROR_CODES.ENV_NOT_READY,
    'Python 环境尚未就绪，读取模型参数需要 hydromodel 所在的 venv。',
    { details: { hints, hint: hints[hints.length - 1] } },
  )
}

function assertWiring(deps) {
  if (typeof deps.invokePython !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '模型工具未接线（缺少 deps.invokePython）。', {
      details: { hint: '这是接线问题；请检查插件装配顺序（bridge/invoke）。' },
    })
  }
  const python = typeof deps.paths?.python === 'string' ? deps.paths.python : ''
  const script = typeof deps.paths?.script === 'string' ? deps.paths.script : ''
  if (python === '' || script === '') {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '模型工具未接线（缺少解释器或脚本路径：deps.paths.python / deps.paths.script）。',
      { details: { hint: '环境就绪后由 index.js 解析 venv 解释器路径。' } },
    )
  }
  return { python, script }
}

/**
 * 把子进程错误翻成工具错误：已经是 HydroToolError 就原样抛，其余包装成 INTERNAL / UPSTREAM_ERROR。
 * @param {unknown} error
 * @param {string} what
 */
function translatePythonError(error, what) {
  if (isHydroToolError(error)) return error
  const message = summarizeError(error)
  if (/ENV_NOT_READY|还没装好/.test(message)) {
    return new HydroToolError(ERROR_CODES.ENV_NOT_READY, `${what}：${message}`, {
      cause: error,
      details: {
        hint: '率定依赖是可选装：uv pip install --python <venv>/bin/python --no-deps '
          + 'hydromodel==0.4.0 numba llvmlite spotpy。',
      },
    })
  }
  if (/INVALID_INPUT|必须是|未知/.test(message)) {
    return new HydroToolError(ERROR_CODES.INVALID_INPUT, `${what}：${message}`, { cause: error })
  }
  return new HydroToolError(ERROR_CODES.UPSTREAM_ERROR, `${what}：${message}`, {
    cause: error,
    retryable: true,
  })
}

/** @param {unknown} value */
function toWarnings(value) {
  return Array.isArray(value) ? value.map(String) : []
}

/** @param {unknown} error */
function summarizeError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}
