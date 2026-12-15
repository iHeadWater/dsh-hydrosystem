// @ts-check
// Reader resolution and model frequency can differ. A depth is additive over complete periods.
export function modelFrequency(model, external, source) {
  if (external) return external.frequency ?? '1D'
  if (['xaj', 'xaj_mz'].includes(model) && String(source).toUpperCase() === '1H') return '1H'
  return model === 'gr1a' ? '1Y' : model === 'gr2m' ? '1M' : '1D'
}

export function supportsSource(step, unit) {
  const order = ['1H', '3H', '1D', '1M', '1Y']
  const source = order.indexOf(String(unit).toUpperCase())
  return source >= 0 && source <= order.indexOf(step)
}

export const warmupDefault = step => ({ '1H': 8760, '1D': 365, '1M': 12, '1Y': 1 })[step]
export const depthUnit = step => ({ '1H': 'mm/h', '1D': 'mm/d', '1M': 'mm/month', '1Y': 'mm/year' })[step]
export const minimumDays = step => step === '1Y' ? [730, 365] : step === '1M' ? [365, 28] : [365, 30]

export function calendarError(period, step) {
  if (!period || !['1M', '1Y'].includes(step)) return null
  const start = new Date(period[0] + 'T00:00:00Z')
  const after = new Date(Date.parse(period[1] + 'T00:00:00Z') + 86400000)
  if ([start, after].some(date => date.getUTCDate() !== 1 || (step === '1Y' && date.getUTCMonth() !== 0))) {
    return step === '1Y' ? '请选择从 1 月 1 日到 12 月 31 日的完整自然年。' : '请选择从月初到月末的完整自然月。'
  }
  return null
}

export function shiftSteps(start, step, count) {
  const dt = new Date(start)
  if (step === '1Y') return dt.setUTCFullYear(dt.getUTCFullYear() + count)
  if (step === '1M') return dt.setUTCMonth(dt.getUTCMonth() + count)
  return dt.setUTCDate(dt.getUTCDate() + (step === '1H' ? Math.sign(count) * Math.ceil(Math.abs(count) / 24) : count))
}
