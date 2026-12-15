// @ts-check
/**
 * tools/workspace.logic.js — `hydro_workspace` 的**纯逻辑**（specs/05）。
 *
 * 为什么单独一层（specs/README「纯核心 + 注入 I/O」）：
 *   - 本文件**零第三方 import**（只依赖仓库内零依赖的 `bridge/errors.js`），
 *     因此 `test/unit/workspace.logic.test.mjs` 能在没有 DSH、没有 Python、
 *     没有产物库的环境里跑完整的 TC-05-01…15。
 *   - `workspace.js` 只保留 `defineTool` 包装与参数 DSL，那里的 DSH import
 *     不会污染单测。
 *
 * 职责：action 校验 + 分发 + 输出组装 + hints。**不做任何 I/O**——
 * 环境、产物、数据集一律通过 `deps` 注入（见 {@link WorkspaceDeps}）。
 *
 * 返回的是 spec §2.2 的普通对象，**不是** ContentBlock：渲染属于工具层。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/workspace.logic
 */

import { ERROR_CODES, HydroToolError, isHydroToolError } from '../../../bridge/errors.js'
import { DECISION_GUIDE } from '../../../data/guidance.js'
import { ASK_USER_CATEGORIES, GUIDE_EXAMPLES, GUIDE_INTENTS } from '../../../data/onboarding.js'
import * as readersModule from '../../../data/readers.js'
import { DATASET_ACTIONS } from '../../hydrodataset/tools/dataset.logic.js'
import { ACTIONS as MODEL_GRAPH_ACTIONS } from '../../hydromodel/tools/model-graph.logic.js'

/* ------------------------------------------------------------------ *
 * 常量（单一事实来源：workspace.js 从这里取值）
 * ------------------------------------------------------------------ */

/**
 * 合法 action 枚举，顺序即文档顺序（status → ensure → list → prune → datasets）。
 * @type {readonly ['status', 'ensure', 'list', 'prune', 'datasets', 'guide']}
 */
export const WORKSPACE_ACTIONS = Object.freeze(
  /** @type {const} */ (['status', 'ensure', 'list', 'prune', 'datasets', 'guide']),
)

/**
 * 每个 action 是否可与同批其他调用并发执行（spec R10 / TC-05-14）。
 *
 * `ensure` / `prune` 会写环境与删文件，必须串行；其余是只读查询，
 * 允许并行以缩短模型的一轮等待。
 * `workspace.js` 的 `isConcurrencySafe` **必须**从这里取值，不得另写字面量。
 *
 * @type {Readonly<Record<'status'|'ensure'|'list'|'prune'|'datasets'|'guide', boolean>>}
 */
export const WORKSPACE_CONCURRENCY = Object.freeze({
  status: true,
  ensure: false,
  list: true,
  prune: false,
  datasets: true,
  guide: true,
})

/**
 * 模型可读描述（spec §2.3 的四项必备信息 + 五个 action 各一句）。
 *
 * 放在 logic 层是为了让 TC-05-15 能在零依赖测试里直接断言文案；
 * `workspace.js` 的 `defineTool({ description })` 引用同一常量，避免两处漂移。
 *
 * @type {string}
 */
export const WORKSPACE_DESCRIPTION = [
  '管理本插件的 Python 运行环境与产物库，是环境/产物相关操作的唯一入口。',
  '',
  '六个 action：',
  '- status：只读查看环境是否就绪、解释器来源、可用图种与产物占用，不会修改任何东西。',
  '- ensure：准备 Python 环境（首次约 3–8 分钟，需网络）；已就绪时立即返回、不重复安装。',
  '- list：按数据集/流域/产物类筛选历史产物，返回路径与体积，默认每页 20 条。',
  '- prune：按保留期清理过期产物，默认真删；先传 dryRun:true 可预演清单。',
  '- datasets：列出已登记的数据集（id / kind / reader / path / basinCount / timeRange）；用 hydro_dataset 登记新数据集，用 list 看产物。',
  '- guide：列出全部工具的能力清单（每个工具的 action、每个 reader 能调哪些 action、典型流程），不确定该用哪个工具或参数时先看它。',
  '',
  '产物按数据集/流域组织在 $DSH_HOME 下，不在当前工作区；工作区里只有图的镜像副本。',
  '',
  DECISION_GUIDE,
].join('\n')

/** `list` 默认每页条数。 */
const DEFAULT_LIST_LIMIT = 20

/** `list` 每页条数上限，避免大产物库把模型上下文炸掉。 */
const MAX_LIST_LIMIT = 200

/** 未提供产物类时，hint 里回显的保留策略兜底文案。 */
const RETENTION_FALLBACK = 'plot 30 天 / diagnose 90 天 / convert 7 天'

/** 环境未就绪时统一的自救提示（spec §4）。 */
const ENSURE_HINT = '调用 hydro_workspace({action:\'ensure\'}) 准备环境（约 3–8 分钟，需网络）。'

/**
 * 环境**正在准备**时的提示（specs/04 §3.5 A7）。
 *
 * 与 {@link ENSURE_HINT} 互斥：后台自动准备已经在跑，这时再让模型去
 * `ensure` 只会撞上安装锁或排一次队，纯属噪音。
 *
 * @param {ProvisioningBlock} provisioning
 * @returns {string}
 */
function provisioningHint(provisioning) {
  const stage = provisioning.stage === null ? '' : `阶段 ${provisioning.stage}，`
  if (typeof provisioning.etaSeconds === 'number' && Number.isFinite(provisioning.etaSeconds)) {
    return `Python 环境正在准备（${stage}约剩 ${provisioning.etaSeconds} 秒），无需操作，稍后重试即可。`
  }
  return `Python 环境正在准备（${stage}暂时估不出剩余时间），无需操作，稍后重试即可。`
}

