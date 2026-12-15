// @ts-check
/**
 * 率定能力域的静态目录：模型、算法、目标函数。
 *
 * 为什么这些是**字面量常量**而不是运行时从上游读：
 * - DSH 的 enum 只能在注册期求值，工具参数里的 `model` 枚举必须写成字面量；
 * - `list` 是「选择题」的数据源，不该为了列清单去起一个 1.5 秒的 Python 进程；
 * - 上游 `MODEL_DICT` 若漂移，由 `test/python/test_model_info.py` 交叉校验兜住
 *   （它直接 import 上游，逐个比对 id/参数个数）。
 *
 * 事实来源（hydromodel 0.4.0，2026-12-04 实测）：
 * - `MODEL_DICT` 14 个注册名，`MODEL_PARAM_DICT` 只有 11 个有参数范围；
 * - `xaj` 与 `xaj_mz` 是同一个函数对象，靠 `name=` 分流；
 * - `xaj_slw` 是唯一返回 m³/s 的模型，插件 v1 不暴露；
 * - 参数名顺序即 `param_range` 顺序，率定向量必须按这个顺序（禁 sorted）。
 */

/**
 * @typedef {'no-param-range'|'incompatible-signature'|'output-unit-m3s'} ExcludedReason
 * @typedef {{
 *   id: string,
 *   nParams: number|null,
 *   timeUnits: readonly string[],
 *   calibratable: boolean,
 *   excludedReason: ExcludedReason|null,
 *   summary: string
 * }} ModelEntry
 * @typedef {{id: string, name: string, params: Record<string, number>, summary: string}} AlgorithmEntry
 * @typedef {{id: string, maximize: boolean, resolved: string}} LossEntry
 */

/** 14 个注册名 —— 与上游 `MODEL_DICT` 一一对应。 @type {readonly ModelEntry[]} */
export const MODELS = Object.freeze([
  {
    id: 'xaj',
    nParams: 15,
    timeUnits: ['1D', '1H'],
    calibratable: true,
    excludedReason: null,
    summary: '新安江模型（15 参数），上游主力模型，日/小时步长都能跑',
  },
  {
    id: 'xaj_mz',
    nParams: 15,
    timeUnits: ['1D', '1H'],
    calibratable: true,
    excludedReason: null,
    summary: '新安江的 mizuRoute 变体（15 参数，CSL 换成 A/THETA），与 xaj 同一实现',
  },
  { id: 'gr1a', nParams: 1, timeUnits: ['1Y'], calibratable: true, excludedReason: null, summary: '按完整自然年汇总输入，使用 SCE-UA 率定。' },
  { id: 'gr2m', nParams: 2, timeUnits: ['1M'], calibratable: true, excludedReason: null, summary: '按完整自然月汇总输入，使用 SCE-UA 率定。' },
  { id: 'gr3j', nParams: 3, timeUnits: ['1D'], calibratable: true, excludedReason: null, summary: 'GR3J（3 参数）' },
  { id: 'gr4j', nParams: 4, timeUnits: ['1D'], calibratable: true, excludedReason: null, summary: 'GR4J（4 参数），国际上最常用的日模型之一，单次模拟最快' },
  { id: 'gr5j', nParams: 5, timeUnits: ['1D'], calibratable: true, excludedReason: null, summary: 'GR5J（5 参数）' },
  { id: 'gr6j', nParams: 6, timeUnits: ['1D'], calibratable: true, excludedReason: null, summary: 'GR6J（6 参数），GR 系列最完整版本' },
  { id: 'hymod', nParams: 5, timeUnits: ['1D'], calibratable: true, excludedReason: null, summary: 'HYMOD（5 参数），经典概念性模型，首调较慢（JIT 编译）' },
  {
    id: 'dhf',
    nParams: 18,
    timeUnits: ['1D'],
    calibratable: true,
    excludedReason: null,
    summary: '大伙房模型（18 参数），需要额外提供 mainRiverLength 与 basinArea',
  },
  {
    id: 'semi_xaj',
    nParams: null,
    timeUnits: [],
    calibratable: false,
    excludedReason: 'no-param-range',
    summary: '半分布式新安江：无参数范围表，且签名要求 attributes/topo 等 7 个位置参数',
  },
  {
    id: 'unit_hydrograph',
    nParams: null,
    timeUnits: [],
    calibratable: false,
    excludedReason: 'incompatible-signature',
    summary: '单位线汇流模块：输入是汇流单位线而非降水序列，签名与概念性模型不同构',
  },
  {
    id: 'categorized_unit_hydrograph',
    nParams: null,
    timeUnits: [],
    calibratable: false,
    excludedReason: 'incompatible-signature',
    summary: '分类单位线汇流模块：同上，且 params 是分类型 dict',
  },
  {
    id: 'xaj_slw',
    nParams: 26,
    timeUnits: ['3H'],
    calibratable: false,
    excludedReason: 'output-unit-m3s',
    summary: '新安江+汇流（26 参数）：唯一直接输出 m³/s 的模型，需专门逆换算，v1 不暴露',
  },
])

