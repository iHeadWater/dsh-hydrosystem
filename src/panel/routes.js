// @ts-check
/**
 * panel/routes.js — 面板的 HTTP 端点（Host 侧）。
 *
 * 为什么用 `webServer.register` 而不是 RPC：第三方静态 client bundle 只拿得到
 * `require('react')`，没有宿主 RPC 通道（`host.call` 属于动态 Cordis 插件）。
 * 浏览器 web 版里页面与宿主同源（`http://127.0.0.1:<port>`）；DSH Desktop 0.3.x
 * 把页面装进 `dsh-app://app/`，桌面壳再把非静态资源请求转发给 Host 并带上登录
 * 凭据（Origin 会被改写成 Host 自己的 origin，真实 host 在 `host` 头里）。两种
 * 形态下，相对 `fetch('/hydrosystem/api/…')` 都是唯一在**已发布插件**里稳定可
 * 用的通路。
 *
 * 守门：只接受本机页面发起的请求，挡掉跨站 Origin 与未认证请求。0.2.2 调
 * `connection.requestRejection` 拿宿主结论；0.3.x（该方法已移除）由宿主路由
 * 的 `auth` 门认证，插件再按 `Host` 头做同源校验，接入模型写端点另要求宿主
 * 传入的 Peer。两条路径都保留，绝不把端点敞开给任意来源。
 *
 * 端点（前缀 `/hydrosystem/api`）：
 *   GET  /snapshot          → 面板快照（环境 + 路径 + 数据集 + 产物汇总 + 率定任务）
 *   GET  /models            → 模型目录（纯函数）+ 率定就绪状态
 *   GET  /model-params      → ?model= 某模型参数范围（describe，需 venv，缓存 60s）
 *   GET  /model-check       → 率定依赖体检（check，需 venv，缓存 60s）
 *   GET  /basins            → ?dataset=&limit=&groups=1 流域 id 与可选分区（需 venv）
 *   GET  /calibration-plan  → ?dataset=&model= 默认时间窗 + 各档位预算预估
 *   POST /calibration-data  → 按本次步长、日期及预热投影已保存的流域核查结果
 *   GET  /calibration-job   → ?id= 率定任务的逐流域进度和结果
 *   GET  /artifact          → ?id= 产物详情（含 extra.result 与 warnings）
 *   GET  /artifact-file     → ?id=&name= 产物里的原始文件（图片预览、下载）
 *   GET  /model-view        → ?id=&w= 模型的「分步公式 + 机理图」（数据在 Host，客户端只画）
 *   GET  /katex.css         → 公式样式表（字体 URL 已改写成本服务的 /katex/fonts/）
 *   GET  /katex/fonts/…     → 公式字体（woff2，随包分发）
 *   GET  /dataset-map       → ?dataset= 本地流域边界或点位
 *   GET  /dataset-audit     → ?dataset=&rechecks=1 全量报告与可选的单流域复查结果
 *   POST /dataset-audit-start → { dataset, kind, timeRange?, basinId?, timeUnit? } 启动本地确定性核查
 *   POST /check             → 存量面板的可用性后台核查入口
 *   POST /model-inspect     → 静态检查本地模型文件
 *   POST /model-approve     → 确认可执行的快照、合成数据试跑并入库
 *   POST /calibrate         → { model, dataset, … } 启动后台率定任务
 *   POST /calibrate-cancel  → { jobId } 取消率定任务
 *   POST /evaluate          → { artifactId } 用率定产物在验证期评估（后台任务）
 *
 * 为什么读用 resource、写用 handler：宿主的 `WebResourceRoute` 只把 GET/HEAD
 * 交给 resource（其它方法 405 且不读 body）；POST 必须用 handler 自己读 body、
 * 自己写响应。两者共用 `rejectionFor()`，不出现两套鉴权。
 *
 * @module dsh-hydrosystem/panel/routes
 */

import { HydroToolError, isHydroToolError } from '../bridge/errors.js'
import { MAX_MODEL_REQUEST_BYTES } from '../packages/hydromodel/external-models.js'
import { buildModelView } from './model-views/index.js'
import { readKatexCss, katexFontDir } from './model-views/math.js'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'

