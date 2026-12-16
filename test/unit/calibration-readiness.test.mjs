import assert from 'node:assert/strict'
import { test } from 'node:test'
import { derivePeriods } from '../../src/panel/calibration-plan.js'
import {
  calibrationInputRange,
  calibrationPhaseWindows,
  calibrationReadiness,
  commonConfirmedWindow,
  suggestCalibrationPeriods,
  suggestLargestCalibrationSubset,
} from '../../src/panel/calibration-readiness.js'

const inputRange = ['1999-12-02', '2001-01-31']
const broadRange = ['1990-01-01', '2010-01-01']
const auditVariables = ['precipitation', 'potential_evapotranspiration', 'streamflow']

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

test('多流域共同时段取已复核窗口的交集，所选流域子集只算所选', () => {
  const audits = { confirmed: [
    { id: 'A', unit: '1D', window: ['1984-10-01', '2014-09-30'], variables: auditVariables },
    { id: 'B', unit: '1D', window: ['1990-10-01', '2012-09-30'], variables: auditVariables },
    { id: 'C', unit: '1D', window: ['1986-10-01', '2010-09-30'], variables: auditVariables },
    { id: 'D', unit: '1h', window: ['1980-01-01', '2014-12-31'], variables: auditVariables },
    { id: 'E', unit: '1D', window: ['1980-01-01', '2014-12-31'], variables: ['precipitation'] },
  ] }
  assert.deepEqual(commonConfirmedWindow(audits, '1D'), ['1990-10-01', '2010-09-30'])
  assert.deepEqual(commonConfirmedWindow(audits, '1D', ['A', 'B']), ['1990-10-01', '2012-09-30'])
  assert.deepEqual(commonConfirmedWindow(audits, '1D', ['A', 'C']), ['1986-10-01', '2010-09-30'])
  assert.equal(commonConfirmedWindow(audits, '1M'), null)
  assert.equal(commonConfirmedWindow({ confirmed: [] }, '1D'), null)
  // 互不相交的窗口没有共同区间 → null，调用方要回落登记表范围。
  assert.equal(commonConfirmedWindow({ confirmed: [
    { id: 'A', unit: '1D', window: ['1984-10-01', '1990-09-30'], variables: auditVariables },
    { id: 'B', unit: '1D', window: ['1995-10-01', '2012-09-30'], variables: auditVariables },
  ] }, '1D'), null)
})

test('共同时段内所有已复核流域都判为已核对，未复核流域仍是建议复核', () => {
  const confirmed = [
    { id: 'A', unit: '1D', window: ['1984-10-01', '2014-09-30'], variables: auditVariables },
    { id: 'B', unit: '1D', window: ['1990-10-01', '2012-09-30'], variables: auditVariables },
  ]
  const range = commonConfirmedWindow({ confirmed }, '1D')
  const usability = report('2026-12-10', broadRange, [
    { id: 'A', unit: '1D', status: 'review', window: broadRange },
    { id: 'B', unit: '1D', status: 'review', window: broadRange },
    { id: 'C', unit: '1D', status: 'review', window: broadRange, continuousUsableRange: ['1990-10-01', '2014-09-30'] },
  ])
  const results = calibrationReadiness({ usability, rechecks: {}, confirmed }, '1D', range)
  const counts = {}
  for (const row of results) counts[row.status] = (counts[row.status] || 0) + 1
  assert.deepEqual(counts, { ready: 2, review: 1 })
})

test('日期建议：首段缺测时缩短预热与训练起点，其余相位保持不动；没有排除流域时不建议', () => {
  const phases = calibrationPhaseWindows(['2000-01-01', '2010-12-31'], ['2011-01-01', '2015-12-31'], 365, '1D').phases
  const excluded = [{
    id: 'A', unit: '1D', status: 'blocked',
    phaseChecks: [{
      phase: 'warmup', status: 'insufficient', reason: 'coverage', steps: 365, usableSteps: 184,
      edges: [{ variable: 'potential_evapotranspiration', start: '1999-07-01', end: '1999-12-31', missingStart: true, missingEnd: false }],
    }],
  }]
  assert.deepEqual(
    suggestCalibrationPeriods(phases, excluded, { confirmed: [] }, ['A'], '1D', '1D', 365),
    [{ trainPeriod: ['2000-06-30', '2010-12-31'], testPeriod: ['2011-01-01', '2015-12-31'] }],
  )
  assert.deepEqual(suggestCalibrationPeriods(phases, [], { confirmed: [] }, ['A'], '1D', '1D', 365), [])
})

test('日期建议保留最多流域：共同覆盖的窗口胜过只覆盖一家但更长的窗口', () => {
  const audits = { confirmed: [
    { id: 'A', unit: '1D', window: ['1984-10-01', '2014-09-30'], variables: auditVariables },
    { id: 'B', unit: '1D', window: ['1995-10-01', '2005-09-30'], variables: auditVariables },
  ] }
  const rows = [{ id: 'A', unit: '1D' }, { id: 'B', unit: '1D' }]
  assert.deepEqual(
    suggestLargestCalibrationSubset(audits, rows, '1D', '1D', 365),
    { trainPeriod: ['1996-09-30', '2003-01-17'], testPeriod: ['2003-01-18', '2005-09-30'] },
  )
})
