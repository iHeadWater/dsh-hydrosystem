// @ts-check
/**
 * tools/dataset.logic.js — `hydro_dataset` 的**纯逻辑**（specs/11）。
 *
 * 分层同 `hydroutils` 的四个工具（specs/README「纯核心 + 注入 I/O」）：本文件只依赖
 * 仓库内零依赖模块，`test/unit/dataset.logic.test.mjs` 用内存假 io 跑完全部 TC。
 *
 * 职责：参数校验 → 路径解析 → 登记表读写（`data/registry.js`）→ 结果整形。
 * **不做**：下载、读 NetCDF/CSV 数据、起子进程（`download` 走 `deps.invoke`）。
 *
 * 关键约束（都是上游 0.3.0 源码核对后定下的，别凭直觉改）：
 *   1. `timeUnit` 输入是**单值**，落盘与调用时转 `[unit]` —— 上游 `time_unit` 要 list，
 *      传 str 会逐字符迭代直接 `ValueError`。
 *   2. `kind` 是**派生字段**（`data/readers.js` 的 `kindForReader`），不接受用户输入。
 *   3. 公开数据集用 `hydrodataset` 的 27 条别名判断；不能用 `hydrodatasource` 的合并表
 *      （38 条，会把 grdc/selfmade/station 误判成公开数据集）。
 *   4. `register_local` 只做**轻量就绪**检查（目录 + attributes 表头），不扫 basin 数、
 *      不读时间范围——CAMELS 671 个流域逐个文件扫描会让登记卡几十秒。
 *
 * @module dsh-hydrosystem/packages/hydrodataset/tools/dataset.logic
 */

import { basename, isAbsolute, join, relative, sep } from 'node:path'

import { ERROR_CODES, HydroToolError, isHydroToolError } from '../../../bridge/errors.js'
import { datasetSurveyTool, SURVEY_ACTIONS } from '../../../data/dataset-survey.js'
import {
  DATASET_KINDS,
  actionsForReader,
  READERS_REQUIRING_TIME_UNIT,
  SELFMADE_READERS,
  STREAMFLOW_UNIT_BY_TIME_UNIT,
  TIME_UNITS,
  isKnownReader,
  isPublicReader,
  kindForReader,
} from '../../../data/readers.js'
import { probeDatasetRoot } from '../../../data/layout-probe.js'
import { inspectCamelsCh } from '../../../data/camels-ch.js'
import { deriveCoverage, deriveVariables } from '../../../data/coverage.js'
import { datasetTimeMetadata, suffixesFor } from '../../../data/layouts.js'
import { lockDataset, managedDatasetSource, removeManagedDataset } from '../../../data/dataset-removal.js'
import {
  PUBLIC_SIZE_APPROX,
  PUBLIC_SIZE_BYTES,
  downloadability,
  sourceOf,
} from '../../../data/public-sources.js'
import {
  DATASET_ID_PATTERN,
  invalidDatasetIdReason,
  listDatasetRecords,
  readDatasetRecord,
  removeDatasetRecord,
  writeDatasetRecord,
} from '../../../data/registry.js'

/**
 * 使用「attributes.csv + timeseries/<unit>/<basin>.csv」这套布局的 reader。
 *
 * 注意别和 `readers.js` 的 `SELFMADE_READERS` 混为一谈：那份是 hydrodatasource
 * 的 **11 个 reader 别名**（含 station / grdc / crd …），而这套目录布局只属于
 * `selfmade` / `longterm`。早先拿前者判断，会让 station 数据集被错误地要求
 * attributes.csv（真机审阅抓到的 P1）。
 */
const SELF_MADE_LAYOUT_READERS = Object.freeze(['selfmade', 'longterm'])

/**
 * @returns {readonly string[]}
 */
function selfMadeLayoutReaders() {
  return SELF_MADE_LAYOUT_READERS
}

/** 合法 action（顺序即文档顺序：登记 → 下载 → 建模板 → 查 → 体检 → 移除）。 */
export const DATASET_ACTIONS = Object.freeze(
  /** @type {const} */ (['register_local', 'download', 'create_template', 'list', 'status', 'remove', ...SURVEY_ACTIONS]),
)

/**
 * 并发标记（specs/11 R12）：只有纯读的 list / status 可并发。
 * 其余四个都会写盘（登记表 / 目录 / 下载产物），必须串行。
 */
export const DATASET_CONCURRENCY = Object.freeze({
  register_local: false,
  download: false,
  create_template: false,
  list: true,
  status: true,
  remove: false,
  size: true,
  basin_map: false,
  check_integrity: false,
  check_usability: false,
})

/**
 * 构造这些 reader 会触网（`Caravan.__init__` 发现数据不在盘上就自己开始下载），
 * 所以枚举流域数那种「顺手扫一眼」必须跳过——登记不该变成偷偷下 11.7 GiB。
 */
const NETWORK_TOUCHING_READERS = Object.freeze(['caravan', 'camels_ch'])

/**
 * 「大文件」红线：超过这个体积必须在回复里**显式告诉用户**体积与预计耗时。
 *
 * 1 GiB 是用户明确要求的线（「超过 1G 都要提醒用户」）。
 */
export const LARGE_DOWNLOAD_BYTES = 1024 ** 3

/**
 * 把字节数渲染成人能读的体积（零依赖，1 位小数）。
 *
 * @param {number} bytes
 * @returns {string} 例如 `11.7 GB` / `820 MB`。
 */
export function formatBytes(bytes) {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`
  if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`
  if (value >= 1024) return `${Math.round(value / 1024)} KB`
  return `${value} B`
}

/** `attributes.csv` 的表头必须含这两列（`SelfMadeHydroDataset` 硬性要求）。 */
const ATTRIBUTES_HEADER = Object.freeze(['basin_id', 'area'])

/**
 * 上游缓存文件名正则能接受的流域 id 字符集。
 *
 * 上游 `SelfMadeHydroDataset._get_batch_files()` 用
 *   `^{prefix}timeseries_{unit}_batch_[A-Za-z0-9_]+_[A-Za-z0-9_]+\.nc$`
 * 匹配缓存文件。流域 id 里出现 `-` / `.` / 空格等字符时，缓存写出来的文件名
 * 匹配不上，`read_ts_xrdataset` 会**静默返回空 Dataset**（不抛错）——
 * 真机踩过：basin-a / basin-b 全部读成 0 个变量。
 */
const UPSTREAM_SAFE_BASIN_ID = /^[A-Za-z0-9_]+$/

/**
 * 时间步长 → 径流深单位（与上游 `SelfMadeHydroDataset.streamflow_unit` 一致）。
 *
 * @param {string} unit - `TIME_UNITS` 之一。
 * @returns {string}
 */
function streamflowUnitFor(unit) {
  return STREAMFLOW_UNIT_BY_TIME_UNIT[unit] ?? STREAMFLOW_UNIT_BY_TIME_UNIT['1D']
}

/**
 * 把 `variables` 参数变成 units info 的键值表。
 *
 * 默认只有 `flow`；用户可以传别的变量名（如 `["flow","rain"]`），也可以传
 * `{rain: "mm/d"}` 显式给单位。**早先完全忽略这个参数**——传了静默无效，
 * 用户以为生成了 rain 列而实际没有（审阅抓到的 P1）。
 *
 * @param {unknown} raw - `params.variables`。
 * @param {string} unit - 时间步长。
 * @returns {Record<string, string>} 变量名 → 单位。
 */
