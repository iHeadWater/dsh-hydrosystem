// @ts-check
import { validatePeriods } from './calibration-plan.js'

import { shiftSteps } from '../packages/hydromodel/clock.js'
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

/** @param {string[] | null} outer @param {string[] | null} inner */
function includes(outer, inner) {
  return outer && inner && outer[0] <= inner[0] && outer[1] >= inner[1]
}

export function confirmedCalibrationWindows(audits, basinId, timeUnit) {
  const windows = (audits.confirmed ?? []).filter(entry =>
    entry.id === basinId && entry.unit === timeUnit &&
    HYDROLOGIC_AUDIT_VARIABLES.every(name => entry.variables.includes(name)))
  return [...new Map(windows.map(entry => [entry.window.join('/'), entry.window])).values()]
    .sort((a, b) => (Date.parse(b[1]) - Date.parse(b[0])) - (Date.parse(a[1]) - Date.parse(a[0])))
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
