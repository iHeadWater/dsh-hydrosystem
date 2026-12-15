/* A reproducible concurrent update with two genuine service instances and fake science. */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createNodeIo } from '../../src/bridge/node-io.js'
import { createGraphService } from '../../src/packages/hydromodel/tools/model-graph.logic.js'

test('old automatic daily-loop graphs are recalculated and submitted graphs are retained', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-review-cache-'))
  const directory = join(root, 'model-graphs')
  const io = createNodeIo()
  const graph = createGraphService({
    config: { hydrosystemRoot: root }, io,
    externalModels: { async get() { return { source: '# ordinary model', manifest: '{}' } } },
    async run(request) {
      const material = request.material ?? 'reparsed'
      return { data: { status: 'parsed', origin: 'daily-loop', digest: material, material,
        view: { equations: [], outputs: [] } } }
    },
  })
  try {
    await mkdir(directory)
    const cases = [['a', 'daily-loop', 'reparsed'], ['b', 'submitted', 'cached']]
    for (const [hex, origin, expected] of cases) {
      const digest = hex.repeat(64)
      const modelRef = 'model:sha256:' + digest
      await writeFile(join(directory, digest + '.json'), JSON.stringify({
        version: 1, modelRef, origin, digest: 'cached', material: 'cached', verified: { passed: false },
      }))
      const result = await graph.handle({ action: 'parse', modelRef })
      assert.equal(result.digest, expected)
      assert.equal(result.verified?.passed, origin === 'submitted' ? false : undefined)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an older verification must not overwrite a newer submission from another service', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-review-cache-'))
  const modelRef = 'model:sha256:' + 'a'.repeat(64)
  const io = createNodeIo()
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const makeService = () => createGraphService({
    config: { hydrosystemRoot: root }, io,
    externalModels: { async get() { return { source: '# fixture', manifest: '{}' } } },
    async run(req) {
      const digest = req.source ?? req.material ?? 'old'
      if (req.action === 'verify') {
        entered.resolve()
        await finish.promise
        return { data: { digest, passed: true } }
      }
      return { data: { status: 'parsed', digest, material: digest,
        view: { equations: [], outputs: [] } } }
    },
  })
  const verifier = makeService()
  const author = makeService()
  try {
    await verifier.handle({ action: 'parse', modelRef })
    const checking = verifier.handle({ action: 'verify', modelRef, confirmRun: true })
    await entered.promise
    await author.handle({ action: 'submit', modelRef, source: 'new' })
    finish.resolve()
    await checking
    const after = await author.handle({ action: 'parse', modelRef })
    t.diagnostic(JSON.stringify({ digest: after.digest, verified: after.verified }))
    assert.equal(after.digest, 'new')
  } finally {
    finish.resolve()
    await rm(root, { recursive: true, force: true })
  }
})