function readTemplateVariables(raw, unit) {
  /** @type {Record<string, string>} */
  const out = {}
  if (raw === undefined || raw === null) return { flow: streamflowUnitFor(unit) }
  if (Array.isArray(raw)) {
    /** @type {string[]} */
    const names = []
    for (const item of raw) {
      if (typeof item !== 'string' || item.trim() === '') {
        throw new HydroToolError(
          ERROR_CODES.INVALID_INPUT,
          'variables 数组里每项都必须是非空字符串。',
          { details: { hint: '例如 ["flow"]，或给每个变量指定单位：{"flow":"mm/d","rain":"mm/d"}。' } },
        )
      }
      names.push(item.trim())
    }
    if (names.length === 0) return { flow: streamflowUnitFor(unit) }
    for (const name of names) out[name] = streamflowUnitFor(unit)
    return out
  }
  if (isPlainObject(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      if (typeof value !== 'string' || value.trim() === '') {
        throw new HydroToolError(
          ERROR_CODES.INVALID_INPUT,
          `variables.${name} 的单位必须是非空字符串。`,
          { details: { hint: '单位写法如 mm/d / mm/h / m^3/s，与上游 units info 一致。' } },
        )
      }
      out[name] = value.trim()
    }
    if (Object.keys(out).length === 0) return { flow: streamflowUnitFor(unit) }
    return out
  }
  throw new HydroToolError(
    ERROR_CODES.INVALID_INPUT,
    'variables 必须是字符串数组或"变量名 → 单位"的对象。',
    { details: { hint: '例如 ["flow"]，或 {"flow":"mm/d","rain":"mm/d"}。' } },
  )
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

/**
 * 执行 `hydro_dataset` 的一个 action。
 *
 * @param {unknown} args - 工具参数（原样传入，函数内部做全部校验）。
 * @param {DatasetDeps} deps - 配置、io、可选的 Python 调用器。
 * @returns {Promise<Record<string, unknown>>} 按 action 分支整形的结果。
 * @throws {HydroToolError} 参数/路径/登记表问题（错误码见 specs/11 §4）。
 */
export async function handleDatasetAction(args, deps) {
  const params = isPlainObject(args) ? args : {}
  const action = assertAction(params.action)

  if (action === 'list') return listAction(params, deps)
  if (action === 'status') return statusAction(params, deps)
  if (action === 'create_template') return createTemplateAction(params, deps)
  if (action === 'download' && params.confirm !== true) return downloadAction(params, deps)
  if (SURVEY_ACTIONS.includes(action) && action !== 'check_usability') return datasetSurveyTool(action, params, deps)
  const target = action === 'download' || action === 'check_usability' ? params.dataset ?? params.id : params.id
  const id = assertDatasetId(action === 'download' && typeof target === 'string' ? target.trim() : target)
  const unlock = lockDataset(deps.config, id)
  try {
    if (action === 'download') return await downloadAction(params, deps)
    if (action === 'remove') return await removeAction(params, deps)
    if (action === 'check_usability') return await datasetSurveyTool(action, params, deps)
    return await registerLocalAction(params, deps)
  } finally {
    unlock()
  }
}

/**
 * 工具参数/依赖契约。
 *
 * @typedef {object} DatasetDeps
 * @property {any} config - 归一后的配置（需要 datasetsDir / registryDir）。
 * @property {any} io - io 契约（`io.fs.*`）。
 * @property {(script: string, payload: unknown, options?: Record<string, unknown>) => Promise<{data: any}>} [invoke]
 *   调用 Python 脚本（仅 `download` 用）；缺省时 `download` 报 ENV_NOT_READY。
 * @property {any} [artifacts]
 * @property {{signal?: AbortSignal, onStderr?: (chunk: string) => void}} [downloadOptions]
 */

/* ------------------------------------------------------------------ *
 * register_local
 * ------------------------------------------------------------------ */

/**
 * 登记已有本地目录（不复制数据）。
 *
 * @param {Record<string, any>} params
 * @param {DatasetDeps} deps
 * @returns {Promise<Record<string, unknown>>}
 */
async function registerLocalAction(params, deps, downloadRoot = null) {
  const id = assertDatasetId(params.id)
  const publicAlias = isPublicReader(id)

  /** @type {string} */
  let reader
  if (publicAlias) {
    if (typeof params.reader === 'string' && params.reader !== '' && params.reader !== id) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `数据集 id "${id}" 是公开数据集，reader 必须留空（会自动取 "${id}"），不能指定 "${params.reader}"。`,
      )
    }
    reader = id
  } else {
    if (typeof params.reader !== 'string' || params.reader.trim() === '') {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        '自制/外部数据集必须指定 reader（如 selfmade / longterm / station / floodevent）。',
        { details: { hint: `可用 reader：${[...SELFMADE_READERS].join(', ')}` } },
      )
    }
    reader = params.reader.trim()
    if (isKnownReader(reader) !== true) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `未知的 reader "${reader}"。`,
        { details: { hint: `可用 reader：${[...SELFMADE_READERS].join(', ')}` } },
      )
    }
  }

  /** 用户给的路径（记进登记表，便于解释"为什么不一致"）。 */
  const givenPath = resolveRegisterPath(params, deps, { id, publicAlias })
  await assertDirectory(deps.io, givenPath)

  // 用户给的路径未必是 reader 要的数据根（specs/11 R21）：
  // 官方发布包通常要点进上一级才是 uri，靠 agent 猜是浪费——这里确定性探测一次。
  let probe = await probeDatasetRoot({
    io: deps.io,
    startPath: givenPath,
    reader,
    publicAlias: publicAlias === true,
  })
  if (downloadRoot && !withinDatasetDir(downloadRoot, probe.uri)) {
    probe = { uri: givenPath, how: 'as-given', verified: false, matched: null, hints: [] }
  }
  const path = probe.uri
  const resolvedFrom = path === givenPath ? null : givenPath
  const layoutVerified = probe.verified === true

  /** @type {string[]|null} */
  let timeUnits = null
  if (publicAlias !== true) {
    const requested = requestedTimeUnits(params)
    if (requested.length > 0) {
      timeUnits = requested.map((unit) => assertTimeUnit(unit, reader))
    } else {
      // 没指定就看目录：`timeseries/` 下有什么步长就登记什么，一个都没有才报错。
      // 此前是无条件要求用户声明，但步长本来就是数据集自带的属性（可能同时有 3h 和 1D）。
      const detected = await detectTimeUnits(deps.io, path)
      if (detected.length > 0) timeUnits = detected
      else if (READERS_REQUIRING_TIME_UNIT.includes(reader) === true) assertTimeUnit(undefined, reader)
    }
  }

  const warnings = []
  /** @type {string[]} */
  const hints = []
  hints.push(...probe.hints)
  if (publicAlias === true && layoutVerified === false && reader !== 'camels_ch') {
    hints.push(
      `没有核对 ${reader} 的目录骨架：登记成功不代表能立刻读取。若随后读取报错，`
        + '多半是 path 指错了层级（数据集目录 vs 它的上一级）。',
    )
  }
  const previous = await readDatasetRecord(deps.io, deps.config.registryDir, id)
  if (previous.ok === true) warnings.push('已更新已有登记（覆盖原登记表，数据目录未改动）。')
  else if (previous.reason === 'corrupt') {
    warnings.push(`原有登记表已损坏（${previous.error}），本次写入会覆盖它。`)
  }

  const ready = await checkReadiness(deps.io, { path, reader, publicAlias, timeUnits })
  if (reader === 'camels_ch' && !ready.ready) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'CAMELS-CH 的属性文件或流域观测时序还未解压齐全，暂不能登记。', {
      details: { reason: 'incomplete-release', missing: ready.missing, hint: ready.hints[0] },
    })
  }
  hints.push(...ready.hints)

  // 登记时主动推导**逐流域时间覆盖**与**可读变量**（specs/11 R27）：
  //   1. `timeRange` 是包络 [min start, max end]（展示 + DataSpec 第三形态默认窗）；
  //      `basinCoverage` 是每流域自己的 {start,end,source}（率定按流域取窗）；
  //   2. 来源优先级：官方逐流域 metadata（CH sign_*）> 全量文件扫描（US/selfmade）；
  //      永不写死年代，坏流域 coverage=null 不进包络。
  /** @type {[string, string]|null} */
  let scannedTimeRange = null
  /** @type {Record<string, string>|null} */
  let scannedVariables = null
  /** @type {Record<string, any>|null} */
  let scannedBasinCoverage = null
  /** @type {number|null} */
  let scannedBasinCount = ready.basinCount ?? null
  if (ready.ready === true) {
    const coverage = await deriveCoverage(deps.io, { reader, path, timeUnits })
    scannedTimeRange = coverage.timeRange
    scannedBasinCoverage = Object.keys(coverage.basinCoverage).length > 0 ? coverage.basinCoverage : null
    hints.push(...coverage.hints)
    if (publicAlias) {
      // 公开数据集的时间步长是结构性事实（US/CH 都是日尺度），由来源描述符声明。
      timeUnits = coverage.timeUnits ?? timeUnits
      scannedVariables = await deriveVariables(deps.io, { reader, path, timeUnits })
    } else {
      const attributes = join(path, 'attributes', 'attributes.csv')
      try {
        const text = await deps.io.fs.readFile(attributes, 'utf8')
        const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
        scannedBasinCount = Math.max(0, lines.length - 1)
      } catch {
        // 非 selfmade 家族可能没有 attributes.csv：不是登记失败的理由
      }
      // 自制数据集的变量与不安全流域 id 仍由 scanTimeseries 给（读 units_info + 文件名）。
      const scanned = await scanTimeseries(deps.io, { path, timeUnits })
      scannedVariables = scanned.variables
      hints.push(...scanned.hints)
      if (scanned.unsafeBasins.length > 0) {
        hints.push(
          `timeseries 里有 ${scanned.unsafeBasins.length} 个流域 id 含上游缓存正则不接受的字符` +
            `（如 ${scanned.unsafeBasins.slice(0, 3).join(', ')}）：上游读这些流域会得到空数据集而不是报错，` +
            '建议把文件名与 attributes.csv 里的 id 改成只用字母、数字和下划线。',
        )
      }
    }
  }

  // 公开数据集：布局验证通过后，**有界地**枚举一次流域数（R21 阶段 B 的轻量版）。
  //   为什么现在敢做：上面已把 uri 修正到 reader 真正要的根，构造 reader 不再扫 72 GB
  //   混合目录；盲测里 900 秒超时的真凶就是 uri 指错。超时仍有上界，失败只降级成 null。
  // 沿用上次的枚举结果：同一路径重复登记不该再起一次子进程（R21 TC-11-39）。
  const previousBasinCount = previous.ok === true
    && previous.record?.path === path
    && previous.record?.layoutVerified === true
    && typeof previous.record?.basinCount === 'number'
    ? previous.record.basinCount
    : null
  if (publicAlias === true && layoutVerified === true && scannedBasinCount === null && previousBasinCount !== null) {
    scannedBasinCount = previousBasinCount
    hints.push(`沿用上次登记枚举出的 ${previousBasinCount} 个流域（路径未变，没有重新扫描）。`)
  }

  // `caravan` 族构造 reader 会触发下载/触网（R21：不联网），阶段 B 对它们一律跳过。
  if (publicAlias === true && layoutVerified === true && scannedBasinCount === null
      && NETWORK_TOUCHING_READERS.includes(reader) === false) {
    const budgetMs = Math.min(30_000, Math.max(5_000, Math.floor((deps.config.installTimeoutMs ?? 60_000) / 3)))
    if (typeof deps.invoke !== 'function') {
      hints.push('没有 Python 调用通道，本次没有枚举流域（basinCount 记为 null）。')
    } else {
      try {
        const listed = await deps.invoke(
          'python/dataset_ops.py',
          { op: 'catalog_object_ids', datasetId: id, reader, uri: path },
          { operation: 'probe-basins', timeoutMs: budgetMs },
        )
        // 调用器返回的是**信封**（{ok,data}），数据在 `data` 里；直接读 `listed.total`
        // 会永远是 undefined，然后静默跳过枚举（这个坑真机撞过）。
        const payload = isPlainObject(listed?.data) ? listed.data : listed
        const total = typeof payload?.total === 'number'
          ? payload.total
          : Array.isArray(payload?.ids) ? payload.ids.length : null
        if (total !== null) {
          scannedBasinCount = total
          hints.push(`已枚举 ${total} 个流域（${Math.round(budgetMs / 1000)} 秒预算内完成）。`)
        } else {
          hints.push('枚举返回里没有流域清单（basinCount 记为 null）：可先用 hydro_catalog status 之外的 action 试探。')
        }
      } catch (error) {
        hints.push(
          `登记成功，但没能在 ${Math.round(budgetMs / 1000)} 秒内枚举流域`
            + `（${error instanceof Error ? error.message : String(error)}）：basinCount 记为 null，`
            + '读取具体流域不受影响。',
        )
      }
    }
  }

  const nowIso = new Date(deps.io.now()).toISOString()
  const createdAt = previous.ok === true && typeof previous.record.createdAt === 'string'
    ? previous.record.createdAt
    : nowIso

  const record = {
    schemaVersion: 1,
    id,
    kind: kindForReader(reader),
    reader,
    path,
    // 用户登记的目录不位于插件数据目录内（downloadRoot 为 null）；下载完成的登记才带 downloadRoot。
    origin: downloadRoot === null ? 'registered' : 'download',
    timeUnits,
    variables: scannedVariables,
    basinCount: scannedBasinCount,
    timeRange: scannedTimeRange,
    basinCoverage: scannedBasinCoverage,
    license: null,
    resolvedFrom,
    resolvedHow: probe.how,
    layoutVerified,
    preparedAt: null,
    // 就绪结论持久化：`list` 读它，避免"register 说没就绪、list 说就绪"（specs/11 §2.3）
    ready: ready.ready,
    missing: ready.missing,
    createdAt,
    updatedAt: nowIso,
  }
  await writeRegistryRecord(deps, record)

  if (publicAlias !== true && timeUnits !== null) {
    hints.push(`已登记 ${id}（reader=${reader}，时间步长 ${timeUnits[0]}）；目录 ${path} 只被记录，未被复制。`)
  } else {
    hints.push(`已登记 ${id}（reader=${reader}）；目录 ${path} 只被记录，未被复制。`)
  }

  return {
    action: 'register_local',
    registered: {
      id,
      kind: record.kind,
      reader,
      path,
      origin: record.origin,
      timeUnits,
      ready: ready.ready,
      resolvedFrom,
      resolvedHow: probe.how,
      layoutVerified,
      basinCount: scannedBasinCount,
      timeRange: scannedTimeRange,
      variables: scannedVariables,
      coverage: scannedBasinCoverage === null ? null : {
        coveredBasins: Object.values(scannedBasinCoverage).filter((span) => span !== null).length,
        unusableBasins: Object.values(scannedBasinCoverage).filter((span) => span === null).length,
      },
      missing: ready.missing,
    },
    warnings,
    hints,
  }
}

