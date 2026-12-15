/* Mock tool host, real services, Python subprocesses and isolated files. */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { assertDshParameterMap, assertDshSchema } from '../support/dsh-schema-dsl.mjs'

const rootRepo = resolve(import.meta.dirname, '../..')
const implementation = process.env.DSH_REVIEW_PACKAGE_ROOT ?? rootRepo
const load = name => import(pathToFileURL(join(implementation, name)))
const { createNodeIo } = await load('src/bridge/node-io.js')
const { normalizeConfig } = await load('src/config.normalize.js')
const { writeDatasetRecord } = await load('src/data/registry.js')
const { createHydromodelCore, registerHydromodel } = await load('src/packages/hydromodel/index.js')
const { createPanelService } = await load('src/panel/service.js')

const python = process.env.DSH_EXTERNAL_TEST_PYTHON
const options = { skip: !python && 'Set DSH_EXTERNAL_TEST_PYTHON', timeout: 240_000 }
const settings = { soil_capacity: 70, evap_factor: .72, percolation_fraction: .11, baseflow_fraction: .2 }
const date = i => new Date(Date.UTC(2003, 0, i + 1)).toISOString().slice(0, 10)

async function environment(perform) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-model-graph-workflow-'))
  const config = normalizeConfig({ hydrosystemRoot: join(root, 'assets'), dataRoot: join(root, 'data'),
    stateRoot: join(root, 'state'), cacheRoot: join(root, 'cache'), autoProvision: false })
  const home = join(root, 'home')
  await Promise.all([mkdir(config.stateRoot, { recursive: true }), mkdir(home)])
  await writeFile(join(config.stateRoot, 'runtime.json'), JSON.stringify({ schemaVersion: 1, venv: { python } }))
  const settingsFile = join(root, 'settings.yml')
  await writeFile(settingsFile, JSON.stringify({ storage: { cache: config.cacheRoot } }))
  await writeFile(join(root, 'sitecustomize.py'), [
    'import os',
    'from pathlib import Path',
    'from hydrodataset.configs import settings',
    'settings.DEFAULT_SETTING_PATH = Path(os.environ["DSH_REVIEW_SETTINGS"])',
    '',
  ].join('\n'))
  const io = createNodeIo({ extraEnv: {
    HOME: home, XDG_CACHE_HOME: join(root, 'xdg'), PYTHONPATH: root, PYTHONDONTWRITEBYTECODE: '1',
    DSH_REVIEW_SETTINGS: settingsFile, MPLCONFIGDIR: join(root, 'mpl'), NUMBA_CACHE_DIR: join(root, 'numba'),
  } })
  const panels = []
  function open() {
    const core = createHydromodelCore({ config, io })
    const panel = createPanelService({ config, io, env: core.env, data: { collect: async () => ({}) },
      artifacts: core.artifacts, hydromodel: core, jobsDir: join(config.stateRoot, 'jobs') })
    panels.push(panel)
    const tools = new Map()
    registerHydromodel({ tools: { register(definition) {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    } } }, { config, io, hydromodelCore: core, calibrationJobs: {
      startCalibration: panel.startCalibration, calibrationJob: panel.calibrationJob, cancelCalibration: panel.cancelCalibration,
    } })
    const call = (name, args) => tools.get('hydro_' + name).execute(args)
    return { core, panel, tools, call, graph: args => call('model_graph', args) }
  }
  try {
    await perform({ open, root, config, io })
  } finally {
    for (const panel of panels) panel.dispose()
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}

async function dataset(config, io, root) {
  const path = join(root, 'synthetic')
  const attributes = join(path, 'attributes', 'attributes.csv')
  const stream = join(path, 'timeseries', '1D', 'B001.csv')
  await Promise.all([mkdir(dirname(attributes), { recursive: true }), mkdir(dirname(stream), { recursive: true })])
  await writeFile(attributes, 'basin_id,area\nB001,100\n')
  await writeFile(join(path, 'timeseries', '1D_units_info.json'), JSON.stringify({
    precipitation: 'mm/d', potential_evapotranspiration: 'mm/h', streamflow: 'mm/d',
  }))
  let soil = 0
  let ground = 0
  const rows = Array.from({ length: 670 }, (_, i) => {
    const p = i % 9 === 0 ? 105 : i % 4 === 0 ? 30 : (i * 13) % 17
    const evapHourly = (3 + i % 16) / 100
    const evap = Math.min(soil + p, settings.evap_factor * (24 * evapHourly))
    const retained = Math.min(settings.soil_capacity, soil + p - evap)
    const quick = soil + p - evap - retained
    const recharge = settings.percolation_fraction * retained
    const q = settings.baseflow_fraction * (ground + recharge)
    soil = retained - recharge
    ground += recharge - q
    return [date(i), p, evapHourly, q + quick]
  })
  await writeFile(stream, 'time,precipitation,potential_evapotranspiration,streamflow\n' +
    rows.map(row => row.join(',')).join('\n') + '\n')
  await writeDatasetRecord(io, config.registryDir, { id: 'graph_review', path, reader: 'selfmade',
    timeUnits: ['1D'], timeRange: [date(0), date(669)] })
  return rows
}