/** 可率定模型 id（顺序同 MODELS）。 @type {readonly string[]} */
export const CALIBRATABLE_MODEL_IDS = Object.freeze(MODELS.filter((m) => m.calibratable).map((m) => m.id))

/** 3 种算法。SCE-UA 默认 ngs=20，rep 由参数个数推导（见 defaultAlgorithmParams）。 @type {readonly AlgorithmEntry[]} */
export const ALGORITHMS = Object.freeze([
  {
    id: 'SCE_UA',
    name: 'SCE-UA',
    params: { ngs: 20, kstop: 10, peps: 0.1, percento: 0.1, seed: 1234 },
    summary: '洗牌复合形演化算法，全局搜索，率定首选；参数少时很快，xaj 这种 15 参数的模型用默认预算约 15 分钟',
  },
  {
    id: 'GA',
    name: '遗传算法',
    params: { pop_size: 80, n_generations: 50, cx_prob: 0.7, mut_prob: 0.2, seed: 1234 },
    summary: 'DEAP 遗传算法；需要额外安装 deap（可选包），比 SCE-UA 更快但更依赖随机种子',
  },
  {
    id: 'scipy',
    name: 'scipy.optimize.minimize',
    params: { method: 'SLSQP', max_iterations: 500, ftol: 1e-6, gtol: 1e-5 },
    summary: '局部优化，快但容易停在局部最优，只适合在已有好初值时微调',
  },
])

/** 6 个用户面目标函数。 @type {readonly LossEntry[]} */
export const LOSSES = Object.freeze([
  { id: 'NSE', maximize: true, resolved: 'neg_nashsutcliffe' },
  { id: 'KGE', maximize: true, resolved: 'neg_kge' },
  { id: 'LOGNSE', maximize: true, resolved: 'neg_lognashsutcliffe' },
  { id: 'RMSE', maximize: false, resolved: 'RMSE' },
  { id: 'MSE', maximize: false, resolved: 'spotpy_mse' },
  { id: 'MAE', maximize: false, resolved: 'spotpy_mae' },
])

/** 插件内部口径：深度/时间步。 @type {readonly string[]} */
export const DEPTH_UNITS = Object.freeze(['mm/d', 'mm/h', 'mm/3h', 'mm/8d', 'mm/M'])

/** SCE-UA 的预算下限：burn-in 要评估 `(2*n_params+1)*ngs` 个个体，`rep` 不够就退化成抽样。 */
export const MIN_SPE = 1

/** 单个模型的默认参数个数（不可率定的返回 null）。 @param {string} id */
export function nParamsOf(id) {
  const entry = MODELS.find((m) => m.id === id)
  return entry ? entry.nParams : null
}

/**
 * 默认算法参数。SCE-UA 的 `rep` 由参数个数推导：
 * 必须满足 `(2*n+1)*ngs <= rep`，否则上游 burn-in 会把预算吃光、退化为纯抽样（不报错）。
 * @param {string} algorithmId
 * @param {number|null} nParams
 * @returns {Record<string, number|string>}
 */
