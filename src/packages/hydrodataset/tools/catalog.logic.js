// @ts-check
/**
 * tools/catalog.logic.js — `hydro_catalog` 的**纯逻辑**（specs/12）。
 *
 * 职责：参数校验 → 取登记表记录 → 组请求 → 调 Python（`deps.invoke`）→ 结果整形。
 * **不做**：读 NetCDF/表格、算统计、落产物。七个 action **全部只读**（specs/12 R5）：
 * 不写产物库、不改登记表、不建目录，因此都标 `isConcurrencySafe: true`。
 *
 * 为什么元数据也要走 Python：属性表、站点表、拓扑图都散落在各数据集自己的
 * 目录结构里（`attributes/attributes.csv`、`*_station.csv`、`.nc` 等），
 * 解析规则由上游 reader 掌握；在 JS 里重新实现一遍等于把上游格式当契约，
 * 一旦格式微调就两边不一致。
 *
 * @module dsh-hydrosystem/packages/hydrodataset/tools/catalog.logic
 */

import { ERROR_CODES, HydroToolError } from '../../../bridge/errors.js'
import { readDatasetRecord } from '../../../data/registry.js'

/** 合法 action（顺序即文档顺序：标识 → 属性 → 面积 → 降水 → 站点 → 拓扑 → 水库）。 */
export const CATALOG_ACTIONS = Object.freeze(
  /** @type {const} */ ([
    'object_ids',
    'attributes',
    'area',
    'mean_prcp',
    'station_info',
    'tg_info',
    'crd_info',
  ]),
)

/**
 * 并发标记：七个 action 全部只读，无一写盘。
 *
 * @type {Readonly<Record<string, boolean>>}
 */
export const CATALOG_CONCURRENCY = Object.freeze({
  object_ids: true,
  attributes: true,
  area: true,
  mean_prcp: true,
  station_info: true,
  tg_info: true,
  crd_info: true,
})

/**
 * action → 只在该 reader 上可用。没列出的 action 所有 reader 都支持。
 *
 * @type {Readonly<Record<string, string>>}
 */
const ACTION_REQUIRES_READER = Object.freeze({
  station_info: 'station',
  tg_info: 'tghydro',
  crd_info: 'crd',
})

/** action → Python 侧 op 名。 */
const ACTION_OPS = Object.freeze({
  object_ids: 'catalog_object_ids',
  attributes: 'catalog_attributes',
  area: 'catalog_area',
  mean_prcp: 'catalog_mean_prcp',
  station_info: 'catalog_station_info',
  tg_info: 'catalog_tg_info',
  crd_info: 'catalog_crd_info',
})

/**
 * @typedef {object} CatalogDeps
 * @property {import('../../../config.normalize.js').ResolvedConfig} config
 * @property {any} io - 生产 I/O；单测用内存假 io。
 * @property {(script: string, params: Record<string, unknown>, options?: Record<string, unknown>) => Promise<{data?: Record<string, unknown>, warnings?: string[]}>} [invoke]
 */

/**
 * 执行一个 catalog 动作。
 *
 * @param {Record<string, unknown>} args - 工具参数（已由 DSH 校验类型，这里只做语义校验）。
 * @param {CatalogDeps} deps
 * @returns {Promise<Record<string, unknown>>}
 */
export async function handleCatalogAction(args, deps) {
  const params = isPlainObject(args) ? args : {}
  const action = assertAction(params.action)
  const datasetId = assertDatasetId(params.dataset)

  const record = await requireRecord(deps, datasetId)

  const requiredReader = ACTION_REQUIRES_READER[action]
  if (requiredReader !== undefined && record.reader !== requiredReader) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `数据集 ${datasetId} 的 reader 是 ${record.reader}，不支持 ${action}。`,
      {
        details: {
          hint: `${action} 只用于 reader=${requiredReader} 的数据集。请改用其他 action，`
            + '或用 hydro_dataset {action:"status"} 确认该数据集的 reader。',
        },
      },
    )
  }

  /** @type {Record<string, unknown>} */
  const request = {
    op: ACTION_OPS[action],
    // 只用于报错定位（Python 侧不读它，前缀无强约束）；超时文案要靠它说是哪个数据集
    datasetId,
    reader: record.reader,
    uri: record.path,
    timeUnits: record.timeUnits,
  }

  const selection = pickSelection(params)
  if (selection.ids !== null) {
    request.gageIds = selection.ids
  }

  if (action === 'attributes') {
    request.variables = selection.variables ?? assertVariables(params.variables)
  }
  if (action === 'mean_prcp') {
    request.unit = normalizePrcpUnit(params.unit)
  }

  // limit 要在调 Python 之前校验：参数错了不该付出一次子进程启动。
  const limit = action === 'object_ids' ? readLimit(params.limit) : null
  if (action === 'object_ids' && params.includeBasinGroups === true) request.includeBasinGroups = true

  const result = await callPython(deps, request, action)
  const output = shapeResult(action, datasetId, record, result, limit)
  if (request.includeBasinGroups === true) {
    const groups = Array.isArray(result.data?.groups) ? result.data.groups : []
    const ids = new Set(Array.isArray(output.ids) ? output.ids : [])
    output.groups = groups.map((group) => ({ ...group, options: group.options.map((option) => ({
      ...option, ids: option.ids.filter((id) => ids.has(id)),
    })).filter((option) => option.ids.length > 0) })).filter((group) => group.options.length > 0)
  }
  return output
}

