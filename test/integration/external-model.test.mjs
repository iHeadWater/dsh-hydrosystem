import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createNodeIo } from '../../src/bridge/node-io.js'
import { normalizeConfig } from '../../src/config.normalize.js'
import { writeDatasetRecord } from '../../src/data/registry.js'
import { makeDatasetInvoker } from '../../src/packages/hydrodataset/index.js'
import { createHydromodelCore } from '../../src/packages/hydromodel/index.js'
import { handleCalibrate, handleEvaluate, handleSimulate } from '../../src/packages/hydromodel/tools/run.logic.js'
import { createPanelService } from '../../src/panel/service.js'

const python = process.env.DSH_EXTERNAL_TEST_PYTHON
const source = `def simulate(forcing, parameters, basin_attributes):
    return {"streamflow": [parameters["scale"] * max(0, rain - pet)
                           for rain, pet in zip(forcing["precipitation"], forcing["potential_evapotranspiration"])]}
`
const manifest = `schema_version: "1.0"
model: {id: test-bucket, name: Test bucket, type: conceptual, version: "1.0"}
execution: {entrypoint: "model:simulate", runtime: python, frequency: "1D", deterministic: true}
inputs:
  precipitation: {unit: mm/day, required: true}
  potential_evapotranspiration: {unit: mm/day, required: true}
basin_attributes: {}
parameters:
  scale: {unit: dimensionless, bounds: [0.1, 0.9]}
parameter_order: [scale]
outputs:
  streamflow: {unit: mm/day, dimensions: [time]}
warmup: {recommended_steps: 0, output_includes_warmup: true}
`

async function waitForJob(service, id) {
  const deadline = Date.now() + 30_000
  let job
  do {
    job = (await service.snapshot()).jobs.find((item) => item.id === id)
    if (job && job.status !== 'running') return job
    await new Promise((resolve) => setTimeout(resolve, 100))
  } while (Date.now() < deadline)
  assert.fail(`任务未结束：${JSON.stringify(job)}`)
}