/** 合法的解释器来源（spec 04 §3.1）。 */
/**
 * 解释器来源的**唯一**枚举来源。
 *
 * 必须导出并让输出 schema 复用它：曾经 schema 里手写了一份少了 `'standalone'` 的
 * 枚举，而逻辑层允许它——结果当基底是 uv/pyenv/conda 解释器时，
 * `hydro_workspace({action:'status'})` 被 harness 判成"0 个 oneOf 分支匹配"，
 * 用户彻底失去环境入口（真实端到端验证才发现的 P0）。
 */
export const BASE_SOURCES = /** @type {const} */ (['config', 'standalone', 'bundled', 'system'])

/* ------------------------------------------------------------------ *
 * 依赖契约
 * ------------------------------------------------------------------ */

/**
 * `env.status()` 的返回形状（spec 04 §2，本模块只消费不实现）。
 * @typedef {object} EnvStatus
 * @property {boolean} ready
 * @property {{ python: string|null, version: string|null, base: { python: string, version: string, source: 'config'|'standalone'|'bundled'|'system' }|null, own: boolean }} env
 * @property {{ version: string }|null} hydroutils
 * @property {{ plotKinds: string[], missing: string[], chineseFont: boolean, unknown?: true }} capabilities
 * @property {{ active: boolean, stage: string|null, percent: number, etaSeconds: number|null }|null} [provisioning]
 *   后台自动准备的进度（specs/04 §3.5 A3）；没有在准备时为 null 或省略。
 */

/**
 * `status` 输出里的准备中状态块（specs/05 §2.2）。
 * @typedef {object} ProvisioningBlock
 * @property {true} active
 * @property {string|null} stage
 * @property {number} percent
 * @property {number|null} etaSeconds
 */

/**
 * `env.ensure(opts)` 的返回形状（spec 04 §2）。
 * @typedef {object} EnvEnsureResult
 * @property {boolean} ready
 * @property {true} [busy] - 环境锁被其他会话占用。
 * @property {{ venvCreated: boolean, packagesInstalled: string[], reused: boolean }} changed
 * @property {number} elapsedMs
 * @property {string[]} [warnings]
 */

/**
 * `artifacts.list(filter)` 的返回形状。
 *
 * 契约要点：**只做过滤与总数统计，不做分页**——`limit`/`offset` 由本模块
 * 负责（TC-05-09 要求分页行为可在这层被断言）。`items` 可以乱序返回，
 * 本模块统一按 `createdAt` 倒序（R5）。
 *
 * @typedef {object} ArtifactListResult
 * @property {Array<Record<string, unknown>>} items
 * @property {number} total
 * @property {number} [skippedCorrupt] - meta 不可读、已跳过的产物数（D6）
 */

/**
 * `artifacts.prune(filter)` 的返回形状。
 * @typedef {object} ArtifactPruneResult
 * @property {string[]} removed
 * @property {number} kept
 * @property {number} bytesFreed
 */

/**
 * 注入依赖（测试注入假实现，生产由 `src/index.js` 接线）。
 *
 * 接线约定（两条最容易踩坑的地方）：
 *   1. `artifacts.list` **只过滤 + 统计总数**，不要分页、也不要用产物层的默认
 *      limit 截断；`limit`/`offset` 由本模块负责（TC-05-09 断言的就是这里的分页）。
 *      参考实现：`const r = await listArtifacts({ ...filter, limit: Number.MAX_SAFE_INTEGER }); return r`（`{items,total,skippedCorrupt}`）。
 *   2. `artifacts.prune` 必须用 `filter.retention`（已剔除 `null` / `0` 的类）判定过期，
 *      不要退回读 `config.retention`；`kept` 是"本次未删除的产物件数"，由产物层统计回传。
 *
 * @typedef {object} WorkspaceDeps
 * @property {{ dataRoot?: string, stateRoot?: string, retention?: Record<string, number|null> }} [config]
 * @property {{ status?: () => Promise<EnvStatus>, ensure?: (opts: Record<string, unknown>) => Promise<EnvEnsureResult> }} [env]
 * @property {{ list?: (filter: Record<string, unknown>) => Promise<ArtifactListResult>, prune?: (filter: Record<string, unknown>) => Promise<ArtifactPruneResult> }} [artifacts]
 * @property {{ list?: () => Promise<Array<Record<string, unknown>>> }} [datasets]
 * @property {{ collect?: () => Promise<Record<string, unknown>> }} [data] 数据层体检（specs/10 §2.5）
 */

/**
 * 规范化后的环境块（spec §2.2 的 `env`）。
 * @typedef {object} EnvBlock
 * @property {string|null} python
 * @property {string|null} version
 * @property {{ python: string, version: string, source: 'config'|'standalone'|'bundled'|'system' }|null} base
 * @property {boolean} own
 */

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

/**
 * 执行一个 `hydro_workspace` 动作。
 *
 * @param {unknown} args - 模型给出的原始入参（可能是 null / 非对象）。
 * @param {WorkspaceDeps} deps - 注入的环境层、产物层、数据集注册表与配置。
 * @returns {Promise<Record<string, any>>} spec §2.2 定义的普通对象（非 ContentBlock）。
 * @throws {HydroToolError} `INVALID_INPUT`（action 非法）、`ENV_NOT_READY`（ensure 失败）、
 *   `INTERNAL`（依赖未接线或产物层/注册表读取失败）。
 */
export async function handleWorkspaceAction(args, deps) {
  const input = isPlainObject(args) ? args : {}
  const action = assertAction(input.action)
  const safeDeps = isPlainObject(deps) ? deps : {}

  switch (action) {
    case 'status':
      return statusAction(safeDeps)
    case 'ensure':
      return ensureAction(safeDeps)
    case 'list':
      return listAction(input, safeDeps)
    case 'prune':
      return pruneAction(input, safeDeps)
    case 'datasets':
      return datasetsAction(safeDeps)
    case 'guide':
      return guideAction()
    /* c8 ignore next 2 -- assertAction 已保证不可达 */
    default:
      throw invalidAction(action)
  }
}