/**
 * 解析登记路径：给了就校验绝对路径；没给则只允许公开别名，默认 `<datasetsDir>/<id>`。
 *
 * @param {Record<string, any>} params
 * @param {DatasetDeps} deps
 * @param {{id: string, publicAlias: boolean}} input
 * @returns {string}
 */
function resolveRegisterPath(params, deps, { id, publicAlias }) {
  const raw = params.path
  if (raw === undefined || raw === null || raw === '') {
    if (publicAlias !== true) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        '登记本地数据集必须提供 path（数据目录的绝对路径）。',
        { details: { hint: '本工具只记录路径，不复制数据；请给已有数据目录的绝对路径。' } },
      )
    }
    // 公开别名默认 <datasetsDir>/<id>；**不 mkdir**（静默造空目录会让 ready:true 变谎言）
    return join(deps.config.datasetsDir, id)
  }
  if (typeof raw !== 'string') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'path 必须是字符串。')
  }
  const resolved = raw.trim()
  if (isAbsolute(resolved) !== true) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `path 必须是绝对路径，收到相对路径 "${resolved}"。`,
      { details: { hint: '相对路径会随进程工作目录漂移，登记表只记绝对路径。' } },
    )
  }
  return resolved
}

/**
 * 数据集就绪检查——**register / status / list 三处共用这一份**。
 *
 * 为什么必须共用：三处各写一套时，同一份数据会出现「register 说没就绪、status
 * 说就绪、list 永远说就绪」三种结论（真机边界测试抓到的 P1）。就绪是个事实，
 * 判断它的代码只该有一份。
 *
 * 检查分两层（specs/11 §2.2）：
 *   - **自制家族**（selfmade / longterm）：目录、attributes.csv 表头、timeseries/、
 *     每个步长的 `<unit>_units_info.json`（能解析）、列名与登记名一致、
 *     attributes 里每个 basin 都有对应 CSV；
 *   - **其它 reader**：结构由上游决定，插件只确认目录在，不臆造规则。
 *
 * @param {any} io - io 契约。
 * @param {{path: string, reader: string, publicAlias: boolean, timeUnits: string[]|null}} input
 * @returns {Promise<{ready: boolean, missing: string[], hints: string[], basinCount?: number, unverified?: boolean}>}
 */
