// @ts-check
import { derivePeriods, validatePeriods } from './calibration-plan.js'

import { minimumDays, shiftSteps } from '../packages/hydromodel/clock.js'
import { HYDROLOGIC_AUDIT_VARIABLES } from '../data/dataset-survey.js'

/** @param {string} reader */
export function calibrationRequiresPetDataset(reader) {
  // The survey reads simulation_based files directly; CamelsCh exposes only
  // observation-based series to model_run, with no standard PET time series.
  return reader === 'camels_ch'
}

/** @param {unknown} trainPeriod @param {unknown} testPeriod @param {number} warmupDays */
export function calibrationInputRange(trainPeriod, testPeriod, warmupDays, step = '1D') {
  if (!Array.isArray(trainPeriod) || !Array.isArray(testPeriod) || !validatePeriods(trainPeriod, testPeriod, step).ok ||
      !Number.isSafeInteger(warmupDays) || warmupDays < 0) return null
  const date = new Date(shiftSteps(Date.parse(String(trainPeriod[0]).trim() + 'T00:00:00Z'), step, -warmupDays))
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1) return null
  return [date.toISOString().slice(0, 10), testPeriod[1].trim()]
}

export function calibrationPhaseWindows(trainPeriod, testPeriod, warmupSteps, step = '1D') {
  const range = calibrationInputRange(trainPeriod, testPeriod, warmupSteps, step)
  if (!range) return null
  const phases = { train: trainPeriod.map(day => day.trim()), validation: testPeriod.map(day => day.trim()) }
  if (!warmupSteps) return { range, phases }
  const validationStart = Date.parse(phases.validation[0] + 'T00:00:00Z')
  const validationWarmupStart = new Date(shiftSteps(validationStart, step, -warmupSteps))
  const previousDay = day => new Date(Date.parse(day + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10)
  return { range, phases: {
    warmup: [range[0], previousDay(phases.train[0])],
    train: phases.train,
    validationWarmup: [validationWarmupStart.toISOString().slice(0, 10), previousDay(phases.validation[0])],
    validation: phases.validation,
  } }
}

/** @param {string[] | null} outer @param {string[] | null} inner */
function includes(outer, inner) {
  return outer && inner && outer[0] <= inner[0] && outer[1] >= inner[1]
}

const DAY_MS = 86_400_000
const dayTime = day => Date.parse(day + 'T00:00:00Z')
const isoDay = time => new Date(time).toISOString().slice(0, 10)

function alignCalendarPeriod(period, step) {
  if (step !== '1M' && step !== '1Y') return period
  const boundary = time => {
    const date = new Date(time)
    if (step === '1Y') return date.setUTCMonth(0, 1)
    return date.setUTCDate(1)
  }
  const [start, end] = period.map(dayTime)
  const floor = boundary(start)
  return [isoDay(floor === start ? start : shiftSteps(floor, step, 1)), isoDay(boundary(end + DAY_MS) - DAY_MS)]
}

function trimCalibrationPeriods(phases, excluded, step, warmup) {
  const bounds = Object.fromEntries(Object.entries(phases).map(([phase, window]) => [phase, [...window]]))
  for (const row of excluded) {
    const problems = row.phaseChecks?.filter(check => check.status === 'blocked' || check.status === 'insufficient') ?? []
    if (!problems.length) return null
    for (const check of problems) {
      if (check.reason !== 'coverage' || !check.edges?.length) return null
      const window = bounds[check.phase]
      for (const edge of check.edges) {
        if (!edge.start || !edge.end) return null
        if (edge.missingStart && edge.start > window[0]) window[0] = edge.start
        if (edge.missingEnd && edge.end < window[1]) window[1] = edge.end
      }
      if (window[0] > window[1]) return null
    }
  }
  for (const [phase, warmPhase] of [['train', 'warmup'], ['validation', 'validationWarmup']]) {
    if (!bounds[warmPhase]) continue
    if (bounds[warmPhase][1] < phases[warmPhase][1]) return null
    if (bounds[warmPhase][0] > phases[warmPhase][0]) {
      const earliest = isoDay(shiftSteps(dayTime(bounds[warmPhase][0]), step, warmup))
      if (earliest > bounds[phase][0]) bounds[phase][0] = earliest
    }
  }
  const trainPeriod = alignCalendarPeriod(bounds.train, step)
  const testPeriod = alignCalendarPeriod(bounds.validation, step)
  return validatePeriods(trainPeriod, testPeriod, step).ok ? { trainPeriod, testPeriod } : null
}

function mergeCalibrationRanges(windows) {
  const merged = []
  for (const range of windows.sort((a, b) => a[0].localeCompare(b[0]))) {
    const last = merged.at(-1)
    if (last && dayTime(range[0]) <= dayTime(last[1]) + DAY_MS) {
      if (range[1] > last[1]) last[1] = range[1]
    } else {
      merged.push([...range])
    }
  }
  return merged
}

function reportedCalibrationRanges(audits, timeUnit) {
  const report = audits.usability?.status === 'done' ? audits.usability.result : null
  const variables = report?.variables ?? HYDROLOGIC_AUDIT_VARIABLES
  const reports = new Map()
  if (HYDROLOGIC_AUDIT_VARIABLES.every(name => variables.includes(name))) {
    for (const row of report?.results ?? []) {
      if (row.unit !== timeUnit) continue
      const range = row.status === 'ready' ? row.window : row.continuousUsableRange
      if (range?.length === 2 && range[0] <= range[1]) reports.set(row.id, range)
    }
  }
  return reports
}

function commonCalibrationRanges(audits, basinIds, timeUnit) {
  const reports = reportedCalibrationRanges(audits, timeUnit)
  let common = null
  for (const id of basinIds) {
    const windows = confirmedCalibrationWindows(audits, id, timeUnit)
    if (reports.has(id)) windows.push(reports.get(id))
    if (!windows.length) return []
    const intersections = common === null ? windows : common.flatMap(a => windows.map(b => [
      a[0] > b[0] ? a[0] : b[0], a[1] < b[1] ? a[1] : b[1],
    ]).filter(([start, end]) => start <= end))
    common = mergeCalibrationRanges(intersections)
    if (!common.length) return []
  }
  return (common ?? []).sort((a, b) => dayTime(b[1]) - dayTime(b[0]) - (dayTime(a[1]) - dayTime(a[0])))
}

function observedCalibrationRanges(row) {
  return (row.phaseChecks ?? []).flatMap(check => {
    if (check.status === 'ready' || check.status === 'review') return [check.window]
    if (check.reason !== 'coverage' || !check.edges?.length || check.usableSteps === 0) return []
    let [start, end] = check.window
    for (const edge of check.edges) {
      if (!edge.start || !edge.end) return []
      if (edge.start > start) start = edge.start
      if (edge.end < end) end = edge.end
    }
    return start <= end ? [[start, end]] : []
  })
}

// At a fixed start, each basin supports the minimum run or it does not. The
// count can increase only at a window start, so check those dates and extend
// the winning window as far as all of its basins can support.
export function suggestLargestCalibrationSubset(audits, rows, timeUnit, step, warmup) {
  const reports = reportedCalibrationRanges(audits, timeUnit)
  const windows = rows.map(row => {
    const windows = [...confirmedCalibrationWindows(audits, row.id, timeUnit), ...observedCalibrationRanges(row)]
    if (reports.has(row.id)) windows.push(reports.get(row.id))
    return mergeCalibrationRanges(windows).map(window => alignCalendarPeriod(window, step))
      .filter(([start, end]) => start <= end)
  })
  const starts = [...new Set(windows.flatMap(ranges => ranges.map(([start]) => start)))].sort()
  const [minTrain, minValidation] = minimumDays(step)
  let best = null
  for (const start of starts) {
    const first = shiftSteps(dayTime(start), step, warmup)
    const minEnd = isoDay((step === '1M' || step === '1Y'
      ? shiftSteps(first, step, step === '1M' ? 13 : 3) : first + (minTrain + minValidation) * DAY_MS) - DAY_MS)
    let end = null
    let count = 0
    for (const ranges of windows) {
      const covering = ranges.find(([from, to]) => from <= start && to >= minEnd)
      if (!covering) continue
      count++
      if (end === null || covering[1] < end) end = covering[1]
    }
    if (!count || count < (best?.count ?? 0)) continue
    const length = dayTime(end) - dayTime(start)
    if (count === best?.count && length <= best.length) continue
    const plan = derivePeriods({ start, end }, { step, warmupDays: warmup })
    if (plan.ok && validatePeriods(plan.trainPeriod, plan.testPeriod, step).ok) {
      best = { count, length, trainPeriod: plan.trainPeriod, testPeriod: plan.testPeriod }
    }
  }
  return best ? { trainPeriod: best.trainPeriod, testPeriod: best.testPeriod } : null
}

export function suggestCalibrationPeriods(phases, excluded, audits, basinIds, timeUnit, step, warmup) {
  if (!excluded.length) return []
  const original = JSON.stringify({ trainPeriod: phases.train, testPeriod: phases.validation })
  const candidates = []
  const trimmed = trimCalibrationPeriods(phases, excluded, step, warmup)
  if (trimmed && JSON.stringify(trimmed) !== original) candidates.push(trimmed)
  for (const [start, end] of commonCalibrationRanges(audits, basinIds, timeUnit)) {
    const plan = derivePeriods({ start, end }, { step, warmupDays: warmup })
    if (!plan.ok) continue
    const { trainPeriod, testPeriod } = plan
    const candidate = { trainPeriod, testPeriod }
    const key = JSON.stringify(candidate)
    if (!validatePeriods(trainPeriod, testPeriod, step).ok || key === original || key === JSON.stringify(trimmed)) continue
    candidates.push(candidate)
    break
  }
  return candidates
}

export function confirmedCalibrationWindows(audits, basinId, timeUnit) {
  const windows = (audits.confirmed ?? []).filter(entry =>
    entry.id === basinId && entry.unit === timeUnit &&
    HYDROLOGIC_AUDIT_VARIABLES.every(name => entry.variables.includes(name)))
  return [...new Map(windows.map(entry => [entry.window.join('/'), entry.window])).values()]
    .sort((a, b) => (Date.parse(b[1]) - Date.parse(b[0])) - (Date.parse(a[1]) - Date.parse(a[0])))
}

/**
 * 多流域共同可用的已复核时段：所选流域（默认全部已确认流域）的已复核窗口交集。
 * 批量率定共用一组日期，只有被每个窗口都覆盖的区间才算「已核对本时段」；
 * 互不相交时返回 null，由调用方回落到登记表范围。
 * @param {any} audits
 * @param {string} timeUnit
 * @param {string[] | null} [basinIds]
 * @returns {string[] | null}
 */
export function commonConfirmedWindow(audits, timeUnit, basinIds = null) {
  if (!timeUnit) return null
  const wanted = Array.isArray(basinIds) && basinIds.length ? new Set(basinIds.map(String)) : null
  const windows = (audits?.confirmed ?? []).filter(entry =>
    entry.unit === timeUnit && Array.isArray(entry.window) && entry.window.length === 2 &&
    (!wanted || wanted.has(String(entry.id))) &&
    HYDROLOGIC_AUDIT_VARIABLES.every(name => entry.variables.includes(name)))
  if (windows.length === 0) return null
  let start = windows[0].window[0]
  let end = windows[0].window[1]
  for (const entry of windows) {
    if (entry.window[0] > start) start = entry.window[0]
    if (entry.window[1] < end) end = entry.window[1]
  }
  return start <= end ? [start, end] : null
}

// Reports are measurements of a time window. A clean recheck can supersede a
// broader warning inside its window, and a warning alone cannot exclude a basin.
/** @param {any} audits @param {string} timeUnit @param {string[] | null} range */
export function calibrationReadiness(audits, timeUnit, range) {
  if (!timeUnit) return []
  const reports = [audits.usability, ...Object.values(audits.rechecks ?? {})]
    .filter((audit) => audit?.status === 'done')
    .sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')))
  const rows = new Map()
  for (const audit of reports) {
    const variables = audit.result?.variables ?? HYDROLOGIC_AUDIT_VARIABLES
    const checksInputs = HYDROLOGIC_AUDIT_VARIABLES.every(name => variables.includes(name))
    const checksOnlyInputs = checksInputs && variables.length === HYDROLOGIC_AUDIT_VARIABLES.length
    if (!checksInputs) continue
    for (const row of audit.result?.results ?? []) {
      if (row.unit !== timeUnit) continue
      const missing = [...(row.missingVariables ?? []), ...(row.optionalMissing ?? [])]
      const window = row.window ?? audit.timeRange ?? audit.result.timeRange ?? null
      if (!checksOnlyInputs && row.status !== 'ready') continue
      const covers = includes(window, range)
      const overlaps = window && range && window[0] <= range[1] && window[1] >= range[0]
      // A fresh, successful read can clear an older missing-column diagnosis even
      // when the two checks have different date windows.
      if (!missing.length && row.window && rows.get(row.id)?.status === 'blocked') rows.delete(row.id)
      if (missing.length) rows.set(row.id, { id: row.id, status: 'blocked', window, missing })
      else if (row.status === 'ready' && row.window && covers) rows.set(row.id, { id: row.id, status: 'ready', window })
      else if (row.status !== 'ready' && overlaps) rows.set(row.id, { id: row.id, status: 'review', window })
    }
  }
  for (const entry of audits.confirmed ?? []) {
    if (entry.unit !== timeUnit || rows.get(entry.id)?.status === 'blocked' ||
        !HYDROLOGIC_AUDIT_VARIABLES.every(name => entry.variables.includes(name))) continue
    const previous = rows.get(entry.id) ?? { id: entry.id, status: 'unknown' }
    const span = (window) => Date.parse(window[1]) - Date.parse(window[0])
    const verifiedWindow = !previous.verifiedWindow || span(entry.window) > span(previous.verifiedWindow)
      ? entry.window : previous.verifiedWindow
    const ready = includes(entry.window, range) ? { status: 'ready', window: entry.window } : {}
    rows.set(entry.id, { ...previous, ...ready, verifiedWindow })
  }
  return [...rows.values()]
}
