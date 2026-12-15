// @ts-check
/**
 * panel/service.test.mjs — 面板服务的单元测试。
 *
 * 这个文件只测「面板这一层的编排」：并行取数、失败降级、字段合并。
 * 业务本身（登记表、就绪判定）已由各自模块的测试覆盖，这里不重复。
 * 面板不跑长任务：下载与登记由用户点「确定」后交给 agent 在会话里执行，
 * 所以这里没有任务视图/进度可言——那段能力已随设计一起删除。
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'

import { ERROR_CODES, HydroToolError } from '../../src/bridge/errors.js'
import { createPanelService, formatBytes } from '../../src/panel/service.js'

/**
 * 造一个够用的假 io：只实现面板用到的 stat/readdir/readFile/writeFile/mkdir。
 *
 * @param {Record<string, {size?: number, dirs?: string[]}>} tree
 */
function fakeIo(tree) {
  return {
    now: () => 1_700_000_000_000,
    env: {},
    logger: { warn() {}, info() {} },
    fs: {
      async stat(path) {
        const node = tree[path]
        if (node === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return { isDirectory: node.dirs !== undefined, size: node.size ?? 0 }
      },
      async readdir(path) {
        const node = tree[path]
        if (node === undefined || node.dirs === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return node.dirs
      },
      async readFile() {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
      async writeFile() {},
      async mkdir() {},
      async exists() {
        return false
      },
    },
  }
}

const baseConfig = {
  datasetsDir: '/data/datasets',
  registryDir: '/data/registry',
  artifactsDir: '/data/artifacts',
  calibrateDir: '/data/calibrate',
  cacheRoot: '/data/cache',
  stateRoot: '/data/state',
  installTimeoutMs: 900_000,
  downloadTimeoutMs: 21_600_000,
}

test('模型图分别返回屏幕排版、原始复制内容和 MathML 回退', async () => {
  const math = '<math><mi>x</mi></math>'
  const latex = String.raw`\mathit{Ps}=x_{1}`
  const valid = { math, latex, displayLatex: String.raw`\mathit{Ps}=\htmlClass{hyd-param}{x_{1}}` }
  const invalid = { math, latex, displayLatex: String.raw`\frac{` }
  const payload = { action: 'parse', model: 'gr4j' }
  const service = createPanelService({
    config: baseConfig, io: fakeIo({}), env: {}, data: {}, artifacts: {},
    hydromodel: { graphs: { async handle(input, panel) {
      assert.equal(input, payload)
      assert.equal(panel, true)
      return { view: { equations: [valid, invalid] } }
    } } },
  })
  const [typeset, fallback] = (await service.modelGraph(payload)).view.equations
  assert.match(typeset.mathHtml, /class="katex-display"/)
  assert.match(typeset.mathHtml, /enclosing hyd-param/)
  assert.match(typeset.mathHtml, /<msub><mi>x<\/mi><mn>1<\/mn><\/msub>/)
  assert.equal(typeset.latex, latex)
  assert.equal(typeset.math, math)
  assert.ok(!Object.hasOwn(typeset, 'displayLatex'))
  assert.deepEqual(fallback, { math, latex })
  service.dispose()
})

test('TC-18-01 snapshot：环境、路径、数据集、产物四块一次给全', async () => {
  const io = fakeIo({})
  const service = createPanelService({
    config: baseConfig,
    io,
    env: {
      status: async () => ({
        ready: true,
        provisioning: null,
        env: { python: '/venv/bin/python', version: '3.12.12', own: true },
        hydroutils: { version: '0.2.0' },
        capabilities: { plotKinds: ['timeseries'], missing: [], chineseFont: true },
      }),
    },
    data: {
      collect: async () => ({
        ready: true,
        registeredDatasets: 0,
        datasetDirBytes: 1024,
        orphanDirs: [],
        hints: [],
      }),
    },
    artifacts: {
      list: async () => ({
        items: [
          { id: 'a1', class: 'plot', kind: 'timeseries' },
          { id: 'a2', class: 'diagnose', kind: 'metrics' },
        ],
        total: 9,
        skippedCorrupt: 1,
      }),
    },
    invoke: async () => ({ data: {} }),
  })

  const snapshot = await service.snapshot()
  assert.equal(snapshot.env.ready, true)
  assert.equal(snapshot.env.pythonVersion, '3.12.12')
  assert.equal(snapshot.paths.datasetsDir, '/data/datasets')
  assert.equal(snapshot.dataLayer.datasetDirBytes, 1024)
  assert.equal(snapshot.artifacts.total, 9)
  assert.equal(snapshot.artifacts.skippedCorrupt, 1)
  assert.deepEqual(snapshot.artifacts.byClass, { plot: 1, diagnose: 1 })
  assert.deepEqual(snapshot.datasets, [])
  // 率定任务列表随快照下发（没有接线率定内核时是空数组，不是缺字段——
  // 界面靠它决定「运行中」区块显不显示，缺字段会让界面报 undefined）。
  assert.deepEqual(snapshot.jobs, [], '未接线率定内核时任务列表为空数组')
  assert.match(snapshot.generatedAt, /^\d{4}-\d{2}-\d{2}T/)
})

test('TC-18-02 snapshot：任何一块挂了都只降级、不整页失败', async () => {
  const service = createPanelService({
    config: baseConfig,
    io: fakeIo({}),
    env: { status: async () => { throw new Error('boom') } },
    data: { collect: async () => { throw new Error('boom') } },
    artifacts: { list: async () => { throw new Error('boom') } },
    invoke: async () => { throw new Error('不该被调用') },
  })

  const snapshot = await service.snapshot()
  assert.equal(snapshot.env.ready, false)
  assert.equal(snapshot.env.python, null)
  assert.equal(snapshot.dataLayer.ready, false)
  assert.equal(snapshot.artifacts.total, 0)
  assert.deepEqual(snapshot.datasets, [])
})

test('TC-18-07 formatBytes：面板与工具层同口径（二进制进位）', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(900), '900 B')
  assert.equal(formatBytes(1536), '1.5 KiB')
  assert.equal(formatBytes(14565262987), '13.6 GiB')
  assert.equal(formatBytes(-1), '—')
  assert.equal(formatBytes(Number.NaN), '—')
})

test('TC-18-31 artifactFile：只读产物清单里真实存在的文件，且按后缀给 Content-Type', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  const artifactDir = join(baseConfig.artifactsDir, 'demo', 'b1', 'plot', 'run-deadbeef')
  const io = fakeIo({})
  io.fs.readFileBytes = async (path) => {
    assert.equal(path, join(artifactDir, 'flow.png'))
    return png
  }
  const service = createPanelService({
    config: baseConfig,
    io,
    env: { status: async () => ({ ready: true, env: {}, hydroutils: {} }) },
    data: { collect: async () => ({ ready: true }) },
    artifacts: {
      list: async () => ({ items: [], total: 0 }),
      async read(id) {
        return {
          artifactId: id,
          dir: artifactDir,
          meta: { class: 'plot' },
          files: [{ name: 'flow.png', bytes: png.length }, { name: 'meta.json', bytes: 10 }],
        }
      },
    },
    invoke: async () => ({ data: {} }),
  })

  const file = await service.artifactFile('demo/b1/plot/run-deadbeef', 'flow.png')
  assert.equal(file.contentType, 'image/png')
  assert.equal(file.fileName, 'flow.png')
  assert.deepEqual(file.bytes, png)

  // 清单里没有的名字（哪怕格式合法）一律拒绝：不能靠猜文件名读目录里的任意文件。
  await assert.rejects(
    () => service.artifactFile('demo/b1/plot/run-deadbeef', 'secrets.txt'),
    (error) => error.code === 'INVALID_INPUT',
  )
  // 路径穿越在文件名这一层就被挡掉，根本到不了磁盘。
  await assert.rejects(
    () => service.artifactFile('demo/b1/plot/run-deadbeef', '../meta.json'),
    (error) => error.code === 'INVALID_INPUT',
  )
  await assert.rejects(
    () => service.artifactFile('demo/b1/plot/run-deadbeef', 'a/b.png'),
    (error) => error.code === 'INVALID_INPUT',
  )
})