async function checkReadiness(io, { path, reader, publicAlias, timeUnits }) {
  /** @type {string[]} */
  const missing = []
  /** @type {string[]} */
  const hints = []

  /** @type {any} */
  let info = null
  try {
    info = await io.fs.stat(path)
  } catch {
    missing.push('数据目录')
    hints.push(`数据目录不存在：${path}（可能被移动或删除；用 register_local 重新登记新位置）。`)
    return { ready: false, missing, hints }
  }
  if (info?.isDirectory !== true) {
    missing.push('数据目录')
    hints.push(`路径 ${path} 是文件不是目录；register_local 要求指向数据目录。`)
    return { ready: false, missing, hints }
  }
  if (publicAlias === true) {
    if (reader === 'camels_ch') {
      const release = await inspectCamelsCh(io, path)
      if (release.requiredMissing.length) {
        hints.push('CAMELS-CH 还缺解压后的属性文件或观测时序。请继续下载，或登记包含完整 CAMELS_CH 发布目录的位置。')
      }
      return { ready: release.requiredMissing.length === 0, missing: release.requiredMissing, hints,
        basinCount: release.integrity.present, camelsCh: { base: release.base, ids: release.ids } }
    }
    const entries = await readDirectoryEntries(io, path)
    if (!entries?.some((name) => !name.startsWith('.') && !/^_download$|\.(zip|tar|gz|tgz|bz2|tmp|part)$/i.test(name))) {
      missing.push(entries?.length === 0 ? '数据目录是空的' : '解压后的数据文件')
      hints.push('没有找到已解压的数据。请先下载并解压，再登记实际的数据根。')
      return { ready: false, missing, hints }
    }
    const candidates = suffixesFor(reader)
    for (const parts of candidates) {
      if (await io.fs.exists(join(path, ...parts))) return { ready: true, missing, hints }
    }
    if (candidates.length) missing.push(...candidates.map((parts) => parts.join('/')))
    else hints.push('此公开数据集缺少可核对的目录规则，读取状态待确认。')
    return { ready: false, missing, hints, unverified: candidates.length === 0 }
  }
  if (!selfMadeLayoutReaders().includes(reader)) {
    hints.push(
      `reader=${reader} 的目录结构由上游包决定，插件只确认数据目录存在；`
        + '读不出来时的报错来自上游，请按上游文档检查目录内容。',
    )
    const entries = await readDirectoryEntries(io, path)
    if (entries !== null && entries.length === 0) {
      missing.push('数据目录是空的')
      hints.push(`${path} 里什么都没有；reader=${reader} 需要它自己的数据文件，请确认路径指向数据根。`)
      return { ready: false, missing, hints }
    }
    return { ready: true, missing, hints }
  }

  const attributes = join(path, 'attributes', 'attributes.csv')
  if ((await io.fs.exists(attributes)) !== true) {
    missing.push('attributes/attributes.csv')
    hints.push('自制数据集需要 attributes/attributes.csv（表头含 basin_id 与 area）。')
    return { ready: false, missing, hints }
  }
  /** @type {string} */
  let head
  try {
    head = await io.fs.readFile(attributes, 'utf8')
  } catch (error) {
    missing.push('attributes/attributes.csv（读不出来）')
    hints.push(`attributes.csv 读不出来：${error instanceof Error ? error.message : String(error)}`)
    return { ready: false, missing, hints }
  }
  const lines = head.split(/\r?\n/).filter((line) => line.trim() !== '')
  const header = lines[0] ?? ''
  const columns = header.split(',').map((cell) => cell.trim().toLowerCase())
  const headerMissing = ATTRIBUTES_HEADER.filter((name) => columns.includes(name) !== true)
  for (const name of headerMissing) missing.push(`attributes.csv 表头缺 ${name}`)
  if (headerMissing.length > 0) {
    hints.push(`attributes.csv 表头缺少 ${headerMissing.join(' / ')}（当前表头：${header}）。`)
  }
  const tsDir = join(path, 'timeseries')
  if ((await io.fs.exists(tsDir)) !== true) {
    missing.push('timeseries/')
    hints.push(`未找到 ${tsDir}；自制数据集需要 timeseries/<时间步长>/ 目录（每个 basin 一个 CSV）。`)
    return { ready: false, missing, hints }
  }
  const units = Array.isArray(timeUnits) && timeUnits.length > 0 ? timeUnits : [...TIME_UNITS]

  // units info：存在 + 能解析 + 非空（坏 JSON 曾被当成"在就绪"，取数时才抛 JSONDecodeError）
  for (const unit of units) {
    const file = join(path, 'timeseries', `${unit}_units_info.json`)
    if ((await io.fs.exists(file)) !== true) {
      missing.push(`timeseries/${unit}_units_info.json`)
      continue
    }
    /** @type {unknown} */
    let parsed = null
    try {
      parsed = JSON.parse(await io.fs.readFile(file, 'utf8'))
    } catch {
      missing.push(`timeseries/${unit}_units_info.json（JSON 解析失败）`)
      continue
    }
    if (!isPlainObject(parsed) || Object.keys(parsed).length === 0) {
      missing.push(`timeseries/${unit}_units_info.json（空对象，没有登记任何变量）`)
    }
  }
  // units info 有问题时不再做"首列/列名"检查（它们要读 units info，会给出误导信息），
  // 但**缺 CSV 仍要一起报**：一次报全，避免"补一处又冒一处"（真机事故 2026-12-03：
  // 缺 units info 时 status 只报一条，补完才发现还缺一个 basin 的 CSV）。
  const unitsIncomplete = missing.length > 0
  if (unitsIncomplete) {
    const unitsMissing = await requireUnitsInfo(io, { path, timeUnits })
    if (unitsMissing !== null) hints.push(unitsMissing)
  } else {
    const wrongFirstColumn = await checkFirstColumn(io, { path, timeUnits })
    if (wrongFirstColumn !== null) {
      missing.push('CSV 首列不是 time')
      hints.push(wrongFirstColumn)
    }
    const columnsMismatch = wrongFirstColumn === null
      ? await checkColumnNames(io, { path, timeUnits })
      : null
    if (columnsMismatch !== null) {
      missing.push('列名与 units info 不一致')
      hints.push(columnsMismatch)
    }
  }

  const absentCsv = await findAbsentBasinCsv(io, { path, timeUnits, basinIds: lines.slice(1).map((line) => line.split(',')[0].trim()) })
  if (absentCsv !== null) {
    missing.push(absentCsv)
    hints.push(
      '上游要为 attributes.csv 里**每个** basin 找到同名 CSV；缺一个就整批读不出来'
        + '（FileNotFoundError），哪怕本次只想读其它 basin。',
    )
  }
  if (missing.length > 0) return { ready: false, missing, hints }
  return { ready: true, missing, hints }
}

/**
 * 数据集目录里真实存在的时间步长。用户不该被要求声明「这个目录是什么步长」：
 * `timeseries/3h` 与 `timeseries/1D` 并存是常态，目录本身已经给出答案。
 */
async function detectTimeUnits(io, path) {
  let entries
  try {
    entries = await io.fs.readdir(join(path, 'timeseries'))
  } catch {
    return []
  }
  const names = (Array.isArray(entries) ? entries : []).map((entry) =>
    typeof entry === 'string' ? entry : entry && typeof entry.name === 'string' ? entry.name : '',
  )
  return TIME_UNITS.filter((unit) => names.includes(unit))
}

/**
 * 找出「登记了但没有 CSV」的 basin。
 *
 * 自制布局的硬约束：`attributes.csv` 的每一行都要有 `timeseries/<unit>/<basin>.csv`。
 * 缺一个就会让上游在任何读取时抛 `FileNotFoundError`（它按属性表批量加载），
 * 因此这属于"结构就绪"的一部分，而不是读取时的偶发错误。
 *
 * @param {any} io
 * @param {{path: string, timeUnits: string[]|null, basinIds: string[]}} input
 * @returns {Promise<string|null>} 缺失说明（最多列 3 个）；齐全返回 null。
 */
async function findAbsentBasinCsv(io, { path, timeUnits, basinIds }) {
  const ids = basinIds.filter((id) => id !== '')
  if (ids.length === 0) return null
  const units = Array.isArray(timeUnits) && timeUnits.length > 0 ? timeUnits : [...TIME_UNITS]
  for (const unit of units) {
    const dir = join(path, 'timeseries', unit)
    if ((await io.fs.exists(dir)) !== true) continue
    /** @type {string[]} */
    let files
    try {
      files = await io.fs.readdir(dir)
    } catch {
      continue
    }
    const present = new Set(files.map((name) => name.replace(/\.csv$/i, '')))
    const absent = ids.filter((id) => present.has(id) !== true)
    if (absent.length > 0) {
      // 一次列出最多 3 个：只报第一个会让用户以为"补齐这一个就行"。
      const head = absent.slice(0, 3).map((id) => `timeseries/${unit}/${id}.csv（缺失）`)
      if (absent.length > 3) head.push(`…共 ${absent.length} 个 basin 缺 CSV`)
      return head.join('；')
    }
  }
  return null
}

/**
 * 检查每个步长目录里第一个 CSV 的首列是不是 `time`。
 *
 * 上游把**首列**当时间轴（`pd.read_csv(..., index_col=0, parse_dates=True)` 一类），
 * 首列叫 `date` 也能读但列名对不上时上游会静默丢弃，最后报空变量。这里提前点名，
 * 免得用户对着 `var_lst must all be in Data variables: *empty*` 猜。
 *
 * @param {any} io
 * @param {{path: string, timeUnits: string[]|null}} input
 * @returns {Promise<string|null>} 说明；都没问题返回 null。
 */