/** 端点前缀（与 client.js 里的常量必须一致）。 */
export const API_PREFIX = '/hydrosystem/api'

/**
 * 查询串里的预热量（天）。给了合法整数就照用，否则交给 Host 的默认值。
 * @param {URLSearchParams} q
 * @returns {number|undefined}
 */
function warmupOf(q) {
  const raw = q.get('warmup')
  if (raw === null) return undefined
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : undefined
}

/**
 * 注册面板端点。
 *
 * @param {{ctx: any, service: any, io: any}} input
 * @returns {(() => void)|null} 释放函数；宿主没有 `webServer` 时返回 null（面板降级为静态骨架）
 */
export function registerPanelRoutes({ ctx, service, io }) {
  const logger = io?.logger ?? {}
  const webServer = typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
    io?.logger?.info?.('hydrosystem: 宿主没有 webServer 服务，面板保持静态（无法读取真实数据）。')
    return null
  }

  /**
   * 请求守门。`requestRejection` 由宿主给结论；服务缺失时只做最小同源检查。
   *
   * DSH 0.2.2-rc.x 仍提供 `connection.requestRejection`；0.2.3-alpha.1 起 Connection
   * 移除了该方法，改由 WebServer 路由的 `auth`（默认 required）配合宿主登录态把关，
   * 并把放行后的 PeerScope 作为 handler 的第三个参数传下来。因此 0.3.x 走同源检查
   * 分支，0.2.2 仍调 `requestRejection`。两条路径都保留。
   *
   * `connection` 每次现取：它和 webServer 一样可能晚于我们激活，
   * 挂端点时缓存一份会在那种情况下退化成「只查同源」。
   * @param {Request} request
   * @param {boolean} [requireConnection] - 是否要求“经宿主验证过的连接”（接入模型端点）。
   * @param {any} [peer] - DSH 0.3.x 宿主 `webserver/authorize` 放行后交给路由的 PeerScope。
   *   老版本没有这个参数；刚连上或已断开的连接不算数。
   * @returns {string|null} 拒绝原因；null 表示放行
   */
  function requestAuthority(request) {
    const host = request.headers?.get?.('host') ?? ''
    if (host !== '') return host
    return new URL(request.url).host
  }

  function rejectionFor(request, requireConnection = false, peer = undefined) {
    const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
    try {
      if (typeof connection?.requestRejection === 'function') {
        const rejection = connection.requestRejection(request)
        if (rejection === undefined || rejection === null) return null
        return typeof rejection === 'string' ? rejection : '请求未通过宿主校验。'
      }
    } catch (error) {
      return error instanceof Error ? error.message : '请求校验失败。'
    }
    if (requireConnection) {
      // DSH 0.2.3-alpha.1 起的 Connection 已没有 requestRejection；宿主认证门（路由默认
      // auth:'required'）放行后，把连接凭证 PeerScope 作为路由处理函数的第三个参数
      // 传下来。有存活的 peer 就等价于老版本的「连接已验证」；没有（例如被匿名
      // 路由绕过）或已断开（signal aborted）仍然拒绝。
      if (peer !== undefined && peer !== null && !peer.signal?.aborted) return null
      return '模型接入需要 DSH 宿主验证当前连接。'
    }
    const origin = request.headers.get('origin')
    if (origin === null || origin === '') return null
    try {
      // 宿主 0.3.0 把 resource 的 Request 解析到占位 origin `http://x` 上，真实
      // 权威只留在 `host` 头里；拿 `request.url` 的 host 去比会把同源桌面壳请求
      // 误判成跨站（工作台显示「没连上宿主」）。所以要求助 `requestAuthority()`。
      return new URL(origin).host === requestAuthority(request) ? null : '这个请求不是来自本机 DSH 页面，已拒绝。'
    } catch {
      return '请求的 Origin 无法解析，已拒绝。'
    }
  }

  /**
   * 业务错误 → HTTP 状态码与可行动的错误体（绝不把宿主英文原话直接抛给面板）。
   * @param {unknown} error
   * @returns {{status: number, body: unknown}}
   */
  function errorResponse(error) {
    if (isHydroToolError(error)) {
      const status = error.code === 'ENV_NOT_READY' ? 503 : 400
      return { status, body: { ok: false, error: { code: error.code, message: error.message, details: error.details ?? {} } } }
    }
    return { status: 500, body: { ok: false, error: { code: 'INTERNAL', message: errorText(error) } } }
  }

  /**
   * 读端点工厂：GET/HEAD，query 传给 run，结果包在 { ok:true, [key]: value }。
   * @param {string} key
   * @param {(query: URLSearchParams) => Promise<any>} run
   * @returns {(request: Request) => Promise<Response>}
   */
  function readRoute(key, run) {
    return async function handle(request) {
      const rejection = rejectionFor(request)
      if (rejection !== null) return json(403, { ok: false, error: { code: 'FORBIDDEN', message: rejection } })
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '这个端点只读。' } })
      }
      const path = new URL(request.url).pathname
      try {
        const query = new URL(request.url).searchParams
        const value = await run(query)
        if (path.endsWith('/model-view')) {
          logger.info?.(
            `hydrosystem: 已下发模型视图 ${query.get('id') ?? '?'}（宽 ${query.get('w') ?? '?'}）`,
          )
        }
        return json(200, { ok: true, [key]: value })
      } catch (error) {
        // 面板取数失败时用户只看到「界面没变」，所以这里必须留一条能查的日志。
        logger.warn?.(`hydrosystem: 面板端点失败 ${path}：${errorText(error)}`)
        const { status, body } = errorResponse(error)
        return json(status, body)
      }
    }
  }

  /**
   * 二进制读端点工厂：与 `readRoute` 共用守门与错误映射，但成功时直接返回文件字节。
   *
   * 为什么单独一个：`readRoute` 会把结果包成 JSON，而图片必须原样吐字节，
   * 否则前端只能拿到 base64 再解码，白白多一倍体积。
   *
   * @param {(query: URLSearchParams) => Promise<{bytes: Buffer|Uint8Array, contentType: string, fileName: string}>} run
   * @returns {(request: Request) => Promise<Response>}
   */
  function fileRoute(run) {
    return async function handle(request) {
      const rejection = rejectionFor(request)
      if (rejection !== null) return json(403, { ok: false, error: { code: 'FORBIDDEN', message: rejection } })
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '这个端点只读。' } })
      }
      try {
        const query = new URL(request.url).searchParams
        const file = await run(query)
        return new Response(file.bytes, {
          status: 200,
          headers: {
            'content-type': file.contentType,
            'content-length': String(file.bytes.byteLength ?? file.bytes.length ?? 0),
            // 产物不可变（内容键寻址），可以放心缓存一小时。
            'cache-control': 'private, max-age=3600',
            'content-disposition': `inline; filename="${file.fileName.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
          },
        })
      } catch (error) {
        const { status, body } = errorResponse(error)
        return json(status, body)
      }
    }
  }

  /**
   * `node:http` 的 IncomingMessage → Fetch Request（守门只读方法/URL/头）。
   * 宿主 0.3.0 的 handler 只拿得到相对 `req.url`（如 `/hydrosystem/api/check`），
   * 真实 host 在 `req.headers.host`；0.2.x 同样有 `host` 头。因此默认 base 用
   * `host` 头拼出来，不用固定的 `http://placeholder`（否则同源比较必失败）。
   * @param {any} req
   * @param {string} [base]
   * @returns {Request}
   */
  function toRequest(req, base) {
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item === 'string') headers.append(name, item)
      }
    }
    const host = typeof req.headers?.host === 'string' && req.headers.host !== '' ? req.headers.host : 'placeholder'
    return new Request(new URL(req.url ?? '/', base ?? `http://${host}`), { method: req.method ?? 'GET', headers })
  }

  function localModelOrigin(req) {
    const peer = req.socket?.remoteAddress
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) return null
    try {
      const origin = new URL(req.headers?.origin)
      if (!['http:', 'https:'].includes(origin.protocol) ||
          !['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname) ||
          origin.host !== req.headers?.host || origin.origin !== req.headers?.origin ||
          (req.headers?.['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) return null
      return origin.origin
    } catch {
      return null
    }
  }

  /** @param {any} res @param {number} status @param {unknown} body */
  function writeJson(res, status, body) {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(payload)),
    })
    res.end(payload)
  }

  /** @param {any} req @param {number} limit @returns {Promise<string>} */
  async function readBody(req, limit) {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.length
      if (size > limit) throw new RangeError('模型上传体积超过限制。')
      chunks.push(bytes)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  /**
   * 写端点工厂：POST，JSON body 传给 run，结果包在 { ok:true, [key]: value }。
   * @param {string} key
   * @param {(payload: any) => Promise<any>} run
   * @param {boolean} [localModel] - 接入模型只接受本机、同源、经宿主验证的请求。
   * @returns {(req: any, res: any, peer?: any) => Promise<void>}
   */
  function writeRoute(key, run, localModel = false) {
    return async function handle(req, res, peer) {
      const origin = localModel ? localModelOrigin(req) : undefined
      const rejection = origin === null
        ? '请在运行 DSH 的本机页面接入模型。'
        : rejectionFor(toRequest(req, origin), localModel, peer)
      if (rejection !== null) {
        writeJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: rejection } })
        return
      }
      if (String(req.method ?? '').toUpperCase() !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '这个入口只接受 POST。' } })
        return
      }
      if (localModel && String(req.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') {
        writeJson(res, 415, { ok: false, error: { code: 'INVALID_INPUT', message: '模型接入请求必须使用 JSON。' } })
        return
      }
      const bodyLimit = localModel ? MAX_MODEL_REQUEST_BYTES : Infinity
      if (Number(req.headers?.['content-length']) > bodyLimit) {
        writeJson(res, 413, { ok: false, error: { code: 'INVALID_INPUT', message: '模型上传体积超过限制。' } })
        return
      }
      /** @type {any} */
      let payload = {}
      try {
        const text = await readBody(req, bodyLimit)
        payload = text === '' ? {} : JSON.parse(text)
      } catch (error) {
        const tooLarge = error instanceof RangeError
        writeJson(res, tooLarge ? 413 : 400, {
          ok: false, error: { code: 'INVALID_INPUT', message: tooLarge ? error.message : '请求体不是合法 JSON。' },
        })
        return
      }
      try {
        writeJson(res, 200, { ok: true, [key]: await run(payload) })
      } catch (error) {
        const { status, body } = errorResponse(error)
        writeJson(res, status, body)
      }
    }
  }

  /**
   * 模型视图：`?id=gr4j&w=320`。宽度由客户端量出来的容器宽度决定，
   * 这样同一份描述数据在侧栏与全宽预览里都能排得下。
   * @param {URLSearchParams} query
   */
  function modelViewOf(query) {
    const width = Number(query.get('w') ?? 0)
    const result = buildModelView(query.get('id') ?? '', {
      width: Number.isFinite(width) && width > 0 ? Math.min(720, Math.max(160, Math.round(width))) : undefined,
    })
    // 一定要把 view 本身交出去：`readRoute` 已经包了一层 { ok, view }，
    // 这里再返回 { ok, view } 就会变成 view.view，前端永远读不到 steps。
    if (result?.ok !== true || !result.view) {
      const unknown = result?.code === 'UNKNOWN_MODEL_VIEW'
      throw new HydroToolError(
        'INVALID_INPUT',
        unknown ? '这个模型还没有示意数据。' : '模型示意数据不可用。',
        { details: { reason: result?.code ?? 'UNKNOWN' } },
      )
    }
    return result.view
  }

  /**
   * 公式样式表。KaTeX 的 CSS 里字体路径是相对 `fonts/`，
   * 改写成本服务的绝对路径，客户端直接 `<style>` 插进去就能用。
   */
  function cssRoute() {
    return async function handle(request) {
      const rejection = rejectionFor(request)
      if (rejection !== null) return json(403, { ok: false, error: { code: 'FORBIDDEN', message: rejection } })
      try {
        const css = await readKatexCss()
        const rewritten = css.replace(/url\((["']?)fonts\//g, `url($1${API_PREFIX}/katex/fonts/`)
        return new Response(rewritten, {
          status: 200,
          headers: {
            'content-type': 'text/css; charset=utf-8',
            'cache-control': 'private, max-age=86400',
          },
        })
      } catch (error) {
        const { status, body } = errorResponse(error)
        return json(status, body)
      }
    }
  }

  /**
   * 公式字体。只放行白名单文件名（KaTeX 的字体名都是字母数字下划线加点），
   * 不做目录穿越，也不列目录。
   */
  function fontRoute() {
    return async function handle(request) {
      const rejection = rejectionFor(request)
      if (rejection !== null) return json(403, { ok: false, error: { code: 'FORBIDDEN', message: rejection } })
      try {
        const url = new URL(request.url)
        const name = decodeURIComponent(url.pathname.slice(`${API_PREFIX}/katex/fonts/`.length))
        if (!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(name) || name.includes('..')) {
          return json(400, { ok: false, error: { code: 'INVALID_INPUT', message: '字体文件名不合法。' } })
        }
        const bytes = await readFile(join(katexFontDir(), name))
        return new Response(bytes, {
          status: 200,
          headers: {
            'content-type': name.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream',
            'cache-control': 'private, max-age=31536000, immutable',
          },
        })
      } catch (error) {
        const { status, body } = errorResponse(error)
        return json(status, body)
      }
    }
  }

  /** @type {Array<() => void>} */
  const disposers = []
  const reg = (route) => { disposers.push(webServer.register(route)) }

  reg({ kind: 'exact', path: `${API_PREFIX}/snapshot`, resource: readRoute('snapshot', () => service.snapshot()) })
  reg({ kind: 'exact', path: `${API_PREFIX}/models`, resource: readRoute('models', () => service.models()) })
  reg({ kind: 'exact', path: `${API_PREFIX}/model-params`, resource: readRoute('params', (q) =>
    q.has('modelRef') ? service.modelParams('', q.get('modelRef')) : service.modelParams(q.get('model') ?? '')) })
  reg({ kind: 'exact', path: `${API_PREFIX}/model-check`, resource: readRoute('check', () => service.modelCheck()) })
  reg({ kind: 'exact', path: `${API_PREFIX}/basins`, resource: readRoute('basins', (q) =>
    service.basins(q.get('dataset') ?? '', q.get('limit') === 'all' ? null : Number(q.get('limit') ?? 1000) || 1000,
      q.get('groups') === '1')) })
  reg({ kind: 'exact', path: `${API_PREFIX}/calibration-plan`, resource: readRoute('plan', (q) =>
    service.calibrationPlan(q.get('dataset') ?? '', q.get('model') ?? undefined, warmupOf(q),
      q.get('modelRef') ?? undefined, q.get('algorithm') ?? undefined, q.get('basin') ?? undefined,
      q.has('auditStart') && q.has('auditEnd') ? { start: q.get('auditStart'), end: q.get('auditEnd') } : undefined, q.get('timeUnit') ?? undefined,
      (q.get('basins') ?? '').split(',').map((id) => id.trim()).filter(Boolean))) })
  reg({ kind: 'exact', path: `${API_PREFIX}/calibration-preflight`, handler: writeRoute('data', (payload) =>
    service.calibrationPreflight(payload)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/calibration-data`, handler: writeRoute('data', (payload) =>
    service.calibrationData(payload)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/calibration-job`, resource: readRoute('job', (q) => service.calibrationJob(q.get('id') ?? '')) })
  reg({ kind: 'exact', path: `${API_PREFIX}/artifact`, resource: readRoute('artifact', (q) => service.artifactDetail(q.get('id') ?? '')) })
  reg({ kind: 'exact', path: `${API_PREFIX}/artifact-file`, resource: fileRoute((q) => service.artifactFile(q.get('id') ?? '', q.get('name') ?? '')) })
  reg({ kind: 'exact', path: `${API_PREFIX}/check`, handler: writeRoute('check', (payload) => service.checkDataset(payload)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/dataset-map`, resource: readRoute('map', (q) =>
    service.datasetAudits.map(q.get('dataset') ?? '')) })
  reg({ kind: 'exact', path: `${API_PREFIX}/dataset-audit`, resource: readRoute('audits', (q) =>
    q.get('view') === 'continuous' ? service.datasetAudits.continuousPeriods(q.get('dataset') ?? '', q.get('timeUnit') ?? '')
      : service.datasetAudits.status(q.get('dataset') ?? '', q.get('rechecks') === '1')) })
  reg({ kind: 'exact', path: `${API_PREFIX}/dataset-audit-coverage`, resource: readRoute('coverage', (q) =>
    service.datasetAudits.coverage(q.get('dataset') ?? '', q.get('basinId') ?? '', q.get('timeUnit') ?? '')) })
  reg({ kind: 'exact', path: `${API_PREFIX}/dataset-downloads`, resource: readRoute('downloads', () =>
    service.datasetDownloads.list()) })
  reg({ kind: 'exact', path: `${API_PREFIX}/dataset-removal-options`, resource: readRoute('options', (q) =>
    service.datasetRemovalOptions(q.get('dataset') ?? '')) })
  reg({ kind: 'exact', path: `${API_PREFIX}/dataset-audit-start`, handler: writeRoute('audit', (payload) =>
    service.datasetAudits.start(payload)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/dataset-audit-cancel`, handler: writeRoute('audits', (payload) =>
    service.datasetAudits.cancel(payload?.dataset, payload?.basinId, payload?.timeUnit)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/register`, handler: writeRoute('registration', (payload) => service.registerDataset(payload)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/dataset-remove`, handler: writeRoute('removal', (payload) => service.removeDataset(payload)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/dataset-download`, handler: writeRoute('download', (payload) =>
    service.datasetDownloads.command(payload)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/dataset-reveal`, handler: writeRoute('revealed', (payload) =>
    service.revealDataset(payload)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/calibrate`, handler: writeRoute('job', (payload) => service.startCalibration(payload)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/calibrate-cancel`, handler: writeRoute('result', (payload) => service.cancelCalibration(payload?.jobId)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/evaluate`, handler: writeRoute('job', (payload) => service.startEvaluate(payload?.artifactId)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/reveal`, handler: writeRoute('revealed', (payload) => service.revealArtifact(payload?.artifactId)) })
  reg({ kind: 'exact', path: `${API_PREFIX}/jobs-clear`, handler: writeRoute('cleared', () => service.clearFinishedJobs()) })
  reg({ kind: 'exact', path: `${API_PREFIX}/prepare-calibration`, handler: writeRoute('result', () => service.prepareCalibration()) })
  reg({ kind: 'exact', path: `${API_PREFIX}/model-graph`, handler: writeRoute('graph', (payload) => service.modelGraph(payload), true) })
  reg({ kind: 'exact', path: `${API_PREFIX}/model-inspect`, handler: writeRoute('model', (payload) => service.inspectExternalModel(payload), true) })
  reg({ kind: 'exact', path: `${API_PREFIX}/model-approve`, handler: writeRoute('model', (payload) => service.approveExternalModel(payload), true) })
  reg({ kind: 'exact', path: `${API_PREFIX}/model-view`, resource: readRoute('view', (q) => modelViewOf(q)) })
  // 前缀路由写「不带尾部斜杠」的形式：宿主把 `prefix p` 匹配成 `p` 与 `p/<anything>`，
  // 写成 `.../fonts/` 会去找 `.../fonts//`，字体文件在 0.3.x 下会全部 404。
  reg({ kind: 'prefix', path: `${API_PREFIX}/katex/fonts`, resource: fontRoute() })
  reg({ kind: 'exact', path: `${API_PREFIX}/katex.css`, resource: cssRoute() })

  io?.logger?.info?.(`hydrosystem: 面板端点已挂载 ${API_PREFIX}`)
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // 释放失败不影响卸载
      }
    }
  }
}

/**
 * @param {number} status
 * @param {unknown} body
 * @returns {Response}
 */
function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}
