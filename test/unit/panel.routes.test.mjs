// @ts-check
/**
 * panel/routes.test.mjs — 面板端点：路由挂载、守门、响应形状。
 *
 * 用假的 webServer / connection，不起 HTTP 服务：这里要验的是「我们怎么用
 * 那两个服务」，而不是宿主自己的网络栈。
 *
 * 两个端点：
 *   GET  /snapshot → 只读快照（resource 形式，宿主只把 GET/HEAD 交给它）
 *   POST /check    → 确定性核查（handler 形式，自己读 body、自己写响应）
 * 会改磁盘的长任务（下载/登记）由 agent 在会话里执行，不走这条通道。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ERROR_CODES, HydroToolError } from '../../src/bridge/errors.js'
import { API_PREFIX, registerPanelRoutes } from '../../src/panel/routes.js'

/**
 * @param {{reject?: (request: Request) => unknown, noConnection?: boolean}} [options]
 */
function harness(options = {}) {
  /** @type {Map<string, any>} */
  const routes = new Map()
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => {
        routes.delete(route.path)
      }
    },
  }
  const connection = {
    requestRejection(request) {
      return options.reject ? options.reject(request) : undefined
    },
  }
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'connection') return options.noConnection ? undefined : connection
      return undefined
    },
  }
  return { ctx, routes, route: (path) => routes.get(path) }
}

/** @type {any} */
const stubService = {
  async snapshot() {
    return {
      generatedAt: '2026-12-07T00:00:00.000Z',
      env: { ready: true },
      paths: { datasetsDir: '/d' },
      datasets: [],
      artifacts: { total: 0, recent: [], byClass: {}, skippedCorrupt: 0 },
    }
  },
  async checkDataset(params) {
    return { dataset: String(params?.dataset ?? ''), checkedAt: '2026-12-07T00:00:00.000Z', summary: { ok: true } }
  },
}

const io = { logger: { info() {}, warn() {} } }

/**
 * @param {any} h
 * @param {RequestInit} [init]
 */
function call(h, init = {}) {
  return h.route(`${API_PREFIX}/snapshot`).resource(
    new Request('http://127.0.0.1:5000' + API_PREFIX + '/snapshot', init),
  )
}

/**
 * 造一个 node:http IncomingMessage 的替身：可读 headers/url/method，且可异步迭代出 body。
 * @param {{method?: string, body?: string, headers?: Record<string, string>, url?: string}} [options]
 */
function fakeReq(options = {}) {
  const body = options.body ?? ''
  const chunks = body === '' ? [] : [Buffer.from(body, 'utf8')]
  return {
    method: options.method ?? 'POST',
    url: options.url ?? `${API_PREFIX}/check`,
    headers: options.headers ?? {},
    [Symbol.asyncIterator]() {
      let index = 0
      return {
        async next() {
          return index < chunks.length ? { value: chunks[index++], done: false } : { value: undefined, done: true }
        },
      }
    },
  }
}

/** 造一个 ServerResponse 替身，捕获 writeHead/end。 */
function fakeRes() {
  /** @type {{status: number|null, headers: any, body: string}} */
  const out = { status: null, headers: null, body: '' }
  return {
    writeHead(status, headers) {
      out.status = status
      out.headers = headers
    },
    end(payload) {
      out.body = payload ?? ''
    },
    out,
  }
}

/**
 * 调 POST /check 的 handler，返回 {status, headers, body}。
 * @param {any} h
 * @param {any} service
 * @param {{method?: string, body?: string, headers?: Record<string, string>}} [reqOptions]
 */
async function callCheck(h, service, reqOptions = {}) {
  registerPanelRoutes({ ctx: h.ctx, service, io })
  const res = fakeRes()
  await h.route(`${API_PREFIX}/check`).handler(fakeReq(reqOptions), res)
  return {
    status: res.out.status,
    headers: res.out.headers,
    body: res.out.body === '' ? null : JSON.parse(res.out.body),
  }
}

