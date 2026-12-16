// @ts-check
/**
 * `hydro_calibrate` / `hydro_simulate` / `hydro_evaluate` 的纯逻辑测试。
 *
 * 用假 deps（假 io / 假 invokePython / 假产物库）把「校验 → 请求组装 → 整形 →
 * 落产物」整条链路跑一遍，不需要真 venv、不需要真数据集。
 */
import test from 'node:test'
import { expectPaths, expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import {
  CALIBRATION_CLASS,
  SIMULATION_CLASS,
  adaptiveWorkerPlan,
  handleCalibrate,
  handleCalibrateBatch,
  handleEvaluate,
  handleSimulate,
  runWithLimit,
} from '../../src/packages/hydromodel/tools/run.logic.js'

/** 把测试里的 POSIX 绝对路径按本机分隔符拼出来（production 用的是 join）。 */
const H = (value) => {
  const parts = value.split('/')
  return parts[0] === '' ? join('/', ...parts.slice(1)) : join(...parts)
}

const DATASET = { id: 'demo', reader: 'camels_us', path: '/data', timeUnits: ['1D'], updatedAt: '2026-12-01T00:00:00Z' }

function makeDeps(overrides = {}) {
  /** @type {any[]} */
  const calls = []
  /** @type {any[]} */
  const staged = []
  /** @type {any[]} */
  const committed = []
  const deps = {
    config: { cacheRoot: '/cache', artifactsDir: '/artifacts', dataRoot: '/data', calibrateTimeoutMs: 1000 },
    io: {},
    env: { status: async () => ({ ready: true }) },
    paths: { python: '/venv/bin/python', script: '/pkg/python/model_run.py' },
    datasets: {
      get: async (id) => (id === 'demo' ? DATASET : null),
    },
    artifacts: {
      find: async () => ({ hit: false }),
      newStaging: async () => {
        staged.push(true)
        return { dir: '/staging/abc', cleanup: async () => {} }
      },
      commit: async (input) => {
        committed.push(input)
        return {
          artifactId: `${input.dataset}/${input.basins[0]}/${input.class}/${input.kind}-deadbeef`,
          dir: '/artifacts/demo/01052500/calibration/run-deadbeef',
          files: input.payloads,
        }
      },
    },
    invokePython: async (call) => {
      calls.push(call)
      return { data: CALIBRATE_DATA, warnings: [] }
    },
    ...overrides,
  }
  // 覆盖 invokePython 时仍然记录调用（否则断言"跑了几次 Python"永远是 0）
  if (typeof overrides.invokePython === 'function') {
    const impl = overrides.invokePython
    deps.invokePython = async (call) => {
      calls.push(call)
      return impl(call)
    }
  }
  return { deps, calls, staged, committed }
}

const CALIBRATE_DATA = {
  op: 'calibrate',
  model: 'gr4j',
  algorithm: 'SCE_UA',
  basinId: '01052500',
  bestParams: { x1: 300, x2: 0, x3: 100, x4: 1.5 },
  bestParamsNormalized: { x1: 0.2, x2: 0.6, x3: 0.3, x4: 0.2 },
  bestParamsRaw: { x1: 0.2, x2: 0.6, x3: 0.3, x4: 0.2 },
  objectiveValue: -0.72,
  diverged: false,
  metrics: {
    NSE: 0.72, KGE: 0.7, RMSE: 1.9, Bias: -0.1, ubRMSE: 1.8, Corr: 0.86, R2: 0.75, FHV: -19.8, FLV: -50.8,
  },
  warmupWindow: { requested: 365, effective: 365, shortened: false },
  evalWindow: { start: '1981-01-01', end: '2004-12-31' },
  nValid: 8766,
  timeUnit: '1D',
  stepHours: 24,
  parameterNames: ['x1', 'x2', 'x3', 'x4'],
  files: [
    { path: '/staging/abc/simulated_series.csv', rows: 8766 },
    { path: '/staging/abc/calibration_results.json' },
  ],
  warnings: ['观测流量按 383.8 km² 折算成径流深。'],
}

const BASE = {
  model: 'gr4j',
  dataset: 'demo',
  basinId: '01052500',
  trainPeriod: ['1981-01-01', '2004-12-31'],
  testPeriod: ['2005-01-01', '2014-09-30'],
}

/* ------------------------------------------------------------------ *
 * 契约常量
 * ------------------------------------------------------------------ */

test('TC-15-20 产物类：率定永久保留、模拟 30 天', async () => {
  const { ARTIFACT_CLASSES } = await import('../../src/artifacts/classes.js')
  assert.equal(ARTIFACT_CLASSES.calibration.mirror, false)
  assert.equal(ARTIFACT_CLASSES.calibration.ttlDays, null, '率定结果绝不能自动删除')
  assert.equal(ARTIFACT_CLASSES.simulation.ttlDays, 30)
  assert.equal(CALIBRATION_CLASS, 'calibration')
  assert.equal(SIMULATION_CLASS, 'simulation')
})

/* ------------------------------------------------------------------ *
 * 参数校验
 * ------------------------------------------------------------------ */

test('TC-15-21a 合法算法名必须被接受（数组用 Object.keys 会得到下标）', async () => {
  const { deps, calls } = makeDeps()
  for (const algorithm of ['SCE_UA', 'GA', 'scipy']) {
    await handleCalibrate({ ...BASE, algorithm }, deps)
  }
  assert.deepEqual(calls.map((call) => call.params.algorithm), ['SCE_UA', 'GA', 'scipy'])
})

test('TC-15-21 未知模型 / 未知算法 / 未知目标函数都被拦下', async () => {
  const { deps } = makeDeps()
  for (const patch of [{ model: 'vic' }, { algorithm: 'PSO' }, { loss: 'MSE2' }]) {
    await assert.rejects(() => handleCalibrate({ ...BASE, ...patch }, deps), (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    })
  }
})

test('TC-15-22 训练期不足 365 天 / 测试期不足 30 天 / 两段重叠 → INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  const cases = [
    { ...BASE, trainPeriod: ['2004-02-01', '2004-12-31'] },
    { ...BASE, testPeriod: ['2005-01-01', '2005-01-20'] },
    { ...BASE, testPeriod: ['2004-01-01', '2004-12-31'] },
  ]
  for (const input of cases) {
    await assert.rejects(() => handleCalibrate(input, deps), (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    })
  }
})

test('TC-15-23 日期必须是真实存在的 YYYY-MM-DD', async () => {
  const { deps } = makeDeps()
  for (const trainPeriod of [['2001/01/01', '2004-12-31'], ['2001-02-30', '2004-12-31'], ['2005-01-01', '2004-12-31']]) {
    await assert.rejects(() => handleCalibrate({ ...BASE, trainPeriod }, deps), (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    })
  }
})

test('TC-15-24 未登记的数据集 / 缺 basinId → INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  await assert.rejects(() => handleCalibrate({ ...BASE, dataset: 'nope' }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    assert.match(error.message, /还没登记/)
    return true
  })
  await assert.rejects(() => handleCalibrate({ ...BASE, basinId: ' ' }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    return true
  })
})

