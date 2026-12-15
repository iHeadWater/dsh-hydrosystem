/* Load the packaged plugin into a fake host with the installed schema compiler. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { open, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const [archivePath, schemasteryPath, packagePath] = process.argv.slice(2).map(path => resolve(path))
const root = await mkdtemp(join(tmpdir(), 'dsh-review-host-'))
const aliases = new Map()
try {
  const handle = await open(archivePath, 'r')
  try {
    const metadata = Buffer.alloc(16)
    await handle.read(metadata, 0, 16, 0)
    const payloadBase = 8 + metadata.readUInt32LE(4)
    const header = Buffer.alloc(metadata.readUInt32LE(12))
    await handle.read(header, 0, header.length, 16)
    const tree = JSON.parse(header)
    async function unpack(path, output) {
      const entry = ('dsh/node_modules/@deepseek-ai/' + path).split('/').reduce((node, name) => node.files[name], tree)
      const bytes = Buffer.alloc(entry.size)
      await handle.read(bytes, 0, bytes.length, payloadBase + Number(entry.offset))
      await writeFile(join(root, output), bytes)
      return pathToFileURL(join(root, output)).href
    }
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
    await unpack('dsh-tools/lib/types/json-schema.js', 'json-schema.js')
    aliases.set('@deepseek-ai/dsh-tools', await unpack('dsh-tools/lib/types/schema.js', 'schema.js'))
    aliases.set('@deepseek-ai/dsh-llm', await unpack('dsh-llm/lib/types/error.js', 'harness-error.js'))
    aliases.set('@deepseek-ai/dsh-util-values', await unpack('dsh-util-values/lib/index.js', 'util-values.js'))
    await unpack('dsh-tools/package.json', 'dsh-tools.json')
  } finally {
    await handle.close()
  }
  assert.ok(isAbsolute(schemasteryPath))
  aliases.set('@deepseek-ai/schemastery', pathToFileURL(schemasteryPath).href)
  const hook = registerHooks({ resolve(specifier, context, next) {
    return aliases.has(specifier) ? { url: aliases.get(specifier), shortCircuit: true } : next(specifier, context)
  } })
  try {
    const python = process.env.DSH_EXTERNAL_TEST_PYTHON
    if (python) {
      await mkdir(join(root, 'state'))
      await writeFile(join(root, 'state', 'runtime.json'), JSON.stringify({ schemaVersion: 1, venv: { python } }))
    }
    const { apply } = await import(pathToFileURL(join(packagePath, 'src/index.js')))
    const definitions = new Map()
    const logs = []
    let dispose
    const context = {
      effect(setup) { dispose = setup() },
      get() { return undefined },
      inject() { return () => {} },
      tools: { register(def) {
        definitions.set(def.name, def)
        return () => definitions.delete(def.name)
      } },
      logger: () => ({ info: (...args) => logs.push(args.join(' ')), warn: (...args) => logs.push(args.join(' ')),
        error: (...args) => logs.push(args.join(' ')), debug: () => {} }),
    }
    apply(context, { hydrosystemRoot: join(root, 'assets'), dataRoot: join(root, 'data'),
      stateRoot: join(root, 'state'), cacheRoot: join(root, 'cache'), autoProvision: false })
    assert.equal(definitions.size, 14, logs.join('\n'))
    const definition = definitions.get('hydro_model_graph')
    assert.ok(definition, logs.join('\n'))
    const schema = await import(pathToFileURL(join(root, 'json-schema.js')))
    const toolArgs = { action: 'describe', model: 'gr4j', parameter: 'x2' }
    assert.deepEqual(schema.validateJsonSchemaValue(definition.parameters, toolArgs, ''), [])
    await assert.rejects(definition.execute({ action: 'unknown' }), { code: 'INVALID_ARGS' })
    const graph = python ? await definition.execute(toolArgs) : null
    const version = JSON.parse(await readFile(join(root, 'dsh-tools.json'), 'utf8')).version
    const { snapshotJsonValue } = await import('@deepseek-ai/dsh-util-values')
    const actions = {}
    if (graph) {
      function checkOutput(label, result) {
        const detached = snapshotJsonValue(result)
        actions[label] = { undefinedKeys: Object.keys(result).filter(key => result[key] === undefined),
          acceptedOutput: detached !== undefined &&
            schema.validateJsonSchemaValue(definition.output.schema, detached, 'value').length === 0 }
      }
      for (const action of ['inspect', 'parse', 'diagnose', 'describe', 'convert', 'export', 'build']) {
        const result = action === 'describe' ? graph :
          await definition.execute({ action, model: 'gr4j', ...(['convert', 'export'].includes(action) ? { target: 'latex' } : {}) })
        checkOutput(action, result)
      }
      const formula = JSON.stringify({
        model: 'Host audit', timestep: '1D', variables: { P: { role: 'input', unit: 'mm/day' },
          Q: { role: 'output', unit: 'mm/day' } }, outputs: ['Q'], equations: ['Q = P[t]'],
      })
      checkOutput('validate without model reference', await definition.execute({ action: 'validate', source: formula }))
      checkOutput('describe without hydrology', await definition.execute({ action: 'describe', source: formula }))
      const unsupported = (await readFile(join(packagePath, 'examples/model-onboarding/two_store_daily.py'), 'utf8'))
        .replace('        soil_water += rain', '        if rain > 0:\n            soil_water += rain')
      const partial = await definition.execute({ action: 'parse', source: unsupported, sourceFormat: 'python' })
      assert.equal(partial.status, 'partial')
      checkOutput('partial without model reference', partial)
      for (const model of definition.parameters.properties.model.enum) {
        if (model === 'gr4j' || model === 'xaj') continue
        const result = await definition.execute({ action: 'diagnose', model })
        assert.equal(result.status, 'partial')
        assert.equal(result.model, model)
        assert.ok(result.sourceAnalysis.nodes > 0 && result.sourceAnalysis.edges > 0, JSON.stringify(result))
        assert.ok(result.sourceAnalysis.files.length > 0)
        assert.ok(result.sourceAnalysis.calls.some(call => call.caller && call.callee &&
          result.sourceAnalysis.files.includes(call.file) && call.line > 0), model)
        checkOutput(`native source ${model}`, result)
      }
      const nativeInput = { action: 'inspect', model: 'dhf', includeSource: true }
      const first = await definition.execute(nativeInput)
      assert.match(first.name, /hydromodel\/models\/dhf\.py$/)
      assert.equal(first.entrypoint, 'hydromodel.models.dhf:dhf')
      assert.ok(first.nextOffset > 0)
      checkOutput('native source first page', first)
      let page = first
      let source = first.text
      while (page.nextOffset !== null) {
        const offset = page.nextOffset
        page = await definition.execute({ ...nativeInput, offset })
        assert.equal(page.sha256, first.sha256)
        assert.equal(page.name, first.name)
        assert.equal(page.offset, source.length)
        source += page.text
        checkOutput(`native source page ${offset}`, page)
      }
      assert.equal(createHash('sha256').update(source).digest('hex'), first.sha256)
      assert.ok(source.includes('def dhf('), 'paginated source should contain the registered entry')
    }
    console.log(JSON.stringify({ version, registered: [...definitions.keys()], acceptedArgs: toolArgs,
      graph: graph && { status: graph.status, matched: graph.identity.matched,
        equations: graph.equations.map(row => row.formula) }, actions }, null, 2))
    try {
      if (graph) {
        assert.equal(graph.identity.matched, true)
        assert.deepEqual(graph.equations.map(row => row.name), ['F'])
        // DSH's real pipeline calls snapshotJsonValue before output validation/rendering.
        const failed = Object.entries(actions).filter(([, result]) => !result.acceptedOutput).map(([action]) => action)
        assert.deepEqual(failed, [], 'Each Agent action must return lossless JSON accepted by the host')
      }
    } finally {
      await delay(100)
      dispose()
      assert.equal(definitions.size, 0)
    }
  } finally {
    hook.deregister()
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
}