test('TC-18-10 端点挂在前缀上：读是 resource、写是 handler', () => {
  const h = harness()
  const dispose = registerPanelRoutes({ ctx: h.ctx, service: stubService, io })
  assert.equal(API_PREFIX, '/hydrosystem/api')
  const READ_PATHS = [
    '/hydrosystem/api/snapshot',
    '/hydrosystem/api/models',
    '/hydrosystem/api/model-params',
    '/hydrosystem/api/model-check',
    '/hydrosystem/api/basins',
    '/hydrosystem/api/dataset-map',
    '/hydrosystem/api/dataset-audit',
    '/hydrosystem/api/dataset-audit-coverage',
    '/hydrosystem/api/dataset-downloads',
    '/hydrosystem/api/dataset-removal-options',
    '/hydrosystem/api/calibration-plan',
    '/hydrosystem/api/calibration-job',
    '/hydrosystem/api/artifact',
    '/hydrosystem/api/artifact-file',
    '/hydrosystem/api/model-view',
    '/hydrosystem/api/katex.css',
    '/hydrosystem/api/katex/fonts',
  ]
  const WRITE_PATHS = [
    '/hydrosystem/api/check',
    '/hydrosystem/api/dataset-audit-start',
    '/hydrosystem/api/dataset-audit-cancel',
    '/hydrosystem/api/register',
    '/hydrosystem/api/dataset-remove',
    '/hydrosystem/api/dataset-download',
    '/hydrosystem/api/dataset-reveal',
    '/hydrosystem/api/calibrate',
    '/hydrosystem/api/calibration-preflight',
    '/hydrosystem/api/calibration-data',
    '/hydrosystem/api/calibrate-cancel',
    '/hydrosystem/api/evaluate',
    '/hydrosystem/api/prepare-calibration',
    '/hydrosystem/api/reveal',
    '/hydrosystem/api/jobs-clear',
    '/hydrosystem/api/model-graph',
    '/hydrosystem/api/model-inspect',
    '/hydrosystem/api/model-approve',
  ]
  assert.deepEqual(Array.from(h.routes.keys()).sort(), [...READ_PATHS, ...WRITE_PATHS].sort())
  // 读端点走 resource（宿主只把 GET/HEAD 交给它）；写端点必须走 handler（自己读 body）。
  for (const path of READ_PATHS) {
    assert.equal(typeof h.route(path).resource, 'function', `${path} 应该是 resource`)
    // 前缀路由的 path 不带尾部斜杠：宿主按 p 与 p/<anything> 匹配。
    if (path === '/hydrosystem/api/katex/fonts') assert.equal(h.route(path).kind, 'prefix', `${path} 应该是前缀路由`)
    assert.equal(h.route(path).handler, undefined, `${path} 不该走 handler`)
  }
  for (const path of WRITE_PATHS) {
    assert.equal(typeof h.route(path).handler, 'function', `${path} 应该是 handler`)
    assert.equal(h.route(path).resource, undefined, `${path} 不该走 resource`)
  }
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(h.routes.size, 0, '卸载必须撤掉路由，否则插件重载会撞 duplicate path')
})

test('TC-18-11 宿主没有 webServer 时不报错，返回 null（面板降级为静态骨架）', () => {
  const ctx = { get: () => undefined }
  assert.equal(registerPanelRoutes({ ctx, service: stubService, io }), null)
})