export function defaultAlgorithmParams(algorithmId, nParams) {
  const found = ALGORITHMS.find((a) => a.id === algorithmId)
  if (!found) return {}
  if (algorithmId !== 'SCE_UA') return { ...found.params }
  const ngs = Number(found.params.ngs)
  // 至少给 3 轮（每轮 (2n+1)*ngs 次评估）。只给 1–2 轮时上游跑完 burn-in 就停下，
  // 返回的其实是"初始种群里最好的那个"——真机踩过：两个完全不同的流域用
  // rep=200/ngs=10 率定，返回了**一模一样**的四参数（种子相同 → 初始种群相同）。
  const perLoop = nParams === null ? 620 : (2 * nParams + 1) * ngs
  // 上限 5000：xaj 单次模拟约 0.9 s，5000 次已经是一小时量级，再多用户等不起。
  return { ...found.params, ngs, rep: Math.min(5000, Math.max(1000, 3 * perLoop)) }
}

/**
 * SCE-UA 实际能跑几轮（每轮 `(2n+1)*ngs` 次评估）。
 * @param {number|null} nParams
 * @param {Record<string, unknown>} params
 * @returns {number}
 */
export function speuLoops(nParams, params) {
  if (nParams === null) return Number.POSITIVE_INFINITY
  const ngs = Number(params.ngs ?? 20)
  const rep = Number(params.rep ?? 0)
  if (!Number.isFinite(ngs) || ngs < 2 || !Number.isFinite(rep) || rep < 1) return 0
  return Math.floor(rep / ((2 * nParams + 1) * ngs))
}

/**
 * SCE-UA 预算偏低时的提示（轮数 < 3）。合法不等于够用——这是两件事：
 * `speuBudgetProblem` 拦"根本跑不起来"，这里提示"跑起来了但基本等于没搜"。
 *
 * @param {string} algorithmId
 * @param {number|null} nParams
 * @param {Record<string, unknown>} params
 * @returns {string|null}
 */
export function speuBudgetWarning(algorithmId, nParams, params) {
  if (algorithmId !== 'SCE_UA' || nParams === null) return null
  const loops = speuLoops(nParams, params)
  if (!Number.isFinite(loops) || loops >= 3) return null
  const ngs = Number(params.ngs ?? 20)
  const rep = Number(params.rep ?? 0)
  const perLoop = (2 * nParams + 1) * ngs
  return `SCE-UA 预算偏低：rep=${rep} 只够跑 ${loops} 轮（每轮 ${perLoop} 次评估）。`
    + '轮数太少时上游几乎只做了初始抽样，返回的是"初始种群里最好的那个"——'
    + '不同流域用同一个随机种子甚至可能返回完全相同的参数。'
    + `建议 rep 至少 ${3 * perLoop}（3 轮），或把 ngs 调小。`
}

/**
 * 率定预算是否合法（`(2n+1)*ngs <= rep`）。返回 null 表示合法。
 * @param {string} algorithmId
 * @param {number|null} nParams
 * @param {Record<string, unknown>} params
 * @returns {string|null}
 */
export function speuBudgetProblem(algorithmId, nParams, params) {
  if (algorithmId !== 'SCE_UA' || nParams === null) return null
  const ngs = Number(params.ngs ?? 20)
  const rep = Number(params.rep ?? 0)
  if (!Number.isFinite(ngs) || ngs < 2) return 'SCE-UA 的 ngs 必须是 >=2 的整数。'
  if (!Number.isFinite(rep) || rep < 1) return 'SCE-UA 的 rep 必须是 >=1 的整数。'
  const needed = (2 * nParams + 1) * ngs
  if (needed > rep) {
    return `SCE-UA 预算不足：${nParams} 个参数、ngs=${ngs} 需要 rep >= ${needed}，当前 rep=${rep}。`
      + '预算不足时上游会用 burn-in 吃光 rep、退化成纯随机抽样，结果看似正常但不收敛。'
  }
  return null
}