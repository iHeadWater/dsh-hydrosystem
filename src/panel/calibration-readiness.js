// @ts-check
import { validatePeriods } from './calibration-plan.js'

import { shiftSteps } from '../packages/hydromodel/clock.js'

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
    for (const row of audit.result?.results ?? []) {
      if (row.unit !== timeUnit) continue
      const missing = [...(row.missingVariables ?? []), ...(row.optionalMissing ?? [])]
      const window = row.window ?? audit.timeRange ?? audit.result.timeRange ?? null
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
  return [...rows.values()]
}