test('TC-15-25 环境未就绪 → ENV_NOT_READY；接线缺失 → INTERNAL', async () => {
  const notReady = makeDeps({ env: { status: async () => ({ ready: false }) } })
  await assert.rejects(() => handleCalibrate(BASE, notReady.deps), (error) => {
    assert.equal(error.code, 'ENV_NOT_READY')
    assert.match(error.details.hint, /ensure/)
    return true
  })
  const noWiring = makeDeps({ invokePython: undefined })
  await assert.rejects(() => handleCalibrate(BASE, noWiring.deps), (error) => {
    assert.equal(error.code, 'INTERNAL')
    return true
  })
})

test('TC-15-26 SCE-UA 预算不足只在用户显式给参数时拦（(2n+1)·ngs > rep）', async () => {
  const { deps } = makeDeps()
  await assert.rejects(
    () => handleCalibrate({ ...BASE, algorithmParams: { rep: 100, ngs: 20 } }, deps),
    (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      assert.match(error.message, /SCE-UA/)
      return true
    },
  )
  // 不给 algorithmParams 就不拦（默认值由 defaultAlgorithmParams 保证）
  const ok = makeDeps()
  await handleCalibrate(BASE, ok.deps)
  assert.equal(ok.calls.length, 1)
})

test('TC-15-27 dhf 缺 basinArea / mainRiverLength → INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  await assert.rejects(() => handleCalibrate({ ...BASE, model: 'dhf' }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    assert.match(error.message, /dhf/)
    return true
  })
})

/* ------------------------------------------------------------------ *
 * 请求组装与整形
 * ------------------------------------------------------------------ */

test('TC-15-28 calibrate 请求体：op/model/periods/reader/uri + 九项指标', async () => {
  const { deps, calls } = makeDeps()
  await handleCalibrate({ ...BASE, warmupLength: 200, loss: 'KGE' }, deps)
  const call = calls[0]
  assert.equal(call.operation, 'hydromodel-calibrate')
  assert.equal(call.params.op, 'calibrate')
  assert.equal(call.params.model, 'gr4j')
  assert.equal(call.params.loss, 'KGE')
  assert.equal(call.params.reader, 'camels_us')
  expectPath(call.params.uri, '/data')
  assert.deepEqual(call.params.timeUnits, ['1D'])
  assert.equal(call.params.warmupLength, 200)
  assert.equal(call.params.metrics.length, 9)
  assert.equal(call.options.timeoutMs, 1000)
  expectPath(call.options.artifactDir, '/staging/abc')
})

test('TC-15-29 calibrate 结果整形：物理参数 + 九项指标 + 产物', async () => {
  const { deps, committed } = makeDeps()
  const result = await handleCalibrate(BASE, deps)
  assert.equal(result.action, 'calibrate')
  assert.equal(result.state, 'done')
  assert.deepEqual(result.bestParams, CALIBRATE_DATA.bestParams)
  assert.equal(result.metrics.NSE, 0.72)
  assert.equal(result.metrics.FLV, -50.8)
  assert.equal(result.objectiveValue, -0.72)
  assert.equal(result.diverged, false)
  assert.equal(result.reused, false)
  assert.deepEqual(result.warmupWindow, { requested: 365, effective: 365, shortened: false })
  assert.match(result.artifactId, /^demo\/01052500\/calibration\/gr4j-SCE_UA-/)
  assert.equal(result.artifactId, committed[0].artifactId ?? result.artifactId)
  // simulate 也一样：它的 warnings 走同一个信封来源
  {
    const { deps } = makeDeps({
      invokePython: async () => ({ data: SIM_DATA, warnings: ['NSE = -0.217 偏低'] }),
    })
    const simulated = await handleSimulate({ ...SIM_INPUT }, deps)
    assert.deepEqual(simulated.warnings, ['NSE = -0.217 偏低'])
  }

  // 信封顶层的 warnings 必须透传到结果（真机踩过：读成 data.warnings 就静默丢光）
  {
    const { deps } = makeDeps({
      invokePython: async () => ({ data: CALIBRATE_DATA, warnings: ['该流域积雪比例 frac_snow = 0.35'] }),
    })
    const withWarnings = await handleCalibrate(BASE, deps)
    assert.deepEqual(withWarnings.warnings, ['该流域积雪比例 frac_snow = 0.35'])
  }

  assert.equal(result.artifacts.length, 2)
  expectPath(result.artifacts[0].path, '/artifacts/demo/01052500/calibration/run-deadbeef/simulated_series.csv')
  const commit = committed[0]
  assert.equal(commit.class, 'calibration')
  assert.equal(commit.kind, 'gr4j-SCE_UA')
  assert.equal(commit.dataset, 'demo')
  assert.deepEqual(commit.basins, ['01052500'])
  assert.equal(commit.params.datasetRecordUpdatedAt, DATASET.updatedAt)
  assert.equal(commit.force, false)
})

test('TC-15-30 指标缺失时给 null 而不是假数字', async () => {
  const { deps } = makeDeps({
    invokePython: async () => ({ data: { ...CALIBRATE_DATA, metrics: { NSE: 0.5 }, objectiveValue: null } }),
  })
  const result = await handleCalibrate(BASE, deps)
  assert.equal(result.metrics.NSE, 0.5)
  assert.equal(result.metrics.KGE, null)
  assert.equal(result.objectiveValue, null)
})

test('TC-15-31 复用命中直接返回上次结论，不跑 Python、不落新产物', async () => {
  const previous = {
    model: 'gr4j',
    algorithm: 'SCE_UA',
    basinId: '01052500',
    bestParams: { x1: 1 },
    metrics: { NSE: 0.9 },
    objectiveValue: -0.9,
    diverged: false,
    warnings: [],
  }
  const { deps, calls, committed } = makeDeps({
    artifacts: {
      find: async () => ({ hit: true, meta: { artifactId: 'demo/01052500/calibration/run-1', dir: '/artifacts/old', payloads: [], extra: { result: previous } } }),
      newStaging: async () => {
        throw new Error('不该新建 staging')
      },
      commit: async () => {
        throw new Error('不该提交')
      },
    },
  })
  const result = await handleCalibrate(BASE, deps)
  assert.equal(result.reused, true)
  assert.equal(result.metrics.NSE, 0.9)
  assert.equal(result.artifactId, 'demo/01052500/calibration/run-1')
  assert.equal(calls.length, 0)
  assert.equal(committed.length, 0)
})

test('TC-15-32 force:true 跳过复用', async () => {
  const { deps, committed } = makeDeps({
    artifacts: {
      find: async () => ({ hit: true, meta: { extra: { result: { model: 'gr4j' } } } }),
      newStaging: async () => ({ dir: '/staging/abc', cleanup: async () => {} }),
      commit: async (input) => {
        committed.push(input)
        return { artifactId: 'x', dir: '/d', payloads: input.payloads }
      },
    },
  })
  const result = await handleCalibrate({ ...BASE, force: true }, deps)
  assert.equal(result.reused, false)
  assert.equal(committed[0].force, true)
})

test('TC-15-33 率定没产出文件 → UPSTREAM_ERROR', async () => {
  const { deps } = makeDeps({ invokePython: async () => ({ data: { ...CALIBRATE_DATA, files: [] } }) })
  await assert.rejects(() => handleCalibrate(BASE, deps), (error) => {
    assert.equal(error.code, 'UPSTREAM_ERROR')
    return true
  })
})