const example = await readFile(join(rootRepo, 'examples/model-onboarding/two_store_daily.py'), 'utf8')
const files = [{ name: 'two_store_daily.py', text: example }]
const legacy = {
  schema_version: '1.0',
  model: { id: 'audit-legacy', name: '测试旧版', type: 'conceptual', version: '1.0' },
  execution: { entrypoint: 'model:simulate', runtime: 'python', frequency: '1D', deterministic: true },
  inputs: { precipitation: { unit: 'mm/day', required: true }, potential_evapotranspiration: { unit: 'mm/day', required: true } },
  basin_attributes: {},
  parameters: { gain: { unit: 'dimensionless', bounds: [.1, .9] } },
  parameter_order: ['gain'],
  outputs: { streamflow: { unit: 'mm/day', dimensions: ['time'] } },
}
const opaque = 'def simulate(forcing, parameters, basin_attributes):\n' +
  '    return {"streamflow": [max(0, p - e) * parameters["gain"] for p, e in zip(forcing["precipitation"], forcing["potential_evapotranspiration"])]}\n'
const pair = [{ name: 'model.py', text: opaque }, { name: 'model.yaml', text: JSON.stringify(legacy) + '\n' }]
const markdown = [{ name: 'legacy.md', text: ['# 说明', '```python', opaque.trimEnd(), '```', '```yaml', pair[1].text.trimEnd(), '```'].join('\n') }]
const formula = {
  model: '测试·普通模型',
  time: 't', timestep: '1D',
  variables: {
    P: { role: 'input', unit: 'mm/day' }, E: { role: 'input', unit: 'mm/day' },
    gain: { role: 'parameter', unit: 'dimensionless', bounds: [.1, .9] },
    Q: { role: 'output', unit: 'mm/day' },
  },
  outputs: ['Q'], equations: ['Q = max(0, P[t] - E[t]) * gain'],
}
const source = JSON.stringify(formula)