test('接入模型写端点要求本机同源、宿主放行和 JSON，再调用服务', async () => {
  const pathname = `${API_PREFIX}/model-approve`
  const origin = 'http://127.0.0.1:5000'
  const browserHeaders = { host: '127.0.0.1:5000', origin,
    'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }
  const body = JSON.stringify({ modelRef: 'model:sha256:' + 'a'.repeat(64), trusted: true })
  const seen = []
  const service = {
    ...stubService,
    async approveExternalModel(payload) {
      seen.push(payload)
      return { modelRef: payload.modelRef }
    },
  }
  const host = harness({ reject: (request) =>
    request.url === origin + pathname ? undefined : '错误的请求来源' })
  const missingConnection = harness({ noConnection: true })
  const rejects = harness({ reject: () => '没有权限' })
  for (const context of [host, missingConnection, rejects]) registerPanelRoutes({ ctx: context.ctx, service, io })
  async function approve(context, headers = browserHeaders, address = '127.0.0.1') {
    const req = { ...fakeReq({ url: pathname, headers, body }), socket: { remoteAddress: address } }
    const res = fakeRes()
    await context.route(pathname).handler(req, res)
    return { status: res.out.status, body: JSON.parse(res.out.body) }
  }
  assert.equal((await approve(host, { ...browserHeaders, origin: 'http://127.0.0.1:5100' })).status, 403)
  assert.equal((await approve(host, browserHeaders, '10.0.0.3')).status, 403)
  assert.equal((await approve(missingConnection)).status, 403)
  assert.equal((await approve(rejects)).status, 403)
  assert.equal((await approve(host, { ...browserHeaders, 'content-type': 'text/plain' })).status, 415)
  assert.equal((await approve(host, { ...browserHeaders, 'content-length': String(99 << 20) })).status, 413)
  assert.equal(seen.length, 0)
  const accepted = await approve(host)
  assert.equal(accepted.status, 200)
  assert.equal(accepted.body.model.modelRef, JSON.parse(body).modelRef)
  assert.deepEqual(seen, [JSON.parse(body)])
})

test('TC-18-15d DSH 0.3.0 下接入模型端点：宿主已放行（peer）即可，不再依赖已移除的 connection.requestRejection', async () => {
  const pathname = `${API_PREFIX}/model-approve`
  const origin = 'http://127.0.0.1:5000'
  const headers = { host: '127.0.0.1:5000', origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }
  const body = JSON.stringify({ modelRef: 'model:sha256:' + 'b'.repeat(64), trusted: true })
  const seen = []
  const service = {
    ...stubService,
    async approveExternalModel(payload) {
      seen.push(payload)
      return { modelRef: payload.modelRef }
    },
  }
  const h = harness({ noConnection: true })
  registerPanelRoutes({ ctx: h.ctx, service, io })
  /** @param {any} peer */
  async function approve(peer) {
    const req = { ...fakeReq({ url: pathname, headers, body }), socket: { remoteAddress: '127.0.0.1' } }
    const res = fakeRes()
    await h.route(pathname).handler(req, res, peer)
    return { status: res.out.status, body: res.out.body === '' ? null : JSON.parse(res.out.body) }
  }

  // 0.3.0：宿主 webserver/authorize 已放行，并把 Peer 作为 handler 第三参传进来。
  const allowed = await approve({ signal: new AbortController().signal })
  assert.equal(allowed.status, 200)
  assert.equal(allowed.body.model.modelRef, JSON.parse(body).modelRef)

  // 没有 Peer（匿名路由绕过）或 Peer 已断开 → 仍要拒绝。
  assert.equal((await approve(undefined)).status, 403)
  const aborted = new AbortController()
  aborted.abort()
  assert.equal((await approve({ signal: aborted.signal })).status, 403)
  assert.equal(seen.length, 1)
})

test('TC-18-12 正常请求 200，返回 { ok, snapshot }，响应禁止缓存', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })
  const response = await call(h)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.match(String(response.headers.get('content-type')), /application\/json/)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.snapshot.env.ready, true)
})

test('TC-18-13 宿主判定拒绝时 403，且不泄漏内部原因之外的任何数据', async () => {
  const h = harness({ reject: () => 403 })
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })
  const response = await call(h)
  assert.equal(response.status, 403)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'FORBIDDEN')
  assert.equal(body.snapshot, undefined)
})

test('TC-18-14 守门抛错也当拒绝处理（宁可 403 不能放行）', async () => {
  const h = harness({
    reject: () => {
      throw new Error('boom')
    },
  })
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })
  const response = await call(h)
  assert.equal(response.status, 403)
})

