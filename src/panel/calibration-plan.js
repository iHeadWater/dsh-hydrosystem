// @ts-check
/**
 * 率定向导的 Host 侧纯函数：时间窗派生、区间校验、预算预估、模型目录。
 *
 * 为什么放在 Host 而不是 client：
 * - 时间窗默认值必须从**登记表的真实 timeRange** 派生（绝不硬编码年代——
 *   自制数据集只有 2015–2020 时，硬编码 1980–2000 会读到空窗）；
 * - 评估次数预估的公式必须与 Python `_plan_algorithm` 同源，client 不重抄一遍
 *   （否则两边漂移，用户看到的「预计」和实际跑的对不上）。
 *
 * 这些函数零 IO、零 DSH import，可被面板与单测直接调用。
 *
 * @module dsh-hydrosystem/panel/calibration-plan
 */

import { calendarError, minimumDays, warmupDefault, shiftSteps } from '../packages/hydromodel/clock.js'
import { ALGORITHMS, LOSSES, MODELS, nParamsOf } from '../packages/hydromodel/models.js'

/** 与 run.logic.js 同口径。 */
export const MIN_TRAIN_DAYS = 365
export const MIN_TEST_DAYS = 30
export const MIN_BUILTIN_WARMUP_DAYS = 30

/**
 * 默认预热量（天）——与率定工具的 warmupLength 默认值一致。
 *
 * 训练期**之前**必须留出这么多天给预热：模型要先把状态跑起来，
 * 否则一开跑就报「训练期之前只有 0 天可用于预热」。
 */
export const DEFAULT_WARMUP_DAYS = 365

/** 与 model_run.py PRESETS 同口径（预算 = clamp(loops×R, min, max)）。 */
const PRESET_SPECS = Object.freeze({
  fast: { loops: 50, minEvals: 1000, maxEvals: 20000 },
  precise: { loops: 200, minEvals: 2000, maxEvals: 100000 },
})

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 86_400_000

/**
 * @param {string} day - YYYY-MM-DD
 * @returns {number|null} UTC 毫秒；非法日期返回 null。
 */