test('approved two-store source -> graph -> candidate -> real model tools -> artifacts', options, async t => {
  await environment(async ({ open, config, io, root }) => {
    const { panel, call, graph, tools } = open()
    assert.deepEqual([...tools.keys()].sort(),
      ['hydro_calibrate', 'hydro_evaluate', 'hydro_model', 'hydro_model_graph', 'hydro_simulate'])
    const definition = tools.get('hydro_model_graph')
    assertDshParameterMap(definition.parameters)
    assertDshSchema(definition.output.schema)
    const inspect = await panel.inspectExternalModel({ files })
    assert.equal(inspect.entrypoint, 'model:two_store_daily')
    assert.equal(inspect.schemaVersion, '1.1')
    assert.equal((await panel.models()).externalModels.length, 0)
    await assert.rejects(panel.approveExternalModel({ files, modelRef: inspect.modelRef }), /信任/)
    await assert.rejects(graph({ action: 'verify', modelRef: inspect.modelRef, confirmRun: true }), /尚未接入/)
    const marker = [{ ...files[0], text: example + '\nraise RuntimeError("AUDIT_IMPORT_MARKER")\n' }]
    const checked = await panel.inspectExternalModel({ files: marker })
    await assert.rejects(panel.approveExternalModel({ files: marker, modelRef: checked.modelRef, trusted: true }), /AUDIT_IMPORT_MARKER/)
    assert.equal((await panel.models()).externalModels.length, 0)
    const original = await panel.approveExternalModel({ files, modelRef: inspect.modelRef, trusted: true })
    const a = await panel.modelGraph({ action: 'parse', modelRef: original.modelRef })
    assert.deepEqual(a.view.hydrology.nodes.filter(n => n.kind === 'store').map(n => n.states),
      [['soil_water'], ['groundwater']])
    const describe = await graph({ action: 'describe', modelRef: original.modelRef, parameter: 'soil_capacity', equation: 'quickflow' })
    assert.deepEqual(describe.equations.map(eq => eq.name), ['quickflow'])
    await assert.rejects(graph({ action: 'verify', modelRef: original.modelRef }), /确认/)
    const checkedOriginal = await graph({ action: 'verify', modelRef: original.modelRef, confirmRun: true })
    assert.equal(checkedOriginal.passed, true)
    assert.equal(checkedOriginal.selfCheck, false)
    const candidate = await panel.modelGraph({ action: 'build', modelRef: original.modelRef })
    assert.equal(candidate.status, 'pending_approval')
    assert.ok((await panel.modelGraph({ action: 'candidates' })).some(item => item.modelRef === candidate.candidate.modelRef))
    assert.equal((await panel.models()).externalModels.length, 1)
    const registered = await panel.approveExternalModel({ files: candidate.files, modelRef: candidate.candidate.modelRef, trusted: true })
    assert.notEqual(registered.modelRef, original.modelRef)
    // Service reconstruction exercises retrieval from disk instead of the approval instance.
    await panel.modelGraph({ action: 'parse', modelRef: registered.modelRef })
    const reloaded = open()
    const compared = await reloaded.graph({ action: 'verify', modelRef: registered.modelRef, confirmRun: true })
    assert.equal(compared.selfCheck, true)
    const descriptions = await reloaded.call('model', { action: 'describe', modelRef: registered.modelRef })
    assert.equal(descriptions.nParams, 4)
    const rows = await dataset(config, io, root)
    const input = { dataset: 'graph_review', basinId: 'B001', modelRef: registered.modelRef }
    const period = [date(30), date(89)]
    const simulate = extra => reloaded.call('simulate', { ...input, period, warmupLength: 30, parameters: settings, ...extra })
    const simulation = await simulate()
    assert.equal(simulation.warmupSteps, 30)
    assert.equal(simulation.qsim.length, 60)
    let maxAbs = 0
    for (const [i, row] of simulation.qsim.entries()) {
      const expected = rows[30 + i][3]
      assert.equal(row.time, rows[30 + i][0])
      maxAbs = Math.max(maxAbs, Math.abs(row.simulated - expected))
      assert.ok(Math.abs(row.simulated - expected) <= 1e-12 + 1e-10 * Math.abs(expected), JSON.stringify(row))
    }
    assert.notDeepEqual((await simulate({ parameters: { ...settings, baseflow_fraction: .3 } })).qsim, simulation.qsim)
    await assert.rejects(simulate({ warmupLength: -1 }), /warmupLength|预热/)
    await assert.rejects(simulate({ warmupLength: 1.5 }), /warmupLength|预热/)
    await t.test('requested warmup must reject a padded date outside the source series', async st => {
      await assert.rejects(async () => {
        const unexpected = await simulate({ warmupLength: 31 })
        st.diagnostic(JSON.stringify({ warmup: unexpected.warmupSteps, warnings: unexpected.warnings, rows: unexpected.rows }))
      }, /预热|时段/)
    })
    const training = { ...input, trainPeriod: [date(30), date(395)], testPeriod: [date(396), date(486)],
      warmupLength: 30, preset: 'custom', algorithmParams: { rep: 95, ngs: 2, seed: 1234 } }
    const picked = await reloaded.call('calibrate', training)
    let result = picked
    if (picked.jobId || (picked.job && picked.job.id)) {
      const jobId = picked.jobId ?? picked.job.id
      for (let i = 0; i < 450; i++) {
        const status = await reloaded.panel.calibrationJob(jobId)
        if (status.status === 'done') { result = status.result; break }
        assert.ok(['queued', 'running'].includes(status.status), JSON.stringify(status))
        await delay(150)
      }
    }
    assert.ok(result.artifactId, JSON.stringify(result))
    assert.equal(result.modelRef, registered.modelRef)
    assert.ok(result.evaluationBudget.evaluations > 0 && result.evaluationBudget.evaluations <= 95)
    const artifact = await reloaded.panel.artifactDetail(result.artifactId)
    const fromCalibration = join(artifact.dir, 'calibration.json')
    const fitted = JSON.parse(await readFile(fromCalibration, 'utf8'))
    assert.equal(fitted.modelRef, registered.modelRef)
    for (const spec of descriptions.parameters) {
      assert.ok(fitted.bestParams[spec.name] >= spec.min && fitted.bestParams[spec.name] <= spec.max)
    }
    const evaluated = await reloaded.call('evaluate', { fromCalibration })
    assert.equal(evaluated.modelRef, registered.modelRef)
    assert.ok(evaluated.metrics.NSE > .95, JSON.stringify(evaluated.metrics))
    await assert.rejects(reloaded.call('evaluate', { fromCalibration, modelRef: original.modelRef }), /版本不一致/)
    assert.equal((await reloaded.call('model', { action: 'list' })).models.filter(m => m.modelRef).length, 2)
    const snapshot = join(config.hydrosystemRoot, 'models', registered.modelRef.slice(13) + '.json')
    const stored = JSON.parse(await readFile(snapshot, 'utf8'))
    await writeFile(snapshot, JSON.stringify({ ...stored, source: stored.source + '\n# changed\n' }))
    await assert.rejects(reloaded.core.externalModels.get(registered.modelRef), /校验失败/)
    t.diagnostic(JSON.stringify({ maxAbs, original: original.modelRef, candidate: registered.modelRef,
      artifactId: result.artifactId, evaluations: result.evaluationBudget.evaluations,
      bestParams: fitted.bestParams, testNSE: evaluated.metrics.NSE }))
  })
})