/* ------------------------------------------------------------------ *
 * 结果整形
 * ------------------------------------------------------------------ */

/**
 * 把 Python 的 data 整形成对 agent 友好的形状。
 *
 * @param {string} action
 * @param {string} datasetId
 * @param {any} record
 * @param {{data: Record<string, unknown>, warnings: string[]}} result
 * @returns {Record<string, unknown>}
 */
function shapeResult(action, datasetId, record, result, limit) {
  const data = isPlainObject(result.data) ? result.data : {}
  const warnings = Array.isArray(result.warnings) ? result.warnings.map(String) : []
  void record
  void warnings

  if (action === 'object_ids') {
    const all = Array.isArray(data.ids) ? data.ids.map(String) : []
    const total = typeof data.total === 'number' ? data.total : all.length
    const truncated = limit !== null && all.length > limit
    const ids = truncated ? all.slice(0, limit) : all
    return {
      action,
      dataset: datasetId,
      idKind: typeof data.idKind === 'string' ? data.idKind : 'basin',
      ids,
      total,
      truncated,
      hints: truncated ? [`结果已按 limit=${limit} 截断（实际 ${all.length} 条，共 ${total} 条）。`] : [],
    }
  }

  if (action === 'attributes') {
    const rows = Array.isArray(data.data) ? data.data : []
    return {
      action,
      dataset: datasetId,
      gageIds: Array.isArray(data.gageIds) ? data.gageIds.map(String) : rows.map((item) => String(/** @type {any} */ (item).basinId ?? '')),
      variables: Array.isArray(data.variables) ? data.variables.map(String) : [],
      units: isPlainObject(data.units) ? data.units : {},
      data: rows.map(normalizeAttributeItem),
      hints: rows.length === 0 ? ['该数据集没有可读的属性行。'] : [],
    }
  }

  if (action === 'area') {
    const rows = Array.isArray(data.data) ? data.data : []
    return {
      action,
      dataset: datasetId,
      data: rows.map((raw) => ({
        basinId: String(/** @type {any} */ (raw).basinId ?? ''),
        area_km2: nullableNumber(/** @type {any} */ (raw).area_km2),
      })),
      hints: [],
    }
  }

  if (action === 'mean_prcp') {
    const rows = Array.isArray(data.data) ? data.data : []
    const converted = data.converted === true
    /** @type {string[]} */
    const hints = []
    if (!converted) {
      // 两种"没换算"要区分：camels 等 hydrodataset 家族的 `p_mean` **原生就是 mm/d**
      // （请求 mm/d 时上游直接 return，注释 "No conversion needed"）；caravan 族则是
      // 完全忽略 unit 参数。早先一律写成"caravan 族忽略 unit"，对 CAMELS 是错误归因。
      const requested = String(data.unit ?? 'mm/d')
      hints.push(
        `该数据集的上游实现这次没有做单位换算：${requested === 'mm/d'
          ? '请求的就是 mm/d，而上游这份属性本身就是 mm/d（原生单位，无需换算）'
          : `请求的是 ${requested}，但上游没有按它变换（caravan 族直接忽略 unit 参数）`}。`
          + '返回值量纲来自数据文件本身，已在 converted:false 标明，别按其他单位解读。',
      )
    }
    return {
      action,
      dataset: datasetId,
      unit: typeof data.unit === 'string' ? data.unit : 'mm/d',
      converted,
      data: rows.map((raw) => ({
        basinId: String(/** @type {any} */ (raw).basinId ?? ''),
        mean_prcp: nullableNumber(/** @type {any} */ (raw).mean_prcp),
      })),
      hints,
    }
  }

  if (action === 'station_info') {
    const rows = Array.isArray(data.stations) ? data.stations : []
    /** @type {Map<string, {id: string, name: string|null, lat: number|null, lon: number|null, basinId: string}>} */
    const seen = new Map()
    for (const raw of rows) {
      const entry = /** @type {any} */ (raw)
      const id = String(entry.id ?? '')
      const basinId = String(entry.basinId ?? '')
      if (id === '') continue
      const key = `${id}\u0000${basinId}`
      if (seen.has(key)) continue
      seen.set(key, {
        id,
        name: typeof entry.name === 'string' ? entry.name : null,
        lat: nullableNumber(entry.lat),
        lon: nullableNumber(entry.lon),
        basinId,
      })
    }
    const stations = [...seen.values()]
    return {
      action,
      dataset: datasetId,
      stations,
      total: stations.length,
      hints: stations.length === 0 ? ['该数据集没有站点映射信息。'] : [],
    }
  }

  if (action === 'tg_info') {
    const nodes = isPlainObject(data.nodes) ? data.nodes : {}
    const total = typeof nodes.total === 'number' ? nodes.total : 0
    return {
      action,
      dataset: datasetId,
      nodes: {
        total,
        types: isPlainObject(nodes.types) ? nodes.types : { outlet: 0, source: 0 },
      },
      hints: total === 0 ? ['该数据集的拓扑数据为空（节点数为 0）。'] : [],
    }
  }

  // crd_info
  const reservoirs = Array.isArray(data.reservoirs) ? data.reservoirs : []
  return {
    action,
    dataset: datasetId,
    reservoirs: reservoirs.map((raw) => {
      const entry = /** @type {any} */ (raw)
      return {
        id: String(entry.id ?? ''),
        name: typeof entry.name === 'string' ? entry.name : null,
        capacity_m3: nullableNumber(entry.capacity_m3),
      }
    }),
    total: reservoirs.length,
    hints: reservoirs.length === 0 ? ['该数据集没有水库信息。'] : [],
  }
}

