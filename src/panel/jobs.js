// @ts-check
/**
 * 面板率定任务管理器：后台跑、可取消、刷新不丢、并发有帽。
 *
 * 为什么不是「点一下 fire-and-forget」：
 * - 任务状态要持久化到 `<stateRoot>/panel-jobs/<id>.json`，页面刷新后还能看到；
 * - 取消要真停子进程（AbortController → invokePython 的 signal），并且 job 层
 *   凭 `controller.signal.aborted` 自判 cancelled，不把取消当失败；
 * - 并发有帽（默认 2），率定任务满位时可排队。
 *
 * 诚实声明的边界（写进任务详情，不藏着）：
 * - 宿主进程退出后，已起的 Python 子进程在 POSIX 上会被 reparent 继续跑
 *   （node-io 的 spawn 没有进程组清理）。本管理器在下次启动时把磁盘上仍是
 *   running 的任务标为 interrupted——它无法接管一个已经失去父进程的子进程。
 * - 进度取自真实运行阶段和已完成的评估次数。每批结果和最终状态都会落盘。
 *
 * @module dsh-hydrosystem/panel/jobs
 */

import { join } from 'node:path'

/** @typedef {'queued'|'running'|'done'|'partial'|'failed'|'cancelled'|'interrupted'} JobStatus */

/**
 * @typedef {object} JobView
 * @property {string} id
 * @property {string} dataset
 * @property {string} model
 * @property {string} [modelRef]
 * @property {string[]} basins
 * @property {string} preset
 * @property {'calibrate'|'evaluate'|'provision'} kind
 * @property {number|null} [pid] - 起这个任务的宿主进程号（reconcile 对账用）
 * @property {Record<string, any>} [settings]
 * @property {Array<Record<string, any>>} [progress]
 * @property {JobStatus} status
 * @property {string} [submittedAt]
 * @property {string} startedAt
 * @property {string|null} endedAt
 * @property {number} elapsedSeconds
 * @property {any} result
 * @property {{code: string, message: string}|null} error
 * @property {string|null} note
 * @property {{succeeded?: number, failed?: number, cancelled?: number, requested?: number}|null} summary
 */

const KEEP_FINISHED = 20
const DEFAULT_MAX_CONCURRENT = 2

/**
 * @param {object} input
 * @param {any} input.io
 * @param {string} input.jobsDir - 持久化目录（绝对路径）。
 * @param {(payload: any, signal: AbortSignal, kind: string, onProgress: (event: Record<string, any>) => void, onBatch: (result: any, items: any[]) => Promise<void>) => Promise<any>} input.runCalibration
 * @param {any} [input.logger]
 * @param {() => number} [input.now]
 * @param {number} [input.maxConcurrent]
 */