test('TC-15-34 Python 抛普通 Error → INTERNAL（不把栈泄漏给模型）', async () => {
  const { deps } = makeDeps({
    invokePython: async () => {
      throw new Error('boom')
    },
  })
  await assert.rejects(() => handleCalibrate(BASE, deps), (error) => {
    assert.equal(error.code, 'INTERNAL')
    assert.match(error.message, /率定脚本执行失败/)
    return true
  })
})

/* ------------------------------------------------------------------ *
 * simulate / evaluate
 * ------------------------------------------------------------------ */

const SIM_INPUT = {
  model: 'gr4j',
  dataset: 'demo',
  basinId: '01052500',
  period: ['2005-01-01', '2005-06-30'],
  parameters: { x1: 300, x2: 0, x3: 100, x4: 1.5 },
}

const SIM_DATA = {
  op: 'simulate',
  model: 'gr4j',
  basinId: '01052500',
  period: { start: '2005-01-01', end: '2005-06-30' },
  unit: 'mm/d',
  rows: 181,
  warmupSteps: 365,
  parameters: { x1: 300, x2: 0, x3: 100, x4: 1.5 },
  metrics: { NSE: 0.4, KGE: 0.5, RMSE: 2.2 },
  qsim: [{ time: '2005-01-01', simulated: 3.3 }],
  files: [{ path: '/staging/abc/simulated_series.csv' }],
  warnings: [],
}

test('TC-15-35 simulate：parameters 与 fromCalibration 必须二选一', async () => {
  const { deps } = makeDeps({ invokePython: async () => ({ data: SIM_DATA }) })
  await assert.rejects(() => handleSimulate({ ...SIM_INPUT, parameters: undefined }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    return true
  })
  await assert.rejects(
    () => handleSimulate({ ...SIM_INPUT, fromCalibration: '/artifacts/a/calibration.json' }, deps),
    (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    },
  )
})

test('TC-15-36 simulate：请求体与整形（产物类 simulation）', async () => {
  const { deps, calls, committed } = makeDeps({ invokePython: async () => ({ data: SIM_DATA }) })
  const result = await handleSimulate(SIM_INPUT, deps)
  assert.equal(calls[0].operation, 'hydromodel-simulate')
  assert.equal(calls[0].params.parameters.x1, 300)
  assert.equal(result.action, 'simulate')
  assert.equal(result.rows, 181)
  assert.deepEqual(result.period, { start: '2005-01-01', end: '2005-06-30' })
  assert.equal(result.qsim.length, 1)
  assert.equal(committed[0].class, 'simulation')
})

test('TC-15-37 simulate：fromCalibration 越界（不在插件产物库）→ INVALID_INPUT', async () => {
  const { deps } = makeDeps({ invokePython: async () => ({ data: SIM_DATA }) })
  await assert.rejects(
    () => handleSimulate({ ...SIM_INPUT, parameters: undefined, fromCalibration: '/etc/passwd' }, deps),
    (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      expectPaths(error.details.readableRoots, ['/cache', '/artifacts', '/data'])
      return true
    },
  )
})

test('TC-15-38 simulate：未知 unit / 未知指标 → INVALID_INPUT', async () => {
  const { deps } = makeDeps({ invokePython: async () => ({ data: SIM_DATA }) })
  await assert.rejects(() => handleSimulate({ ...SIM_INPUT, unit: 'cfs' }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    return true
  })
  await assert.rejects(
    () => handleEvaluate({ ...SIM_INPUT, parameters: undefined, fromCalibration: '/artifacts/a/calibration.json', metrics: ['XYZ'] }, deps),
    (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    },
  )
})

test('TC-15-43 指标清单进复用键：3 个指标的旧产物不会被 9 个指标的调用复用', async () => {
  const seen = []
  const { deps, calls } = makeDeps()
  deps.artifacts.find = async (query) => {
    seen.push(query.params)
    return { hit: true, meta: { artifactId: 'demo/01052500/simulation/series-x', extra: { result: {} } }, dir: '/artifacts/x' }
  }
  await handleEvaluate(
    {
      fromCalibration: '/artifacts/demo/01052500/simulation/series-x/simulated_series.csv',
      dataset: 'demo',
      basinId: '01052500',
      model: 'gr4j',
      metrics: ['NSE', 'KGE', 'RMSE', 'Bias'],
    },
    deps,
  )
  assert.deepEqual(seen[0].metrics, ['NSE', 'KGE', 'RMSE', 'Bias'])
  // 复用命中时不会再起子进程，这一点也顺带确认（calls 为空）。
  assert.equal(calls.length, 0)
})

test('TC-15-41 evaluate 只给 fromCalibration 时从产物恢复 model/dataset/basinId/period', async () => {
  const contract = {
    model: 'gr4j',
    dataset: 'demo',
    basinId: '01052500',
    testPeriod: ['2005-01-01', '2014-09-30'],
  }
  const { deps, calls } = makeDeps({
    io: { fs: { readFile: async () => JSON.stringify(contract) } },
  })
  const result = await handleEvaluate({ fromCalibration: '/artifacts/demo/01052500/calibration/run-x/calibration.json' }, deps)
  assert.equal(result.action, 'evaluate')
  assert.equal(calls[0].params.model, 'gr4j')
  assert.equal(calls[0].params.basinId, '01052500')
  assert.deepEqual(calls[0].params.period, ['2005-01-01', '2014-09-30'])
})

test('TC-15-42 产物读不到时回落到标准错误提示（不静默猜）', async () => {
  const { deps } = makeDeps({ io: { fs: { readFile: async () => { throw new Error('ENOENT') } } } })
  await assert.rejects(
    () => handleEvaluate({ fromCalibration: '/nope/calibration.json' }, deps),
    (error) => error.code === 'INVALID_INPUT' && /读不到率定产物/.test(error.message),
  )
})

test('TC-15-39 evaluate：委托 simulate，动作名与指标透传', async () => {
  const { deps, calls } = makeDeps({ invokePython: async () => ({ data: { ...SIM_DATA, op: 'evaluate', metrics: { NSE: 0.6, KGE: 0.55 } } }) })
  const result = await handleEvaluate(
    { ...SIM_INPUT, parameters: undefined, fromCalibration: '/artifacts/a/calibration.json', metrics: ['NSE', 'KGE'] },
    deps,
  )
  assert.equal(calls[0].operation, 'hydromodel-evaluate')
  assert.deepEqual(calls[0].params.metrics, ['NSE', 'KGE'])
  assert.equal(result.action, 'evaluate')
  assert.equal(result.metrics.NSE, 0.6)
})

test('TC-15-40 evaluate 缺 fromCalibration → INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  await assert.rejects(() => handleEvaluate({ ...SIM_INPUT }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    assert.match(error.message, /fromCalibration/)
    return true
  })
})
/* ------------------------------------------------------------------ *
 * 复用判据的透明度（用户会问「下次会不会复用、差一点还算不算一样」）
 * ------------------------------------------------------------------ */