/* ------------------------------------------------------------------ *
 * action 校验
 * ------------------------------------------------------------------ */

/**
 * 校验并归一 `action`（R1）。
 * @param {unknown} raw
 * @returns {'status'|'ensure'|'list'|'prune'|'datasets'|'guide'}
 * @throws {HydroToolError} `INVALID_INPUT`，message 列出五个合法值。
 */
function assertAction(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (trimmed !== '' && /** @type {readonly string[]} */ (WORKSPACE_ACTIONS).includes(trimmed)) {
    return /** @type {'status'|'ensure'|'list'|'prune'|'datasets'} */ (trimmed)
  }
  throw invalidAction(raw)
}

/**
 * 构造 `INVALID_INPUT` 错误；message 与 details 都列出合法 action，方便模型自我修正。
 * @param {unknown} received
 * @returns {HydroToolError}
 */
function invalidAction(received) {
  const allowed = [...WORKSPACE_ACTIONS]
  const shown = received === undefined || received === null
    ? '（未提供）'
    : JSON.stringify(received)
  return new HydroToolError(
    ERROR_CODES.INVALID_INPUT,
    `action 必须是 ${allowed.join('、')} 之一，收到 ${shown}。`,
    {
      details: {
        allowed,
        received: received ?? null,
        hint: '先用 {"action":"status"} 查看环境状态；环境未准备时用 {"action":"ensure"}。',
      },
    },
  )
}

/* ------------------------------------------------------------------ *
 * status —— 永不抛错（R2 / TC-05-03）
 * ------------------------------------------------------------------ */

/**
 * 读取环境状态并汇总产物占用。**任何异常都降级**，绝不向模型抛错。
 * @param {WorkspaceDeps} deps
 * @returns {Promise<Record<string, any>>}
 */
async function statusAction(deps) {
  const warnings = []
  const state = await readEnvStatus(deps)
  const hints = []
  /** @type {EnvBlock} */
  let env
  /** @type {{ version: string }|null} */
  let hydroutils
  /** @type {{ plotKinds: string[], missing: string[], chineseFont: boolean, unknown?: true }} */
  let capabilities
  /** @type {ProvisioningBlock|null} */
  let provisioning = null
  let ready = false

  if (state.ok) {
    const value = /** @type {Record<string, any>} */ (state.value)
    ready = value.ready === true
    env = normalizeEnv(value.env)
    hydroutils = normalizeHydroutils(value.hydroutils)
    capabilities = normalizeCapabilities(value.capabilities, ready)
    provisioning = normalizeProvisioning(value.provisioning, ready)
    if (!ready) hints.push(provisioning === null ? ENSURE_HINT : provisioningHint(provisioning))
  } else {
    env = emptyEnv()
    hydroutils = null
    capabilities = normalizeCapabilities(null, false)
    // 异常摘要必须可见：模型与用户都要知道"为什么降级"，否则只能瞎试
    hints.push(`环境状态读取失败：${summarizeError(state.error)}。`)
    hints.push(ENSURE_HINT)
  }

  const artifacts = await summarizeArtifacts(deps, warnings)
  // 产物层的非致命问题也作为 hint 暴露，避免"统计为 0"被误读成"没有产物"
  hints.push(...warnings)

  const dataLayer = await collectDataLayerSafe(deps)
  if (dataLayer !== null && Array.isArray(dataLayer.hints)) {
    for (const hint of dataLayer.hints) if (typeof hint === 'string') hints.push(hint)
  }

  return { action: 'status', ready, env, hydroutils, capabilities, provisioning, artifacts, dataLayer, hints }
}

/**
 * 取数据层体检结果（specs/10 §2.5）。
 *
 * 失败时返回 `null` 而不是抛错：`status` 的价值就在于"环境挂了也能看到为什么"，
 * 不能因为数据层体检自己出错就把整个 status 变成失败。
 *
 * @param {WorkspaceDeps} deps
 * @returns {Promise<Record<string, any>|null>}
 */
async function collectDataLayerSafe(deps) {
  if (typeof deps.data?.collect !== 'function') return null
  try {
    const value = await deps.data.collect()
    return value !== null && typeof value === 'object' ? /** @type {Record<string, any>} */ (value) : null
  } catch {
    return null
  }
}

/**
 * 安全调用 `deps.env.status()`：把异常收成 `{ ok:false, error }`。
 * @param {WorkspaceDeps} deps
 * @returns {Promise<{ ok: true, value: unknown } | { ok: false, error: unknown }>}
 */
async function readEnvStatus(deps) {
  try {
    if (typeof deps.env?.status !== 'function') {
      return { ok: false, error: new Error('环境层未接线（缺少 deps.env.status）') }
    }
    return { ok: true, value: await deps.env.status() }
  } catch (error) {
    return { ok: false, error }
  }
}

/**
 * 汇总产物统计；失败时返回零值并把原因写入 warnings（不抛错）。
 *
 * `byDataset` 由返回的 `items` 逐条计数，`total` 用产物层给的总数——
 * 两者在产物库很大时可能不等（分页实现所致），这是有意的：total 更可信。
 *
 * @param {WorkspaceDeps} deps
 * @param {string[]} warnings - 就地追加非致命问题。
 * @returns {Promise<{ total: number, bytes: number, byDataset: Record<string, number> }>}
 */
async function summarizeArtifacts(deps, warnings) {
  try {
    if (typeof deps.artifacts?.list !== 'function') {
      warnings.push('产物层未接线（缺少 deps.artifacts.list），产物统计返回 0。')
      return { total: 0, bytes: 0, byDataset: {} }
    }
    const response = await deps.artifacts.list({ config: deps.config })
    const items = Array.isArray(response?.items) ? response.items : []
    /** @type {Record<string, number>} */
    const byDataset = {}
    let bytes = 0
    for (const item of items) {
      const size = Number(item?.bytes)
      if (Number.isFinite(size) && size > 0) bytes += size
      const dataset = typeof item?.dataset === 'string' && item.dataset !== '' ? item.dataset : '(未分类)'
      byDataset[dataset] = (byDataset[dataset] ?? 0) + 1
    }
    const total = Number.isFinite(Number(response?.total)) ? Number(response.total) : items.length
    return { total, bytes, byDataset }
  } catch (error) {
    warnings.push(`产物统计失败：${summarizeError(error)}。`)
    return { total: 0, bytes: 0, byDataset: {} }
  }
}