async function checkFirstColumn(io, { path, timeUnits }) {
  const units = Array.isArray(timeUnits) && timeUnits.length > 0 ? timeUnits : [...TIME_UNITS]
  for (const unit of units) {
    const dir = join(path, 'timeseries', unit)
    if ((await io.fs.exists(dir)) !== true) continue
    /** @type {string[]} */
    let files
    try {
      files = (await io.fs.readdir(dir)).filter((name) => name.endsWith('.csv')).sort()
    } catch {
      continue
    }
    if (files.length === 0) continue
    /** @type {string} */
    let head
    try {
      head = await io.fs.readFile(join(dir, files[0]), 'utf8')
    } catch {
      continue
    }
    const header = (head.split(/\r?\n/, 1)[0] ?? '').trim()
    if (header === '') continue
    const first = header.split(',')[0]?.trim() ?? ''
    if (first.toLowerCase() === 'time') continue
    return (
      `timeseries/${unit}/${files[0]} 的首列是 "${first}"，必须是 "time"：`
      + '上游按首列当时间轴，列名不是 time 会被当成普通数据列并静默丢掉。'
    )
  }
  return null
}

/**
 * 检查 CSV 列名是否与 `<unit>_units_info.json` 的键对得上。
 *
 * 上游 `set_data_source_describe()` 会做 `vars_final = [v for v in csv_columns if v in units_info]`
 * （`data_source.py:508`）：**列名不在 units_info 里就被静默丢掉**。如果用户把单位写进列名
 * （`flow(mm/d)`）而 units info 写的是 `flow`，交集为空 → `read_ts_xrdataset` 抛
 * `ValueError: var_lst must all be in Data variables: *empty*`，报错信息完全看不出是列名问题。
 *
 * 这里只比对**文件名以外的第一行**，代价是一次 readFile；目的不是解析数据，而是把这条
 * 上游契约变成可行动的提示。
 *
 * @param {any} io - io 契约。
 * @param {{path: string, timeUnits: string[]|null}} input
 * @returns {Promise<string|null>} 不匹配说明；对得上返回 null。
 */
async function checkColumnNames(io, { path, timeUnits }) {
  const units = Array.isArray(timeUnits) && timeUnits.length > 0 ? timeUnits : [...TIME_UNITS]
  for (const unit of units) {
    const infoFile = join(path, 'timeseries', `${unit}_units_info.json`)
    const dir = join(path, 'timeseries', unit)
    if ((await io.fs.exists(infoFile)) !== true || (await io.fs.exists(dir)) !== true) continue
    /** @type {Record<string, unknown>} */
    let info
    try {
      info = JSON.parse(await io.fs.readFile(infoFile, 'utf8'))
    } catch {
      continue
    }
    if (!isPlainObject(info)) continue
    const registered = Object.keys(info)
    if (registered.length === 0) continue
    /** @type {string[]} */
    let files
    try {
      files = (await io.fs.readdir(dir)).filter((name) => name.endsWith('.csv')).sort()
    } catch {
      continue
    }
    if (files.length === 0) continue
    /** @type {string} */
    let head
    try {
      head = await io.fs.readFile(join(dir, files[0]), 'utf8')
    } catch {
      continue
    }
    const header = (head.split(/\r?\n/, 1)[0] ?? '').trim()
    if (header === '') continue
    const columns = header.split(',').map((cell) => cell.trim())
    const dataColumns = columns.filter((name) => name !== 'time')
    const matched = dataColumns.filter((name) => registered.includes(name))
    if (matched.length > 0) continue
    return (
      `timeseries/${unit}/${files[0]} 的列名（${dataColumns.join(', ') || '(空)'}）`
      + `与 timeseries/${unit}_units_info.json 登记的变量（${registered.join(', ')}）对不上：`
      + '上游会把对不上的列静默丢掉，接着报 "var_lst must all be in Data variables: *empty*"。'
      + `把列名改成与登记名完全一致（如 flow，而不是 flow(mm/d)），单位写在 units_info 里。`
    )
  }
  return null
}

/**
 * 检查 `timeseries/<unit>_units_info.json` 是否齐全（每个时间步长一个）。
 *
 * 为什么是硬要求：上游 `set_data_source_describe()` 用
 * `glob("timeseries/*_units_info.json")` 组装 `UNIT_FILES`，
 * 空列表会让 `read_ts_xrdataset` 抛 `StopIteration`、`read_attr_xrdataset`
 * 抛 `IndexError`——数据集"看起来在"却完全读不了（真机踩过）。
 *
 * @param {any} io - io 契约。
 * @param {{path: string, timeUnits: string[]|null}} input
 * @returns {Promise<string|null>} 缺失说明；齐全返回 null。
 */
async function requireUnitsInfo(io, { path, timeUnits }) {
  const units = Array.isArray(timeUnits) && timeUnits.length > 0 ? timeUnits : [...TIME_UNITS]
  /** @type {string[]} */
  const absent = []
  for (const unit of units) {
    const file = join(path, 'timeseries', `${unit}_units_info.json`)
    if ((await io.fs.exists(file)) !== true) absent.push(`timeseries/${unit}_units_info.json`)
  }
  if (absent.length === 0) return null
  return (
    `缺少 ${absent.join(' / ')}：上游靠它决定用哪些变量与单位，没有它这个数据集读不出来` +
    '（read_ts_xrdataset 会抛 StopIteration）。可用 {action:"create_template"} 生成，或手写一个 ' +
    'JSON 对象，如 {"flow": "mm/d"}。'
  )
}

/* ------------------------------------------------------------------ *
 * create_template
 * ------------------------------------------------------------------ */

/**
 * 生成自制数据骨架（specs/11 §2.2）。
 *
 * @param {Record<string, any>} params
 * @param {DatasetDeps} deps
 * @returns {Promise<Record<string, unknown>>}
 */
async function createTemplateAction(params, deps) {
  const rawPath = params.path
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'create_template 必须提供 path（要创建的数据目录绝对路径）。')
  }
  const path = rawPath.trim()
  if (isAbsolute(path) !== true) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `path 必须是绝对路径，收到 "${path}"。`)
  }
  if ((await deps.io.fs.exists(path)) === true) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `目录 ${path} 已存在。`,
      { details: { hint: '本工具不覆盖已有数据；请换一个新路径，或直接对已有目录用 register_local。' } },
    )
  }

  const unit = assertTimeUnit(params.timeUnit, 'selfmade')
  /** @type {string[]} */
  const basins = Array.isArray(params.basins)
    ? params.basins.map((item) => String(item).trim()).filter((item) => item !== '')
    : []
  const unsafeBasins = basins.filter((id) => UPSTREAM_SAFE_BASIN_ID.test(id) !== true)
  if (unsafeBasins.length > 0) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `basins 里的流域 id 只能用字母、数字和下划线，这些不合法：${unsafeBasins.join(', ')}。`,
      {
        details: {
          hint:
            '流域 id 会同时作为时序文件名，而上游按正则 "…_batch_[A-Za-z0-9_]+_[A-Za-z0-9_]+\.nc" ' +
            '匹配缓存文件；含 "-"、"."、空格等字符时缓存匹配不上，读取会静默返回空数据集。' +
            '建议把 "basin-a" 写成 "basin_a"。',
        },
      },
    )
  }

  const attributesDir = join(path, 'attributes')
  const timeseriesDir = join(path, 'timeseries', unit)
  await deps.io.fs.mkdir(attributesDir)
  await deps.io.fs.mkdir(timeseriesDir)

  const rows = basins.map((basin) => `${basin},`).join('\n')
  const csv = `${ATTRIBUTES_HEADER.join(',')}\n${rows}${rows === '' ? '' : '\n'}`
  await deps.io.fs.writeFile(join(attributesDir, 'attributes.csv'), csv)

  // units info 不是可选项：上游 `SelfMadeHydroDataset.set_data_source_describe()`
  // 用 glob("timeseries/*_units_info.json") 收集 UNIT_FILES，空列表会让
  // read_ts_xrdataset 抛 StopIteration、read_attr_xrdataset 抛 IndexError。
  const variables = readTemplateVariables(params.variables, unit)
  const unitsInfoPath = join(path, 'timeseries', `${unit}_units_info.json`)
  await deps.io.fs.writeFile(unitsInfoPath, `${JSON.stringify(variables, null, 2)}\n`)

  /** @type {string[]} */
  const structure = ['attributes/attributes.csv', `timeseries/${unit}/`, `timeseries/${unit}_units_info.json`]
  /** @type {string[]} */
  const hints = [
    `已生成骨架：把每个流域的时序写成 timeseries/${unit}/<流域id>.csv，首列列名必须是 "time"。`,
    `timeseries/${unit}_units_info.json 登记变量与单位（默认 {"flow": "${streamflowUnitFor(unit)}"}）；` +
      '上游只使用登记在这里的列，没登记的列会被静默忽略。',
    'attributes.csv 的 area 列单位是 km²；流域数不多时手填即可。',
  ]
  if (basins.length > 0) hints.push(`attributes.csv 已预填 ${basins.length} 行（area 列留空待填）。`)

  return {
    action: 'create_template',
    path,
    timeUnit: unit,
    structure,
    rows: basins.length,
    hints,
  }
}

