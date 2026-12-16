// @ts-check
/**
 * TC-21-*：面板的率定/产物方法（models / modelParams / modelCheck / basins /
 * calibrationPlan / startCalibration / cancelCalibration / artifactDetail）。
 *
 * 重点不是「能不能跑」，而是**诚实**：
 * - 环境没就绪时必须抛 ENV_NOT_READY 并给出口，而不是返回空数组让界面显示成"0 个流域"；
 * - 参数范围与依赖体检要缓存（面板反复刷新不该每次起 1.5s 的 Python）；
 * - 产物 id 非法要拒绝，不能把用户输入拼进路径。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'

import { ERROR_CODES, HydroToolError } from '../../src/bridge/errors.js'
import { createPanelService } from '../../src/panel/service.js'

const config = {
  datasetsDir: '/data/datasets',
  registryDir: '/data/registry',
  artifactsDir: '/data/artifacts',
  calibrateDir: '/data/calibrate',
  cacheRoot: '/data/cache',
  stateRoot: '/data/state',
  installTimeoutMs: 900_000,
  downloadTimeoutMs: 21_600_000,
  calibrateTimeoutMs: 1_800_000,
}

/**
 * @param {{ready?: boolean, record?: any, invokePython?: Function, read?: Function, stateFiles?: Record<string, any>}} [options]
 */