/* ------------------------------------------------------------------ *
 * ensure —— 幂等（R3）与锁冲突（R4）
 * ------------------------------------------------------------------ */

/**
 * 准备环境。已就绪时直接复用（不触碰安装流程），锁被占时返回 busy 而不排队。
 * @param {WorkspaceDeps} deps
 * @returns {Promise<Record<string, any>>}
 */
async function ensureAction(deps) {
  const startedAt = Date.now()
  const before = await readEnvStatus(deps)

  // R3：已就绪 → 幂等返回，绝不重复安装（TC-05-04 要求 < 200ms）
  if (before.ok && /** @type {Record<string, any>} */ (before.value).ready === true) {
    const block = environmentBlock(before)
    return {
      action: 'ensure',
      ready: true,
      changed: { venvCreated: false, packagesInstalled: [], reused: true },
      elapsedMs: Date.now() - startedAt,
      env: block.env,
      hydroutils: block.hydroutils,
      capabilities: block.capabilities,
      warnings: [],
      hints: ['环境已就绪，无需重复安装。'],
    }
  }

  if (typeof deps.env?.ensure !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      '环境未准备，且环境层未接线（缺少 deps.env.ensure），无法自动安装。',
      { details: { hint: '请以插件配置或日志方式确认环境层已装配；这是接线问题而非用户操作问题。' } },
    )
  }

  /** @type {EnvEnsureResult} */
  let result
  try {
    // force:false —— 有则接管、不覆盖（spec 04 §1 原则 3）
    result = await deps.env.ensure({ config: deps.config, force: false })
  } catch (error) {
    // "透传 04 的分类"：已是 HydroToolError 就原样抛，保留 code / retryable / details
    if (isHydroToolError(error)) throw error
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      `准备 Python 环境失败：${summarizeError(error)}。`,
      {
        retryable: true,
        cause: error,
        details: { hint: '检查网络与 pip 源后重试 ensure；反复失败请查看 state 目录下的插件日志。' },
      },
    )
  }

  const busy = result?.busy === true
  const changed = normalizeChanged(result?.changed)
  const warnings = Array.isArray(result?.warnings)
    ? result.warnings.filter((item) => typeof item === 'string')
    : []
  const elapsedMs = Number.isFinite(Number(result?.elapsedMs))
    ? Number(result.elapsedMs)
    : Date.now() - startedAt

  // busy 时环境仍未就绪：用安装前的快照即可，不必再读一次
  const state = busy ? before : await readEnvStatus(deps)
  const block = environmentBlock(state)
  const ready = busy ? false : resolveReady(state, result)

  if (!busy && !state.ok) {
    warnings.push(`环境安装已执行，但状态回读失败：${summarizeError(state.error)}。`)
  }

  const hints = []
  if (busy) {
    hints.push('另一个会话正在安装环境（已持锁），请稍后重试；重复调用不会加速安装。')
  } else if (ready) {
    hints.push('环境已准备完成，可直接使用 diagnose / plot 等工具。')
  } else {
    hints.push('环境准备未完成：查看 warnings，必要时重新调用 ensure。')
  }

  return {
    action: 'ensure',
    ready,
    ...(busy ? { busy: true } : {}),
    changed,
    elapsedMs,
    env: block.env,
    hydroutils: block.hydroutils,
    capabilities: block.capabilities,
    warnings,
    hints,
  }
}

/**
 * 判断 ensure 之后是否就绪：优先信状态回读，回读失败才退化为安装结果。
 * @param {{ ok: boolean, value?: unknown, error?: unknown }} state
 * @param {EnvEnsureResult} result
 * @returns {boolean}
 */
function resolveReady(state, result) {
  if (state.ok) return /** @type {Record<string, any>} */ (state.value).ready === true
  return result?.ready === true
}

/**
 * 把环境状态快照转成输出里的 env / hydroutils / capabilities 三段。
 * 状态不可用时返回"全未知"形态（capabilities.unknown === true）。
 * @param {{ ok: boolean, value?: unknown }} state
 * @returns {{ env: EnvBlock, hydroutils: { version: string }|null, capabilities: { plotKinds: string[], missing: string[], chineseFont: boolean, unknown?: true } }}
 */
function environmentBlock(state) {
  if (!state.ok) {
    return { env: emptyEnv(), hydroutils: null, capabilities: normalizeCapabilities(null, false) }
  }
  const value = /** @type {Record<string, any>} */ (state.value)
  return {
    env: normalizeEnv(value.env),
    hydroutils: normalizeHydroutils(value.hydroutils),
    capabilities: normalizeCapabilities(value.capabilities, value.ready === true),
  }
}

/* ------------------------------------------------------------------ *
 * list
 * ------------------------------------------------------------------ */

/**
 * 列出产物：过滤条件 AND、按 createdAt 倒序、分页（R5 / TC-05-07…09）。
 * @param {Record<string, any>} input
 * @param {WorkspaceDeps} deps
 * @returns {Promise<Record<string, any>>}
 */