/* ------------------------------------------------------------------ *
 * list / status / remove
 * ------------------------------------------------------------------ */

/**
 * 列出已登记数据集。
 *
 * @param {Record<string, any>} params
 * @param {DatasetDeps} deps
 * @returns {Promise<Record<string, unknown>>}
 */
async function listAction(params, deps) {
  const kindFilter = params.kind
  if (kindFilter !== undefined && kindFilter !== null && kindFilter !== '') {
    if (DATASET_KINDS.includes(kindFilter) !== true) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `kind 只能是 ${DATASET_KINDS.join(' / ')}，收到 "${String(kindFilter)}"。`,
      )
    }
  }

  const listed = await listDatasetRecords(deps.io, deps.config.registryDir)
  const filtered = kindFilter === undefined || kindFilter === null || kindFilter === ''
    ? listed.items
    : listed.items.filter((item) => item.kind === kindFilter)

  // 就绪**现算**，不信登记时那一刻的结论：数据目录可能已经被删、units info 可能
  // 被改坏。曾经这里硬编码 `ready: true`，于是"目录已删的数据集"在列表里照样
  // 显示就绪（真机边界测试抓到的 P1）。
  const items = []
  for (const item of filtered) {
    const path = String(item.path ?? '')
    const reader = String(item.reader ?? '')
    const publicAlias = isPublicReader(String(item.id))
    const readiness = await checkReadiness(deps.io, {
      path,
      reader,
      publicAlias,
      timeUnits: Array.isArray(item.timeUnits) ? item.timeUnits.map(String) : null,
    })
    const hints = readiness.ready === true ? [] : [...readiness.hints, ...readiness.missing.map((name) => `缺少 ${name}`)]
    const time = datasetTimeMetadata({ ...item, layoutVerified: readiness.ready && publicAlias })
    items.push({
      id: String(item.id),
      kind: String(item.kind ?? ''),
      reader,
      timeUnits: time.timeUnits ?? (reader === 'camels_ch' && readiness.ready ? ['1D'] : null),
      ready: readiness.ready,
      path,
      layoutVerified: publicAlias ? readiness.ready : item.layoutVerified === true,
      // 与 status 同源：预检没数流域时回退登记值；时间范围用同一份 datasetTimeMetadata。
      ...((readiness.basinCount ?? (typeof item.basinCount === 'number' ? item.basinCount : null)) == null
        ? {} : { basinCount: readiness.basinCount ?? item.basinCount }),
      ...(time.timeRange == null ? {} : { timeRange: time.timeRange }),
      ...(isPlainObject(item.variables) ? { variables: item.variables } : {}),
      ...(readiness.unverified ? { readinessUnverified: true } : {}),
      hints,
    })
  }

  /** @type {string[]} */
  const hints = []
  if (listed.skippedCorrupt > 0) {
    hints.push(
      `有 ${listed.skippedCorrupt} 个登记表损坏已跳过（${listed.corruptFiles.join(', ')}）；` +
      '可用 status 逐个确认，或用 register_local 重新登记覆盖。',
    )
  }
  if (items.length === 0) {
    hints.push('还没有登记任何数据集。用 {action:"register_local"} 登记已有数据目录，或用 {action:"create_template"} 生成自制数据骨架。')
  }

  return {
    action: 'list',
    items,
    total: items.length,
    skippedCorrupt: listed.skippedCorrupt,
    hints,
  }
}

/**
 * 完整就绪检查（specs/11 §2.2 status）。
 *
 * @param {Record<string, any>} params
 * @param {DatasetDeps} deps
 * @returns {Promise<Record<string, unknown>>}
 */