/**
 * @param {any} item
 * @returns {{basinId: string, attrs: Record<string, unknown>}}
 */
function normalizeAttributeItem(item) {
  const source = isPlainObject(item) ? item : {}
  const attrs = isPlainObject(source.attrs) ? source.attrs : {}
  /** @type {Record<string, unknown>} */
  const normalized = {}
  for (const [key, value] of Object.entries(attrs)) {
    normalized[key] = typeof value === 'number' ? value : value === null ? null : String(value)
  }
  return { basinId: String(source.basinId ?? ''), attrs: normalized }
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function nullableNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/* ------------------------------------------------------------------ *
 * 校验
 * ------------------------------------------------------------------ */

/**
 * 取 `gage_ids` / `basin_ids` / `station_ids` 中的选择条件（都接受）。
 *
 * 七个 action 的对象维名不统一（basin / station / STCD），因此参数名也允许
 * 三种写法；同时给两种 → INVALID_INPUT（避免"到底按哪个过滤"的歧义）。
 *
 * @param {Record<string, unknown>} params
 * @returns {{ids: string[]|null, variables: string[]|null}}
 */
function pickSelection(params) {
  const basinIds = readIdList(params, 'gageIds')
  const stationIds = readIdList(params, 'stationIds')
  if (basinIds !== null && stationIds !== null) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      '不要同时给 gageIds 与 stationIds（无法判断按哪个过滤）。',
      { details: { hint: '流域类数据集用 gageIds，站点类数据集用 stationIds。' } },
    )
  }
  const variables = readIdList(params, 'variables')
  return { ids: basinIds ?? stationIds, variables }
}

/**
 * @param {Record<string, unknown>} params
 * @param {string} key
 * @returns {string[]|null}
 */
function readIdList(params, key) {
  const raw = params[key]
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `参数 ${key} 必须是字符串数组。`)
  }
  const ids = raw.map((item) => String(item).trim())
  if (ids.some((item) => item === '')) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `参数 ${key} 里不能有空字符串。`)
  }
  return ids.length === 0 ? null : ids
}

/**
 * @param {unknown} raw
 * @returns {string[]}
 */
function assertVariables(raw) {
  const variables = readIdList({ variables: raw }, 'variables')
  if (variables === null) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'attributes 必须提供 variables（要取哪些属性列）。',
      { details: { hint: '先看 hydro_dataset {action:"status"} 返回的 variables，或用 area / mean_prcp 走专用 action。' } },
    )
  }
  return variables
}

/**
 * 年均降水的目标单位（上游只认这五个）。
 *
 * @param {unknown} raw
 * @returns {string}
 */