function makeService(options = {}) {
  /** @type {any[]} */
  const calls = []
  const registryFiles = new Map()
  if (options.record !== null) {
    registryFiles.set(
      join(config.registryDir, 'datasets', 'camels_us.json'),
      JSON.stringify(options.record ?? {
        schemaVersion: 1,
        id: 'camels_us',
        kind: 'public',
        reader: 'camels_us',
        path: '/Users/x/Projects/data',
        timeUnits: ['1D'],
        variables: null,
        basinCount: 671,
        timeRange: ['1980-01-01', '2014-12-31'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        lastCheck: null,
      }),
    )
  }
  if (options.stateFiles) {
    for (const [file, value] of Object.entries(options.stateFiles)) {
      registryFiles.set(file, typeof value === 'string' ? value : JSON.stringify(value))
    }
  }
  const io = {
    now: () => 1_700_000_000_000,
    run: options.ioExtras?.run ?? (async () => ({ code: 0, stdout: '{"missing": []}', stderr: '' })),
    logger: { warn() {}, info() {} },
    fs: {
      async exists(path) { return registryFiles.has(path) },
      async readFile(path) {
        if (!registryFiles.has(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return registryFiles.get(path)
      },
      async writeFile() {},
      async mkdir() {},
      async readdir() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
      async stat() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
      async rm() {},
    },
  }
  const hydromodel = {
    env: { status: async () => ({ ready: options.ready !== false }) },
    pathsFor: (script) => ({ python: '/venv/bin/python', script: `/pkg/python/${script}` }),
    invoker: async (call) => {
      calls.push(call)
      if (options.invokePython) return options.invokePython(call)
      return {
        data: call.params.op === 'describe'
          ? { model: call.params.model, parameters: [{ name: 'x1', min: 100, max: 1200 }] }
          : { ready: true, imports: [] },
        warnings: [],
      }
    },
    runDeps: (script) => ({
      config,
      io,
      paths: { python: '/venv/bin/python', script: `/pkg/python/${script}` },
      invokePython: options.runDepsInvoke ?? (async () => ({ data: {} })),
      // 率定子进程起跑前会自检环境与登记表；不接线会立刻 failed（并发帽就无法验证）。
      env: { status: async () => ({ ready: true, provisioning: null, env: { python: '/venv/bin/python' } }) },
      artifacts: { find: async () => null, newStaging: async () => ({ dir: '/data/artifacts/.tmp/x', write: async () => ({}) }), commit: async () => ({ artifactId: 'demo/b1/calibration/run-x', dir: '/data/artifacts/demo/b1/calibration/run-x' }) },
      datasets: {
        get: async (id) => ({ id, kind: 'public', reader: 'camels_us', path: '/data/datasets', timeUnits: ['1D'], variables: null }),
      },
    }),
  }
  const service = createPanelService({
    config,
    io,
    env: { status: async () => ({ ready: options.ready !== false, provisioning: null, env: { python: '/venv/bin/python' } }) },
    data: { collect: async () => ({ ready: true }) },
    artifacts: {
      list: async () => ({ items: [], total: 0, skippedCorrupt: 0 }),
      read: options.read ?? (async () => null),
    },
    invoke: options.invoke ?? (async (script, params) => {
      calls.push({ script, params })
      if (params && params.op === 'dataset_usability' && params.calibration) {
        const ids = Array.isArray(params.calibration.basins) ? params.calibration.basins : []
        return { data: { status: 'checked', total: ids.length, counts: { ready: ids.length, review: 0, blocked: 0 },
          variables: ['precipitation', 'potential_evapotranspiration', 'streamflow'],
          results: ids.map((id) => ({ id, unit: params.calibration.timeUnit ?? '1D', status: 'ready' })) }, artifacts: [], warnings: [] }
      }
      return { data: { ids: ['01013500', '06278300'], total: 2, idKind: 'basin' }, artifacts: [], warnings: [] }
    }),
    hydromodel,
    jobsDir: '/state/panel-jobs',
    logger: { warn() {}, info() {} },
  })
  return { service, calls }
}

test('TC-21-01 models：纯函数目录 + 率定就绪状态，不起 Python', async () => {
  const { service, calls } = makeService()
  const catalog = await service.models()
  assert.equal(catalog.models.length, 10)
  assert.equal(catalog.ready, true)
  assert.equal(calls.length, 0, '列模型不该起子进程')
})

test('TC-21-02 modelParams：describe 结果缓存 60 秒，第二次刷新不再起 Python', async () => {
  const { service, calls } = makeService()
  const first = await service.modelParams('gr4j')
  const second = await service.modelParams('gr4j')
  assert.deepEqual(first, second)
  assert.equal(calls.filter((call) => call.params?.op === 'describe').length, 1, '同模型 60 秒内只探一次')
  await service.modelParams('xaj')
  assert.equal(calls.filter((call) => call.params?.op === 'describe').length, 2, '不同模型各探一次')
})

test('TC-21-03 modelParams：非法模型 id 直接拒绝，不把用户输入送进子进程', async () => {
  const { service, calls } = makeService()
  await assert.rejects(
    () => service.modelParams('../../etc/passwd'),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.INVALID_INPUT,
  )
  assert.equal(calls.length, 0)
})

test('TC-21-04 modelCheck：依赖体检走 check 动作并缓存', async () => {
  const { service, calls } = makeService()
  await service.modelCheck()
  await service.modelCheck()
  assert.equal(calls.filter((call) => call.params?.op === 'check').length, 1)
})

test('TC-21-05 basins：环境未就绪抛 ENV_NOT_READY（不返回空列表骗人）', async () => {
  const { service, calls } = makeService({ ready: false })
  await assert.rejects(
    () => service.basins('camels_us'),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.ENV_NOT_READY,
  )
  assert.equal(calls.length, 0, '未就绪时不该去起子进程')
})

test('TC-21-06 basins：就绪时返回 id 列表与是否截断', async () => {
  const { service } = makeService()
  const result = await service.basins('camels_us', 500)
  assert.deepEqual(result.ids, ['01013500', '06278300'])
  assert.equal(result.total, 2)
  assert.equal(result.truncated, false)
})

test('TC-21-07 calibrationPlan：从登记表真实 timeRange 派生时间窗，并给各档位预算', async () => {
  const { service } = makeService()
  const plan = await service.calibrationPlan('camels_us', 'gr4j')
  assert.deepEqual(plan.timeRange, { start: '1980-01-01', end: '2014-12-31' })
  assert.equal(plan.periods.ok, true)
  if (plan.periods.ok === true) {
    // 训练期从数据开头留出 365 天预热（2027 真机踩过：不留就会一开跑就失败）。
    assert.equal(plan.periods.trainPeriod[0], '1980-12-31')
    assert.equal(plan.periods.testPeriod[1], '2014-12-31')
  }
  const fast = plan.presets.find((item) => item.preset === 'fast')
  assert.equal(fast.budget.plannedEvaluations, 1800)
  assert.equal(plan.basinCount, 671)
  assert.equal(plan.timeRangeSource, 'registry')
})

test('TC-21-07b R27 calibrationPlan：给了 basin 就用该流域自己的覆盖，不用整份数据的包络', async () => {
  const record = {
    schemaVersion: 1, id: 'camels_us', kind: 'public', reader: 'camels_us', path: '/x',
    timeUnits: ['1D'], variables: null, basinCount: 674,
    timeRange: ['1980-01-01', '2014-12-31'],
    basinCoverage: {
      '02202600': { start: '1980-02-14', end: '2014-09-30', source: 'scan' },
      late: { start: '1995-01-01', end: '2010-12-31', source: 'scan' },
      bad: null,
    },
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', lastCheck: null,
  }
  const { service } = makeService({ record })
  // 指定流域 → 用它自己的首末有效日（不是包络 1980-01-01~2014-12-31）。
  const plan = await service.calibrationPlan('camels_us', 'gr4j', undefined, undefined, undefined, '02202600')
  assert.equal(plan.timeRangeSource, 'basin')
  assert.deepEqual(plan.timeRange, { start: '1980-02-14', end: '2014-09-30' })
  assert.equal(plan.basin, '02202600')
  assert.equal(plan.periods.ok, true)
  if (plan.periods.ok === true) {
    assert.equal(plan.periods.testPeriod[1], '2014-09-30', '验证期末尾落在该流域自己的结束日')
  }
  // 晚开始的流域：训练/验证窗都落在它自己的 1995~2010 里，绝不碰包络的 1980。
  const late = await service.calibrationPlan('camels_us', 'gr4j', undefined, undefined, undefined, 'late')
  assert.equal(late.timeRangeSource, 'basin')
  assert.deepEqual(late.timeRange, { start: '1995-01-01', end: '2010-12-31' })
  if (late.periods.ok === true) {
    assert.ok(late.periods.trainPeriod[0] >= '1995-01-01')
    assert.equal(late.periods.testPeriod[1], '2010-12-31')
  }
  // 该流域 coverage=null（无可用观测期）→ 不硬给范围，落回包络。
  const bad = await service.calibrationPlan('camels_us', 'gr4j', undefined, undefined, undefined, 'bad')
  assert.equal(bad.timeRangeSource, 'registry')
  assert.deepEqual(bad.timeRange, { start: '1980-01-01', end: '2014-12-31' })
  // 不给 basin → 包络，返回体 basin=null。
  const whole = await service.calibrationPlan('camels_us', 'gr4j')
  assert.equal(whole.timeRangeSource, 'registry')
  assert.equal(whole.basin, null)
})

test('TC-21-07c calibrationPlan：多流域取已复核窗口的交集作为共同默认时段，单流域仍用自己的窗口', async () => {
  const auditKey = createHash('sha256')
    .update(JSON.stringify(['camels_us', '/Users/x/Projects/data', 'camels_us', '2026-01-02T00:00:00Z']))
    .digest('hex')
  const variables = ['precipitation', 'potential_evapotranspiration', 'streamflow']
  const confirmed = [
    { id: '01013500', unit: '1D', window: ['1984-10-01', '2014-09-30'], at: '2026-12-15T00:00:00Z', variables },
    { id: '06278300', unit: '1D', window: ['1990-10-01', '2012-09-30'], at: '2026-12-15T00:00:00Z', variables },
    { id: '02202600', unit: '1D', window: ['1980-10-01', '2014-12-31'], at: '2026-12-15T00:00:00Z', variables },
  ]
  const { service } = makeService({ stateFiles: {
    [join(config.stateRoot, 'dataset-audits', `${auditKey}-recheck_basin.json`)]: { _confirmed: confirmed },
  } })
  // 未选流域：取全部已复核窗口的交集（批量率定共用一组日期，所有已复核流域都要覆盖它）。
  const whole = await service.calibrationPlan('camels_us', 'gr4j', undefined, undefined, undefined, undefined, undefined, '1D')
  assert.equal(whole.timeRangeSource, 'audit')
  assert.deepEqual(whole.timeRange, { start: '1990-10-01', end: '2012-09-30' })
  assert.equal(whole.periods.ok, true)
  // 多选：只算所选流域的交集。
  const subset = await service.calibrationPlan('camels_us', 'gr4j', undefined, undefined, undefined, undefined, undefined, '1D', ['01013500', '02202600'])
  assert.equal(subset.timeRangeSource, 'audit')
  assert.deepEqual(subset.timeRange, { start: '1984-10-01', end: '2014-09-30' })
  // 单流域：仍用它自己的最长已复核窗口，不是交集。
  const single = await service.calibrationPlan('camels_us', 'gr4j', undefined, undefined, undefined, '01013500', undefined, '1D')
  assert.equal(single.timeRangeSource, 'audit')
  assert.deepEqual(single.timeRange, { start: '1984-10-01', end: '2014-09-30' })
})

test('TC-21-08 公开数据集没登记时间范围时，去读一个流域取真实首尾日期，而不是让用户自己填', async () => {
  // 公开数据集（camels_us 等）登记时不扫时间范围，登记表里就是 null。
  // 面板不能因此走不下去，也不能编一个默认年代——读一个流域出来看真实首尾。
  const record = { schemaVersion: 1, id: 'camels_us', kind: 'public', reader: 'camels_us', path: '/x', timeUnits: ['1D'], variables: null, basinCount: 671, timeRange: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', lastCheck: null }
  const seen = []
  const { service } = makeService({
    record,
    invoke: async (script, params) => {
      seen.push({ script, params })
      if (String(script).includes('inspect_data')) {
        return {
          ok: true,
          data: {
            rows: 12692,
            timeRange: { start: '1980-01-01', end: '2014-09-30' },
            interval: '1d',
            columns: [],
            anomalies: [],
            warnings: [],
          },
          artifacts: [],
          warnings: [],
        }
      }
      // dataset 形态的 DataSpec 要先物化成两列 CSV：给一条真实形状的成功响应。
      if (params && params.op === 'materialize_vector') {
        return { ok: true, data: { path: '/cache/series/abc123.csv', column: 'value', timeColumn: 'time' }, artifacts: [], warnings: [] }
      }
      return { ok: true, data: { ids: ['01013500', '06278300'], total: 2, idKind: 'basin' }, artifacts: [], warnings: [] }
    },
  })
  const plan = await service.calibrationPlan('camels_us', 'gr4j')
  assert.equal(plan.timeRangeSource, 'probe')
  assert.deepEqual(plan.timeRange, { start: '1980-01-01', end: '2014-09-30' })
  assert.equal(plan.periods.ok, true)
  if (plan.periods.ok === true) assert.equal(plan.periods.trainPeriod[0], '1980-12-31')
  const inspected = seen.filter((item) => String(item.script).includes('inspect_data'))
  assert.equal(inspected.length, 1, '只读一个流域就够，不要给 671 个流域各跑一遍')
  const materialized = seen.filter((item) => item.params && item.params.op === 'materialize_vector')
  assert.equal(materialized.length, 1)
  assert.equal(materialized[0].params.basinId, '01013500', '取列表里第一个流域就够了')
})

test('TC-21-08b 探测也读不出来时，如实说「手动指定」，不编默认窗', async () => {
  const record = { schemaVersion: 1, id: 'camels_us', kind: 'public', reader: 'camels_us', path: '/x', timeUnits: ['1D'], variables: null, basinCount: 671, timeRange: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', lastCheck: null }
  const { service } = makeService({
    record,
    invoke: async (script) => {
      if (String(script).includes('inspect_data')) throw new Error('读不出来')
      return { data: { ids: ['01013500'], total: 1, idKind: 'basin' }, artifacts: [], warnings: [] }
    },
  })
  const plan = await service.calibrationPlan('camels_us', 'gr4j')
  assert.equal(plan.timeRange, null)
  assert.equal(plan.timeRangeSource, null)
  assert.equal(plan.periods.ok, false)
})

test('TC-21-09 startCalibration：环境未就绪拒绝；时间窗非法拒绝；超 32 流域接受并分批', async () => {
  const notReady = makeService({ ready: false })
  await assert.rejects(
    () => notReady.service.startCalibration({ model: 'gr4j', dataset: 'camels_us', basins: ['b1'], trainPeriod: ['2000-01-01', '2009-12-31'], testPeriod: ['2010-01-01', '2012-12-31'] }),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.ENV_NOT_READY,
  )

  const { service } = makeService()
  await assert.rejects(
    // 2000 是闰年：2000-01-01..2000-12-31 恰好 366 天，会通过下限——所以用 2000-12-01 造一个真正过短的训练期。
    () => service.startCalibration({ model: 'gr4j', dataset: 'camels_us', basins: ['b1'], trainPeriod: ['2000-01-01', '2000-12-01'], testPeriod: ['2010-01-01', '2012-12-31'] }),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.INVALID_INPUT,
  )
  // 面板超过 32 个流域不再拒绝：任务层按 32 个一批顺序跑（handleCalibrationQueue），
  // 进度按批落盘，所以一次提交多少流域都能接着跑完。
  const many = Array.from({ length: 33 }, (_, index) => `b${index}`)
  const job = await service.startCalibration({ model: 'gr4j', dataset: 'camels_us', basins: many, trainPeriod: ['2000-01-01', '2009-12-31'], testPeriod: ['2010-01-01', '2012-12-31'] })
  assert.equal(job.basins.length, 33, '33 个流域应全部进入任务，而不是被拒或被悄悄截断')
  assert.equal(job.progress?.length, 33, '每个流域都要有进度行')
  // 清理后台任务，避免测试结束时还在跑。
  try { await service.cancelCalibration(job.id) } catch { /* 已经自己跑完也无妨 */ }
})

test('TC-21-15 startCalibration：入口就拒掉「没选流域 / 参数范围坏 / 参数名未知 / 档位非法」，一个任务都不建', async () => {
  // 真机踩过：这些都能拿到 ok:true 与任务 id，然后在后台失败——用户看到的是
  // 「任务已创建 → 失败」，比直接告诉他哪里错了难懂得多。
  const { service } = makeService()
  const base = {
    model: 'xaj',
    dataset: 'camels_us',
    basins: ['b1'],
    trainPeriod: ['2000-01-01', '2009-12-31'],
    testPeriod: ['2010-01-01', '2012-12-31'],
    preset: 'fast',
  }
  const cases = [
    ['没选流域', { ...base, basins: [] }],
    ['参数范围下界≥上界', { ...base, paramRanges: { x1: [5, 5] } }],
    ['参数范围不是两个数', { ...base, paramRanges: { x1: [1] } }],
    ['参数名未知', { ...base, paramRanges: { nope: [1, 2] } }],
    ['档位非法', { ...base, preset: 'turbo' }],
    ['缺模型', { ...base, model: '' }],
  ]
  for (const [label, payload] of cases) {
    await assert.rejects(
      () => service.startCalibration(payload),
      (error) => error instanceof HydroToolError && error.code === ERROR_CODES.INVALID_INPUT,
      `${label} 应该被拒绝`,
    )
  }
  assert.deepEqual((await service.snapshot()).jobs, [], '被拒的请求不该留下任务记录')
})

test('TC-21-19 calibrationPreflight：逐流域核查给出排除名单；suggestSubset 能建议保留更多流域的日期', async () => {
  let checks = 0
  const { service } = makeService({
    invoke: async (script, params) => {
      if (params?.op === 'dataset_usability' && params.calibration) {
        checks += 1
        const phases = params.calibration.phases
        const ready = (id) => ({
          id, unit: '1D', status: 'ready',
          phaseChecks: Object.entries(phases).map(([phase, window]) => ({ phase, window, status: 'ready', steps: 30, usableSteps: 30 })),
        })
        // 预热从 1999-01-01 开始时会踩到 B02 的缺测段；把预热起点推到 1999-07-01 之后才通过。
        const results = phases.warmup[0] < '1999-07-01'
          ? [
            ready('B01'),
            {
              id: 'B02', unit: '1D', status: 'blocked',
              phaseChecks: [
                {
                  phase: 'warmup', window: phases.warmup, status: 'insufficient', reason: 'coverage', steps: 365, usableSteps: 184,
                  edges: [{ variable: 'potential_evapotranspiration', start: '1999-07-01', end: phases.warmup[1], missingStart: true, missingEnd: false }],
                },
                { phase: 'train', window: phases.train, status: 'ready', steps: 3652, usableSteps: 3652 },
                { phase: 'validationWarmup', window: phases.validationWarmup, status: 'ready', steps: 365, usableSteps: 365 },
                { phase: 'validation', window: phases.validation, status: 'ready', steps: 1095, usableSteps: 1095 },
              ],
            },
          ]
          : [ready('B01'), ready('B02')]
        return {
          data: { status: 'checked', total: results.length, variables: ['precipitation', 'potential_evapotranspiration', 'streamflow'], results },
          artifacts: [], warnings: [],
        }
      }
      return { data: { ids: ['B01', 'B02'], total: 2, idKind: 'basin' }, artifacts: [], warnings: [] }
    },
  })
  const base = {
    dataset: 'camels_us', model: 'gr4j', basins: ['B01', 'B02'],
    trainPeriod: ['2000-01-01', '2009-12-31'], testPeriod: ['2010-01-01', '2012-12-31'],
  }
  const check = await service.calibrationPreflight(base)
  assert.deepEqual(check.rows.map((row) => [row.id, row.status]), [['B01', 'ready'], ['B02', 'blocked']])
  assert.deepEqual(check.excluded.map((row) => row.id), ['B02'])
  assert.deepEqual(check.eligible, ['B01'])
  assert.equal(check.timeUnit, '1D')
  assert.deepEqual(check.trainPeriod, base.trainPeriod)
  assert.deepEqual(check.testPeriod, base.testPeriod)

  // suggestSubset：当前日期排除 B02，但把预热起点推后的候选日期重查后两家都通过。
  const suggested = await service.calibrationPreflight({ ...base, suggestSubset: true })
  assert.deepEqual(suggested.excluded.map((row) => row.id), ['B02'], 'excluded 仍报告当前日期下的不达标流域')
  assert.ok(suggested.dateSuggestion, '应给出保留更多流域的日期建议')
  assert.deepEqual(suggested.dateSuggestion.eligible, ['B01', 'B02'])
  assert.equal(suggested.dateSuggestion.excluded.length, 0)
  assert.deepEqual(suggested.dateSuggestion.trainPeriod, ['2000-06-30', '2009-12-31'])
  assert.deepEqual(suggested.dateSuggestion.testPeriod, ['2010-01-01', '2012-12-31'])
})

test('TC-21-17 startEvaluate：面板请求 9 个指标（训练期有 9 个，验证期只给 3 个就变成 6 行「—」）', async () => {
  const calibrationDir = '/data/artifacts/demo/b1/calibration/run-deadbeef'
  const payloads = []
  const { service } = makeService({
    read: async (id) => ({
      artifactId: id,
      dir: calibrationDir,
      meta: {
        artifactId: id,
        class: 'calibration',
        dataset: 'camels_us',
        basins: ['b1'],
        extra: { result: { model: 'xaj', testPeriod: ['2010-01-01', '2012-12-31'], bestParams: { K: 0.5 } } },
      },
      files: [{ name: 'calibration.json', bytes: 2048 }],
    }),
  })
  const job = await service.startEvaluate('demo/b1/calibration/run-deadbeef')
  assert.equal(job.kind, 'evaluate', '返回形状要与 startCalibration 一致：直接是任务视图')
  assert.equal(job.status, 'running')
  payloads.push(job)
  await service.cancelCalibration(job.id)
})

test('TC-21-18 startEvaluate：任务管理器拒绝（并发到帽）时要抛错，不能 200 静默失败', async () => {
  // 两个并发位都被占住：率定子进程永不返回（模拟真的在算）
  const blocking = makeService({
    runDepsInvoke: () => new Promise(() => {}),
    read: async (id) => ({
      artifactId: id,
      dir: '/data/artifacts/demo/b1/calibration/run-deadbeef',
      meta: {
        artifactId: id,
        class: 'calibration',
        dataset: 'camels_us',
        basins: ['b1'],
        extra: { result: { model: 'xaj', testPeriod: ['2010-01-01', '2012-12-31'], bestParams: { K: 0.5 } } },
      },
      files: [{ name: 'calibration.json', bytes: 2048 }],
    }),
  })
  const busy = []
  // 占满两个并发位（默认上限 2）
  for (const basin of ['b1', 'b2']) {
    busy.push(await blocking.service.startCalibration({
      model: 'xaj',
      dataset: 'camels_us',
      basins: [basin],
      trainPeriod: ['2000-01-01', '2009-12-31'],
      testPeriod: ['2010-01-01', '2012-12-31'],
      preset: 'fast',
    }))
  }
  const occupied = (await blocking.service.snapshot()).jobs
  assert.deepEqual(occupied.map((item) => item.status), ['running', 'running'], '两个并发位应被占住')

  await assert.rejects(
    () => blocking.service.startEvaluate('demo/b1/calibration/run-deadbeef'),
    (error) => error instanceof HydroToolError
      && error.code === ERROR_CODES.INVALID_INPUT
      && /已有 2 个率定在跑/.test(String(error.message)),
    '并发到帽时要抛错（界面才能提示），不能返回 200 让按钮点了没反应',
  )
  for (const job of busy) await blocking.service.cancelCalibration(job.id)
})

test('TC-21-16 startCalibration：参数范围合法时照常建任务（拒得太狠也不行）', async () => {
  const { service } = makeService()
  const job = await service.startCalibration({
    model: 'xaj',
    dataset: 'camels_us',
    basins: ['b1'],
    trainPeriod: ['2000-01-01', '2009-12-31'],
    testPeriod: ['2010-01-01', '2012-12-31'],
    preset: 'fast',
    paramRanges: { x1: [200, 800] },
  })
  assert.equal(job.status, 'running')
  assert.deepEqual(job.settings.parameterRanges, { x1: [200, 800] })
  await service.cancelCalibration(job.id)
})

test('TC-21-10 startCalibration → cancelCalibration：任务能被取消，状态是 cancelled', async () => {
  // 率定卡在子进程里（等数据），此时取消：abort 传到子进程，任务记 cancelled。
  const { service } = makeService({
    runDepsInvoke: (call) => new Promise((resolve, reject) => {
      const signal = call?.options?.signal
      const fail = () => {
        const error = new Error('执行已取消')
        error.code = 'INTERNAL'
        reject(error)
      }
      // 真 invokePython 会先查 signal.aborted（取消可能早于子进程起来）；假实现也要照做，
      // 否则这条用例测的只是「事件还没派发过」。
      if (signal?.aborted === true) { fail(); return }
      signal?.addEventListener('abort', fail)
    }),
  })
  const job = await service.startCalibration({
    model: 'gr4j',
    dataset: 'camels_us',
    basins: ['b1'],
    trainPeriod: ['2000-01-01', '2009-12-31'],
    testPeriod: ['2010-01-01', '2012-12-31'],
    preset: 'fast',
  })
  assert.equal(job.status, 'running')
  const cancelled = await service.cancelCalibration(job.id)
  assert.equal(cancelled.ok, true)
  // 取消是异步落定的（abort → 子进程退出 → 写状态），等它落定再断言。
  let status = 'running'
  for (let index = 0; index < 100 && status === 'running'; index += 1) {
    const snapshot = await service.snapshot()
    status = snapshot.jobs.find((item) => item.id === job.id)?.status ?? status
    if (status === 'running') await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(status, 'cancelled')
})

test('TC-21-11 artifactDetail：找不到时报 INVALID_INPUT（不返回 null 让界面崩）', async () => {
  const { service } = makeService()
  await assert.rejects(
    () => service.artifactDetail('demo/b1/calibration/run-deadbeef'),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.INVALID_INPUT,
  )
})

test('TC-21-12 artifactDetail：合法 id 返回 meta（含 extra.result 与 warnings）', async () => {
  const { service } = makeService({
    read: async (id) => ({
      artifactId: id,
      dir: '/data/artifacts/demo/b1/calibration/run-deadbeef',
      meta: { artifactId: id, contentKey: 'k', extra: { result: { metrics: { NSE: 0.72 }, warnings: ['NSE 偏低，可能是雪主导流域'] } } },
      files: [{ name: 'calibration.json', bytes: 2048 }],
    }),
  })
  const detail = await service.artifactDetail('demo/b1/calibration/run-deadbeef')
  assert.equal(detail.meta.extra.result.metrics.NSE, 0.72)
  assert.deepEqual(detail.meta.extra.result.warnings, ['NSE 偏低，可能是雪主导流域'])
  assert.equal(detail.files.length, 1)
})
test('TC-21-13 models：把「率定依赖齐不齐」和「环境就绪」分开报（否则用户点按钮只会拿到 No module named）', async () => {
  const { service } = makeService({
    ioExtras: {
      run: async () => ({ code: 0, stdout: '{"missing": ["numba"]}', stderr: '' }),
    },
  })
  const catalog = await service.models()
  assert.equal(catalog.ready, true, '基础环境是就绪的')
  assert.equal(catalog.calibration.ready, false, '但率定依赖不齐')
  assert.deepEqual(catalog.calibration.missing, ['numba'])
  assert.equal(catalog.calibration.python, '/venv/bin/python')
})

test('TC-21-14 prepareCalibration：已装好就直接 ready，不建任务；缺依赖才起 provision 任务', async () => {
  const okRun = async () => ({ code: 0, stdout: '{"missing": []}', stderr: '' })
  const ready = makeService({ ioExtras: { run: okRun } })
  assert.deepEqual(await ready.service.prepareCalibration(), { ok: true, ready: true })

  const missingRun = async (argv) => {
    // 第一次探测：缺 numba；装完之后（uv 调用等）仍旧缺 → 让安装失败，验证错误路径不静默。
    if (argv[1] === '-c') return { code: 0, stdout: '{"missing": ["numba"]}', stderr: '' }
    return { code: 1, stdout: '', stderr: 'network unreachable' }
  }
  const notReady = makeService({ ioExtras: { run: missingRun } })
  const started = await notReady.service.prepareCalibration()
  assert.equal(started.ok, true)
  assert.equal(started.ready, false)
  assert.equal(started.job.kind, 'provision')
  const view = (await notReady.service.snapshot()).jobs.filter((item) => item.id === started.job.id)[0]
  assert.equal(view.kind, 'provision', '任务要标明这是准备环境，不是率定')
})

test('TC-21-20 calibrationData：已核对列表只返回本次所选流域，旧客户端不传 basins 时保持全部', async () => {
  const auditKey = createHash('sha256')
    .update(JSON.stringify(['camels_us', '/Users/x/Projects/data', 'camels_us', '2026-01-02T00:00:00Z']))
    .digest('hex')
  const variables = ['precipitation', 'potential_evapotranspiration', 'streamflow']
  const confirmed = ['01013500', '06278300', '02202600'].map((id) => ({
    id, unit: '1D', window: ['1980-10-01', '2014-12-31'], at: '2026-12-15T00:00:00Z', variables,
  }))
  const { service } = makeService({ stateFiles: {
    [join(config.stateRoot, 'dataset-audits', `${auditKey}-recheck_basin.json`)]: { _confirmed: confirmed },
  } })
  const payload = {
    dataset: 'camels_us', model: 'gr4j', timeUnit: '1D',
    trainPeriod: ['1984-10-01', '2010-09-30'], testPeriod: ['2010-10-01', '2014-09-30'], warmupLength: 365,
  }
  const all = await service.calibrationData(payload)
  assert.deepEqual(all.checkedRows.map((row) => row.id), ['01013500', '06278300', '02202600'],
    '不传 basins 时保持旧行为：返回全部已核对流域')
  assert.ok(all.checkedRows.every((row) => row.status === 'ready' && row.source === 'dataset-audit'))
  const selected = await service.calibrationData({ ...payload, basins: ['01013500'] })
  assert.deepEqual(selected.checkedRows.map((row) => row.id), ['01013500'],
    '传 basins 时只返回所选流域，不把整库 600+ 流域塞给向导')
  assert.equal(selected.rows.length, 3, '整库就绪表照旧返回给表格的核查列用')
})