async function listAction(input, deps) {
  if (typeof deps.artifacts?.list !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '产物层未接线（缺少 deps.artifacts.list），无法列出产物。',
      { details: { hint: '这是接线问题；请检查插件装配顺序。' } },
    )
  }

  const limit = normalizeLimit(input.limit)
  const offset = normalizeOffset(input.offset)
  /** @type {Record<string, any>} */
  const filter = { config: deps.config }
  const dataset = pickString(input.dataset)
  const basin = pickString(input.basin)
  const className = pickString(input.class)
  const kind = pickString(input.kind)
  if (dataset !== undefined) filter.dataset = dataset
  if (basin !== undefined) filter.basin = basin
  // 参数名是 class（JS 保留字不能作变量名），下游产物层用 className
  if (className !== undefined) filter.className = className
  if (kind !== undefined) filter.kind = kind

  /** @type {ArtifactListResult} */
  let response
  try {
    response = await deps.artifacts.list(filter)
  } catch (error) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `读取产物库失败：${summarizeError(error)}。`,
      { cause: error, details: { hint: '检查 dataRoot 是否可读，或先用 status 查看产物统计。' } },
    )
  }

  const all = (Array.isArray(response?.items) ? response.items : [])
    .map(normalizeListItem)
    .sort(byCreatedAtDesc)
  const total = Number.isFinite(Number(response?.total)) ? Number(response.total) : all.length
  const items = all.slice(offset, offset + limit)

  // 元数据损坏的产物被跳过（不报错），但必须让用户知道少了东西、以及怎么处理。
  // 否则用户只会看到"产物总数为 0"，然后被提示"先运行 diagnose 或 plot"（用户实测的 D6）。
  const skippedCorruptRaw = Number(response?.skippedCorrupt)
  const skippedCorrupt = Number.isFinite(skippedCorruptRaw) && skippedCorruptRaw > 0
    ? Math.trunc(skippedCorruptRaw)
    : 0

  const hints = []
  if (items.length === 0) {
    hints.push('当前过滤条件下没有产物。指标结果不落产物（只返回数值）；产物目前来自 plot 与 convert。')
  } else {
    const remaining = total - offset - items.length
    if (remaining > 0) hints.push(`还有 ${remaining} 条未显示，用 offset=${offset + items.length} 继续翻页。`)
  }
  if (skippedCorrupt > 0) {
    hints.push(
      `另有 ${skippedCorrupt} 个产物的元数据（meta.json）损坏，已跳过；`
        + '运行 hydro_workspace({action:"prune"}) 可隔离损坏目录，'
        + '或对对应产物加 force:true 重新生成。',
    )
  }

  /** @type {Record<string, any>} */
  const result = { action: 'list', items, total, offset, limit, hints }
  if (skippedCorrupt > 0) result.skippedCorrupt = skippedCorrupt
  return result
}

/**
 * 产物摘要归一：只保留 spec §2.2 列出的八个字段，多余信息不进模型上下文。
 * @param {unknown} item
 * @returns {{ artifactId: string, dataset: string, basins: string[], class: string, kind: string, createdAt: string, path: string, bytes: number }}
 */
function normalizeListItem(item) {
  const value = /** @type {Record<string, any>} */ (isPlainObject(item) ? item : {})
  // 产物层历史上用过 className，这里两种写法都接
  const className = value.class ?? value.className
  const bytes = Number(value.bytes)
  return {
    artifactId: asString(value.artifactId),
    dataset: asString(value.dataset),
    basins: asStringArray(value.basins),
    class: asString(className),
    kind: asString(value.kind),
    createdAt: asString(value.createdAt),
    path: asString(value.path),
    bytes: Number.isFinite(bytes) ? bytes : 0,
  }
}

/**
 * 按 createdAt 倒序（新→旧）。无法解析的时间按 0 处理，保持稳定排序。
 * @param {{ createdAt: string }} left
 * @param {{ createdAt: string }} right
 * @returns {number}
 */
function byCreatedAtDesc(left, right) {
  return toTimestamp(right.createdAt) - toTimestamp(left.createdAt)
}

/**
 * @param {string} value
 * @returns {number}
 */
function toTimestamp(value) {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/* ------------------------------------------------------------------ *
 * prune
 * ------------------------------------------------------------------ */

/**
 * 清理过期产物（R6 / R7）。
 *
 * 关键安全点：`ttlDays` 为 `null`（以及 `0` = 永不删除）的类**在传参前就被剔除**，
 * 产物层永远看不到它们——即使产物层自身实现有漏洞，也不会误删用户成果。
 *
 * @param {Record<string, any>} input
 * @param {WorkspaceDeps} deps
 * @returns {Promise<Record<string, any>>}
 */
async function pruneAction(input, deps) {
  if (typeof deps.artifacts?.prune !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '产物层未接线（缺少 deps.artifacts.prune），无法清理产物。',
      { details: { hint: '这是接线问题；请检查插件装配顺序。' } },
    )
  }

  const dryRun = input.dryRun === true
  const retention = normalizeRetention(deps.config?.retention)
  /** @type {Record<string, number>} */
  const prunableRetention = {}
  /** @type {string[]} */
  const prunableClasses = []
  for (const [name, days] of Object.entries(retention)) {
    if (typeof days === 'number' && Number.isFinite(days) && days > 0) {
      prunableRetention[name] = days
      prunableClasses.push(name)
    }
  }

  const requested = pickString(input.class)
  if (requested !== undefined && !prunableClasses.includes(requested)) {
    // 显式点名一个永不删除/未知的类：直接跳过，不惊动产物层
    const configured = Object.hasOwn(retention, requested)
    const reason = configured
      ? `产物类 ${requested} 配置为永不自动删除（ttlDays 为 ${retention[requested] === null ? 'null' : '0'}），已跳过。`
      : `未知产物类 ${requested}；可清理的类：${prunableClasses.join('、') || '无'}。`
    return { action: 'prune', dryRun, removed: [], kept: 0, bytesFreed: 0, hints: [reason] }
  }

  /** @type {Record<string, any>} */
  const filter = {
    config: deps.config,
    dryRun,
    retention: prunableRetention,
    classes: prunableClasses,
  }
  const dataset = pickString(input.dataset)
  if (dataset !== undefined) filter.dataset = dataset
  if (requested !== undefined) filter.className = requested

  /** @type {ArtifactPruneResult} */
  let response
  try {
    response = await deps.artifacts.prune(filter)
  } catch (error) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `清理产物失败：${summarizeError(error)}。`,
      { cause: error, details: { hint: '可先用 dryRun:true 预演，确认范围后再删除。' } },
    )
  }

  const removed = Array.isArray(response?.removed)
    ? response.removed.filter((item) => typeof item === 'string')
    : []
  const kept = Number.isFinite(Number(response?.kept)) ? Number(response.kept) : 0
  const bytesFreed = Number.isFinite(Number(response?.bytesFreed)) ? Number(response.bytesFreed) : 0

  const hints = []
  if (removed.length === 0) {
    hints.push(`没有超期产物（保留策略：${describeRetention(prunableRetention)}）。`)
  } else if (dryRun) {
    hints.push(`dryRun 预演：列出 ${removed.length} 件待删产物，未删除任何文件；去掉 dryRun 重试即会删除并释放约 ${bytesFreed} 字节。`)
  } else {
    hints.push(`已删除 ${removed.length} 件产物，释放 ${bytesFreed} 字节；按保留策略保留 ${kept} 件。`)
  }

  return { action: 'prune', dryRun, removed, kept, bytesFreed, hints }
}