test('TC-15-46 复用命中时明确告知「跳过了率定」与 force 的用法', async () => {
  const { deps, calls } = makeDeps()
  deps.artifacts.find = async () => ({
    hit: true,
    meta: { artifactId: 'demo/01052500/calibration/run-abc12345', extra: { result: { model: 'gr4j', algorithm: 'SCE_UA', basinId: '01052500', bestParams: { x1: 300 }, metrics: {} } } },
    dir: '/artifacts/demo/01052500/calibration/run-abc12345',
  })
  const result = await handleCalibrate({ ...BASE }, deps)
  assert.equal(result.reused, true)
  assert.equal(calls.length, 0, '命中复用不能再起子进程')
  assert.ok(result.warnings.some((item) => item.includes('命中已有率定产物')), result.warnings.join('|'))
  assert.ok(result.warnings.some((item) => item.includes('force:true')), result.warnings.join('|'))
})

test('TC-15-47 近似但不等的旧产物：说清差在哪，并且仍然重新率定', async () => {
  const { deps, calls } = makeDeps()
  // 第一次 find（精确命中）落空；list 给出同流域同模型的一份旧产物，
  // 它的 meta.params 只跟当前请求差在目标函数上。
  deps.artifacts.find = async () => ({ hit: false })
  deps.artifacts.list = async () => ({
    items: [{ artifactId: 'demo/01052500/calibration/run-old00001', path: '/artifacts/old', kind: 'gr4j-SCE_UA' }],
    total: 1,
  })
  deps.io = {
    fs: {
      readFile: async () =>
        JSON.stringify({
          params: {
            dataset: 'demo',
            basinId: '01052500',
            model: 'gr4j',
            algorithm: 'SCE_UA',
            loss: 'RMSE',
            warmupLength: 365,
            trainPeriod: ['1981-01-01', '2004-12-31'],
            testPeriod: ['2005-01-01', '2014-09-30'],
            qc: true,
            algorithmParams: {},
            paramRangeFileSha256: null,
            datasetRecordUpdatedAt: DATASET.updatedAt,
          },
        }),
    },
  }
  const result = await handleCalibrate({ ...BASE }, deps)
  assert.equal(result.reused, false)
  assert.equal(calls.length, 1, '近似不算命中，必须重新率定')
  const note = result.warnings.find((item) => item.includes('同流域同模型')) ?? ''
  assert.ok(note.includes('run-old00001'), note)
  assert.ok(note.includes('目标函数'), note)
  // 只差一个字段时说「目标函数」就够，不该把没变的东西也念一遍。
  assert.ok(!note.includes('训练期'), note)
})

test('TC-15-48 allowNegativeFlow 透传给脚本（负值按 0 处理的开关）', async () => {
  const { deps, calls } = makeDeps()
  await handleCalibrate({ ...BASE, allowNegativeFlow: true }, deps)
  assert.equal(calls[0].params.allowNegativeFlow, true)

  const sim = makeDeps()
  await handleSimulate({ ...SIM_INPUT, allowNegativeFlow: true }, sim.deps)
  assert.equal(sim.calls[0].params.allowNegativeFlow, true)

  // 不传时不下发（脚本默认 false，不要给它一个"看起来显式关闭"的值）
  const plain = makeDeps()
  await handleCalibrate({ ...BASE }, plain.deps)
  assert.equal('allowNegativeFlow' in plain.calls[0].params, false)
})

test('TC-15-49 近似提示不能把自己当近似产物，也不能报「数据集不同」', async () => {
  const { deps } = makeDeps()
  deps.artifacts.find = async () => ({ hit: false })
  deps.artifacts.commit = async (input) => ({
    artifactId: 'demo/01052500/calibration/run-new00001',
    dir: '/artifacts/new',
    files: input.payloads,
  })
  deps.artifacts.list = async () => ({
    items: [
      { artifactId: 'demo/01052500/calibration/run-new00001', path: '/artifacts/new', kind: 'gr4j-SCE_UA' },
      { artifactId: 'demo/01052500/calibration/run-old00002', path: '/artifacts/old', kind: 'gr4j-SCE_UA' },
    ],
    total: 2,
  })
  const base = {
    dataset: 'demo',
    basinId: '01052500',
    model: 'gr4j',
    algorithm: 'SCE_UA',
    loss: 'NSE',
    warmupLength: 365,
    trainPeriod: ['1981-01-01', '2004-12-31'],
    testPeriod: ['2005-01-01', '2014-09-30'],
    qc: true,
    algorithmParams: {},
    paramRangeFileSha256: null,
    datasetRecordUpdatedAt: DATASET.updatedAt,
  }
  const oldParams = { ...base, loss: 'RMSE' }
  deps.io = {
    fs: {
      readFile: async (path) =>
        // 用正则匹配分隔符：Windows 上 join 出来的路径是 `\\artifacts\\old\\meta.json`
        JSON.stringify({ params: /[\\/]old[\\/]/.test(String(path)) ? oldParams : base }),
    },
  }
  const result = await handleCalibrate({ ...BASE }, deps)
  const note = result.warnings.find((item) => item.includes('同流域同模型')) ?? ''
  assert.ok(note.includes('run-old00002'), note)
  assert.ok(!note.includes('run-new00001'), note)
  assert.ok(!note.includes('数据集不同'), note)
  assert.ok(note.includes('目标函数'), note)
})

test('TC-15-50 发散（目标函数 NaN）时不入库，返回 null 参数与明确的下一步', async () => {
  const { deps, calls, committed } = makeDeps({
    invokePython: async () => ({
      data: { ...CALIBRATE_DATA, bestParams: {}, bestParamsNormalized: null, bestParamsRaw: null, objectiveValue: null, diverged: true, metrics: {} },
      warnings: [],
    }),
  })
  const result = await handleCalibrate({ ...BASE }, deps)
  assert.equal(calls.length, 1)
  assert.equal(result.diverged, true)
  assert.equal(result.artifactId, null)
  assert.equal(committed.length, 0, '发散结果不能进产物库')
  assert.ok(result.warnings.some((item) => item.includes('发散')), result.warnings.join('|'))
  assert.ok(result.hints.some((item) => item.includes('hydro_qc')), result.hints.join('|'))
})

test('TC-15-51 旧产物里若是发散的（参数全 null），不能复用它', async () => {
  const { deps, calls } = makeDeps()
  deps.artifacts.find = async () => ({
    hit: true,
    meta: {
      artifactId: 'demo/01052500/calibration/run-poisoned',
      extra: { result: { model: 'gr4j', algorithm: 'SCE_UA', basinId: '01052500', bestParams: { x1: null }, diverged: true } },
    },
    dir: '/artifacts/poisoned',
  })
  const result = await handleCalibrate({ ...BASE }, deps)
  assert.equal(calls.length, 1, '发散产物必须被视为未命中，重新率定')
  assert.equal(result.reused, false)
})

/* ------------------------------------------------------------------ *
 * 自定义参数范围（部分覆盖 + 复用键）
 * ------------------------------------------------------------------ */