test('TC-18-15 没有 connection 服务时：跨站 Origin 拒绝，同源与无 Origin 放行', async () => {
  const h = harness({ noConnection: true })
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })

  const cross = await call(h, { headers: { origin: 'https://evil.example' } })
  assert.equal(cross.status, 403)

  const same = await call(h, { headers: { origin: 'http://127.0.0.1:5000' } })
  assert.equal(same.status, 200)

  const bare = await call(h)
  assert.equal(bare.status, 200)
})

test('TC-18-15b DSH 0.3.0 的 resource 请求按占位 origin 解析、权威在 host 头：同源放行、跨站拒绝', async () => {
  const h = harness({ noConnection: true })
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })
  const host = '127.0.0.1:5000'
  /**
   * 0.3.0 的 WebServer 用 `new Request(new URL(req.url, 'http://x'))` 造 Request，
   * 所以 request.url 的 host 是占位符 `x`，真实权威只在 `host` 头里。
   * @param {Record<string, string>} headers
   */
  const send = (headers) =>
    h.route(`${API_PREFIX}/snapshot`).resource(
      new Request(`http://x${API_PREFIX}/snapshot`, { headers }),
    )

  // 桌面壳（dsh-app://app）把请求转发给 Host 时会把 Origin 改写成 Host 自己的 origin。
  const same = await send({ host, origin: `http://${host}` })
  assert.equal(same.status, 200, 'host 头与 Origin 一致就必须放行，不能拿占位符 x 去比')

  const cross = await send({ host, origin: 'https://evil.example' })
  assert.equal(cross.status, 403)
  assert.equal((await cross.json()).error.code, 'FORBIDDEN')

  // 浏览器同源 GET 通常不带 Origin：无 Origin 仍放行（与 0.2.x 行为一致）。
  const bare = await send({ host })
  assert.equal(bare.status, 200)

  // 没有 host 头（老版本或本机直连的极端情况）时退回 request.url 的 host。
  const legacy = await h.route(`${API_PREFIX}/snapshot`).resource(
    new Request(`http://${host}${API_PREFIX}/snapshot`, { headers: { origin: `http://${host}` } }),
  )
  assert.equal(legacy.status, 200)
})

test('TC-18-15c DSH 0.3.0 的 handler 收到相对 URL：同源判定同样看 host 头', async () => {
  const host = '127.0.0.1:5000'
  const ok = await callCheck(harness({ noConnection: true }), stubService, {
    url: `${API_PREFIX}/check`,
    headers: { host, origin: `http://${host}`, 'content-type': 'application/json' },
    body: JSON.stringify({ dataset: 'camels_us' }),
  })
  assert.equal(ok.status, 200)

  const cross = await callCheck(harness({ noConnection: true }), stubService, {
    url: `${API_PREFIX}/check`,
    headers: { host, origin: 'https://evil.example', 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(cross.status, 403)
  assert.equal(cross.body.error.code, 'FORBIDDEN')
})

test('TC-18-16 快照非 GET/HEAD 405；HEAD 放行；服务抛错 500', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })

  const post = await call(h, { method: 'POST' })
  assert.equal(post.status, 405)
  assert.equal((await post.json()).error.code, 'METHOD_NOT_ALLOWED')

  const head = await call(h, { method: 'HEAD' })
  assert.equal(head.status, 200)

  const h2 = harness()
  registerPanelRoutes({
    ctx: h2.ctx,
    service: {
      async snapshot() {
        throw new Error('数据库炸了')
      },
    },
    io,
  })
  const broken = await call(h2)
  assert.equal(broken.status, 500)
  assert.equal((await broken.json()).error.code, 'INTERNAL')
})

test('TC-18-17 核查 POST 200，返回 { ok, check }，禁止缓存', async () => {
  const h = harness()
  const result = await callCheck(h, stubService, { body: JSON.stringify({ dataset: 'camels_us' }) })
  assert.equal(result.status, 200)
  assert.equal(result.headers['cache-control'], 'no-store')
  assert.equal(result.body.ok, true)
  assert.equal(result.body.check.dataset, 'camels_us')
  assert.equal(result.body.check.summary.ok, true)
})

