// @ts-check
/**
 * 真实输出喂真实 schema（`test/support/schema-validator.mjs`）。
 *
 * 注意：`validate()` **返回错误数组、不抛异常**，所以断言必须写成
 * `deepEqual(validate(...), [])`——写成 `doesNotThrow` 会是永远通过的空测试
 * （本仓库踩过一次）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { validate } from '../support/schema-validator.mjs'
import { createCalibrateToolDefinition } from '../../src/packages/hydromodel/tools/calibrate.js'
import { createSimulateToolDefinition } from '../../src/packages/hydromodel/tools/simulate.js'
import { createEvaluateToolDefinition } from '../../src/packages/hydromodel/tools/evaluate.js'

const DATASET = { id: 'demo', reader: 'camels_us', path: '/data', timeUnits: ['1D'], updatedAt: '2026-12-01T00:00:00Z' }

const METRICS = {
  NSE: 0.72, KGE: 0.7, RMSE: 1.9, Bias: -0.1, ubRMSE: 1.8, Corr: 0.86, R2: 0.75, FHV: -19.8, FLV: -50.8,
}

function depsWith(payload, options = {}) {
  return {
    config: { cacheRoot: '/cache', artifactsDir: '/artifacts', dataRoot: '/data', calibrateTimeoutMs: 1000 },
    io: {},
    env: { status: async () => ({ ready: true }) },
    paths: { python: '/venv/bin/python', script: '/pkg/python/model_run.py' },
    datasets: { get: async () => DATASET },
    artifacts: {
      find: async () => (options.hit === undefined ? { hit: false } : options.hit),
      newStaging: async () => ({ dir: '/staging/abc', cleanup: async () => {} }),
      commit: async (input) => ({
        artifactId: `${input.dataset}/${input.basins[0]}/${input.class}/${input.kind}-deadbeef`,
        dir: `/artifacts/demo/01052500/${input.class}/x`,
        payloads: input.payloads.map((item) => ({ name: item.name, bytes: 128 })),
      }),
    },
    invokePython: async () => payload,
  }
}

const CALIBRATE_INPUT = {
  model: 'gr4j',
  dataset: 'demo',
  basinId: '01052500',
  trainPeriod: ['1981-01-01', '2004-12-31'],
  testPeriod: ['2005-01-01', '2014-09-30'],
}

const CALIBRATE_DATA = {
  data: {
    op: 'calibrate',
    model: 'gr4j',
    algorithm: 'SCE_UA',
    basinId: '01052500',
    bestParams: { x1: 300, x2: 0, x3: 100, x4: 1.5 },
    bestParamsNormalized: { x1: 0.2, x2: 0.6, x3: 0.3, x4: 0.2 },
    bestParamsRaw: { x1: 0.2, x2: 0.6, x3: 0.3, x4: 0.2 },
    objectiveValue: -0.72,
    diverged: false,
    metrics: METRICS,
    warmupWindow: { requested: 365, effective: 365, shortened: false },
    evalWindow: { start: '1981-01-01', end: '2004-12-31' },
    nValid: 8766,
    timeUnit: '1D',
    stepHours: 24,
    parameterNames: ['x1', 'x2', 'x3', 'x4'],
    files: [{ path: '/staging/abc/simulated_series.csv', rows: 8766 }, { path: '/staging/abc/calibration_results.json' }],
    warnings: ['观测流量按 383.8 km² 折算成径流深。'],
  },
  warnings: [],
}

const SIMULATE_DATA = {
  data: {
    op: 'simulate',
    model: 'gr4j',
    basinId: '01052500',
    period: { start: '2005-01-01', end: '2005-06-30' },
    unit: 'mm/d',
    rows: 181,
    warmupSteps: 365,
    parameters: { x1: 300, x2: 0, x3: 100, x4: 1.5 },
    metrics: { NSE: 0.4, KGE: 0.5, RMSE: 2.2, Bias: 0.1, ubRMSE: 2.1, Corr: 0.6, R2: 0.4, FHV: null, FLV: null },
    qsim: [{ time: '2005-01-01', simulated: 3.3 }, { time: '2005-01-02', simulated: null }],
    files: [{ path: '/staging/abc/simulated_series.csv' }],
    warnings: [],
  },
  warnings: [],
}

test('TC-15-40b 参数表的 enum 必须是真实 id，不能是数组下标', async () => {
  const { calibrateParameters } = await import('../../src/packages/hydromodel/tools/run-schemas.js')
  const { ALGORITHMS, CALIBRATABLE_MODEL_IDS, LOSSES } = await import('../../src/packages/hydromodel/models.js')
  const parameters = calibrateParameters()
  assert.deepEqual(parameters.algorithm.enum, ALGORITHMS.map((item) => item.id))
  assert.deepEqual(parameters.model.enum, [...CALIBRATABLE_MODEL_IDS])
  assert.deepEqual(parameters.loss.enum, LOSSES.map((item) => item.id))
  // `Object.keys(数组)` 会给出 "0"/"1"/"2"，真机上表现为「algorithm 必须是 0/1/2」
  assert.equal(parameters.algorithm.enum.includes('0'), false)
})

test('TC-15-41 calibrate 的新产物输出合 schema', async () => {
  const definition = createCalibrateToolDefinition(depsWith(CALIBRATE_DATA))
  const output = await definition.execute(CALIBRATE_INPUT)
  assert.deepEqual(validate(output, definition.output.schema), [])
  assert.equal(output.action, 'calibrate')
  assert.equal(output.reused, false)
})

test('TC-15-42 calibrate 的复用输出合 schema（summary 不得为 null）', async () => {
  const previous = {
    model: 'gr4j',
    algorithm: 'SCE_UA',
    basinId: '01052500',
    bestParams: { x1: 300 },
    metrics: METRICS,
    objectiveValue: -0.72,
    diverged: false,
    warnings: [],
  }
  const definition = createCalibrateToolDefinition(
    depsWith(CALIBRATE_DATA, {
      hit: { hit: true, meta: { artifactId: 'demo/01052500/calibration/gr4j-SCE_UA-1', dir: '/artifacts/old', payloads: [], extra: { result: previous } } },
    }),
  )
  const output = await definition.execute(CALIBRATE_INPUT)
  assert.deepEqual(validate(output, definition.output.schema), [])
  assert.equal(output.reused, true)
})

test('TC-15-43 指标全缺失（null）时仍然合 schema', async () => {
  const payload = {
    data: {
      ...CALIBRATE_DATA.data,
      metrics: { NSE: null, KGE: null, RMSE: null, Bias: null, ubRMSE: null, Corr: null, R2: null, FHV: null, FLV: null },
      objectiveValue: null,
      warmupWindow: null,
      evalWindow: null,
      nValid: null,
      timeUnit: null,
      stepHours: null,
    },
    warnings: [],
  }
  const definition = createCalibrateToolDefinition(depsWith(payload))
  const output = await definition.execute(CALIBRATE_INPUT)
  assert.deepEqual(validate(output, definition.output.schema), [])
  assert.equal(output.metrics.NSE, null)
  assert.equal(output.objectiveValue, null)
})

test('TC-15-44 simulate 输出合 schema（含 qsim 回显与 null 值）', async () => {
  const definition = createSimulateToolDefinition(depsWith(SIMULATE_DATA))
  const output = await definition.execute({
    model: 'gr4j',
    dataset: 'demo',
    basinId: '01052500',
    period: ['2005-01-01', '2005-06-30'],
    parameters: { x1: 300, x2: 0, x3: 100, x4: 1.5 },
  })
  assert.deepEqual(validate(output, definition.output.schema), [])
  assert.equal(output.qsim.length, 2)
})

test('TC-15-45 evaluate 输出合 schema（qsim 为 null 时也应通过）', async () => {
  const payload = {
    data: { ...SIMULATE_DATA.data, op: 'evaluate', qsim: null, rows: 3560 },
    warnings: [],
  }
  const definition = createEvaluateToolDefinition(depsWith(payload))
  const output = await definition.execute({
    fromCalibration: '/artifacts/demo/01052500/calibration/x/calibration.json',
    dataset: 'demo',
    basinId: '01052500',
    model: 'gr4j',
  })
  assert.deepEqual(validate(output, definition.output.schema), [])
  assert.equal(output.action, 'evaluate')
  assert.equal(output.qsim, null)
})
test('TC-15-64 batch 输出合 schema（成功项 + 失败项 + summary）', async () => {
  const payload = {
    data: { ...CALIBRATE_DATA, basinId: 'b1' },
    warnings: [],
  }
  const deps = depsWith(payload)
  deps.system = { cpuCount: 15, freeMemBytes: 48 * 1024 * 1024 * 1024 }
  // 第二个流域失败：批量里必须能表达「这项没成」而不是丢掉整批
  deps.invokePython = async (call) => {
    if (call.params.basinId === 'b2') {
      const error = new Error('观测数据太短')
      error.code = 'INVALID_INPUT'
      throw error
    }
    return { data: { ...CALIBRATE_DATA, basinId: call.params.basinId }, warnings: [] }
  }
  const definition = createCalibrateToolDefinition({
    ...deps,
    invokePython: deps.invokePython,
    system: deps.system,
  })
  const output = await definition.execute({
    model: 'gr4j',
    dataset: 'demo',
    basins: ['b1', 'b2'],
    trainPeriod: ['1981-01-01', '2004-12-31'],
    testPeriod: ['2005-01-01', '2014-09-30'],
  })
  assert.deepEqual(validate(output, definition.output.schema), [])
  assert.equal(output.mode, 'batch')
  assert.equal(output.items[1].ok, false)
})

test('TC-15-73 带 evaluationBudget 的率定输出合 schema（档位账本）', async () => {
  const data = {
    op: 'calibrate',
    model: 'gr4j',
    algorithm: 'SCE_UA',
    preset: 'fast',
    basinId: '01052500',
    bestParams: { x1: 300, x2: 0, x3: 100, x4: 1.5 },
    bestParamsNormalized: { x1: 0.2, x2: 0.6, x3: 0.3, x4: 0.2 },
    bestParamsRaw: { x1: 0.2, x2: 0.6, x3: 0.3, x4: 0.2 },
    objectiveValue: -0.72,
    diverged: false,
    metrics: METRICS,
    warmupWindow: { requested: 365, effective: 365, shortened: false },
    evalWindow: { start: '1981-01-01', end: '2004-12-31' },
    nValid: 8766,
    timeUnit: '1D',
    stepHours: 24,
    parameterNames: ['x1', 'x2', 'x3', 'x4'],
    evaluationBudget: {
      preset: 'fast',
      evalSeconds: 0.00027,
      loops: 50,
      perLoop: 36,
      plannedEvaluations: 1800,
      predictedSeconds: 0.486,
      complexes: 4,
      evaluations: 642,
      converged: true,
      algorithmParams: { rep: 20000, ngs: 4, kstop: 4, peps: 0.2, seed: 1234 },
    },
    files: [{ path: '/staging/abc/simulated_series.csv', rows: 8766 }],
  }
  const definition = createCalibrateToolDefinition(depsWith({ data, warnings: [] }))
  const output = await definition.execute({ model: 'gr4j', dataset: 'demo', basinId: '01052500', trainPeriod: ['1981-01-01', '2004-12-31'], testPeriod: ['2005-01-01', '2014-09-30'] })
  assert.deepEqual(validate(output, definition.output.schema), [])
  assert.equal(output.preset, 'fast')
  assert.equal(output.evaluationBudget.evaluations, 642)
})

test('TC-15-74 复用旧产物（没有档位账本）时 evaluationBudget/preset 为 null 仍合 schema', async () => {
  const data = {
    op: 'calibrate',
    model: 'gr4j',
    algorithm: 'SCE_UA',
    basinId: '01052500',
    bestParams: { x1: 300, x2: 0, x3: 100, x4: 1.5 },
    bestParamsNormalized: null,
    bestParamsRaw: null,
    objectiveValue: -0.72,
    diverged: false,
    metrics: METRICS,
    warmupWindow: null,
    evalWindow: null,
    nValid: null,
    timeUnit: null,
    stepHours: null,
    parameterNames: [],
    files: [{ path: '/staging/abc/simulated_series.csv', rows: 8766 }],
  }
  const definition = createCalibrateToolDefinition(depsWith({ data, warnings: [] }))
  const output = await definition.execute({ model: 'gr4j', dataset: 'demo', basinId: '01052500', trainPeriod: ['1981-01-01', '2004-12-31'], testPeriod: ['2005-01-01', '2014-09-30'] })
  assert.deepEqual(validate(output, definition.output.schema), [])
  assert.equal(output.evaluationBudget, null)
})

test('TC-15-75 run 预检有排除流域时默认拒绝；excludeIneligible 时只率定通过流域', async () => {
  const seen = []
  const jobs = {
    calibrationPreflight: async (args) => {
      seen.push(args)
      return {
        rows: [{ id: 'B01', status: 'ready' }, { id: 'B02', status: 'blocked' }],
        excluded: [{ id: 'B02', status: 'blocked' }],
        eligible: ['B01'],
        timeUnit: '1D', warmupLength: 365,
        trainPeriod: ['1981-01-01', '2004-12-31'], testPeriod: ['2005-01-01', '2014-09-30'],
      }
    },
  }
  const base = { model: 'gr4j', dataset: 'demo', basins: ['B01', 'B02'], trainPeriod: ['1981-01-01', '2004-12-31'], testPeriod: ['2005-01-01', '2014-09-30'] }
  const definition = createCalibrateToolDefinition(depsWith(CALIBRATE_DATA), jobs)
  await assert.rejects(() => definition.execute(base), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    assert.deepEqual(error.details.excluded.map((row) => row.id), ['B02'])
    return true
  })

  const exempt = createCalibrateToolDefinition(
    depsWith({ ...CALIBRATE_DATA, data: { ...CALIBRATE_DATA.data, basinId: 'B01' } }),
    jobs,
  )
  const output = await exempt.execute({ ...base, excludeIneligible: true })
  assert.deepEqual(validate(output, exempt.output.schema), [])
  assert.equal(output.action, 'calibrate')
  assert.equal(output.basinId, 'B01')
  assert.equal(seen.at(-1).excludeIneligible, true)
})

test('TC-15-76 check 返回分页、排除数和日期建议', async () => {
  const jobs = {
    calibrationPreflight: async () => ({
      rows: [{ id: 'B01', status: 'ready' }, { id: 'B02', status: 'review' }, { id: 'B03', status: 'blocked' }],
      excluded: [{ id: 'B03', status: 'blocked' }],
      eligible: ['B01', 'B02'],
      timeUnit: '1D', warmupLength: 365,
      trainPeriod: ['1981-01-01', '2004-12-31'], testPeriod: ['2005-01-01', '2014-09-30'],
      periodSuggestions: [],
      dateSuggestion: {
        trainPeriod: ['1981-01-01', '2004-12-31'], testPeriod: ['2005-01-01', '2014-09-30'],
        eligible: ['B01', 'B02'], excluded: [{ id: 'B03', status: 'blocked' }],
      },
    }),
  }
  const definition = createCalibrateToolDefinition(depsWith(CALIBRATE_DATA), jobs)
  const output = await definition.execute({ action: 'check', dataset: 'demo', basins: ['B01', 'B02', 'B03'], limit: 2, suggestSubset: true })
  assert.deepEqual(validate(output, definition.output.schema), [])
  assert.equal(output.preflight.total, 3)
  assert.equal(output.preflight.excluded, 1)
  assert.equal(output.preflight.eligible, 2)
  assert.equal(output.preflight.nextOffset, 2)
  assert.deepEqual(output.preflight.basins.map((row) => row.id), ['B03', 'B01'])
  assert.deepEqual(output.preflight.dateSuggestion, {
    trainPeriod: ['1981-01-01', '2004-12-31'], testPeriod: ['2005-01-01', '2014-09-30'],
    retained: 2, removeBasins: ['B03'],
  })
})