async function statusAction(params, deps) {
  const id = assertDatasetId(params.id)
  const found = await readDatasetRecord(deps.io, deps.config.registryDir, id)
  if (found.ok !== true) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      found.reason === 'missing' ? `数据集 ${id} 未登记。` : `数据集 ${id} 的登记表损坏：${found.error}`,
      { details: { hint: '用 {action:"list"} 查看可用数据集。' } },
    )
  }

  const record = found.record
  const path = String(record.path ?? '')
  const reader = String(record.reader ?? '')
  const publicAlias = isPublicReader(id)
  // 与 register / list 共用同一份判定（同一事实只该有一份代码）
  const readiness = await checkReadiness(deps.io, {
    path,
    reader,
    publicAlias,
    timeUnits: Array.isArray(record.timeUnits) ? record.timeUnits.map(String) : null,
  })
  const missing = [...readiness.missing]
  /** @type {string[]} */
  const hints = [...readiness.hints]
  const time = datasetTimeMetadata({ ...record, layoutVerified: readiness.ready && publicAlias })

  /** @type {number|null} */
  // 公开数据集的就绪预检不重新数流域（避免每次 status 都枚举），回退到登记时存下的流域数。
  let basinCount = readiness.basinCount ?? (typeof record.basinCount === 'number' ? record.basinCount : null)
  /** @type {[string, string]|null} */
  let timeRange = time.timeRange
  /** @type {Record<string, string>|null} */
  let variables = isPlainObject(record.variables) ? /** @type {Record<string, string>} */ (record.variables) : null
  /** @type {Record<string, any>|null} */
  let basinCoverage = isPlainObject(record.basinCoverage) ? /** @type {Record<string, any>} */ (record.basinCoverage) : null

  // 老登记（或下载流程没扫到）可能没有覆盖/变量：补推导一次并写回登记表（R27：登记主动取信息，
  // status 缺失/过期重推）。来源优先级官方 metadata > 全量扫描，永不写死年代。
  // 覆盖与变量在同一次写回里落库——否则变量只出现在本次返回体、登记表永远是 null，
  // 而 list/面板快照只读登记表，数据卡就拿不到变量（真机抓到的缺陷）。
  let derivedUnits = null
  let derivedSource = null
  let derived = false
  if (readiness.ready === true && (timeRange === null || basinCoverage === null)) {
    const coverage = await deriveCoverage(deps.io, { reader, path, timeUnits: record.timeUnits })
    timeRange = coverage.timeRange
    basinCoverage = Object.keys(coverage.basinCoverage).length > 0 ? coverage.basinCoverage : null
    hints.push(...coverage.hints)
    derivedUnits = coverage.timeUnits
      ?? (Array.isArray(record.timeUnits) && record.timeUnits.length ? record.timeUnits : null)
    derivedSource = coverage.source
    derived = true
  }

  if (readiness.ready === true) {
    if (publicAlias) {
      // 公开数据集的可读变量从真实来源取（CH 观测表头 / US 上游声明），只展示不判定能否率定。
      if (variables === null) {
        variables = await deriveVariables(deps.io, { reader, path, timeUnits: record.timeUnits })
        if (variables !== null) derived = true
      }
    } else {
      const attributes = join(path, 'attributes', 'attributes.csv')
      try {
        const text = await deps.io.fs.readFile(attributes, 'utf8')
        const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
        basinCount = Math.max(0, lines.length - 1)
      } catch (error) {
        hints.push(`attributes.csv 读取失败：${error instanceof Error ? error.message : String(error)}`)
      }
      const scanned = await scanTimeseries(deps.io, { path, timeUnits: record.timeUnits })
      if (variables === null && scanned.variables !== null) derived = true
      variables = scanned.variables
      if (scanned.unsafeBasins.length > 0) {
        hints.push(
          `timeseries 里有 ${scanned.unsafeBasins.length} 个流域 id 含上游缓存正则不接受的字符` +
            `（如 ${scanned.unsafeBasins.slice(0, 3).join(', ')}）：上游读这些流域会得到空数据集而不是报错，` +
            '建议把文件名与 attributes.csv 里的 id 改成只用字母、数字和下划线。',
        )
      }
      hints.push(...scanned.hints)
    }
  }

  // 新推导的覆盖/变量/步长一次性写回登记表（list/快照只读已落库值，不在每次轮询重扫几百个文件）。
  if (derived) {
    const nextUnits = derivedUnits
      ?? (Array.isArray(record.timeUnits) && record.timeUnits.length ? record.timeUnits : null)
    try {
      await writeDatasetRecord(deps.io, deps.config.registryDir,
        { ...record, timeRange, basinCoverage, variables, timeUnits: nextUnits })
      if (timeRange !== null) {
        hints.push(`已推导时间覆盖 ${timeRange[0]}~${timeRange[1]}`
          + `（${derivedSource === 'official' ? '官方逐流域属性' : '全量文件扫描'}）与可读变量并写回登记表。`)
      }
    } catch (error) {
      hints.push(`推导出时间覆盖/变量，但写回登记表失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 数据目录不在 / 不完整时不报陈旧的范围与变量：无法核实就如实给 null。
  // 持久推导值仍留在登记表里，数据回来后再用（R27：status 不每次重扫，但也不拿过期值冒充现状）。
  if (readiness.ready !== true) {
    timeRange = null
    variables = null
    basinCoverage = null
  }

  const ready = readiness.ready
  return {
    action: 'status',
    dataset: {
      id,
      kind: String(record.kind ?? ''),
      reader,
      path,
      timeUnits: time.timeUnits ?? (reader === 'camels_ch' && ready ? ['1D'] : null),
      variables,
      basinCount,
      timeRange,
      coverage: basinCoverage === null ? null : {
        coveredBasins: Object.values(basinCoverage).filter((span) => span !== null).length,
        unusableBasins: Object.values(basinCoverage).filter((span) => span === null).length,
      },
      ready,
      missing,
      license: typeof record.license === 'string' ? record.license : null,
      resolvedFrom: typeof record.resolvedFrom === 'string' ? record.resolvedFrom : null,
      resolvedHow: typeof record.resolvedHow === 'string' ? record.resolvedHow : 'as-given',
      layoutVerified: publicAlias ? ready : record.layoutVerified === true,
      preparedAt: typeof record.preparedAt === 'string' ? record.preparedAt : null,
      // 选择题的选项来源：这个数据集能用的 action 一次列全，别让模型靠报错反推。
      supportedActions: actionsForReader(reader),
    },
    hints,
  }
}

/**
 * 扫 timeseries 首末时间与变量单位表。
 *
 * **近似**：只读每个 `<unit>/` 目录里**第一个** CSV 的首末行（按文件名字典序）。
 * 逐文件扫 CAMELS 671 个流域会慢到不可接受，而"时间范围"的目的只是给 agent 一个
 * 上界；精确区间应由具体读取动作（hydro_series）给出。
 *
 * @param {any} io
 * @param {{path: string, timeUnits: unknown}} input
 * @returns {Promise<{timeRange: [string, string]|null, variables: Record<string, string>|null, unsafeBasins: string[], hints: string[]}>}
 */
async function scanTimeseries(io, { path, timeUnits }) {
  /** @type {string[]} */
  const hints = []
  /** @type {string[]} */
  const unsafeBasins = []
  const root = join(path, 'timeseries')
  /** @type {string[]} */
  let units = []
  if (Array.isArray(timeUnits) && timeUnits.length > 0) {
    units = timeUnits.map(String)
  } else {
    try {
      const entries = await io.fs.readdir(root)
      units = entries.sort()
    } catch {
      return { timeRange: null, variables: null, unsafeBasins, hints }
    }
  }

  /** @type {Record<string, string>} */
  const variables = {}
  for (const unit of units) {
    const infoPath = join(root, `${unit}_units_info.json`)
    if ((await io.fs.exists(infoPath)) === true) {
      try {
        const parsed = JSON.parse(await io.fs.readFile(infoPath, 'utf8'))
        if (isPlainObject(parsed)) {
          for (const [name, value] of Object.entries(parsed)) {
            if (typeof value === 'string') variables[name] = value
          }
        }
      } catch {
        hints.push(`timeseries/${unit}_units_info.json 解析失败，变量单位未知。`)
      }
    }
  }

  /** @type {[string, string]|null} */
  let timeRange = null
  for (const unit of units) {
    const dir = join(root, unit)
    /** @type {string[]} */
    let names = []
    try {
      names = (await io.fs.readdir(dir)).filter((name) => name.toLowerCase().endsWith('.csv')).sort()
    } catch {
      continue
    }
    if (names.length === 0) continue
    for (const name of names) {
      const basinId = name.slice(0, -4)
      if (UPSTREAM_SAFE_BASIN_ID.test(basinId) !== true) unsafeBasins.push(basinId)
    }
    const text = await io.fs.readFile(join(dir, names[0]), 'utf8')
    const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
    if (lines.length < 2) continue
    const first = lines[0].split(',')[0]?.trim() ?? ''
    // 表头必须是 time，否则说明不是合法时序（上游硬性要求）
    if (first.toLowerCase() !== 'time') {
      hints.push(`timeseries/${unit}/${names[0]} 的首列列名是 "${first}"，应为 "time"。`)
      continue
    }
    const start = lines[1].split(',')[0]?.trim() ?? ''
    const end = (lines[lines.length - 1].split(',')[0] ?? '').trim()
    if (start !== '' && end !== '') {
      timeRange = [start, end]
      break
    }
  }
  return {
    timeRange,
    variables: Object.keys(variables).length > 0 ? variables : null,
    unsafeBasins,
    hints,
  }
}

/**
 * 默认只移除登记。删除源目录需要显式确认和后端路径校验。
 *
 * @param {Record<string, any>} params
 * @param {DatasetDeps} deps
 * @returns {Promise<Record<string, unknown>>}
 */
async function removeAction(params, deps) {
  const id = assertDatasetId(params.id)
  if (params.deleteManagedFiles === true || params.expectedPath != null) {
    const found = await readDatasetRecord(deps.io, deps.config.registryDir, id)
    if (!found.ok || (params.expectedPath != null && found.record.path !== params.expectedPath)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '数据集登记已变更，请刷新后再删除。')
    }
    if (params.deleteManagedFiles === true) {
      if (params.confirm !== true) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '删除源文件需要用户明确确认。')
      const cleanupWarning = await removeManagedDataset(deps, found.record)
      return {
        action: 'remove', removed: id, dataUntouched: false,
        hints: [cleanupWarning ?? `已删除插件内的数据目录 ${found.record.path}，并移除登记。`],
        ...(cleanupWarning ? { cleanupWarning } : {}),
      }
    }
  }
  const removed = await removeDatasetRecord(deps.io, deps.config.registryDir, id)
  if (removed !== true) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `数据集 ${id} 未登记，无法移除。`,
      { details: { hint: '用 {action:"list"} 查看已登记数据集。' } },
    )
  }
  return {
    action: 'remove',
    removed: id,
    dataUntouched: true,
    hints: [`已移除登记 ${id}；数据目录仍保留在原处，如需彻底删除请自行操作文件系统。`],
  }
}

/* ------------------------------------------------------------------ *
 * download
 * ------------------------------------------------------------------ */

/**
 * 下载公开数据集（首版只支持 caravan，且必须 `confirm:true`）。
 *
 * @param {Record<string, any>} params
 * @param {DatasetDeps} deps
 * @returns {Promise<Record<string, unknown>>}
 */
async function downloadAction(params, deps) {
  const datasetId = params.dataset
  if (typeof datasetId !== 'string' || datasetId.trim() === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'download 必须提供 dataset（要下载的公开数据集 id）。')
  }
  const id = assertDatasetId(datasetId.trim())
  const source = sourceOf(id)
  const can = downloadability(id)
  if (can.downloadable !== true) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${id} 没法由插件自动下载：${can.why ?? '没有可解析的文件清单。'}`,
      {
        details: {
          hint: can.home
            ? `去发布页手动下载，然后用 {action:"register_local"} 登记目录：${can.home}`
            : '请手动下载后用 {action:"register_local"} 登记目录。',
          home: can.home,
        },
      },
    )
  }

  const estimatedBytes = PUBLIC_SIZE_BYTES[id] ?? null
  const approxSize = PUBLIC_SIZE_APPROX[id] === true
  const targetPath = join(deps.config.datasetsDir, id)
  const largeDownload = estimatedBytes !== null && estimatedBytes >= LARGE_DOWNLOAD_BYTES
  if (params.confirm !== true) {
    return {
      action: 'download',
      dataset: id,
      downloaded: {
        path: targetPath,
        bytes: 0,
        files: 0,
        durationMs: 0,
        zipPath: null,
        resumedFrom: 0,
        skipped: false,
        archives: 0,
        extractedFiles: 0,
      },
      registered: null,
      requiresUserConsent: true,
      estimatedBytes,
      largeDownload,
      resumeSupported: true,
      hints: [
        estimatedBytes === null
          ? `下载 ${id} 前查不到稳定体积（发布页没给机器可读的文件大小）：请先向用户说明「以下载时为准」。`
          : `下载 ${id} 约 ${formatBytes(estimatedBytes)}${approxSize ? '（近似值）' : ''}，`
            + '且受该数据集许可约束：请先向用户确认，再带 confirm:true 调用。',
        ...(largeDownload
          ? [`这个体积（${formatBytes(estimatedBytes ?? 0)}）**必须原样告诉用户**，`
            + '并说明预计耗时（按 10 MB/s 约 '
            + `${Math.max(1, Math.round((estimatedBytes ?? 0) / (10 * 1024 * 1024) / 60))} 分钟起，`
            + '实际取决于网络），不要替用户决定。']
          : []),
        `目标目录：${targetPath}`,
      ],
    }
  }

  if (typeof deps.invoke !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      '下载需要 Python 环境，但当前调用器未接线。',
      { details: { hint: '先用 hydro_workspace {action:"ensure"} 准备环境。' } },
    )
  }

  const startedAt = Date.now()
  const { signal, onStderr } = deps.downloadOptions ?? {}
  signal?.throwIfAborted()
  // 自己下载：上游把整个 zip 读进内存（11.7 GiB 会 OOM），且大小不符就删文件重下。
  // `public_download.py` 按各平台公开 API 解析清单 + Range 续传 + 解压 + 剥顶层目录。
  const result = await deps.invoke('python/public_download.py', {
    dataset: id,
    source,
    targetPath,
    resume: params.resume !== false,
    keepArchives: true,
  }, { timeoutMs: deps.config.downloadTimeoutMs ?? deps.config.installTimeoutMs ?? 900_000, signal, onStderr })
  const data = isPlainObject(result?.data) ? result.data : {}
  const durationMs = Date.now() - startedAt
  signal?.throwIfAborted()

  onStderr?.('HYDRO_DATA_DOWNLOAD {"phase":"registering"}\n')
  await deps.io.fs.mkdir(targetPath, { recursive: true })
  const previous = await readDatasetRecord(deps.io, deps.config.registryDir, id)
  const preserveRegistration = previous.ok && !withinDatasetDir(targetPath, previous.record.path)
  const registration = preserveRegistration ? null
    : await registerLocalAction({ action: 'register_local', id, path: targetPath }, deps, targetPath)
  const cleanupWarning = await discardCompletedCache(deps, id, targetPath, data.cacheNames)

  return {
    action: 'download',
    dataset: id,
    resumeSupported: true,
    downloaded: {
      path: targetPath,
      bytes: typeof data.bytes === 'number' ? data.bytes : 0,
      files: typeof data.files === 'number' ? data.files : 0,
      durationMs,
      zipPath: typeof data.downloadDir === 'string' ? data.downloadDir : null,
      resumedFrom: 0,
      skipped: false,
      archives: typeof data.archives === 'number' ? data.archives : 0,
      extractedFiles: typeof data.extractedFiles === 'number' ? data.extractedFiles : 0,
    },
    registered: registration?.registered ?? null,
    requiresUserConsent: false,
    estimatedBytes,
    largeDownload,
    hints: [
      preserveRegistration ? `文件已下载到 ${targetPath}。现有登记仍指向 ${previous.record.path}。`
        : isPlainObject(registration?.registered) && registration.registered.ready === true
        ? '下载完成，已登记并通过文件预检。'
        : '下载流程结束，已记录目录，但还没有通过文件预检。请查看下方说明。',
      ...registryHints(registration),
      ...(cleanupWarning ? [cleanupWarning] : []),
    ],
  }
}