export function createJobManager({ io, jobsDir, runCalibration, logger, now, maxConcurrent }) {
  const clock = typeof now === 'function' ? now : () => Date.now()
  const cap = Number.isInteger(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : DEFAULT_MAX_CONCURRENT
  /** @type {Map<string, {view: JobView, controller: AbortController|null, pending: any, saving: Promise<void>, basinIndexes: Map<string, number>}>} */
  const jobs = new Map()
  /** @type {number|null} */
  const ownPid = typeof process === 'object' && Number.isInteger(process.pid) ? process.pid : null
  let disposed = false
  let counter = 0

  const log = logger && typeof logger.warn === 'function' ? logger : { warn() {}, info() {} }

  /** @param {JobView} view */
  function publicView(view) {
    const elapsed = view.status === 'running'
      ? Math.max(0, Math.round((clock() - Date.parse(view.startedAt)) / 1000))
      : view.elapsedSeconds
    return { ...view, elapsedSeconds: elapsed }
  }

  /** @param {JobView} view */
  async function persist(view, content = `${JSON.stringify(view, null, 2)}\n`) {
    try {
      await io.fs.mkdir(jobsDir, { recursive: true })
      const file = join(jobsDir, `${view.id}.json`)
      if (typeof io.fs.rename === 'function') {
        await io.fs.writeFile(file + '.tmp', content, 'utf8')
        await io.fs.rename(file + '.tmp', file)
      } else {
        await io.fs.writeFile(file, content, 'utf8')
      }
    } catch (error) {
      log.warn(`[hydrosystem] 率定任务状态落盘失败（不影响任务本身）：${error}`)
    }
  }

  function save(entry) {
    const view = entry.view
    const content = `${JSON.stringify(view, null, 2)}\n`
    entry.saving = entry.saving.then(() => persist(view, content))
    return entry.saving
  }

  function isActive(view) {
    return view.status === 'running' || view.status === 'queued'
  }

  function finishPendingBasins(view, phase) {
    if (!view.progress) return
    view.progress = view.progress.map((row) => ['saved', 'failed', 'cancelled', 'interrupted'].includes(row.phase)
      ? row : { ...row, phase })
  }

  function runningCount() {
    return [...jobs.values()].filter((entry) => entry.view.status === 'running').length
  }

  function drainQueue() {
    while (!disposed && runningCount() < cap) {
      const entry = [...jobs.values()].find((item) => item.view.status === 'queued')
      if (!entry?.pending || !entry.controller) return
      const { pending, controller } = entry
      entry.pending = null
      entry.view = { ...entry.view, status: 'running', startedAt: new Date(clock()).toISOString() }
      void save(entry)
      void run(entry.view.id, pending, controller, entry.view.kind)
    }
  }

  /** @param {string} id @param {Partial<JobView>} patch */
  async function update(id, patch) {
    const entry = jobs.get(id)
    if (!entry) return
    const wasQueued = entry.view.status === 'queued'
    entry.view = { ...entry.view, ...patch }
    if (!isActive(entry.view)) {
      if (entry.view.status === 'cancelled' || entry.view.status === 'failed') finishPendingBasins(entry.view, entry.view.status)
      entry.view.elapsedSeconds = wasQueued ? 0 : Math.max(0, Math.round((Date.parse(entry.view.endedAt || new Date(clock()).toISOString()) - Date.parse(entry.view.startedAt)) / 1000))
      entry.controller = null
      entry.pending = null
    }
    await save(entry)
    drainQueue()
  }

  /**
   * 启动任务。模型率定可进入队列，环境安装和评估保持原有并发反馈。
   * @param {any} payload - 直接喂 handleCalibrate 的参数。
   * @returns {Promise<{ok: true, job: JobView}|{ok: false, code: string, message: string}>}
   */
  async function start(payload, options = {}) {
    if (disposed) return { ok: false, code: 'INTERNAL', message: '面板已关闭。' }
    const kind = options.kind === 'evaluate' ? 'evaluate' : options.kind === 'provision' ? 'provision' : 'calibrate'
    const running = runningCount()
    const queued = running >= cap || [...jobs.values()].some((entry) => entry.view.status === 'queued')
    if (queued && options.enqueue !== true) {
      return { ok: false, code: 'BUSY', message: `已有 ${running} 个率定在跑（上限 ${cap}）。请等一个完成，或取消后再启动。` }
    }
    const dataset = String(payload?.dataset ?? '')
    const model = String(payload?.model ?? '')
    // 准备环境不需要数据集与模型；率定/评估必须给。
    if (kind !== 'provision' && (!dataset || !model)) {
      return { ok: false, code: 'INVALID_INPUT', message: '率定任务需要 dataset 与 model。' }
    }
    const basins = Array.isArray(payload?.basins) && payload.basins.length > 0
      ? payload.basins.map(String)
      : [String(payload?.basinId ?? '')].filter(Boolean)
    counter += 1
    const id = `cal-${clock().toString(36)}-${counter.toString(36)}`
    const controller = new AbortController()
    const submittedAt = new Date(clock()).toISOString()
    /** @type {JobView} */
    const view = {
      id,
      dataset,
      model,
      ...(typeof payload?.modelRef === 'string' ? { modelRef: payload.modelRef } : {}),
      basins,
      preset: String(payload?.preset ?? 'fast'),
      status: queued ? 'queued' : 'running',
      kind,
      // 谁在跑这个任务：reconcile 靠它区分「父进程没了」与「另一个实例正在跑」。
      pid: ownPid,
      ...(options.settings ? { settings: options.settings } : {}),
      ...(basins.length > 0 ? { progress: basins.map((basinId) => ({ basinId, phase: 'waiting' })) } : {}),
      submittedAt,
      startedAt: submittedAt,
      endedAt: null,
      elapsedSeconds: 0,
      result: null,
      error: null,
      note: null,
      summary: null,
    }
    const entry = { view, controller, pending: null, saving: Promise.resolve(),
      basinIndexes: new Map(basins.map((basinId, index) => [basinId, index])) }
    jobs.set(id, entry)
    await save(entry)
    if (entry.view.status === 'queued') {
      entry.pending = payload
      drainQueue()
    } else if (entry.view.status === 'running') {
      void run(id, payload, controller, kind)
    }
    return { ok: true, job: publicView(entry.view) }
  }

  /** @param {string} id @param {any} payload @param {AbortController} controller */
  async function run(id, payload, controller, kind) {
    const entry = jobs.get(id)
    if (!entry) return
    function finishBasins(items) {
      for (const item of items) {
        const index = entry.basinIndexes.get(item.basinId)
        if (index === undefined || !entry.view.progress) continue
        const phase = item.state === 'cancelled' ? 'cancelled' : item.ok ? 'saved' : 'failed'
        entry.view.progress[index] = { ...entry.view.progress[index], phase, artifactId: item.artifactId }
      }
    }
    try {
      controller.signal.throwIfAborted()
      const result = await runCalibration(payload, controller.signal, kind, (event) => {
        if (entry.view.status !== 'running') return
        const { parameterRanges, workerPlan, ...progress } = event
        if (workerPlan) {
          entry.view.settings = { ...entry.view.settings, workerPlan }
          void save(entry)
          return
        }
        const index = entry.basinIndexes.get(progress.basinId)
        if (index !== undefined && entry.view.progress) {
          entry.view.progress[index] = { ...entry.view.progress[index], ...progress }
        }
        if (parameterRanges && entry.view.settings) {
          entry.view.settings = { ...entry.view.settings, parameterRanges }
        }
      }, async (checkpoint, items) => {
        finishBasins(items)
        entry.view.result = checkpoint
        await save(entry)
      })
      if (Array.isArray(result?.items)) finishBasins(result.items)
      // 批量里部分流域被取消（信号中途 abort）也如实标 cancelled。
      const batchCancelled = controller.signal.aborted || result?.state === 'cancelled'
      // 批量部分失败 / 全失败不能显示成绿色的「完成」——那是假绿。
      const batchState = typeof result?.state === 'string' ? result.state : null
      const batchFailed = batchState === 'failed'
      const batchPartial = batchState === 'partial'
      // 单流域发散：没抛错，但也没入库（artifactId 为 null），必须如实说出来。
      const diverged = result && result.diverged === true
      const summary = result && result.summary && typeof result.summary === 'object'
        ? {
            requested: Number(result.summary.requested) || 0,
            succeeded: Number(result.summary.succeeded) || 0,
            failed: Number(result.summary.failed) || 0,
            cancelled: Number(result.summary.cancelled) || 0,
          }
        : null
      const isProvision = kind === 'provision'
      let note = null
      if (isProvision) note = result && result.ok === true ? '率定依赖已装好，可以开始率定了。' : null
      else if (batchCancelled) note = '已取消未完成的率定，已入库的结果可以继续查看。'
      else if (diverged) note = '率定发散，没有保存结果。换目标函数或先做质检再试。'
      else if (batchPartial) note = `${summary?.failed ?? 0} 个流域失败，成功的已入库。`
      else if (batchFailed) note = '全部流域都失败了，逐条原因可以交给会话排查。'
      await update(id, {
        status: batchCancelled ? 'cancelled' : batchFailed || diverged ? 'failed' : batchPartial ? 'partial' : 'done',
        endedAt: new Date(clock()).toISOString(),
        result,
        summary,
        note,
        error: batchCancelled ? null : diverged ? { code: 'UPSTREAM_ERROR', message: '率定发散，结果未保存。' }
          : batchFailed ? { code: 'UPSTREAM_ERROR', message: `${summary?.failed ?? 0} 个流域率定失败。` }
            : null,
      })
    } catch (error) {
      const aborted = controller.signal.aborted
      const code = aborted ? 'CANCELLED' : (error && error.code ? String(error.code) : 'INTERNAL')
      const message = aborted ? '率定已取消。' : (error && error.message ? String(error.message) : String(error))
      await update(id, {
        status: aborted ? 'cancelled' : 'failed',
        endedAt: new Date(clock()).toISOString(),
        error: { code, message },
        note: aborted
          ? null
          : kind === 'provision'
            ? '率定依赖没装成。可以重试，或把这段错误贴到会话里让 agent 排查。'
            : '率定失败。可点开详情看原因，或交给会话排查。',
      })
    }
  }

  /**
   * 取消任务。子进程由 invokePython 的 signal 通路停下；job 层自判 cancelled。
   * @param {string} id
   * @returns {Promise<{ok: boolean, message?: string}>}
   */
  async function cancel(id) {
    const entry = jobs.get(id)
    if (!entry) return { ok: false, message: '没有这个任务。' }
    if (entry.view.status === 'queued') {
      await update(id, { status: 'cancelled', endedAt: new Date(clock()).toISOString(), note: '已取消排队，未开始运行。' })
      return { ok: true }
    }
    if (!isActive(entry.view)) return { ok: false, message: '这个任务已经结束了。' }
    if (entry.controller) entry.controller.abort()
    return { ok: true }
  }

  /** @returns {JobView[]} 最近的任务（running 优先，其余按时间倒序）。 */
  function list() {
    const all = [...jobs.values()].map((entry) => publicView(entry.view))
    const running = all.filter((job) => job.status === 'running')
    const waiting = all.filter((job) => job.status === 'queued')
    const rest = all.filter((job) => !isActive(job)).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
    return [...running, ...waiting, ...rest.slice(0, KEEP_FINISHED)]
  }

  /** @param {string} id */
  function get(id) {
    const entry = jobs.get(id)
    return entry ? publicView(entry.view) : null
  }

  /**
   * 启动时对账：磁盘上仍是 running 的任务，其父进程已不在 → 标 interrupted。
   * 同时把最近已结束的任务读回内存，刷新后仍可见。
   */
  async function reconcile() {
    let names = []
    try {
      names = await io.fs.readdir(jobsDir)
    } catch {
      return
    }
    const loaded = []
    for (const name of names) {
      if (!String(name).endsWith('.json')) continue
      try {
        const text = await io.fs.readFile(join(jobsDir, String(name)), 'utf8')
        const view = JSON.parse(text)
        if (!view || typeof view.id !== 'string') continue
        if (isActive(view)) {
          // 同一个宿主进程里可能有第二个服务实例（面板重建、冒烟脚本、插件重载前的旧实例）。
          // 那种情况任务还在跑，不能标成「父进程已退出」——否则界面上会显示已中断，
          // 而子进程还在算、最后又会把状态写回 done（真机踩过）。
          if (view.pid === ownPid) continue
          view.status = 'interrupted'
          view.endedAt = view.endedAt || new Date(clock()).toISOString()
          view.note = '宿主进程曾退出，未完成的流域已中断。可重新提交这些流域。'
          finishPendingBasins(view, 'interrupted')
          await persist(view)
        }
        loaded.push(view)
      } catch {
        // 损坏的任务文件跳过，不影响其它。
      }
    }
    loaded.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
    for (const view of loaded.slice(0, KEEP_FINISHED)) {
      if (!jobs.has(view.id)) jobs.set(view.id, { view, controller: null, pending: null, saving: Promise.resolve(), basinIndexes: new Map() })
    }
  }

  /** 清理磁盘上过多的已结束任务文件（保留最近 KEEP_FINISHED 个）。 */
  /**
   * 清掉所有已结束的任务（内存 + 磁盘）。
   * 面板上的任务条只在「跑着」或者「刚结束一会儿」时才有意义，用户点「清除已结束」就全清。
   * @returns {Promise<number>} 清掉几个
   */
  async function clearFinished() {
    let removed = 0
    for (const entry of [...jobs.values()]) {
      if (isActive(entry.view)) continue
      jobs.delete(entry.view.id)
      removed += 1
      try {
        await entry.saving
        await io.fs.rm(join(jobsDir, `${entry.view.id}.json`))
      } catch {
        // 删不掉也不影响界面，下次启动反正会按 interrupted 对账
      }
    }
    return removed
  }

  async function prune() {
    let names = []
    try {
      names = await io.fs.readdir(jobsDir)
    } catch {
      return
    }
    const finished = [...jobs.values()]
      .filter((entry) => !isActive(entry.view))
      .sort((a, b) => String(b.view.startedAt).localeCompare(String(a.view.startedAt)))
    for (const entry of finished.slice(KEEP_FINISHED)) {
      jobs.delete(entry.view.id)
      try {
        await entry.saving
        await io.fs.rm(join(jobsDir, `${entry.view.id}.json`))
      } catch {
        // 删不掉就算了，下次再清。
      }
    }
  }

  function dispose() {
    disposed = true
    for (const entry of jobs.values()) {
      if (entry.controller && entry.view.status === 'running') entry.controller.abort()
      if (entry.view.status === 'queued') void cancel(entry.view.id)
    }
  }

  return { start, cancel, list, get, reconcile, prune, clearFinished, dispose }
}