function normalizePrcpUnit(raw) {
  if (raw === undefined || raw === null || raw === '') return 'mm/d'
  const unit = String(raw).trim()
  const allowed = ['mm/d', 'mm/h', 'mm/3h', 'mm/8d', 'mm/M']
  if (!allowed.includes(unit)) {
    throw new HydroToolError(ERROR_CODES.UNIT_MISMATCH, `不支持的目标单位 ${unit}。`, {
      details: { hint: `可用单位：${allowed.join(' / ')}` },
    })
  }
  return unit
}

/**
 * 解析 `limit`（只用于 object_ids 截断）。
 *
 * @param {unknown} raw
 * @returns {number|null}
 */
function readLimit(raw) {
  if (raw === undefined || raw === null) return null
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'limit 必须是正整数。')
  }
  return value
}

/**
 * @param {unknown} raw
 * @returns {'object_ids'|'attributes'|'area'|'mean_prcp'|'station_info'|'tg_info'|'crd_info'}
 */
function assertAction(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (trimmed !== '' && /** @type {readonly string[]} */ (CATALOG_ACTIONS).includes(trimmed)) {
    return /** @type {any} */ (trimmed)
  }
  throw new HydroToolError(
    ERROR_CODES.INVALID_INPUT,
    `未知 action "${typeof raw === 'string' ? raw : String(raw)}"。`,
    { details: { hint: `可用 action：${CATALOG_ACTIONS.join(' / ')}` } },
  )
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function assertDatasetId(raw) {
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (id === '') {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      '必须提供 dataset（已登记的数据集 id）。',
      { details: { hint: '用 hydro_dataset {action:"list"} 看已登记的数据集。' } },
    )
  }
  return id
}

/**
 * 取登记表记录；没登记就报错（不猜路径）。
 *
 * @param {CatalogDeps} deps
 * @param {string} datasetId
 * @returns {Promise<any>}
 */
async function requireRecord(deps, datasetId) {
  const result = await readDatasetRecord(deps.io, deps.config.registryDir, datasetId)
  if (result.ok === true) {
    return result.record
  }
  if (result.reason === 'corrupt') {
    throw new HydroToolError(
      ERROR_CODES.DATA_PARSING_FAILED,
      `数据集 ${datasetId} 的登记表损坏，无法读取。`,
      {
        details: {
          hint: '用 hydro_dataset {action:"register_local"} 重新登记同一目录可以修复登记表。',
        },
      },
    )
  }
  throw new HydroToolError(
    ERROR_CODES.INVALID_INPUT,
    `数据集 ${datasetId} 尚未登记。`,
    {
      details: {
        hint: '先登记：hydro_dataset {action:"register_local", id:"<数据集id>", reader:"selfmade", '
          + 'path:"<绝对路径>", timeUnit:"1D"}；或用 hydro_dataset {action:"list"} / '
          + 'hydro_workspace {action:"datasets"} 查看已登记的数据集。',
      },
    },
  )
}

/**
 * 调 Python 并校验返回形状。
 *
 * @param {CatalogDeps} deps
 * @param {Record<string, unknown>} request
 * @param {string} action
 * @returns {Promise<{data: Record<string, unknown>, warnings: string[]}>}
 */
async function callPython(deps, request, action) {
  if (typeof deps.invoke !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      '读取元数据需要 Python 环境，但当前调用器未接线。',
      { details: { hint: '先用 hydro_workspace {action:"ensure"} 准备环境。' } },
    )
  }
  let result
  try {
    result = await deps.invoke('python/dataset_ops.py', request, { operation: `catalog_${action}` })
  } catch (error) {
    // 超时是这里最需要上下文的错误：盲测里用户只看到"执行超时（900000ms），未取得结果"，
    // 既不知道扫的是哪个目录，也不知道下一步该做什么。
    if (error instanceof HydroToolError && error.code === ERROR_CODES.TIMEOUT) {
      throw new HydroToolError(
        ERROR_CODES.TIMEOUT,
        `${error.message}（动作 ${action}，数据集 ${String(request.datasetId ?? '')}）`,
        {
          retryable: true,
          details: {
            ...(error.details ?? {}),
            dataRoot: String(request.uri ?? ''),
            hints: [
              `枚举流域要构造上游 reader 并扫描数据根 ${String(request.uri ?? '')}；目录很大时会变慢。`,
              '如果数据根指错了层级，用 hydro_dataset 的 register_local 重新登记同一个路径，插件会自动修正层级。',
              '只想先试通链路时，可以先用 limit 取前若干个流域；limit 在枚举之后生效，不能缩短扫描时间。',
            ],
          },
        },
      )
    }
    throw error
  }
  return {
    data: isPlainObject(result?.data) ? result.data : {},
    warnings: Array.isArray(result?.warnings) ? result.warnings : [],
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