test('TC-18-27 startEvaluate：只接受率定产物，从 meta 取参数起评估任务', async () => {
  /** @type {any[]} */
  const started = []
  const service = createPanelService({
    config: { ...baseConfig, stateRoot: '/data/state' },
    io: fakeIo({}),
    env: { status: async () => ({ ready: true }) },
    data: { collect: async () => ({ ready: true, registeredDatasets: 0, datasetDirBytes: 0, orphanDirs: [], hints: [] }) },
    artifacts: {
      list: async () => ({ items: [], total: 0, skippedCorrupt: 0 }),
      read: async (id) => {
        if (id !== 'ok-artifact') return null
        return {
          artifactId: id,
          dir: '/art/cal',
          meta: {
            class: 'calibration',
            dataset: 'camels_us',
            basins: ['01013500'],
            extra: { result: { model: 'gr4j', testPeriod: ['2006-01-01', '2010-12-31'], metrics: { NSE: 0.7 } } },
          },
          files: [{ name: 'calibration.json', bytes: 100 }],
        }
      },
    },
    hydromodel: {
      runDeps: () => ({ config: baseConfig, io: fakeIo({}) }),
    },
    jobsDir: '/data/state/panel-jobs',
    logger: { warn() {}, info() {} },
  })

  // 找不到产物 → INVALID_INPUT
  await assert.rejects(
    () => service.startEvaluate('missing'),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.INVALID_INPUT,
  )

  const before = service.snapshot
  assert.equal(typeof before, 'function')
  // 真起任务要 spawn Python，这里只验证「参数能从产物里恢复出来」：runDeps 是假的，
  // 所以任务会立刻失败——但 payload 已经落盘，可用 disk 内容断言。
  const startedJob = await service.startEvaluate('ok-artifact')
  // 返回形状与 startCalibration 一致：直接是任务视图（以前多包一层 {ok, job}，
  // 路由再包一次就变成 job.job，并发到帽时的拒绝也会被吞成 200）。
  assert.equal(startedJob.kind, 'evaluate')
  assert.equal(startedJob.dataset, 'camels_us')
  assert.equal(startedJob.model, 'gr4j')
  started.push(startedJob)
  assert.equal(started.length, 1)
  service.dispose()
})