test('TC-15-52 paramRanges 部分覆盖透传给脚本，未列出的参数保持默认', async () => {
  const { deps, calls } = makeDeps()
  await handleCalibrate({ ...BASE, paramRanges: { x1: [200, 800], x3: [10, 120] } }, deps)
  assert.deepEqual(calls[0].params.paramRanges, { x1: [200, 800], x3: [10, 120] })

  // 不传时不下发：脚本那边会走 MODEL_PARAM_DICT 的默认范围，不要给它一个"空覆盖"。
  const plain = makeDeps()
  await handleCalibrate({ ...BASE }, plain.deps)
  assert.equal('paramRanges' in plain.calls[0].params, false)
})

test('TC-15-53 paramRanges 形状错误必须拦住（数组/两个数/下限小于上限/非空键）', async () => {
  const cases = [
    { bad: 'abc', why: '必须是对象' },
    { bad: { x1: 100 }, why: '必须是 [下限, 上限] 两个数' },
    { bad: { x1: [100] }, why: '两个数' },
    { bad: { x1: [100, 800, 3] }, why: '两个数' },
    { bad: { x1: [100, 'abc'] }, why: '有限数字' },
    { bad: { x1: [800, 800] }, why: '下限必须小于上限' },
    { bad: { x1: [900, 100] }, why: '下限必须小于上限' },
    { bad: { '': [1, 2] }, why: '空参数名' },
  ]
  for (const item of cases) {
    const { deps, calls } = makeDeps()
    await assert.rejects(
      () => handleCalibrate({ ...BASE, paramRanges: item.bad }, deps),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT', JSON.stringify(item))
        assert.ok(String(error.message).includes(item.why), `${JSON.stringify(item.bad)} → ${error.message}`)
        return true
      },
    )
    assert.equal(calls.length, 0, `${JSON.stringify(item.bad)} 不该起子进程`)
  }
})

test('TC-15-54 paramRanges 进复用键：改了范围就必须重新率定', async () => {
  const { deps } = makeDeps()
  /** @type {any[]} */
  const seen = []
  deps.artifacts.find = async (input) => {
    seen.push(input.params)
    return { hit: false }
  }
  await handleCalibrate({ ...BASE, paramRanges: { x1: [200, 800] } }, deps)
  assert.deepEqual(seen[0].paramRanges, { x1: [200, 800] })

  // 没给范围时键里不该出现这个字段，否则老产物全部失配、复用等于关掉。
  const plain = makeDeps()
  /** @type {any[]} */
  const seenPlain = []
  plain.deps.artifacts.find = async (input) => {
    seenPlain.push(input.params)
    return { hit: false }
  }
  await handleCalibrate({ ...BASE }, plain.deps)
  assert.equal('paramRanges' in seenPlain[0], false)
})

test('TC-15-55 paramRangeFile 的内容哈希进复用键（换文件不能命中旧产物）', async () => {
  const bytes = new TextEncoder().encode('gr4j:\n  param_name: [x1]\n  param_range: {x1: [1, 2]}\n')
  const { deps, calls } = makeDeps({
    io: { fs: { readFileBytes: async () => bytes } },
  })
  /** @type {any[]} */
  const seen = []
  deps.artifacts.find = async (input) => {
    seen.push(input.params)
    return { hit: false }
  }
  await handleCalibrate({ ...BASE, paramRangeFile: '/data/range.yaml' }, deps)
  assert.match(String(seen[0].paramRangeFileSha256), /^sha256:[0-9a-f]{64}$/)
  expectPath(calls[0].params.paramRangeFile, '/data/range.yaml')

  // 同一路径但内容不同 → 哈希不同（这正是「换文件却命中旧产物」的根源）
  const other = makeDeps({ io: { fs: { readFileBytes: async () => new TextEncoder().encode('different') } } })
  /** @type {any[]} */
  const seenOther = []
  other.deps.artifacts.find = async (input) => {
    seenOther.push(input.params)
    return { hit: false }
  }
  await handleCalibrate({ ...BASE, paramRangeFile: '/data/range.yaml' }, other.deps)
  assert.notEqual(seen[0].paramRangeFileSha256, seenOther[0].paramRangeFileSha256)

  // 读不到文件 → INVALID_INPUT（不能静默按 null 进键，否则又会复用错产物）
  const broken = makeDeps({
    io: { fs: { readFileBytes: async () => { throw new Error('ENOENT') } } },
  })
  await assert.rejects(
    () => handleCalibrate({ ...BASE, paramRangeFile: '/data/missing.yaml' }, broken.deps),
    (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      assert.ok(String(error.message).includes('paramRangeFile'))
      return true
    },
  )
})

test('TC-15-56 近似提示不能把「键顺序不同」误报成差异（对象按结构比较）', async () => {
  const { deps } = makeDeps()
  deps.artifacts.find = async () => ({ hit: false })
  deps.artifacts.list = async () => ({
    items: [{ artifactId: 'demo/01052500/calibration/run-old00002', path: '/artifacts/old2', kind: 'gr4j-SCE_UA' }],
    total: 1,
  })
  // 产物库里存的是 canonicalize 过的键顺序（kstop/ngs/rep），内存里是用户传入顺序
  // （rep/ngs/kstop）；只改了 paramRanges，提示里就不该出现「算法参数」。
  deps.io = {
    fs: {
      readFile: async () =>
        JSON.stringify({
          params: {
            dataset: 'demo',
            basinId: '01052500',
            model: 'gr4j',
            algorithm: 'SCE_UA',
            loss: 'NSE',
            warmupLength: 365,
            trainPeriod: ['1981-01-01', '2004-12-31'],
            testPeriod: ['2005-01-01', '2014-09-30'],
            qc: true,
            algorithmParams: { kstop: 2, ngs: 2, rep: 30 },
            paramRangeFileSha256: null,
            paramRanges: { x1: [300, 400] },
            datasetRecordUpdatedAt: DATASET.updatedAt,
          },
        }),
    },
  }
  const result = await handleCalibrate(
    {
      ...BASE,
      algorithmParams: { rep: 30, ngs: 2, kstop: 2 },
      paramRanges: { x1: [310, 400] },
    },
    deps,
  )
  const note = result.warnings.find((item) => item.includes('同流域同模型')) ?? ''
  assert.ok(note.includes('自定义参数范围'), note)
  assert.ok(!note.includes('算法参数'), `键顺序不同不该算差异：${note}`)
})

/* ------------------------------------------------------------------ *
 * 多流域批量率定（batch）
 * ------------------------------------------------------------------ */

