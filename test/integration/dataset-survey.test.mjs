import assert from 'node:assert/strict'
import { access, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createArtifactStore } from '../../src/artifacts/store.js'
import { createNodeIo } from '../../src/bridge/node-io.js'
import { normalizeConfig } from '../../src/config.normalize.js'
import { scanManagedDatasetDirs, writeDatasetRecord } from '../../src/data/registry.js'
import { makeDatasetInvoker } from '../../src/packages/hydrodataset/index.js'
import { createDatasetToolDefinition } from '../../src/packages/hydrodataset/tools/dataset.js'
import { createDatasetAudits } from '../../src/panel/dataset-audits.js'
import { handleDatasetAction } from '../../src/packages/hydrodataset/tools/dataset.logic.js'

const python = process.env.DSH_EXTERNAL_TEST_PYTHON

test('CAMELS-CH 部分下载拒绝新登记，旧登记未就绪，两类核查在预检后立即结束', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hydro-camels-ch-partial-'))
  try {
    const config = normalizeConfig({ hydrosystemRoot: root, stateRoot: join(root, 'state') })
    const path = join(config.datasetsDir, 'camels_ch')
    await mkdir(join(path, '_download'), { recursive: true })
    await mkdir(join(path, 'CAMELS_CH'), { recursive: true })
    await writeFile(join(path, '_download', 'camels_ch.zip'), 'partial archive')
    await writeFile(join(path, 'CAMELS_CH', 'content.tmp'), 'incomplete transfer')
    const deps = { config, io: createNodeIo(), invoke() { assert.fail('不应启动上游读取器') } }
    assert.deepEqual(await scanManagedDatasetDirs(deps.io, config.datasetsDir, []), {
      orphanDirs: [], downloadOnlyDirs: ['camels_ch'], removalResiduals: [],
    })
    await assert.rejects(handleDatasetAction({ action: 'register_local', id: 'camels_ch', path }, deps), (error) => {
      assert.equal(error.details.reason, 'incomplete-release')
      assert.ok(error.details.missing.some((file) => file.endsWith('CAMELS_CH_glacier_attributes.csv')))
      return true
    })
    assert.equal((await handleDatasetAction({ action: 'list' }, deps)).total, 0)
    await writeDatasetRecord(deps.io, config.registryDir, { id: 'camels_ch', path, kind: 'public', reader: 'camels_ch' })
    assert.equal((await handleDatasetAction({ action: 'list' }, deps)).items[0].ready, false)
    assert.equal((await handleDatasetAction({ action: 'status', id: 'camels_ch' }, deps)).dataset.ready, false)
    const integrity = await handleDatasetAction({ action: 'check_integrity', dataset: 'camels_ch' }, deps)
    assert.equal(integrity.result.status, 'incomplete')
    assert.deepEqual([integrity.result.present, integrity.result.expected], [0, 331])
    const usability = await handleDatasetAction({ action: 'check_usability', dataset: 'camels_ch' }, deps)
    assert.equal(usability.result.status, 'blocked')
    assert.equal(usability.result.reason, 'incomplete-release')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('删除登记、源文件及共享路径时分别保留正确的文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hydro-dataset-removal-'))
  try {
    const config = normalizeConfig({ hydrosystemRoot: join(root, 'plugin') })
    const io = createNodeIo()
    const deps = { config, io }
    const external = join(root, 'external')
    const managed = join(config.datasetsDir, 'managed')
    const linked = join(config.datasetsDir, 'linked')
    await mkdir(external, { recursive: true })
    await mkdir(managed, { recursive: true })
    await symlink(external, linked, 'junction')
    await symlink(external, join(managed, 'external-link'), 'junction')
    const original = join(external, 'original.csv')
    await writeFile(original, 'preserve me')
    const records = { external, managed, alias: managed, linked, root: config.datasetsDir }
    for (const [id, path] of Object.entries(records)) {
      await writeDatasetRecord(io, config.registryDir, { id, path, kind: 'selfmade', reader: 'selfmade' })
    }
    const remove = (id, deleteManagedFiles = false, overrides = {}) => handleDatasetAction({
      action: 'remove', id, deleteManagedFiles, confirm: true, ...overrides,
    }, deps)
    for (const id of ['external', 'linked', 'root', 'managed']) {
      await assert.rejects(remove(id, true), /只能移除登记/)
    }
    assert.equal((await remove('external')).dataUntouched, true)
    await remove('root')
    await assert.rejects(remove('managed', true), /只能移除登记/)
    await remove('alias')
    await assert.rejects(remove('managed', true, { confirm: false }), /明确确认/)
    await assert.rejects(remove('managed', true, { expectedPath: external }), /已变更/)
    assert.equal((await remove('managed', true)).dataUntouched, false)
    await assert.rejects(access(managed), { code: 'ENOENT' })
    assert.equal(await readFile(original, 'utf8'), 'preserve me')
    assert.deepEqual((await handleDatasetAction({ action: 'list' }, deps)).items.map((item) => item.id), ['linked'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('删除清理失败的 .hydro-removal-* 残留会被扫描单独上报，普通点目录仍跳过', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hydro-removal-residual-'))
  try {
    const config = normalizeConfig({ hydrosystemRoot: join(root, 'plugin') })
    const io = createNodeIo()
    // 一个正常孤儿目录、一个删除残留（内含 source/ 原文件）、一个普通点目录。
    await mkdir(join(config.datasetsDir, 'orphan_data'), { recursive: true })
    const residual = join(config.datasetsDir, '.hydro-removal-abc123')
    await mkdir(join(residual, 'source'), { recursive: true })
    await writeFile(join(residual, 'source', 'leftover.csv'), 'still here')
    await mkdir(join(config.datasetsDir, '.hidden'), { recursive: true })
    const scan = await scanManagedDatasetDirs(io, config.datasetsDir, [])
    assert.deepEqual(scan.removalResiduals, ['.hydro-removal-abc123'])
    assert.deepEqual(scan.orphanDirs, ['orphan_data'])
    assert.deepEqual(scan.downloadOnlyDirs, [])
    // 残留目录里的原文件确实还在（登记已移除但文件未清理）。
    assert.equal(await readFile(join(residual, 'source', 'leftover.csv'), 'utf8'), 'still here')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('后台核查收到取消后停止，并在重新读取时保留终态', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hydro-dataset-audit-cancel-'))
  try {
    const config = normalizeConfig({ hydrosystemRoot: root, stateRoot: join(root, 'state') })
    const io = createNodeIo()
    await writeDatasetRecord(io, config.registryDir, { id: 'slow', path: root, reader: 'selfmade' })
    let signal
    const deps = { config, io, invoke(_script, _params, options) {
      signal = options.signal
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    } }
    const audits = createDatasetAudits(deps)
    assert.equal((await audits.start({ dataset: 'slow', kind: 'check_usability' })).status, 'running')
    assert.equal((await audits.cancel('slow')).usability.status, 'cancelled')
    assert.equal(signal.aborted, true)
    const reopened = createDatasetAudits(deps)
    const deadline = Date.now() + 5000
    let stored
    while (!stored && Date.now() < deadline) {
      stored = (await reopened.status('slow')).usability
      if (!stored) await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(stored?.status, 'cancelled')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('数据工具在无工作台时输出地图、文件清单及逐流域核查，面板复用相同程序', {
  skip: !python && '设置 DSH_EXTERNAL_TEST_PYTHON',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'hydro-dataset-survey-'))
  try {
    const config = normalizeConfig({ hydrosystemRoot: join(root, 'assets'), dataRoot: join(root, 'data'),
      stateRoot: join(root, 'state'), cacheRoot: join(root, 'cache'), autoProvision: false })
    await mkdir(config.stateRoot, { recursive: true })
    await writeFile(join(config.stateRoot, 'runtime.json'), JSON.stringify({ schemaVersion: 1, venv: { python } }))
    const io = createNodeIo({ extraEnv: { PYTHONDONTWRITEBYTECODE: '1' } })
    const deps = { config, io, invoke: makeDatasetInvoker({ config, io }), artifacts: createArtifactStore({ config, io }) }
    const path = join(root, 'source')
    await mkdir(join(path, 'attributes'), { recursive: true })
    await mkdir(join(path, 'timeseries', '1D'), { recursive: true })
    const basins = ['B01', 'B02', 'B03', 'B04', 'B05', 'B06']
    await writeFile(join(path, 'attributes', 'attributes.csv'),
      'basin_id,longitude,latitude,area\n' + basins.map((id, i) => `${id},${110 + i},30,200`).join('\n'))
    await writeFile(join(path, 'timeseries', '1D_units_info.json'), JSON.stringify({
      precipitation: 'mm/d', potential_evapotranspiration: 'mm/h', temperature_min: 'degC', streamflow: 'mm/d',
    }))
    const rows = Array.from({ length: 370 }, (_, i) => {
      const day = new Date(Date.UTC(2000, 0, 1 + i)).toISOString().slice(0, 10)
      return `${day},12,2,-15,6`
    })
    for (const id of basins.slice(0, -1)) {
      let data = rows
      if (id === 'B02') data = rows.map((row, index) => index === 100 ? row.replace(/6$/, '-999') : row)
      if (id === 'B03') data = rows.slice(1)
      await writeFile(join(path, 'timeseries', '1D', id + '.csv'),
        'time,precipitation,potential_evapotranspiration,temperature_min,streamflow\n' + data.join('\n'))
    }
    const timeRange = [rows[0].slice(0, 10), rows.at(-1).slice(0, 10)]
    await writeDatasetRecord(io, config.registryDir, {
      id: 'survey', path, kind: 'selfmade', reader: 'selfmade', timeUnits: ['1D'], timeRange,
    })
    const tool = createDatasetToolDefinition(deps)
    const call = (action) => tool.execute({ action, dataset: 'survey' })
    assert.ok((await call('size')).result.bytes > 1000)
    const map = await call('basin_map')
    assert.equal(map.result.points, 6)
    const geojson = JSON.parse(await readFile(map.artifact.path, 'utf8'))
    assert.deepEqual(geojson.features[0].geometry, { type: 'Point', coordinates: [110, 30] })
    const integrity = await call('check_integrity')
    assert.equal(integrity.result.status, 'incomplete')
    assert.deepEqual(integrity.result.examples, ['timeseries/1D/B06.csv'])
    const usability = await call('check_usability')
    assert.equal(usability.result.total, 6)
    assert.deepEqual(usability.result.timeRange, timeRange)
    assert.deepEqual(usability.result.counts, { ready: 3, review: 2, blocked: 1 })
    const report = JSON.parse(await readFile(usability.artifact.path, 'utf8'))
    assert.equal(report.results.length, 6)
    assert.equal(report.results.find((row) => row.id === 'B02').missing.streamflow, 1)
    // 缺测/负值要给出具体日期样例（B02 的 -999 在第 100 天 = 2000-04-10），界面据此指出「哪天」。
    assert.deepEqual(report.results.find((row) => row.id === 'B02').missingSample.streamflow, ['2000-04-10'])
    const shorterBasin = report.results.find((row) => row.id === 'B03')
    assert.equal(shorterBasin.outsideCoverage.streamflow, 1)
    assert.deepEqual(shorterBasin.coverageByVariable.streamflow, ['2000-01-02', timeRange[1]])
    assert.equal(report.results.at(-1).reason, 'read')

    const selected = ['2000-03-01', '2000-03-05']
    const shorter = await tool.execute({ action: 'check_usability', dataset: 'survey', timeRange: selected })
    assert.deepEqual(shorter.result.timeRange, selected)
    assert.equal(shorter.result.examples[0].shortDailyWindow, true)

    const variableCheck = await tool.execute({ action: 'check_usability', dataset: 'survey', variables: ['precipitation'] })
    assert.deepEqual(variableCheck.result.variables, ['precipitation'])
    assert.equal(variableCheck.result.counts.ready, 4)

    let release, received
    const wait = new Promise((resolve) => { release = resolve })
    const progress = new Promise((resolve) => { received = resolve })
    const audits = createDatasetAudits({ ...deps, invoke: async (script, params, options) => {
      const result = await deps.invoke(script, params, {
        ...options, onStderr(chunk) {
          options.onStderr(chunk)
          if (chunk.includes('"done": 6')) received()
        },
      })
      await wait
      return result
    } })
    try {
      assert.equal((await audits.start({ dataset: 'survey', kind: 'check_usability' })).status, 'running')
      await Promise.race([progress, new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('没有收到核查进度')), 10_000)
        timer.unref()
      })])
      const current = (await audits.status('survey')).usability
      assert.deepEqual(current, { status: 'running', done: 6, total: 6 })
      release()
      const deadline = Date.now() + 5_000
      let finished
      do {
        finished = (await createDatasetAudits(deps).status('survey')).usability
        if (!finished) await new Promise((resolve) => setTimeout(resolve, 30))
      } while (!finished && Date.now() < deadline)
      assert.equal(finished?.status, 'done')
      assert.deepEqual(finished.result, report)
      const checked = createDatasetAudits(deps)
      const key = JSON.stringify(['B01', '1D'])
      for (const window of [selected, timeRange]) {
        await checked.start({ dataset: 'survey', kind: 'recheck_basin', basinId: 'B01', timeUnit: '1D', timeRange: window })
        const deadline = Date.now() + 5000
        let result
        do {
          result = await checked.status('survey', true)
          if (result.rechecks[key]?.status !== 'running') break
          await new Promise(resolve => setTimeout(resolve, 20))
        } while (Date.now() < deadline)
        assert.equal(result.rechecks[key]?.status, 'done')
      }
      const reopened = await createDatasetAudits(deps).status('survey', true)
      assert.deepEqual(reopened.confirmed.map(entry => entry.window), [selected, timeRange])
      assert.deepEqual(reopened.usability.result, report)
      await checked.start({ dataset: 'survey', kind: 'recheck_basin', basinId: 'B01', timeUnit: '1D', timeRange,
        variables: ['precipitation', 'potential_evapotranspiration', 'streamflow', 'temperature_min'] })
      let custom
      const customDeadline = Date.now() + 5000
      do {
        custom = (await checked.status('survey', true)).rechecks[key]
        if (custom?.status !== 'running') break
        await new Promise(resolve => setTimeout(resolve, 20))
      } while (Date.now() < customDeadline)
      assert.equal(custom?.status, 'done')
      assert.deepEqual(custom.result.variables, ['precipitation', 'potential_evapotranspiration', 'streamflow', 'temperature_min'])
      assert.equal(custom.result.results[0].negative.temperature_min, 0)

      await checked.start({ dataset: 'survey', kind: 'repair_usability', timeUnit: '1D' })
      let repair
      const repairDeadline = Date.now() + 5000
      do {
        repair = (await checked.status('survey', true)).repair
        if (repair?.status !== 'running') break
        await new Promise(resolve => setTimeout(resolve, 20))
      } while (Date.now() < repairDeadline)
      assert.equal(repair?.status, 'done', repair?.message)
      assert.equal(repair.result.repaired, 1)
      assert.equal(repair.result.filled, 1)
      assert.ok(repair.result.artifact)
      assert.match(await readFile(join(path, 'timeseries', '1D', 'B02.csv'), 'utf8'), /,-999\b/)

      const initial = await checked.start({ dataset: 'survey', kind: 'adjust_usability', timeUnit: '1D' })
      assert.equal(initial.total, 1)
      assert.equal(initial.done, 0)
      let adjusted
      const adjustDeadline = Date.now() + 5000
      do {
        adjusted = await checked.status('survey', true)
        if (adjusted.adjustment?.status !== 'running') break
        await new Promise(resolve => setTimeout(resolve, 20))
      } while (Date.now() < adjustDeadline)
      assert.equal(adjusted.adjustment?.status, 'done', adjusted.adjustment?.message)
      assert.deepEqual(adjusted.adjustment.result, { total: 1, confirmed: 1 })
      assert.deepEqual(adjusted.confirmed.find(row => row.id === 'B03').window, ['2000-01-02', timeRange[1]])
      assert.equal(adjusted.confirmed.some(row => row.id === 'B02'), false)
      await assert.rejects(checked.start({ dataset: 'survey', kind: 'adjust_usability', timeUnit: '1D' }), /没有待调整/)
      const checksDir = join(config.stateRoot, 'dataset-audits')
      const reportName = (await readdir(checksDir)).find(name => name.endsWith('-check_usability.json'))
      const reportFile = join(checksDir, reportName)
      const legacy = JSON.parse(await readFile(reportFile, 'utf8'))
      delete legacy.result.results.find(row => row.id === 'B02').coverageRuns
      await writeFile(reportFile, JSON.stringify(legacy))
      const timeline = await checked.coverage('survey', 'B02', '1D')
      assert.deepEqual(timeline.coverageRuns, [[0, 100, 0], [100, 101, 1], [101, 370, 0]])
      assert.deepEqual(JSON.parse(await readFile(reportFile, 'utf8')), legacy)
    } finally {
      release()
      audits.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