test('TC-18-18 核查守门拒绝 403；非 POST 405；坏 JSON 400', async () => {
  const rejected = await callCheck(harness({ reject: () => 'no' }), stubService, { body: '{}' })
  assert.equal(rejected.status, 403)
  assert.equal(rejected.body.error.code, 'FORBIDDEN')

  const get = await callCheck(harness(), stubService, { method: 'GET' })
  assert.equal(get.status, 405)
  assert.equal(get.body.error.code, 'METHOD_NOT_ALLOWED')

  const bad = await callCheck(harness(), stubService, { body: '{不是 json' })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error.code, 'INVALID_INPUT')
})

test('TC-18-19 核查业务错误按语义选状态码：ENV_NOT_READY 503、INVALID_INPUT 400、其它 500', async () => {
  const envService = {
    async checkDataset() {
      throw new HydroToolError(ERROR_CODES.ENV_NOT_READY, '运行环境还没就绪。', { details: { hint: '先 ensure' } })
    },
  }
  const env = await callCheck(harness(), envService, { body: '{}' })
  assert.equal(env.status, 503)
  assert.equal(env.body.error.code, 'ENV_NOT_READY')
  assert.equal(env.body.error.details.hint, '先 ensure')

  const invalidService = {
    async checkDataset() {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '数据集 id 不合法。')
    },
  }
  const invalid = await callCheck(harness(), invalidService, { body: '{}' })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'INVALID_INPUT')

  const brokenService = {
    async checkDataset() {
      throw new Error('意外炸了')
    },
  }
  const broken = await callCheck(harness(), brokenService, { body: '{}' })
  assert.equal(broken.status, 500)
  assert.equal(broken.body.error.code, 'INTERNAL')
})
/* ------------------------------------------------------------------ *
 * TC-22-*：模型 / 率定 / 产物端点
 * ------------------------------------------------------------------ */

/**
 * 造一个带全部新方法的 service 替身。
 * @param {Record<string, Function>} [overrides]
 */
function fullService(overrides = {}) {
  return {
    snapshot: stubService.snapshot,
    checkDataset: stubService.checkDataset,
    async models() {
      return { models: [{ id: 'gr4j' }], excluded: [], ready: true }
    },
    async modelParams(model) {
      return { model, parameters: [{ name: 'x1', min: 100, max: 1200 }] }
    },
    async modelCheck() {
      return { ready: true }
    },
    async basins(dataset, limit) {
      return { dataset, ids: ['b1', 'b2'], total: 2, limit }
    },
    async calibrationPlan(dataset, model) {
      return { dataset, model: model ?? null, periods: { ok: true } }
    },
    async artifactDetail(id) {
      return { artifactId: id, meta: { extra: { result: { metrics: { NSE: 0.72 } } } }, files: [] }
    },
    async startCalibration(payload) {
      return { id: 'cal-1', status: 'running', dataset: payload.dataset, model: payload.model, basins: payload.basins ?? [] }
    },
    async startEvaluate(artifactId) {
      return { ok: true, id: 'ev-1', kind: 'evaluate', artifactId }
    },
    async cancelCalibration(jobId) {
      return { ok: true, jobId }
    },
    ...overrides,
  }
}

/**
 * 调一个读端点（resource 形式）。
 * @param {any} h
 * @param {string} path
 * @param {string} [query]
 */
async function callRead(h, path, query = '', init = undefined) {
  return h.route(`${API_PREFIX}${path}`).resource(
    new Request(`http://127.0.0.1:5000${API_PREFIX}${path}${query}`, init),
  )
}

/**
 * 调一个写端点（handler 形式）。
 * @param {any} h
 * @param {string} path
 * @param {any} body
 */