test('真实 Python：接入模型后台率定、记录进度并自动入库，验证恢复原模型版本', {
  skip: python ? false : '设置 DSH_EXTERNAL_TEST_PYTHON 指向已具备水文依赖的 Python',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-model-onboarding-'))
  let service
  try {
    const config = normalizeConfig({ hydrosystemRoot: join(root, 'assets'), dataRoot: join(root, 'data'),
      stateRoot: join(root, 'state'), cacheRoot: join(root, 'cache'), autoProvision: false })
    await mkdir(config.stateRoot, { recursive: true })
    await writeFile(join(config.stateRoot, 'runtime.json'), JSON.stringify({ schemaVersion: 1, venv: { python } }))
    const settings = join(root, 'settings.yml')
    await writeFile(settings, JSON.stringify({ storage: { cache: config.cacheRoot } }))
    // Redirect the upstream reader's NetCDF cache without changing the user's settings.
    await writeFile(join(root, 'sitecustomize.py'), [
      'import os',
      'from pathlib import Path',
      'from hydrodataset.configs import settings',
      'settings.DEFAULT_SETTING_PATH = Path(os.environ["DSH_EXTERNAL_TEST_SETTINGS"])',
      '',
    ].join('\n'))
    const io = createNodeIo({ extraEnv: {
      PYTHONPATH: root, PYTHONDONTWRITEBYTECODE: '1', DSH_EXTERNAL_TEST_SETTINGS: settings,
      MPLCONFIGDIR: join(root, 'mpl'), NUMBA_CACHE_DIR: join(root, 'numba'),
    } })
    const core = createHydromodelCore({ config, io })
    service = createPanelService({ config, io, env: core.env, data: { collect: async () => ({}) },
      artifacts: core.artifacts, hydromodel: core, jobsDir: join(config.stateRoot, 'jobs'), invoke: makeDatasetInvoker({ config, io }) })
    const files = [{ name: 'model.py', text: source }, { name: 'model.yaml', text: manifest }]
    const review = await service.inspectExternalModel({ files })
    const document = ['# 模型说明', '```python', source.trimEnd(), '```', '```yaml', manifest.trimEnd(), '```'].join('\n')
    assert.equal((await service.inspectExternalModel({ files: [{ name: 'model.md', text: document }] })).modelRef, review.modelRef)
    assert.deepEqual((await service.models()).externalModels, [])
    const failingFiles = [{ ...files[0], text: source + '\nraise RuntimeError("test during import")\n' }, files[1]]
    const failingReview = await service.inspectExternalModel({ files: failingFiles })
    await assert.rejects(service.approveExternalModel({ files: failingFiles, modelRef: failingReview.modelRef, trusted: true }), /test during import/)
    assert.deepEqual((await service.models()).externalModels, [])
    const registered = await service.approveExternalModel({ files, modelRef: review.modelRef, trusted: true })
    assert.equal((await service.models()).externalModels[0].modelRef, registered.modelRef)

    const datasetPath = join(root, 'synthetic')
    await mkdir(join(datasetPath, 'attributes'), { recursive: true })
    await mkdir(join(datasetPath, 'timeseries', '1D'), { recursive: true })
    await writeFile(join(datasetPath, 'attributes', 'attributes.csv'), 'basin_id,area\nB001,100\n')
    await writeFile(join(datasetPath, 'timeseries', '1D_units_info.json'), JSON.stringify({
      precipitation: 'mm/d', potential_evapotranspiration: 'mm/h', streamflow: 'mm/d',
    }))
    const rows = Array.from({ length: 800 }, (_, index) => {
      const date = new Date(Date.UTC(2000, 0, 1 + index)).toISOString().slice(0, 10)
      const rain = 2 + (index % 10)
      return [date, rain, 0.05, 0.4 * (rain - 0.05 * 24)].join(',')
    })
    const csv = join(datasetPath, 'timeseries', '1D', 'B001.csv')
    await writeFile(csv, 'time,precipitation,missing_input,streamflow\n' + rows.join('\n') + '\n')
    await writeDatasetRecord(io, config.registryDir, { id: 'external_demo', path: datasetPath, reader: 'selfmade',
      timeUnits: ['1D'], timeRange: ['2000-01-01', '2002-03-10'] })
    const plan = await service.calibrationPlan('external_demo', undefined, undefined, registered.modelRef)
    assert.equal(plan.periods.warmupDays, 0)

    const inputs = { dataset: 'external_demo', basinId: 'B001', modelRef: registered.modelRef }
    const calibration = { ...inputs, trainPeriod: ['2000-01-01', '2001-01-01'],
      testPeriod: ['2001-01-02', '2001-04-02'], timeUnit: '1D', preset: 'custom', algorithmParams: { rep: 90, ngs: 2 } }
    const readiness = { ...calibration, warmupLength: 0 }
    const timeRange = [calibration.trainPeriod[0], calibration.testPeriod[1]]
    async function recheck() {
      await service.datasetAudits.start({ ...inputs, timeUnit: '1D', kind: 'recheck_basin', timeRange })
      const deadline = Date.now() + 10_000
      do {
        const data = await service.calibrationData(readiness)
        if (!data.checking) return data.rows[0]
        await new Promise((resolve) => setTimeout(resolve, 50))
      } while (Date.now() < deadline)
      assert.fail('单流域复核没有结束')
    }
    assert.deepEqual((await recheck()).missing, ['potential_evapotranspiration'])
    await assert.rejects(service.startCalibration(calibration), /缺少率定输入/)
    await writeFile(csv, 'time,precipitation,potential_evapotranspiration,streamflow\n' + rows.join('\n') + '\n')
    assert.equal((await recheck()).status, 'ready')

    const deps = core.runDeps('model_run.py')
    const simulation = await handleSimulate({ ...inputs, period: ['2000-01-01', '2000-02-06'], parameters: { scale: 0.4 } }, deps)
    assert.equal(simulation.modelRef, registered.modelRef)
    assert.ok(simulation.metrics.NSE > 0.9999, JSON.stringify(simulation.metrics))
    const startedCalibration = await service.startCalibration(calibration)
    assert.equal(startedCalibration.status, 'running')
    assert.equal(startedCalibration.settings.modelName, 'Test bucket')
    assert.deepEqual(startedCalibration.settings.trainPeriod, calibration.trainPeriod)
    const completed = await waitForJob(service, startedCalibration.id)
    assert.equal(completed.status, 'done', JSON.stringify(completed))
    const result = completed.result
    assert.ok(result.artifactId, JSON.stringify(result))
    assert.equal(result.modelRef, registered.modelRef)
    assert.ok(result.evaluationBudget.evaluations > 0 && result.evaluationBudget.evaluations <= 90)
    assert.deepEqual(completed.settings.parameterRanges, { scale: [0.1, 0.9] })
    assert.deepEqual(completed.progress, [{
      basinId: inputs.basinId, phase: 'saved', warmupSteps: 0, artifactId: result.artifactId,
      evaluations: result.evaluationBudget.evaluations, plannedEvaluations: result.evaluationBudget.plannedEvaluations,
    }])
    assert.ok((await service.snapshot()).artifacts.recent.some((item) => item.artifactId === result.artifactId))
    assert.equal((await handleCalibrate(calibration, deps)).reused, true)
    const artifact = await service.artifactDetail(result.artifactId)
    const fromCalibration = join(artifact.dir, 'calibration.json')
    const contract = JSON.parse(await readFile(fromCalibration, 'utf8'))
    assert.equal(contract.requestedTimeUnit, '1D')
    assert.equal(contract.modelRef, registered.modelRef)
    assert.equal(contract.dataset, 'external_demo')
    const changedFiles = [{ name: 'model.py', text: source + '\n# second revision\n' }, files[1]]
    const changedReview = await service.inspectExternalModel({ files: changedFiles })
    const changed = await service.approveExternalModel({ files: changedFiles, modelRef: changedReview.modelRef, trusted: true })
    assert.notEqual(changed.modelRef, registered.modelRef)
    const refit = await handleCalibrate({ ...calibration, modelRef: changed.modelRef }, deps)
    assert.equal(refit.reused, false)
    assert.notEqual(refit.artifactId, result.artifactId)
    await assert.rejects(handleEvaluate({ fromCalibration, modelRef: changed.modelRef }, deps), /版本不一致/)

    const evaluated = await handleEvaluate({ fromCalibration }, deps)
    assert.equal(evaluated.modelRef, registered.modelRef)
    assert.equal(evaluated.warmupSteps, 0)
    assert.ok(evaluated.metrics.NSE > 0.99, JSON.stringify(evaluated.metrics))
    const started = await service.startEvaluate(result.artifactId)
    assert.equal(started.ok, true, JSON.stringify(started))
    const job = started.job
    assert.equal(job.modelRef, registered.modelRef)
    const settled = await waitForJob(service, job.id)
    assert.equal(settled?.status, 'done', JSON.stringify(settled))

    const nativeProgress = []
    const builtIn = await handleCalibrate({ dataset: inputs.dataset, basinId: inputs.basinId, model: 'gr4j',
      trainPeriod: ['2000-02-01', '2001-02-01'], testPeriod: ['2001-02-02', '2001-04-02'],
      warmupLength: 30, preset: 'custom', algorithmParams: { rep: 90, ngs: 2 } },
    { ...deps, onProgress: (progress) => nativeProgress.push(progress) })
    assert.ok(builtIn.artifactId, JSON.stringify(builtIn))
    assert.equal(builtIn.modelRef, undefined)
    assert.ok(nativeProgress.some((progress) => progress.phase === 'optimizing' &&
      progress.warmupSteps === 30 && Object.keys(progress.parameterRanges ?? {}).length === 4))
    assert.ok(nativeProgress.some((progress) => progress.phase === 'writing' &&
      progress.evaluations === builtIn.evaluationBudget.evaluations))
    assert.equal(nativeProgress.at(-1)?.artifactId, builtIn.artifactId)
  } finally {
    service?.dispose()
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  }
})