/**
 * 读取保留策略，键序保持配置顺序（hint 里的顺序因此稳定可读）。
 * @param {unknown} raw
 * @returns {Record<string, number|null>}
 */
function normalizeRetention(raw) {
  if (!isPlainObject(raw)) return {}
  /** @type {Record<string, number|null>} */
  const result = {}
  for (const [name, value] of Object.entries(raw)) {
    if (value === null || value === undefined) {
      result[name] = null
      continue
    }
    const days = Number(value)
    result[name] = Number.isFinite(days) ? days : null
  }
  return result
}

/**
 * 生成保留策略文案，如 `plot 30 天 / diagnose 90 天 / convert 7 天`。
 * @param {Record<string, number>} retention
 * @returns {string}
 */
function describeRetention(retention) {
  const parts = Object.entries(retention).map(([name, days]) => `${name} ${days} 天`)
  return parts.length > 0 ? parts.join(' / ') : RETENTION_FALLBACK
}

/* ------------------------------------------------------------------ *
 * datasets
 * ------------------------------------------------------------------ */

/**
 * 列已登记数据集。注册表为空时返回空数组 + 说明，不报错（R8 / TC-05-13）。
 * @param {WorkspaceDeps} deps
 * @returns {Promise<Record<string, any>>}
 */
/**
 * `guide`：一次把"有哪些工具、每个工具能做什么、什么数据能用哪些动作"列全。
 *
 * 存在理由（用户明确要求「确定性交给 agent、不要让模型猜」）：模型第一次接触
 * 这套工具时，参数含义、action 与数据集的搭配都属于**可枚举的事实**，不应该
 * 靠试错或推测。返回体同时是"给用户的选择题"的选项来源——模型可以把它整理成
 * 三五个选项问用户，而不是让用户填空。
 *
 * @returns {Record<string, any>}
 */