async function callWrite(h, path, body) {
  const res = fakeRes()
  await h.route(`${API_PREFIX}${path}`).handler(
    fakeReq({ method: 'POST', url: `${API_PREFIX}${path}`, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    res,
  )
  return { status: res.out.status, body: res.out.body === '' ? null : JSON.parse(res.out.body) }
}

test('TC-22-01 GET /models 与 /model-params 透传到 service（query 正确解析）', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: fullService(), io })

  const models = await (await callRead(h, '/models')).json()
  assert.equal(models.ok, true)
  assert.equal(models.models.models[0].id, 'gr4j')

  const params = await (await callRead(h, '/model-params', '?model=xaj')).json()
  assert.equal(params.ok, true)
  assert.equal(params.params.model, 'xaj')
})

test('TC-22-02 GET /basins 与 /calibration-plan 的 query 都进 service', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: fullService(), io })

  const basins = await (await callRead(h, '/basins', '?dataset=camels_us&limit=50')).json()
  assert.equal(basins.basins.dataset, 'camels_us')
  assert.equal(basins.basins.limit, 50)

  const plan = await (await callRead(h, '/calibration-plan', '?dataset=camels_us&model=gr4j')).json()
  assert.equal(plan.plan.model, 'gr4j')
})

test('TC-22-02b GET /calibration-plan 把多选流域列表传给 service（取共同已复核时段）', async () => {
  const seen = []
  const h = harness()
  registerPanelRoutes({
    ctx: h.ctx,
    io,
    service: fullService({ async calibrationPlan(...args) { seen.push(args); return { periods: { ok: true } } } }),
  })
  await callRead(h, '/calibration-plan', '?dataset=camels_us&model=gr4j&timeUnit=1D&basins=B01,B02')
  assert.equal(seen.length, 1)
  assert.equal(seen[0][7], '1D')
  assert.deepEqual(seen[0][8], ['B01', 'B02'])
})

test('TC-22-03 GET /artifact：合法 id 返回详情，非法 id 的 INVALID_INPUT → 400', async () => {
  const h = harness()
  registerPanelRoutes({
    ctx: h.ctx,
    service: fullService({
      async artifactDetail(id) {
        if (id === 'bad') throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '产物 id 不合法。')
        return { artifactId: id, meta: { extra: { result: { metrics: { NSE: 0.72 } } } }, files: [] }
      },
    }),
    io,
  })

  const ok = await (await callRead(h, '/artifact', '?id=demo/b1/calibration/run-deadbeef')).json()
  assert.equal(ok.ok, true)
  assert.equal(ok.artifact.meta.extra.result.metrics.NSE, 0.72)

  const bad = await callRead(h, '/artifact', '?id=bad')
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).error.code, 'INVALID_INPUT')
})

test('TC-22-03b GET /artifact-file：图片原样返回字节，非法名 400，越权来源 403', async () => {
  const h = harness()
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  registerPanelRoutes({
    ctx: h.ctx,
    service: fullService({
      async artifactFile(id, name) {
        if (name.includes('..') || id === 'bad') {
          throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '文件名不合法。')
        }
        return { bytes: png, contentType: 'image/png', fileName: name }
      },
    }),
    io,
  })

  const ok = await callRead(h, '/artifact-file', '?id=demo/b1/plot/run-deadbeef&name=flow.png')
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('content-type'), 'image/png')
  assert.equal(ok.headers.get('cache-control'), 'private, max-age=3600')
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png)

  const bad = await callRead(h, '/artifact-file', '?id=demo/b1/plot/run-deadbeef&name=..%2Fetc%2Fpasswd')
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).error.code, 'INVALID_INPUT')

  // 跨站来源一律 403：二进制端点不能因为「不是 JSON」就绕过守门。
  // 这里用「没有 connection 服务」的宿主（退化为同源检查），验证兜底那一层也覆盖文件端点。
  const h2 = harness({ noConnection: true })
  registerPanelRoutes({ ctx: h2.ctx, service: fullService(), io })
  const forbidden = await callRead(h2, '/artifact-file', '?id=demo/b1/plot/run-deadbeef&name=flow.png', {
    headers: { origin: 'https://evil.example' },
  })
  assert.equal(forbidden.status, 403)
  assert.equal((await forbidden.json()).error.code, 'FORBIDDEN')
})