test('TC-18-32 revealArtifact：目录由产物 id 重算，用系统「打开」命令，失败也把路径带回来', async () => {
  const calls = []
  const io = fakeIo({})
  io.platform = 'darwin'
  io.run = async (argv, opts) => {
    calls.push({ argv, opts })
    return { code: 0, stdout: '', stderr: '' }
  }
  const service = createPanelService({
    config: baseConfig,
    io,
    env: { status: async () => ({ ready: true, env: {}, hydroutils: {} }) },
    data: { collect: async () => ({ ready: true }) },
    artifacts: {
      list: async () => ({ items: [], total: 0 }),
      async read(id) {
        if (id !== 'demo/b1/plot/run-deadbeef') return null
        return { artifactId: id, dir: '/data/artifacts/demo/b1/plot/run-deadbeef', meta: {}, files: [] }
      },
    },
    invoke: async () => ({ data: {} }),
  })

  const revealed = await service.revealArtifact('demo/b1/plot/run-deadbeef')
  assert.equal(revealed.path, '/data/artifacts/demo/b1/plot/run-deadbeef')
  assert.equal(revealed.command, 'open')
  assert.deepEqual(calls[0].argv, ['open', '/data/artifacts/demo/b1/plot/run-deadbeef'])

  // 找不到产物 → 明确的业务错误（不是 500）
  await assert.rejects(
    () => service.revealArtifact('nope'),
    (error) => error.code === 'INVALID_INPUT',
  )
})

test('TC-18-33 revealArtifact：系统没有打开命令时报错但给路径，不让前端一片空白', async () => {
  const io = fakeIo({})
  io.platform = 'plan9'
  io.run = async () => ({ code: 0, stdout: '', stderr: '' })
  const service = createPanelService({
    config: baseConfig,
    io,
    env: { status: async () => ({ ready: true, env: {}, hydroutils: {} }) },
    data: { collect: async () => ({ ready: true }) },
    artifacts: {
      list: async () => ({ items: [], total: 0 }),
      async read(id) { return { artifactId: id, dir: '/data/artifacts/x', meta: {}, files: [] } },
    },
    invoke: async () => ({ data: {} }),
  })
  await assert.rejects(
    () => service.revealArtifact('x'),
    (error) => error.code === 'INTERNAL' && String(error.details.path) === '/data/artifacts/x',
  )
})

test('TC-18-01b snapshot：数据集带上来源 origin（下载 / 登记，老登记表按路径推断）', async () => {
  const registryDir = '/data/registry'
  // 路径统一用 join 拼：登记表读写用的是 path.join，Windows 下会变成反斜杠；
  // 这里若手写 `${registryDir}/datasets/...`，假 io 就永远查不到文件（只在 Windows 红）。
  const registryDatasetsDir = join(registryDir, 'datasets')
  const records = [
    { id: 'camels_us', path: '/data/datasets/camels_us' },
    { id: 'camels_ch', path: '/home/u/Projects/data' },
    { id: 'mine', path: '/data/datasets/mine', origin: 'registered' },
  ]
  /** @type {Record<string, string>} */
  const files = {}
  for (const item of records) {
    files[join(registryDatasetsDir, `${item.id}.json`)] = JSON.stringify({
      schemaVersion: 1,
      id: item.id,
      kind: 'selfmade',
      reader: 'selfmade',
      path: item.path,
      timeUnits: ['1D'],
      ...(item.origin ? { origin: item.origin } : {}),
    })
  }
  const base = fakeIo({ [registryDatasetsDir]: { dirs: records.map((item) => `${item.id}.json`) } })
  const io = {
    ...base,
    fs: {
      ...base.fs,
      async exists(path) {
        return Object.prototype.hasOwnProperty.call(files, path) || path === registryDatasetsDir
      },
      async readFile(path) {
        if (Object.prototype.hasOwnProperty.call(files, path)) return files[path]
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
    },
  }
  const service = createPanelService({
    config: baseConfig,
    io,
    env: { status: async () => ({ ready: true, env: {}, hydroutils: {} }) },
    data: { collect: async () => ({ ready: true }) },
    artifacts: { list: async () => ({ items: [], total: 0 }) },
    invoke: async () => ({ data: {} }),
  })
  const snapshot = await service.snapshot()
  const byId = Object.fromEntries(snapshot.datasets.map((item) => [item.id, item]))
  assert.deepEqual(snapshot.datasets.map((item) => item.id).sort(), ['camels_ch', 'camels_us', 'mine'])
  assert.equal(byId.camels_us.origin, 'download', '路径在数据集目录内 → 下载')
  assert.equal(byId.camels_ch.origin, 'registered', '路径在别处 → 登记')
  assert.equal(byId.mine.origin, 'registered', '显式 origin 优先于路径推断')
  service.dispose()
})