test('TC-15-57 resolveWorkers：auto 取「核数-1、内存、上限 8、流域数」的最小值', async () => {
  const { resolveWorkers } = await import('../../src/packages/hydromodel/tools/run.logic.js')
  const GB = 1024 * 1024 * 1024
  // 15 核、48GB 空闲、3 个流域 → 受流域数限制
  assert.equal(resolveWorkers({ basinCount: 3, parallel: 'auto', cpuCount: 15, freeMemBytes: 48 * GB }), 3)
  // 4 核 → 核数-1 = 3
  assert.equal(resolveWorkers({ basinCount: 10, parallel: 'auto', cpuCount: 4, freeMemBytes: 48 * GB }), 3)
  // 15 核但只有 3.2GB 空闲 → (3.2-2)/0.5 = 2
  assert.equal(resolveWorkers({ basinCount: 10, parallel: 'auto', cpuCount: 15, freeMemBytes: Math.round(3.2 * GB) }), 2)
  // 内存算出来是 0/负数时至少要开 1 个（不能因为算错就一个都不跑）
  assert.equal(resolveWorkers({ basinCount: 10, parallel: 'auto', cpuCount: 15, freeMemBytes: 1 * GB }), 1)
  // 上限 8：64 核也只开 8
  assert.equal(resolveWorkers({ basinCount: 40, parallel: 'auto', cpuCount: 64, freeMemBytes: 128 * GB }), 8)
  // 串行回退
  assert.equal(resolveWorkers({ basinCount: 10, parallel: 'off', cpuCount: 15, freeMemBytes: 48 * GB }), 1)
  // 显式数字：夹在 1..32 且不超过流域数
  assert.equal(resolveWorkers({ basinCount: 10, parallel: 4, cpuCount: 15, freeMemBytes: 48 * GB }), 4)
  assert.equal(resolveWorkers({ basinCount: 2, parallel: 8, cpuCount: 15, freeMemBytes: 48 * GB }), 2)
  // 宿主没给核数/内存时退回安全值（1 个核）
  assert.equal(resolveWorkers({ basinCount: 5, parallel: 'auto' }), 1)
})

test('TC-15-58 readBasins / readParallel：冲突、空值、去重、超限、非法并行度都拦', async () => {
  const { readBasins, readParallel } = await import('../../src/packages/hydromodel/tools/run.logic.js')
  assert.deepEqual(readBasins({ basinId: '01013500' }), ['01013500'])
  assert.deepEqual(readBasins({ basins: ['b', 'a', 'b'] }), ['b', 'a'], '去重且保序')
  const bad = [
    { basinId: 'a', basins: ['b'] },
    {},
    { basins: [] },
    { basins: ['a', ''] },
    { basins: 'a' },
    { basins: Array.from({ length: 33 }, (_, i) => `b${i}`) },
  ]
  for (const input of bad) {
    assert.throws(() => readBasins(input), (error) => error.code === 'INVALID_INPUT', JSON.stringify(input))
  }
  assert.equal(readParallel(undefined), 'auto')
  assert.equal(readParallel(true), 'auto')
  assert.equal(readParallel(false), 'off')
  assert.equal(readParallel('serial'), 'off')
  assert.equal(readParallel(4), 4)
  for (const raw of [0, -1, 33, 2.5, 'four']) {
    assert.throws(() => readParallel(raw), (error) => error.code === 'INVALID_INPUT', String(raw))
  }
})

test('TC-15-59 批量：流域逐个入库、结果按输入顺序、summary 计数正确', async () => {
  const { deps, calls } = makeDeps({
    system: { cpuCount: 15, freeMemBytes: 48 * 1024 * 1024 * 1024 },
    invokePython: async (call) => ({
      data: { ...CALIBRATE_DATA, basinId: call.params.basinId },
      warnings: [],
    }),
  })
  const result = await handleCalibrate({ ...BASE, basinId: undefined, basins: ['b1', 'b2', 'b3'] }, deps)
  assert.equal(result.mode, 'batch')
  assert.equal(result.state, 'done')
  assert.equal(result.workers, 3)
  assert.deepEqual(result.items.map((item) => item.basinId), ['b1', 'b2', 'b3'])
  assert.deepEqual(result.items.map((item) => item.ok), [true, true, true])
  assert.deepEqual(result.summary, { requested: 3, succeeded: 3, failed: 0, cancelled: 0, workers: 3, wallSeconds: 0 })
  assert.equal(calls.length, 3, '每个流域各起一次 Python')
  assert.deepEqual(calls.map((call) => call.params.basinId), ['b1', 'b2', 'b3'])
})

test('TC-15-60 批量：单个流域失败不影响其它，state 变 partial 并如实报错', async () => {
  const { deps } = makeDeps({
    system: { cpuCount: 4, freeMemBytes: 48 * 1024 * 1024 * 1024 },
    invokePython: async (call) => {
      if (call.params.basinId === 'bad') {
        const error = new Error('数据集目录还没就绪')
        error.code = 'INVALID_INPUT'
        throw error
      }
      return { data: { ...CALIBRATE_DATA, basinId: call.params.basinId }, warnings: [] }
    },
  })
  const result = await handleCalibrate({ ...BASE, basinId: undefined, basins: ['ok1', 'bad', 'ok2'] }, deps)
  assert.equal(result.state, 'partial')
  assert.deepEqual(result.summary, { requested: 3, succeeded: 2, failed: 1, cancelled: 0, workers: 3, wallSeconds: 0 })
  assert.deepEqual(result.items.map((item) => item.ok), [true, false, true])
  assert.equal(result.items[1].error.code, 'INVALID_INPUT')
  assert.equal(result.items[1].error.message, '数据集目录还没就绪')
  assert.equal(result.items[0].artifactId.includes('ok1'), true)
  assert.equal(result.warnings.length, 1)
})

test('TC-15-60a 批量：信号已 aborted 时一个子进程都不起，全部记为已取消', async () => {
  const controller = new AbortController()
  controller.abort()
  const { deps, calls } = makeDeps({
    signal: controller.signal,
    system: { cpuCount: 15, freeMemBytes: 48 * 1024 * 1024 * 1024 },
  })
  const result = await handleCalibrate({ ...BASE, basinId: undefined, basins: ['b1', 'b2', 'b3'] }, deps)
  assert.equal(calls.length, 0, '取消后绝不起 Python 子进程')
  assert.equal(result.state, 'cancelled')
  assert.deepEqual(result.items.map((item) => item.state), ['cancelled', 'cancelled', 'cancelled'])
  assert.equal(result.summary.cancelled, 3)
  assert.equal(result.summary.succeeded, 0)
  assert.equal(result.summary.failed, 0, '取消不是失败')
  assert.equal(result.items[0].error.cancelled, true)
})

test('TC-15-60b 批量：跑到一半取消，剩余流域不再起进程（串行回退）', async () => {
  const controller = new AbortController()
  const { deps, calls } = makeDeps({
    signal: controller.signal,
    invokePython: async (call) => {
      // 第一个流域跑完后用户按下取消
      controller.abort()
      return { data: { ...CALIBRATE_DATA, basinId: call.params.basinId }, warnings: [] }
    },
  })
  const result = await handleCalibrate(
    { ...BASE, basinId: undefined, basins: ['b1', 'b2', 'b3'], parallel: 'off' },
    deps,
  )
  assert.equal(calls.length, 1, '只有第一个流域起了进程，剩余两个被取消拦下')
  assert.equal(result.state, 'cancelled')
  assert.equal(result.items[0].ok, true, '已跑完的流域结果保留')
  assert.equal(result.items[1].state, 'cancelled')
  assert.equal(result.items[2].state, 'cancelled')
  assert.equal(result.summary.succeeded, 1)
  assert.equal(result.summary.cancelled, 2)
})