test('TC-22-04 POST /calibrate 启动任务；POST /calibrate-cancel 取消（都走 handler）', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: fullService(), io })

  const started = await callWrite(h, '/calibrate', { model: 'gr4j', dataset: 'camels_us', basins: ['b1'] })
  assert.equal(started.status, 200)
  assert.equal(started.body.ok, true)
  assert.equal(started.body.job.status, 'running')

  const cancelled = await callWrite(h, '/calibrate-cancel', { jobId: 'cal-1' })
  assert.equal(cancelled.status, 200)
  assert.deepEqual(cancelled.body.result, { ok: true, jobId: 'cal-1' })
})

test('TC-22-05 写端点并发上限（BUSY）→ 400 且带人说清楚的原因', async () => {
  const h = harness()
  registerPanelRoutes({
    ctx: h.ctx,
    service: fullService({
      async startCalibration() {
        throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '已有 2 个率定在跑（上限 2）。请等一个完成，或取消后再启动。')
      },
    }),
    io,
  })
  const result = await callWrite(h, '/calibrate', { model: 'gr4j', dataset: 'camels_us' })
  assert.equal(result.status, 400)
  assert.match(result.body.error.message, /上限 2/)
})

test('TC-22-08 /register 把目录、id、类型原样交给面板服务（登记是确定性动作，不经过会话）', async () => {
  const h = harness()
  /** @type {Record<string, unknown>|null} */
  let seen = null
  registerPanelRoutes({
    ctx: h.ctx,
    service: fullService({
      async registerDataset(payload) {
        seen = payload
        return { dataset: 'acc_mid', registered: { id: 'acc_mid', reader: 'selfmade' }, status: { id: 'acc_mid', ready: true }, check: null, warnings: [], hints: [] }
      },
    }),
    io,
  })

  const reply = await callWrite(h, '/register', {
    path: '/data/acc_mid',
    id: 'acc_mid',
    dataType: 'selfmade',
  })
  assert.equal(reply.status, 200)
  assert.deepEqual(reply.body.registration.dataset, 'acc_mid')
  assert.deepEqual(seen, { path: '/data/acc_mid', id: 'acc_mid', dataType: 'selfmade' }, 'payload 要原样透传')

  // 登记失败要按 HydroToolError 的码映射状态：INVALID_INPUT → 400 且带 hint（用户照着改）。
  const failing = harness()
  registerPanelRoutes({ ctx: failing.ctx, service: fullService({
    async registerDataset() {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '这个路径不存在或读不了：/nope', {
        details: { hint: '确认目录还在。' },
      })
    },
  }), io })
  const failed = await callWrite(failing, '/register', { path: '/nope' })
  assert.equal(failed.status, 400)
  assert.equal(failed.body.error.code, 'INVALID_INPUT')
  assert.equal(failed.body.error.details.hint, '确认目录还在。')
})

test('TC-22-05b /evaluate 用 artifactId 起一个评估任务（不是重跑率定）', async () => {
  const h = harness()
  let seen = null
  registerPanelRoutes({
    ctx: h.ctx,
    service: fullService({
      async startEvaluate(artifactId) {
        seen = artifactId
        return { ok: true, id: 'ev-1', kind: 'evaluate' }
      },
    }),
    io,
  })
  const result = await callWrite(h, '/evaluate', { artifactId: 'camels_us__01013500__calibration__gr4j-1a2b3c4d' })
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.job.kind, 'evaluate')
  assert.equal(seen, 'camels_us__01013500__calibration__gr4j-1a2b3c4d')
})