test('Agent actions, legacy/Markdown, anonymous formula and safe candidate workflow', options, async t => {
  await environment(async ({ open }) => {
    const { panel, graph } = open()
    const old = await panel.inspectExternalModel({ files: pair })
    assert.equal(old.entrypoint, 'model:simulate')
    assert.equal(old.schemaVersion, '1.0')
    assert.equal((await panel.inspectExternalModel({ files: markdown })).modelRef, old.modelRef)
    const [gr4j, xaj] = await Promise.all(['gr4j', 'xaj'].map(model => graph({ action: 'inspect', model })))
    assert.equal(gr4j.identity.matched, true)
    assert.equal(xaj.identity.matched, true)
    const concurrent = await Promise.all([
      graph({ action: 'parse', model: 'xaj' }), graph({ action: 'describe', model: 'xaj', parameter: 'L' }),
    ])
    assert.equal(concurrent[0].digest, concurrent[1].digest)
    assert.deepEqual(concurrent[1].equations.map(eq => eq.name), ['Lag'])
    const invariant = await graph({ action: 'validate', source })
    assert.equal(invariant.status, 'parsed')
    const handoff = await panel.modelGraph({ action: 'handoff', files: [{ name: 'ordinary.py', text: opaque }] })
    const received = await graph({ action: 'inspect', ...handoff, includeSource: true })
    assert.equal(received.text, opaque)
    await assert.rejects(open().graph({ action: 'inspect', ...handoff, includeSource: true }), /有效的待解析文件/)
    await assert.rejects(panel.inspectExternalModel({ files: [{ name: 'ordinary.py', text: opaque }] }), /HYDROSYSTEM_MODEL/)
    const anon = await graph({ action: 'build', source, includeSource: true })
    assert.equal(anon.status, 'pending_approval')
    assert.equal((await panel.models()).externalModels.length, 0)
    const original = await panel.approveExternalModel({ files: markdown, trusted: true, modelRef: old.modelRef })
    const saved = await graph({ action: 'inspect', modelRef: original.modelRef, includeSource: true })
    assert.equal(saved.source.trimEnd(), opaque.trimEnd())
    const incomplete = await graph({ action: 'diagnose', modelRef: original.modelRef })
    assert.equal(incomplete.status, 'partial')
    assert.ok(incomplete.diagnostics.length)
    const submitted = { action: 'submit', modelRef: original.modelRef, source }
    await assert.rejects(graph({ ...submitted, source: source.replace('[0.1,0.9]', '[0.2,0.9]') }), /参数、单位或范围/)
    await graph(submitted)
    const verify = await graph({ action: 'verify', modelRef: original.modelRef, confirmRun: true })
    assert.equal(verify.passed, true)
    const converted = await graph({ action: 'convert', target: 'formula', modelRef: original.modelRef })
    const exported = await graph({ action: 'export', target: 'latex', modelRef: original.modelRef })
    assert.match(converted.content, /model-metadata/)
    assert.match(exported.content, /% model-metadata/)
    const reloaded = open()
    const restored = await reloaded.graph({ action: 'describe', modelRef: original.modelRef })
    assert.equal(restored.verified.passed, true)
    assert.equal(restored.equations.length, 1)
    await assert.rejects(reloaded.graph({ action: 'export', modelRef: original.modelRef, target: 'hydrology' }), /水文结构/)
    const candidate = await reloaded.graph({ action: 'build', modelRef: original.modelRef, includeSource: true })
    assert.equal(candidate.status, 'pending_approval')
    const incorrect = source.replace('* gain', '* gain + 1')
    await reloaded.graph({ ...submitted, source: incorrect })
    const bad = await reloaded.graph({ action: 'verify', modelRef: original.modelRef, confirmRun: true })
    assert.equal(bad.passed, false)
    await assert.rejects(reloaded.graph({ action: 'build', modelRef: original.modelRef }), /核验有差异/)
    await t.test('unchanged resubmission must preserve a failed comparison', async st => {
      await reloaded.graph({ ...submitted, source: incorrect })
      await assert.rejects(async () => {
        const pending = await reloaded.graph({ action: 'build', modelRef: original.modelRef })
        st.diagnostic(JSON.stringify({ status: pending.status, modelRef: pending.candidate.modelRef }))
      }, /核验有差异/)
    })
    t.diagnostic(JSON.stringify({ legacy: original.modelRef, comparison: verify, failedComparison: bad,
      validCandidate: candidate.candidate.modelRef, diagnostics: incomplete.diagnostics }))
  })
})