function withinDatasetDir(parent, path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return false
  const rel = relative(parent, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

async function discardCompletedCache(deps, id, targetPath, names) {
  if (!Array.isArray(names) || !names.length) return null
  const { io, config } = deps
  const cache = join(targetPath, '_download')
  try {
    const records = await listDatasetRecords(io, config.registryDir)
    const listed = records.items.filter((item) => item.id !== id || item.path !== targetPath)
    if (records.skippedCorrupt || !(await managedDatasetSource(deps, { id: '', path: cache }, listed))) {
      return '发布文件仍保留在下载缓存。'
    }
    for (const name of names) {
      if (typeof name !== 'string' || name !== basename(name) || name === '.' || name === '..') continue
      const path = join(cache, name)
      if ((await io.fs.lstat(path)).isFile()) await io.fs.rm(path)
    }
    return null
  } catch {
    return '部分发布文件仍保留在下载缓存。'
  }
}

/**
 * 登记结果里的就绪提示。下载完可能仍然「未就绪」（例如发布包层级与 reader 不匹配），
 * 这种情况必须原样说出来，不能因为"下载成功"就宣布可用。
 *
 * @param {Record<string, any>} registration
 * @returns {string[]}
 */
function registryHints(registration) {
  const registered = isPlainObject(registration?.registered) ? registration.registered : {}
  const hints = []
  if (registered.ready === false) {
    const missing = Array.isArray(registered.missing) ? registered.missing : []
    hints.push(`目录已登记但还没就绪，缺：${missing.join('、') || '未知项'}。`)
  }
  return hints
}

/* ------------------------------------------------------------------ */

/**
 * @param {unknown} raw
 * @returns {'register_local'|'download'|'create_template'|'list'|'status'|'remove'}
 */
function assertAction(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (trimmed !== '' && /** @type {readonly string[]} */ (DATASET_ACTIONS).includes(trimmed)) {
    return /** @type {any} */ (trimmed)
  }
  throw new HydroToolError(
    ERROR_CODES.INVALID_INPUT,
    `未知 action "${typeof raw === 'string' ? raw : String(raw)}"。`,
    { details: { hint: `可用 action：${DATASET_ACTIONS.join(' / ')}` } },
  )
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function assertDatasetId(raw) {
  const reason = invalidDatasetIdReason(raw)
  if (reason !== null) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, reason)
  return /** @type {string} */ (raw)
}

/**
 * @param {unknown} raw
 * @param {string} reader
 * @returns {string}
 */
/**
 * 把 `timeUnit` / `timeUnits` 两种写法归一成数组。
 *
 * 为什么两种都收：`timeUnit` 是早期单值写法（大量脚本与测试在用），`timeUnits` 才是真实情况——
 * 一个数据集目录下可以同时有 `timeseries/3h/` 和 `timeseries/1D/`，只登记一个会让另一个读不出来。
 *
 * @param {Record<string, any>} params
 * @returns {string[]}
 */
function requestedTimeUnits(params) {
  /** @type {string[]} */
  const units = []
  const push = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return
    const unit = value.trim()
    if (units.includes(unit) !== true) units.push(unit)
  }
  if (Array.isArray(params.timeUnits)) {
    for (const item of params.timeUnits) push(item)
  } else if (params.timeUnits !== undefined && params.timeUnits !== null) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'timeUnits 必须是数组。',
      { details: { hint: `例如 ["3h","1D"]；可选值：${[...TIME_UNITS].join(' / ')}` } },
    )
  }
  push(params.timeUnit)
  return units
}

/**
 * @param {unknown} raw
 * @param {string} reader
 * @returns {string}
 */
function assertTimeUnit(raw, reader) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `reader=${reader} 需要指定 timeUnit（时间步长）。`,
      { details: { hint: `可用：${[...TIME_UNITS].join(' / ')}（注意大小写：1D / 8D / 1M）` } },
    )
  }
  const unit = raw.trim()
  if (TIME_UNITS.includes(unit) !== true) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `timeUnit "${unit}" 不合法。`,
      { details: { hint: `可用：${[...TIME_UNITS].join(' / ')}（注意大小写：1D / 8D / 1M）` } },
    )
  }
  return unit
}

/**
 * @param {any} io
 * @param {string} path
 * @returns {Promise<void>}
 */
async function assertDirectory(io, path) {
  if ((await io.fs.exists(path)) !== true) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `路径 ${path} 不存在。`,
      { details: { hint: '数据集登记需要一个已存在的数据目录；本工具不会创建它。' } },
    )
  }
  /** @type {any} */
  let info
  try {
    info = await io.fs.stat(path)
  } catch (error) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `无法读取路径 ${path}：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (info === null || typeof info !== 'object' || info.isDirectory !== true) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `路径 ${path} 是文件，数据集登记需要一个目录。`,
    )
  }
}

/**
 * 写登记表，把"目录不可写"翻译成 INTERNAL（specs/11 R11）。
 *
 * @param {DatasetDeps} deps
 * @param {Record<string, unknown>} record
 * @returns {Promise<void>}
 */
async function writeRegistryRecord(deps, record) {
  try {
    await writeDatasetRecord(deps.io, deps.config.registryDir, record)
  } catch (error) {
    if (isHydroToolError(error)) throw error
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `无法写入登记表目录 ${deps.config.registryDir}：${error instanceof Error ? error.message : String(error)}`,
      { cause: error, details: { hint: '检查磁盘权限与剩余空间。' } },
    )
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
/**
 * 读一层目录条目；读不出来（权限/不存在/io 没实现）时返回 null。
 *
 * 为什么不直接 `await io.fs.readdir`：就绪判定是诊断，不是门禁——
 * 目录读不出来不该变成异常，而应退回"无法判断"（不误报未就绪，也不误报就绪）。
 *
 * @param {any} io
 * @param {string} path
 * @returns {Promise<string[] | null>}
 */
async function readDirectoryEntries(io, path) {
  try {
    const entries = await io.fs.readdir(path)
    return Array.isArray(entries) ? entries : null
  } catch {
    return null
  }
}