test('TC-22-05c /prepare-calibration 起一个装依赖的任务（幂等：已装好直接 ready）', async () => {
  const h = harness()
  let called = 0
  registerPanelRoutes({
    ctx: h.ctx,
    service: fullService({
      async prepareCalibration() {
        called += 1
        return { ok: true, ready: false, job: { id: 'env-1', kind: 'provision', status: 'running' } }
      },
    }),
    io,
  })
  const result = await callWrite(h, '/prepare-calibration', {})
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.result.job.kind, 'provision', '要能告诉界面这是「准备环境」而不是率定')
  assert.equal(called, 1)
})

test('TC-22-06 读端点不接受 POST（405），写端点不接受 GET（405）', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: fullService(), io })

  const readAsPost = await h.route(`${API_PREFIX}/models`).resource(
    new Request(`http://127.0.0.1:5000${API_PREFIX}/models`, { method: 'POST' }),
  )
  assert.equal(readAsPost.status, 405)

  const writeAsGet = fakeRes()
  await h.route(`${API_PREFIX}/calibrate`).handler(fakeReq({ method: 'GET', url: `${API_PREFIX}/calibrate`, body: '' }), writeAsGet)
  assert.equal(writeAsGet.out.status, 405)
})

test('TC-22-07 跨站请求被守门挡在所有端点上（读与写同样）', async () => {
  const h = harness({ reject: () => '这个请求不是来自本机 DSH 页面，已拒绝。' })
  registerPanelRoutes({ ctx: h.ctx, service: fullService(), io })

  const read = await callRead(h, '/models')
  assert.equal(read.status, 403)
  const write = await callWrite(h, '/calibrate', {})
  assert.equal(write.status, 403)
})

test('TC-22-08 /model-view 交出去的就是视图本身（不能再套一层 ok/view）', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: fullService(), io })

  const good = await callRead(h, '/model-view', '?id=gr4j&w=413')
  assert.equal(good.status, 200)
  const body = await good.json()
  assert.equal(body.ok, true)
  // 前端读的是 body.view.steps：多包一层会变成 view.view，界面就会一直显示「取不到」
  assert.ok(Array.isArray(body.view.steps) && body.view.steps.length > 0, '必须直接给出 steps')
  assert.equal(body.view.view, undefined, '不许多包一层 view')
  assert.ok(Array.isArray(body.view.diagram.nodes) && body.view.diagram.nodes.length > 0)

  const missing = await callRead(h, '/model-view', '?id=nope')
  assert.equal(missing.status, 400)
  assert.equal((await missing.json()).error.code, 'INVALID_INPUT')
})

test('TC-22-09 /reveal 与 /jobs-clear 是写端点：给了 artifactId 才叫动手', async () => {
  const h = harness()
  let seen = null
  let cleared = 0
  registerPanelRoutes({
    ctx: h.ctx,
    service: fullService({
      async revealArtifact(artifactId) {
        seen = artifactId
        return { path: '/data/artifacts/x', command: 'open' }
      },
      async clearFinishedJobs() {
        cleared += 1
        return { removed: 2 }
      },
    }),
    io,
  })

  const reveal = await callWrite(h, '/reveal', { artifactId: 'auto-xaj-sce_ua-1-2' })
  assert.equal(reveal.status, 200)
  assert.equal(seen, 'auto-xaj-sce_ua-1-2')
  assert.equal(reveal.body.revealed.path, '/data/artifacts/x')

  const clear = await callWrite(h, '/jobs-clear', {})
  assert.equal(clear.status, 200)
  assert.deepEqual(clear.body.cleared, { removed: 2 })
  assert.equal(cleared, 1)

  // 跨站请求一样要挡住（打开文件夹是本地动作，更不能被别的页面触发）
  const stuck = harness({ reject: () => '这个请求不是来自本机 DSH 页面，已拒绝。' })
  registerPanelRoutes({ ctx: stuck.ctx, service: fullService({}), io })
  const evil = await callWrite(stuck, '/reveal', { artifactId: 'x' })
  assert.equal(evil.status, 403)
})