test('TC-15-61 批量 parallel:"off" 串行执行（同一时刻只有一个在跑）', async () => {
  let inFlight = 0
  let peak = 0
  const { deps } = makeDeps({
    system: { cpuCount: 15, freeMemBytes: 48 * 1024 * 1024 * 1024 },
    invokePython: async (call) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight -= 1
      return { data: { ...CALIBRATE_DATA, basinId: call.params.basinId }, warnings: [] }
    },
  })
  const result = await handleCalibrate(
    { ...BASE, basinId: undefined, basins: ['a', 'b', 'c'], parallel: 'off' },
    deps,
  )
  assert.equal(result.workers, 1)
  assert.equal(peak, 1, '串行回退：任意时刻只应有一个率定在跑')
})

test('TC-15-62 批量 auto 真的并行（并发度受 workers 限制）', async () => {
  let inFlight = 0
  let peak = 0
  const { deps } = makeDeps({
    system: { cpuCount: 5, freeMemBytes: 48 * 1024 * 1024 * 1024 }, // 5 核 → 4 并发
    invokePython: async (call) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 10))
      inFlight -= 1
      return { data: { ...CALIBRATE_DATA, basinId: call.params.basinId }, warnings: [] }
    },
  })
  const result = await handleCalibrate(
    { ...BASE, basinId: undefined, basins: ['a', 'b', 'c', 'd', 'e', 'f'] },
    deps,
  )
  assert.equal(result.workers, 4)
  assert.ok(peak > 1, `应当并行，实测峰值 ${peak}`)
  assert.ok(peak <= 4, `并发度不得超过 workers=4，实测 ${peak}`)
})

test('自动并行报告内存限制，显式并行数会启动多个流域', async () => {
  const system = { cpuCount: 15, freeMemBytes: 1536 * 1024 * 1024 }
  const { deps } = makeDeps({ system })
  const plans = []
  const input = { ...BASE, basinId: undefined, basins: ['a', 'b', 'c'] }
  const onWorkerPlan = plan => plans.push(plan)
  await handleCalibrate(input, { ...deps, onWorkerPlan })
  assert.deepEqual(plans[0], { workers: 1, limit: 'memory', freeMemBytes: system.freeMemBytes })

  let active = 0
  let peak = 0
  await handleCalibrate({ ...input, parallel: 2 }, { ...deps, onWorkerPlan,
    invokePython: async call => {
      active++
      peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 5))
      active--
      return { data: { ...CALIBRATE_DATA, basinId: call.params.basinId }, warnings: [] }
    },
  })
  assert.deepEqual(plans[1], { workers: 2, limit: 'manual' })
  assert.equal(peak, 2)
})

test('TC-15-63 单流域路径保持原样（不返回 batch 结构）', async () => {
  const { deps } = makeDeps({ system: { cpuCount: 15, freeMemBytes: 48 * 1024 * 1024 * 1024 } })
  const result = await handleCalibrate({ ...BASE }, deps)
  assert.equal(result.mode, undefined)
  assert.equal(result.action, 'calibrate')
  assert.equal(result.basinId, '01052500')
  assert.ok(result.bestParams)
})

test('TC-15-66 批量是"谁空谁上"的动态调度，不是整批等最慢的那个', async () => {
  // 三个流域：慢(60ms) → 快(10ms) → 快(10ms)，2 个进程。
  // 若按"分批等待"（先 [a,b] 全完再跑 c），c 必须等 a 的 60ms；
  // 动态调度下 b 一结束（10ms）就立刻开始 c，c 也应在 a 结束前完成。
  const events = []
  const startedAt = Date.now()
  const durations = { slow: 60, fast1: 10, fast2: 10 }
  const { deps } = makeDeps({
    system: { cpuCount: 3, freeMemBytes: 48 * 1024 * 1024 * 1024 }, // 2 并发
    invokePython: async (call) => {
      const basin = call.params.basinId
      events.push({ basin, phase: 'start', at: Date.now() - startedAt })
      await new Promise((resolve) => setTimeout(resolve, durations[basin]))
      events.push({ basin, phase: 'end', at: Date.now() - startedAt })
      return { data: { ...CALIBRATE_DATA, basinId: basin }, warnings: [] }
    },
  })
  await handleCalibrate(
    { ...BASE, basinId: undefined, basins: ['slow', 'fast1', 'fast2'] },
    deps,
  )
  const fast2Start = events.find((e) => e.basin === 'fast2' && e.phase === 'start')?.at ?? -1
  const slowEnd = events.find((e) => e.basin === 'slow' && e.phase === 'end')?.at ?? -1
  assert.ok(fast2Start >= 0, 'fast2 必须被启动')
  assert.ok(
    fast2Start < slowEnd,
    `空缺进程应立即接管下一个流域（fast2 启动 ${fast2Start}ms，slow 结束 ${slowEnd}ms）`,
  )
})

/* ------------------------------------------------------------------ *
 * 率定档位（fast / precise / custom）
 * ------------------------------------------------------------------ */

test('TC-15-67 不传 preset 时默认走 fast，不把 algorithmParams 下发给脚本', async () => {
  const { deps, calls } = makeDeps()
  await handleCalibrate({ ...BASE }, deps)
  assert.equal(calls[0].params.preset, 'fast')
  assert.deepEqual(calls[0].params.algorithmParams, {}, 'fast 档由脚本按本机耗时换算，JS 不能塞自己的值')
})

test('TC-15-68 显式给 algorithmParams 但没给 preset 时按 custom 处理（用户写的参数必须生效）', async () => {
  const { deps, calls } = makeDeps()
  const algorithmParams = { rep: 1200, ngs: 10 }
  await handleCalibrate({ ...BASE, algorithmParams }, deps)
  assert.equal(calls[0].params.preset, 'custom')
  assert.deepEqual(calls[0].params.algorithmParams, algorithmParams)
})

test('TC-15-69 preset=custom 但没给 algorithmParams → 明确报错，不起子进程', async () => {
  const { deps, calls } = makeDeps()
  await assert.rejects(() => handleCalibrate({ ...BASE, preset: 'custom' }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    assert.match(error.message, /algorithmParams/)
    return true
  })
  assert.equal(calls.length, 0)
})

test('TC-15-70 preset 只能是 fast / precise / custom', async () => {
  const { deps, calls } = makeDeps()
  await assert.rejects(() => handleCalibrate({ ...BASE, preset: 'turbo' }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    assert.match(error.message, /fast \/ precise \/ custom/)
    return true
  })
  assert.equal(calls.length, 0)
})

test('TC-15-71 preset 进复用键：fast 的结果不能被 precise 命中', async () => {
  const { deps } = makeDeps()
  const seen = []
  deps.artifacts.find = async (query) => {
    seen.push(query.params)
    return { hit: false }
  }
  await handleCalibrate({ ...BASE, preset: 'fast' }, deps)
  await handleCalibrate({ ...BASE, preset: 'precise' }, deps)
  assert.equal(seen[0].preset, 'fast')
  assert.equal(seen[1].preset, 'precise')
})

