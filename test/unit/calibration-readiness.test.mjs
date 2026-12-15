import assert from 'node:assert/strict'
import { test } from 'node:test'
import { derivePeriods } from '../../src/panel/calibration-plan.js'
import { calibrationInputRange, calibrationReadiness } from '../../src/panel/calibration-readiness.js'

const inputRange = ['1999-12-02', '2001-01-31']
const broadRange = ['1990-01-01', '2010-01-01']

function report(at, window, rows) {
  return { at, status: 'done', timeRange: window, result: { results: rows } }
}

test('率定核查范围含训练前预热和验证期最后一天，日历日期无效时不标通过', () => {
  assert.deepEqual(calibrationInputRange(['2000-01-01', '2000-12-31'], ['2001-01-01', '2001-01-31'], 30), inputRange)
  assert.equal(calibrationInputRange(['2000-01-01', '2000-12-31'], ['2001-01-01', '2001-02-30'], 30), null)
})

test('同一步长的通过须覆盖整个输入段；较新的窄时段复核可与整库异常并存', () => {
  const usability = report('2026-12-10', broadRange, [
    { id: 'A', unit: '1D', status: 'review', window: broadRange },
    { id: 'B', unit: '1D', status: 'ready', window: ['2000-01-01', '2010-01-01'] },
    { id: 'C', unit: '1h', status: 'ready', window: broadRange },
    { id: 'D', unit: '1D', status: 'blocked', reason: 'no-usable-steps', window: broadRange },
  ])
  const rechecks = { A: report('2026-12-11', inputRange, [{ id: 'A', unit: '1D', status: 'ready', window: inputRange }]) }
  const results = calibrationReadiness({ usability, rechecks }, '1D', inputRange)
  assert.deepEqual(results.map(({ id, status }) => [id, status]), [['A', 'ready'], ['D', 'review']])
  assert.deepEqual(calibrationReadiness({ usability, rechecks }, '1h', inputRange).map(({ id }) => id), ['C'])
  assert.equal(usability.result.results[0].status, 'review')
})

test('PET 结构性缺测列为率定缺项；只有复查读到时序才能消除该缺项', () => {
  const missing = ['potential_evapotranspiration']
  const usability = report('2026-12-10', broadRange, [{ id: 'A', unit: '1D', status: 'review', optionalMissing: missing, window: broadRange }])
  const rechecks = { A: { status: 'running' } }
  assert.deepEqual(calibrationReadiness({ usability, rechecks }, '1D', inputRange), [{ id: 'A', status: 'blocked', window: broadRange, missing }])
  rechecks.A = report('2026-12-11', inputRange, [{ id: 'A', unit: '1D', status: 'ready', window: inputRange }])
  assert.equal(calibrationReadiness({ usability, rechecks }, '1D', inputRange)[0].status, 'ready')
})

test('从通过核查的较短窗口配置内置模型时，保留最低训练、验证和预热长度', () => {
  const { ok, trainPeriod, testPeriod, warmupDays } = derivePeriods({ start: inputRange[0], end: inputRange[1] }, { fitWarmup: true })
  assert.equal(ok, true)
  assert.ok(warmupDays >= 30 && warmupDays < 365)
  assert.deepEqual(calibrationInputRange(trainPeriod, testPeriod, warmupDays), inputRange)
})