function dayMs(day) {
  if (typeof day !== 'string' || !DATE_PATTERN.test(day)) return null
  const parsed = new Date(`${day}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) return null
  return parsed.getTime()
}

/** @param {number} ms */
function toDay(ms) {
  return new Date(ms).toISOString().slice(0, 10)
}

/** 含两端的天数。 */
function spanDays(start, end) {
  return Math.round((end - start) / DAY_MS) + 1
}

/**
 * 校验训练/验证区间（与 run.logic.js calibrateOne 同规则）。
 * @param {unknown} trainPeriod
 * @param {unknown} testPeriod
 * @returns {{ok: true}|{ok: false, message: string}}
 */
export function validatePeriods(trainPeriod, testPeriod, step = '1D') {
  const [minTrain, minTest] = minimumDays(step)
  const pairs = [['trainPeriod', trainPeriod, minTrain, '训练期'], ['testPeriod', testPeriod, minTest, '验证期']]
  /** @type {Record<string, [number, number]>} */
  const parsed = {}
  for (const [field, value, minDays, label] of pairs) {
    if (!Array.isArray(value) || value.length !== 2) {
      return { ok: false, message: `${label}必须是 [起始日, 结束日]。` }
    }
    const start = dayMs(String(value[0]).trim())
    const end = dayMs(String(value[1]).trim())
    if (start === null || end === null) {
      return { ok: false, message: `${label}的日期必须是合法的 YYYY-MM-DD。` }
    }
    if (start > end) {
      return { ok: false, message: `${label}的起始日晚于结束日。` }
    }
    const error = calendarError(value, step)
    if (error) return { ok: false, message: error }
    const days = spanDays(start, end)
    if (days < minDays) {
      return { ok: false, message: `${label}只有 ${days} 天，至少要 ${minDays} 天。` }
    }
    parsed[String(field)] = [start, end]
  }
  if (parsed.testPeriod[0] <= parsed.trainPeriod[1]) {
    return { ok: false, message: '验证期必须晚于训练期（两段不能重叠，否则评估偏乐观）。' }
  }
  return { ok: true }
}

/**
 * 从登记表的真实 timeRange 派生默认训练/验证窗（约 70/30 切）。
 *
 * 绝不硬编码年代：timeRange 缺失或跨度不足时返回 ok:false + 原因，
 * 由界面禁用「开始率定」并提示用户手动指定，而不是给一个会读空的默认窗。
 *
 * @param {{start?: string|null, end?: string|null}|null|undefined} timeRange
 * @returns {{ok: true, trainPeriod: [string, string], testPeriod: [string, string], totalDays: number}
 *   | {ok: false, reason: string}}
 */
export function derivePeriods(timeRange, options = {}) {
  const start = timeRange && typeof timeRange.start === 'string' ? dayMs(timeRange.start) : null
  const end = timeRange && typeof timeRange.end === 'string' ? dayMs(timeRange.end) : null
  if (start === null || end === null || start > end) {
    return { ok: false, reason: '这个数据集还没有可用的时间范围，请手动指定训练期与验证期。' }
  }
  const totalDays = spanDays(start, end)
  const step = options.step ?? '1D'
  if (step !== '1D') {
    const warmupSteps = options.warmupDays ?? warmupDefault(step)
    const calendar = step === '1Y' || step === '1M'
    const tick = calendar ? step : '1D'
    const date = new Date(start)
    if (calendar) {
      if (step === '1Y') date.setUTCMonth(0, 1)
      else date.setUTCDate(1)
      if (date.getTime() < start) date.setTime(shiftSteps(date.getTime(), step, 1))
    }
    const first = shiftSteps(date.getTime(), step, warmupSteps)
    const min = step === '1Y' ? 2 : step === '1M' ? 12 : 365
    const validation = calendar ? 1 : 30
    let count = calendar ? 0 : spanDays(first, end)
    if (calendar) while (shiftSteps(first, tick, count + 1) <= end + DAY_MS) count++
    if (!Number.isFinite(first) || count < min + validation) {
      return { ok: false, reason: '预热后不足 ' + (min + validation) + (calendar ? ' 个完整日历周期。' : ' 天。') }
    }
    const split = shiftSteps(first, tick, Math.max(min, Math.min(count - validation, Math.floor(count * 0.7))))
    return { ok: true, trainPeriod: [toDay(first), toDay(split - DAY_MS)],
      testPeriod: [toDay(split), toDay(shiftSteps(first, tick, count) - DAY_MS)],
      totalDays: spanDays(start, end), warmupSteps, step }
  }
  const warmupDays = Number.isInteger(options.warmupDays) && options.warmupDays >= 0
    ? options.warmupDays
    : options.fitWarmup === true
      ? Math.min(DEFAULT_WARMUP_DAYS, Math.max(MIN_BUILTIN_WARMUP_DAYS, totalDays - MIN_TRAIN_DAYS - MIN_TEST_DAYS))
      : DEFAULT_WARMUP_DAYS

  // 数据开头这段要留给预热：训练期不能从数据集第一天开始。
  const usableStart = start + warmupDays * DAY_MS
  const usableDays = usableStart > end ? 0 : spanDays(usableStart, end)
  if (usableDays < MIN_TRAIN_DAYS + MIN_TEST_DAYS) {
    return {
      ok: false,
      reason: `数据跨度 ${totalDays} 天，留给预热 ${warmupDays} 天后只剩 ${usableDays} 天，`
        + `不够切出训练期（≥${MIN_TRAIN_DAYS} 天）与验证期（≥${MIN_TEST_DAYS} 天）。`,
    }
  }
  // 70/30，但训练期保底 365 天；验证期保底 30 天。
  let trainDays = Math.max(MIN_TRAIN_DAYS, Math.floor(usableDays * 0.7))
  if (usableDays - trainDays < MIN_TEST_DAYS) trainDays = usableDays - MIN_TEST_DAYS
  const trainEnd = usableStart + (trainDays - 1) * DAY_MS
  const testStart = trainEnd + DAY_MS
  return {
    ok: true,
    trainPeriod: [toDay(usableStart), toDay(trainEnd)],
    testPeriod: [toDay(testStart), toDay(end)],
    totalDays,
    usableDays,
    warmupDays,
  }
}

/**
 * SCE-UA 复合形个数 p（与 model_run.py `_complex_count` 同源）。
 * @param {number} nParams
 */
function complexCount(nParams) {
  return Math.max(2, Math.min(nParams + 1, 4))
}

/**
 * 启动前的评估次数预估（与 model_run.py `_plan_algorithm` 同源）。
 *
 * 只给「算多少次」，不给「等多久」——单次模拟耗时要在 Python 进程里读数据 +
 * JIT 预热后才量得到，启动前不可得（不做假进度条）。custom 档由用户自定参数，
 * 无法预估，返回 null。
 *
 * @param {string} model
 * @param {string} preset - fast | precise | custom
 * @param {string} [algorithm] - 默认 SCE_UA
 * @param {number|null} [parameterCount] - 接入模型的参数个数由清单给出
 * @returns {{plannedEvaluations: number, perLoop: number, loops: number|null, ngs: number}|null}
 */
export function estimateBudget(model, preset, algorithm = 'SCE_UA', parameterCount = nParamsOf(model)) {
  const nParams = parameterCount
  if (nParams === null) return null
  const ngs = complexCount(nParams)
  const perLoop = (2 * nParams + 1) * ngs
  if (preset === 'custom') return { plannedEvaluations: 0, perLoop, loops: null, ngs }
  const spec = PRESET_SPECS[preset === 'precise' ? 'precise' : 'fast']
  const budget = Math.max(spec.minEvals, Math.min(spec.maxEvals, spec.loops * perLoop))
  let planned = budget
  if (algorithm === 'GA') {
    const popSize = Math.max(40, Math.min(10 * nParams, 200))
    const maxGen = preset === 'precise' ? 1000 : 200
    const generations = Math.max(5, Math.min(maxGen, Math.round(budget / popSize)))
    planned = popSize * (generations + 1)
  } else if (algorithm === 'scipy') {
    const perIteration = nParams + 1
    const maxIter = preset === 'precise' ? 20000 : 2000
    const iterations = Math.max(20, Math.min(maxIter, Math.round(budget / perIteration)))
    planned = iterations * perIteration
  }
  return { plannedEvaluations: planned, perLoop, loops: spec.loops, ngs }
}

/**
 * 面板用的模型目录（纯函数，无需 venv）。
 * 可率定的排前面：gr4j「快速上手」、xaj「中文流域常用」，其余保持上游顺序。
 */
export function modelCatalog() {
  // Keep annual/monthly equations and parameter tables available without exposing a daily run.
  const visible = MODELS.filter((m) => m.calibratable)
  const excluded = MODELS.filter((m) => !visible.includes(m))
  const order = ['gr4j', 'xaj']
  const sorted = [
    ...order.map((id) => visible.find((m) => m.id === id)).filter(Boolean),
    ...visible.filter((m) => !order.includes(m.id)),
  ]
  return {
    models: sorted.map((m) => ({
      id: m.id,
      nParams: m.nParams,
      ...(!m.calibratable && { calibratable: false, reason: m.excludedReason }),
      timeUnits: Array.isArray(m.timeUnits) ? [...m.timeUnits] : [],
      summary: m.summary,
      badge: m.id === 'gr4j' ? '快速上手' : m.id === 'xaj' ? '中文流域常用' : null,
    })),
    excluded: excluded.map((m) => ({ id: m.id, summary: m.summary, reason: m.excludedReason })),
    algorithms: ALGORITHMS.map((a) => ({ id: a.id, name: a.name, summary: a.summary })),
    losses: LOSSES.map((l) => ({ id: l.id, maximize: l.maximize })),
    presets: [
      { id: 'fast', label: '快速', summary: '时间优先，约 30 分钟内出结果，适合先看看流域能不能拟合。' },
      { id: 'precise', label: '精细', summary: '质量优先，评估次数上限更高，慢模型可能要几小时。' },
    ],
  }
}