function guideAction() {
  const { PUBLIC_READERS, SELFMADE_READERS, actionsForReader, kindForReader } = readersModule
  /** @type {Array<{reader: string, kind: string}>} */
  const readers = [...PUBLIC_READERS, ...SELFMADE_READERS]
    .sort()
    .map((reader) => ({ reader, kind: String(kindForReader(reader) ?? '') }))
    .map((item) => ({
      reader: item.reader,
      kind: item.kind,
      actions: actionsForReader(item.reader),
    }))

  return {
    action: 'guide',
    tools: [
      {
        name: 'hydro_dataset',
        purpose: '登记、下载与管理数据集，查看目录大小与地图，执行完整性及逐流域可用性核查',
        actions: [...DATASET_ACTIONS],
        startWith: '先 list 查看登记；用 check_integrity 查文件，用 check_usability 逐流域查三项时序',
      },
      {
        name: 'hydro_catalog',
        purpose: '查元数据：流域/站点清单、属性列、面积、年均降水、站点映射、河网、水库',
        actions: ['object_ids', 'attributes', 'area', 'mean_prcp', 'station_info', 'tg_info', 'crd_info'],
        startWith: '先 object_ids 拿到 id，再按需查 area / attributes / mean_prcp',
      },
      {
        name: 'hydro_series',
        purpose: '把时序读成 CSV 产物（可再喂给 inspect / diagnose / plot）',
        actions: ['read_ts', 'read_multi', 'read_forecast', 'read_station_ts', 'read_grdc', 'read_rsvr_inflow'],
        startWith: 'read_ts 最常用；跨数据集用 read_multi；其余动作按 reader 选',
      },
      {
        name: 'hydro_inspect',
        purpose: '数据体检：行数、步长、缺测率、极值、异常（不改数据）',
        actions: [],
        startWith: '拿到任何 CSV/内联/dataset 形态的数据，先跑一次 inspect',
      },
      {
        name: 'hydro_diagnose',
        purpose: '算 NSE / KGE / RMSE / Bias / ubRMSE / Corr / R2 / FHV / FLV',
        actions: [],
        startWith: '给 observed + simulated 两条序列，metrics 可子集',
      },
      {
        name: 'hydro_plot',
        purpose: '出图：时序、降水-径流、散点、箱线、ECDF、热图、FDC、地图',
        actions: ['timeseries', 'rainfall_runoff', 'scatter', 'box', 'ecdf', 'heatmap', 'fdc', 'map'],
        startWith: 'kind 决定图种；layout 不填默认 auto（不超过 4 条就叠加）',
      },
      {
        name: 'hydro_qc',
        purpose: '质检与修复：定位缺测段/恒定段/尖峰/哨兵/越界/时间异常，按策略修复并落干净序列',
        actions: ['check', 'clean'],
        startWith: "先 action:'check' 看问题；确定要修再用 action:'clean'（默认 fix:'mask'）",
      },
      {
        name: 'hydro_model',
        purpose: '查询内置和已接入的水文模型、参数范围、率定算法、目标函数及运行依赖',
        actions: ['list', 'describe', 'check'],
        startWith: "action:'list' 把模型摆给用户选；再 describe 看参数范围",
      },
      {
        name: 'hydro_calibrate',
        purpose: '在训练期率定模型参数：给 dataset/basinId/训练期/测试期，产最佳参数 + 指标，产物永久保留',
        actions: [],
        startWith: "先 hydro_model list 选模型；不熟算法就用默认 SCE_UA",
      },
      {
        name: 'hydro_simulate',
        purpose: '用参数（或率定结果）跑一遍模型，得模拟流量序列（可存 mm/d 或 m^3/s）',
        actions: [],
        startWith: '临时试算给 parameters；接率定产物给 fromCalibration',
      },
      {
        name: 'hydro_evaluate',
        purpose: '用率定参数在验证期跑一遍并算 NSE/KGE/RMSE，指标口径与 hydro_diagnose 一致',
        actions: [],
        startWith: 'fromCalibration 指向 hydro_calibrate 返回的 artifacts[].path',
      },
      {
        name: 'hydro_model_graph',
        purpose: '模型解析（开发中）：查方程与参数依赖、转换/导出材料、接入外部模型并核对径流',
        actions: [...MODEL_GRAPH_ACTIONS],
        startWith: '先 capabilities 查语法/时步/示例；再 inspect / parse / diagnose 看缺口',
      },
      {
        name: 'hydro_convert',
        purpose: '量纲换算：流量 m^3/s ↔ 径流深 mm/d，面积换算',
        actions: [],
        startWith: '跨量纲（体积流量 ↔ 深度）必须给 area',
      },
      {
        name: 'hydro_workspace',
        purpose: '环境与产物管理：状态、装环境、列产物、清理、列数据集、本清单',
        actions: ['status', 'ensure', 'list', 'prune', 'datasets', 'guide'],
        startWith: '不确定就调 guide；环境没装好用 ensure',
      },
    ],
    readers,
    workflow: [
      '1. hydro_dataset register_local 登记数据目录（公开数据集省略 path，默认 <datasetsDir>/<id>）',
      '2. hydro_dataset status 看登记与读取能力；check_integrity 查文件，check_usability 查全部流域',
      '3. hydro_catalog object_ids 拿到要分析的流域或站点 id',
      '4. hydro_series read_ts 读成 CSV（或直接在 plot/inspect/diagnose 里用 dataset 形态）',
      '5. hydro_plot / hydro_diagnose / hydro_inspect / hydro_qc 消费数据',
      '6. （可选）hydro_model list/describe 选模型与看参数范围',
      '7. hydro_calibrate 在训练期率定（产物永久保留），再 hydro_evaluate 在验证期算指标',
      '8. hydro_simulate 用参数或率定结果跑序列，结果可喂 hydro_plot / hydro_diagnose',
    ],
    intents: GUIDE_INTENTS.map((item) => ({
      intent: item.intent,
      chain: [...item.chain],
      reply: item.reply,
    })),
    canSay: [...GUIDE_EXAMPLES],
    askUserInsteadOfGuessing: [
      ...ASK_USER_CATEGORIES.map((item) => `${item}——列出候选并给每个选项附一句说明（体积/耗时/结果差别）`),
      '流域/站点 id 有多个候选时：列出前几个让用户选，不要自己挑一个',
      '变量名不确定时：先 hydro_catalog attributes 或 dataset status 的 variables，再让用户确认',
      '时间范围超出数据范围时：报告真实范围，让用户决定裁剪还是换区间',
      'kind / metrics 这类枚举参数：把可选项（guide 的 tools[].actions 或 metrics 列表）摆给用户选',
      '多个数据集都能用时：列出 dataset list 的 id 与 kind，让用户指定',
    ],
    hints: [
      '工具描述与这里的清单是同一份事实；两者冲突时以返回体为准并反馈。',
      '任何 action 用错都会得到可行动的报错（例如"该 reader 不支持 read_grdc"），但那要多花一轮——先查 guide 更快。',
    ],
  }
}

async function datasetsAction(deps) {
  if (typeof deps.datasets?.list !== 'function') {
    return {
      action: 'datasets',
      items: [],
      total: 0,
      hints: ['数据集登记表未接线；尚无已登记数据集。'],
    }
  }

  /** @type {unknown} */
  let raw
  try {
    raw = await deps.datasets.list()
  } catch (error) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `读取数据集登记表失败：${summarizeError(error)}。`,
      { cause: error, details: { hint: '检查 registryDir/datasets 是否可读；数据本身不受影响。' } },
    )
  }

  const items = (Array.isArray(raw) ? raw : []).map(normalizeDatasetItem)
  return {
    action: 'datasets',
    items,
    total: items.length,
    hints: items.length === 0
      // 措辞与实现一致：这里读的是静态仓库里的登记表，没有登记就是空。
      // 不出现里程碑代号，也不暗示"会自动登记"。
      ? ['还没有登记任何数据集。可用 hydro_dataset 的 register_local 登记本地数据目录；产物库仍可用 {action:"list"} 浏览。']
      : [],
  }
}

/**
 * 登记表记录 → `datasets` action 的对外字段（specs/05 §2.2 / specs/11 R8b）。
 *
 * **必须与 `hydro_dataset list` 同源**：两边都读 `data/registry.js`，字段集合一致，
 * 否则 agent 会看到"这里没有、那里有三个"。
 *
 * @param {unknown} item
 * @returns {{ id: string, kind: string, reader: string, path: string, basinCount: number|null, timeRange: [string, string]|null }}
 */