test('TC-15-72 evaluationBudget 透传到返回体（单流域与批量都有）', async () => {
  const budget = {
    preset: 'fast',
    evalSeconds: 0.00027,
    loops: 50,
    perLoop: 36,
    plannedEvaluations: 1800,
    predictedSeconds: 0.486,
    complexes: 4,
    evaluations: 642,
    converged: true,
    algorithmParams: { rep: 1800, ngs: 4, kstop: 4, peps: 0.2, seed: 1234 },
  }
  const data = { ...CALIBRATE_DATA, preset: 'fast', evaluationBudget: budget }
  const { deps } = makeDeps({ invokePython: async () => ({ data, warnings: [] }) })
  const single = await handleCalibrate({ ...BASE }, deps)
  assert.equal(single.preset, 'fast')
  assert.deepEqual(single.evaluationBudget, budget)

  const { deps: batchDeps } = makeDeps({ invokePython: async () => ({ data, warnings: [] }) })
  const batch = await handleCalibrate({ ...BASE, basinId: undefined, basins: ['01052500', '02202600'] }, batchDeps)
  assert.equal(batch.mode, 'batch')
  for (const item of batch.items) {
    assert.equal(item.preset, 'fast')
    assert.deepEqual(item.evaluationBudget, budget)
  }
})

/* ------------------------------------------------------------------ *
 * 多流域批量的动态并行：上限公式、动态派发、取消后的 worker 计数
 * ------------------------------------------------------------------ */

const GiB = 1024 ** 3

/** 让微任务队列排空（runWithLimit 的 promise 链需要几轮微任务）。 */
const flush = () => new Promise((resolve) => setImmediate(resolve))

test('TC-15-77 自动并行按 CPU 空闲比例逐步增开，封顶为流域数/核数-1/8', () => {
  const samples = [
    { total: 0, idle: 0 },
    { total: 3000, idle: 2400 }, // 80% 空闲 → 容量 6，但每周期只 +1
    { total: 6000, idle: 5100 }, // 90% 空闲 → 容量 7（封顶 cpuCount-1）
    { total: 9000, idle: 8100 },
    { total: 12000, idle: 11100 },
    { total: 15000, idle: 14100 },
    { total: 18000, idle: 17100 },
    { total: 21000, idle: 20100 },
  ]
  let index = 0
  const reports = []
  const system = {
    cpuCount: 8,
    freeMemBytes: 16 * GiB,
    readCpuTimes: () => samples[Math.min(index++, samples.length - 1)],
  }
  const refresh = adaptiveWorkerPlan(system, 10, (plan) => reports.push(plan))
  assert.deepEqual(reports, [{ workers: 1, limit: 'load' }])
  assert.equal(refresh(1), 2)
  assert.deepEqual(reports.at(-1), { workers: 2, limit: 'load' })
  assert.equal(refresh(2), 3)
  assert.deepEqual(reports.at(-1), { workers: 3, limit: null })
  assert.equal(refresh(3), 4)
  assert.equal(refresh(4), 5)
  assert.equal(refresh(5), 6)
  assert.equal(refresh(6), 7)
  assert.equal(refresh(7), 7, '到达封顶后不再增开')
  assert.equal(reports.at(-1).workers, 7)
  assert.equal(reports.at(-1).limit, null)
})

test('TC-15-77b 自动并行的内存上限优先于 CPU 空闲，并回报可用内存', () => {
  let total = 0
  const system = {
    cpuCount: 8,
    freeMemBytes: 2.5 * GiB,
    readCpuTimes: () => { total += 3000; return { total, idle: total * 0.95 } },
  }
  const reports = []
  const refresh = adaptiveWorkerPlan(system, 10, (plan) => reports.push(plan))
  assert.equal(refresh(1), 2, '2.5GB 只够 2 个 512MB 进程（扣 2GB 保留）')
  // 新起的进程吃走 512MB 后，剩余 2GB 只够这 2 个在跑的进程，不再增开
  system.freeMemBytes -= 512 * 1024 * 1024
  assert.equal(refresh(2), 2)
  assert.equal(reports.at(-1).workers, 2)
  assert.equal(reports.at(-1).limit, 'memory', '瓶颈是内存，不是 CPU 空闲')
  assert.equal(reports.at(-1).freeMemBytes, 2.5 * GiB)
})

test('TC-15-77c 不满足自动并行条件时返回 null，由调用方退回固定并行数', () => {
  const readCpuTimes = () => ({ total: 3000, idle: 2400 })
  assert.equal(adaptiveWorkerPlan(null, 5), null)
  assert.equal(adaptiveWorkerPlan({ cpuCount: 8, freeMemBytes: 16 * GiB, readCpuTimes }, 1), null)
  assert.equal(adaptiveWorkerPlan({ cpuCount: 2, freeMemBytes: 16 * GiB, readCpuTimes }, 5), null)
  assert.equal(adaptiveWorkerPlan({ cpuCount: 8, freeMemBytes: 16 * GiB }, 5), null)
})

test('TC-15-78 runWithLimit 按 refreshLimit 动态增开并遵守新的上限', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  try {
    const started = []
    const gates = []
    const limits = [2, 1]
    const pending = runWithLimit([1, 2, 3], 1, (item) => {
      started.push(item)
      return new Promise((resolve) => gates.push(() => resolve(item)))
    }, undefined, () => (limits.length ? limits.shift() : 1))
    await flush()
    assert.deepEqual(started, [1], '初始上限 1：只起一个')
    t.mock.timers.tick(3000)
    await flush()
    assert.deepEqual(started, [1, 2], '上限升到 2：补起第二个')
    t.mock.timers.tick(3000)
    await flush()
    assert.deepEqual(started, [1, 2], '上限降到 1 且已有 2 个在跑：不再多开')
    gates[0]()
    await flush()
    assert.deepEqual(started, [1, 2], '仍有一个在跑，上限 1 已满')
    gates[1]()
    await flush()
    assert.deepEqual(started, [1, 2, 3], '都跑完后补起第三个')
    gates[2]()
    const { results, peak } = await pending
    assert.deepEqual(results, [1, 2, 3])
    assert.equal(peak, 2)
  } finally {
    t.mock.timers.reset()
  }
})

test('TC-15-79 runWithLimit 取消后不再派发新任务，未跑的槽位是空洞', async () => {
  const controller = new AbortController()
  const started = []
  const gate = []
  const pending = runWithLimit([1, 2, 3], 2, (item) => {
    started.push(item)
    return new Promise((resolve) => gate.push(() => resolve(item)))
  }, controller.signal, undefined)
  await flush()
  assert.deepEqual(started, [1, 2])
  controller.abort()
  gate[0]()
  gate[1]()
  const { results, peak } = await pending
  assert.deepEqual(started, [1, 2], '取消后不再起新的')
  assert.equal(results.length, 3, '未跑的槽位保留为空位')
  assert.deepEqual(results.slice(0, 2), [1, 2])
  assert.equal(results[2], undefined)
  assert.equal(peak, 2)
})

test('TC-15-79b 还没起跑就取消的批量校准不会报 0 个 worker', async () => {
  const { deps } = makeDeps({
    invokePython: async () => { throw new Error('取消后不该调用 Python') },
    signal: AbortSignal.abort(),
  })
  const result = await handleCalibrateBatch({ model: 'gr4j', dataset: 'demo', basins: ['B01', 'B02'] }, deps)
  assert.equal(result.state, 'cancelled')
  assert.equal(result.workers, 1)
  assert.equal(result.parallel, 'auto(1)')
  assert.equal(result.summary.workers, 1)
  assert.deepEqual(result.items.map((item) => item.state), ['cancelled', 'cancelled'])
})