function normalizeDatasetItem(item) {
  const value = /** @type {Record<string, any>} */ (isPlainObject(item) ? item : {})
  /** @type {[string, string]|null} */
  let timeRange = null
  if (Array.isArray(value.timeRange) && value.timeRange.length === 2) {
    const start = asString(value.timeRange[0])
    const end = asString(value.timeRange[1])
    if (start !== '' && end !== '') timeRange = [start, end]
  }
  const basinCount = Number(value.basinCount)
  return {
    id: asString(value.id),
    kind: asString(value.kind),
    reader: asString(value.reader),
    path: asString(value.path),
    basinCount: Number.isFinite(basinCount) ? basinCount : null,
    timeRange,
  }
}

/* ------------------------------------------------------------------ *
 * 小工具：归一与摘要（全部是纯函数，便于内联复用）
 * ------------------------------------------------------------------ */

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 非空字符串原样返回，其余归一为 `undefined`（表示"未提供"）。
 * @param {unknown} value
 * @returns {string|undefined}
 */
function pickString(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * 输出契约要求字符串的字段：非字符串一律给 `''`，避免 undefined 破坏 JSON Schema。
 * @param {unknown} value
 * @returns {string}
 */
function asString(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function asStringArray(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

/**
 * 单行异常摘要：中文提示 + 原始 message，超长截断避免刷屏。
 * @param {unknown} error
 * @returns {string}
 */
function summarizeError(error) {
  const raw = error instanceof Error ? error.message : String(error)
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  const text = oneLine === '' ? '未知错误' : oneLine
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

/**
 * @returns {EnvBlock}
 */
function emptyEnv() {
  return { python: null, version: null, base: null, own: false }
}

/**
 * 归一 `env` 块；缺字段按"未知"处理（null / false），绝不臆造路径。
 * @param {unknown} raw
 * @returns {EnvBlock}
 */
function normalizeEnv(raw) {
  if (!isPlainObject(raw)) return emptyEnv()
  return {
    python: pickString(raw.python) ?? null,
    version: pickString(raw.version) ?? null,
    base: normalizeBase(raw.base),
    own: raw.own === true,
  }
}

/**
 * 归一解释器来源；source 不在枚举内时整块置 null（无法据此决策就不要展示）。
 * @param {unknown} raw
 * @returns {{ python: string, version: string, source: 'config'|'standalone'|'bundled'|'system' }|null}
 */
function normalizeBase(raw) {
  if (!isPlainObject(raw)) return null
  const python = pickString(raw.python)
  const source = pickString(raw.source)
  if (python === undefined || source === undefined) return null
  if (!/** @type {readonly string[]} */ (BASE_SOURCES).includes(source)) return null
  return {
    python,
    version: pickString(raw.version) ?? '未知',
    source: /** @type {'config'|'standalone'|'bundled'|'system'} */ (source),
  }
}

/**
 * @param {unknown} raw
 * @returns {{ version: string }|null}
 */
function normalizeHydroutils(raw) {
  if (!isPlainObject(raw)) return null
  const version = pickString(raw.version)
  return version === undefined ? null : { version }
}

/**
 * 归一能力探测结果；环境未就绪时标记 `unknown:true`，避免把"没探测"说成"不支持"。
 * @param {unknown} raw
 * @param {boolean} ready
 * @returns {{ plotKinds: string[], missing: string[], chineseFont: boolean, unknown?: true }}
 */
function normalizeCapabilities(raw, ready) {
  const value = isPlainObject(raw) ? raw : {}
  /** @type {{ plotKinds: string[], missing: string[], chineseFont: boolean, unknown?: true }} */
  const result = {
    plotKinds: asStringArray(value.plotKinds),
    missing: asStringArray(value.missing),
    chineseFont: value.chineseFont === true,
  }
  if (value.unknown === true || !ready) result.unknown = true
  return result
}

/**
 * 归一准备中状态（specs/05 §2.2）：只有 `active === true` 且环境确实未就绪时才展示。
 *
 * 归一为 null 的四种情况：环境已就绪（不展示历史进度）、没给、`active` 非 true、
 * 不是对象。这样 `status` 的输出形状始终稳定，模型不必判断 undefined。
 *
 * @param {unknown} raw
 * @param {boolean} ready
 * @returns {ProvisioningBlock|null}
 */
function normalizeProvisioning(raw, ready) {
  if (ready === true || !isPlainObject(raw) || raw.active !== true) return null
  /** @type {number|null} */
  let etaSeconds = null
  if (typeof raw.etaSeconds === 'number' && Number.isFinite(raw.etaSeconds) && raw.etaSeconds >= 0) {
    etaSeconds = Math.round(raw.etaSeconds)
  }
  return {
    active: true,
    stage: pickString(raw.stage) ?? null,
    percent: normalizePercent(raw.percent),
    etaSeconds,
  }
}

/**
 * 百分比夹到 0–100；非法值按 0（宁可显示 0% 也不显示 NaN）。
 * @param {unknown} raw
 * @returns {number}
 */
function normalizePercent(raw) {
  const value = Number(raw)
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

/**
 * @param {unknown} raw
 * @returns {{ venvCreated: boolean, packagesInstalled: string[], reused: boolean }}
 */
function normalizeChanged(raw) {
  const value = isPlainObject(raw) ? raw : {}
  return {
    venvCreated: value.venvCreated === true,
    packagesInstalled: asStringArray(value.packagesInstalled),
    reused: value.reused === true,
  }
}

/**
 * `limit` 夹到 1–200（spec §2.1）；非法值回落默认 20。
 * @param {unknown} raw
 * @returns {number}
 */
function normalizeLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_LIST_LIMIT
  const value = Math.trunc(Number(raw))
  if (!Number.isFinite(value)) return DEFAULT_LIST_LIMIT
  return Math.min(MAX_LIST_LIMIT, Math.max(1, value))
}

/**
 * `offset` 归一到 >= 0；非法值回落 0。
 * @param {unknown} raw
 * @returns {number}
 */
function normalizeOffset(raw) {
  if (raw === undefined || raw === null || raw === '') return 0
  const value = Math.trunc(Number(raw))
  if (!Number.isFinite(value) || value < 0) return 0
  return value
}
