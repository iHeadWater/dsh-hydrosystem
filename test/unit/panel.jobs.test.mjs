// @ts-check
/**
 * TC-20-*：率定任务管理器（后台跑 / 可取消 / 刷新不丢 / 并发有帽）。
 *
 * 假 io 用内存文件系统：jobsDir 下的任务文件可读回，用来验「刷新不丢」与
 * 「宿主退出后 running 变 interrupted」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { join, sep } from 'node:path'

import { createJobManager } from '../../src/panel/jobs.js'

const JOBS_DIR = join('/state', 'panel-jobs')

/** 内存文件系统：只实现 jobs.js 用到的那几个方法。 */
function fakeIo() {
  /** @type {Map<string, string>} */
  const files = new Map()
  return {
    files,
    now: () => 1_700_000_000_000,
    fs: {
      async mkdir() {},
      async readdir(dir) {
        const prefix = dir + sep
        const names = [...files.keys()].filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length))
        if (names.length === 0) throw new Error('ENOENT')
        return names
      },
      async readFile(path) {
        if (!files.has(path)) throw new Error('ENOENT')
        return files.get(path)
      },
      async writeFile(path, text) {
        files.set(path, String(text))
      },
      async rm(path) {
        files.delete(path)
      },
    },
  }
}

/** 手动控制的率定实现：测试决定何时完成、何时抛错。 */
function controllable() {
  /** @type {Array<{resolve: (value: any) => void, reject: (error: any) => void, signal: AbortSignal}>} */
  const pending = []
  return {
    pending,
    run: (payload, signal) => new Promise((resolve, reject) => {
      pending.push({ resolve, reject, signal })
      // 真实现里 signal 会传给子进程；这里模拟「取消即结束」
      signal.addEventListener('abort', () => {
        const error = new Error('执行已取消')
        error.code = 'INTERNAL'
        reject(error)
      })
    }),
  }
}

const PAYLOAD = { model: 'gr4j', dataset: 'demo', basins: ['b1'], trainPeriod: ['2000-01-01', '2009-12-31'], testPeriod: ['2010-01-01', '2012-12-31'], preset: 'fast' }

test('TC-20-01 启动即返回任务视图（running），不阻塞等率定跑完', async () => {
  const io = fakeIo()
  const runner = controllable()
  const manager = createJobManager({ io, jobsDir: JOBS_DIR, runCalibration: runner.run })
  const started = await manager.start(PAYLOAD)
  assert.equal(started.ok, true)
  if (started.ok !== true) return
  assert.equal(started.job.status, 'running')
  assert.deepEqual(started.job.basins, ['b1'])
  assert.equal(manager.list().length, 1)
  assert.equal(io.files.has(join(JOBS_DIR, started.job.id + '.json')), true, '任务必须立即落盘（刷新后还看得见）')
  runner.pending[0].resolve({ state: 'done', metrics: { NSE: 0.6 } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(manager.get(started.job.id)?.status, 'done')
  assert.equal(manager.get(started.job.id)?.result.metrics.NSE, 0.6)
})

test('TC-20-02 取消：abort 信号传给率定，任务记为 cancelled 而不是 failed', async () => {
  const io = fakeIo()
  const runner = controllable()
  const manager = createJobManager({ io, jobsDir: JOBS_DIR, runCalibration: runner.run })
  const started = await manager.start(PAYLOAD)
  assert.equal(started.ok, true)
  if (started.ok !== true) return
  assert.equal(runner.pending[0].signal.aborted, false)
  const cancelled = await manager.cancel(started.job.id)
  assert.equal(cancelled.ok, true)
  assert.equal(runner.pending[0].signal.aborted, true, '取消必须真的把信号传给子进程')
  await new Promise((resolve) => setImmediate(resolve))
  const view = manager.get(started.job.id)
  assert.equal(view?.status, 'cancelled', '取消不是失败')
  assert.equal(view?.error?.code, 'CANCELLED')
})

test('TC-20-03 率定自己失败（非取消）记为 failed，并给下一步出口', async () => {
  const io = fakeIo()
  const runner = controllable()
  const manager = createJobManager({ io, jobsDir: JOBS_DIR, runCalibration: runner.run })
  const started = await manager.start(PAYLOAD)
  if (started.ok !== true) return
  const error = new Error('观测数据太短')
  error.code = 'INVALID_INPUT'
  runner.pending[0].reject(error)
  await new Promise((resolve) => setImmediate(resolve))
  const view = manager.get(started.job.id)
  assert.equal(view?.status, 'failed')
  assert.equal(view?.error?.code, 'INVALID_INPUT')
  assert.match(String(view?.note), /会话/)
})

test('TC-20-04 批量里被取消（state=cancelled）也算 cancelled，不算成功', async () => {
  const io = fakeIo()
  const manager = createJobManager({
    io,
    jobsDir: JOBS_DIR,
    // 中途取消后 handleCalibrate 会返回 state='cancelled' 而不是抛错
    runCalibration: async () => ({ state: 'cancelled', items: [], summary: { cancelled: 2 } }),
  })
  const started = await manager.start(PAYLOAD)
  if (started.ok !== true) return
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(manager.get(started.job.id)?.status, 'cancelled')
})

test('TC-20-05 并发有帽：到帽后拒绝新任务并说清楚（不偷偷排队）', async () => {
  const io = fakeIo()
  const runner = controllable()
  const manager = createJobManager({ io, jobsDir: JOBS_DIR, runCalibration: runner.run, maxConcurrent: 2 })
  const first = await manager.start(PAYLOAD)
  const second = await manager.start(PAYLOAD)
  const third = await manager.start(PAYLOAD)
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(third.ok, false)
  if (third.ok === false) {
    assert.equal(third.code, 'BUSY')
    assert.match(third.message, /上限 2/)
  }
  // 一个结束后就能再起
  runner.pending[0].resolve({ state: 'done' })
  await new Promise((resolve) => setImmediate(resolve))
  const fourth = await manager.start(PAYLOAD)
  assert.equal(fourth.ok, true)
})

test('TC-20-06 刷新不丢 + 对账：父进程换过（pid 不同）的任务标 interrupted，绝不假装还在跑', async () => {
  const io = fakeIo()
  const first = createJobManager({ io, jobsDir: JOBS_DIR, runCalibration: controllable().run })
  const started = await first.start(PAYLOAD)
  if (started.ok !== true) return

  // 模拟宿主进程退出后重启：同一磁盘、记录里是旧进程的 pid。
  const file = join(JOBS_DIR, started.job.id + '.json')
  const record = JSON.parse(String(io.files.get(file)))
  record.pid = Number(record.pid ?? 0) + 1
  io.files.set(file, JSON.stringify(record))

  const second = createJobManager({ io, jobsDir: JOBS_DIR, runCalibration: controllable().run })
  await second.reconcile()
  const view = second.get(started.job.id)
  assert.equal(view?.status, 'interrupted', '失去父进程的任务必须如实标 interrupted')
  assert.match(String(view?.note), /宿主进程曾退出.*已中断/)
  assert.match(String(io.files.get(file)), /interrupted/, '对账结果要写回磁盘')
})

test('TC-20-10 同一进程里的第二个实例对账时，不碰正在跑的任务（真机 xaj 踩过：被误标 interrupted 而子进程还在算）', async () => {
  const io = fakeIo()
  const runner = controllable()
  const first = createJobManager({ io, jobsDir: JOBS_DIR, runCalibration: runner.run })
  const started = await first.start(PAYLOAD)
  if (started.ok !== true) return
  assert.equal(started.job.pid, process.pid, '任务要记住是哪个进程起的')

  // 同一个进程里又建了一个管理器（面板重建 / 冒烟脚本 / 插件重载前的旧实例）
  const second = createJobManager({ io, jobsDir: JOBS_DIR, runCalibration: controllable().run })
  await second.reconcile()

  assert.equal(first.get(started.job.id)?.status, 'running', '还在跑的任务不能被别人对账成中断')
  const onDisk = JSON.parse(String(io.files.get(join(JOBS_DIR, started.job.id + '.json'))))
  assert.equal(onDisk.status, 'running')
})

test('TC-20-07 对账容错：损坏的任务文件跳过，不影响其它任务', async () => {
  const io = fakeIo()
  io.files.set(join(JOBS_DIR, 'broken.json'), '{不是 JSON')
  io.files.set(join(JOBS_DIR, 'good.json'), JSON.stringify({ id: 'good', dataset: 'demo', model: 'gr4j', basins: [], preset: 'fast', status: 'done', startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:01:00Z', elapsedSeconds: 60, result: null, error: null, note: null }))
  const manager = createJobManager({ io, jobsDir: JOBS_DIR, runCalibration: async () => ({}) })
  await manager.reconcile()
  assert.equal(manager.get('good')?.status, 'done')
  assert.equal(manager.get('broken'), null)
})

test('TC-20-08 缺少 dataset/model 时不建任务（直接拒绝）', async () => {
  const manager = createJobManager({ io: fakeIo(), jobsDir: JOBS_DIR, runCalibration: async () => ({}) })
  const result = await manager.start({ model: 'gr4j' })
  assert.equal(result.ok, false)
  if (result.ok === false) assert.equal(result.code, 'INVALID_INPUT')
  assert.deepEqual(manager.list(), [])
})
test('TC-20-09 清除已结束：只清结束的，跑着的不动，磁盘记录一起删', async () => {
  const io = fakeIo()
  let release = null
  const running = new Promise((resolve) => { release = resolve })
  const manager = createJobManager({
    io,
    jobsDir: JOBS_DIR,
    runCalibration: async () => { await running; return {} },
  })
  const live = await manager.start({ dataset: 'demo', model: 'gr4j', basins: ['a'] })
  // 再塞一个已经结束的任务（模拟上次会话留下的记录）
  const oldFile = join(JOBS_DIR, 'old.json')
  io.files.set(oldFile, JSON.stringify({
    id: 'old', dataset: 'demo', model: 'gr4j', basins: ['a'], preset: 'fast',
    status: 'done', startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:01:00Z',
    elapsedSeconds: 60, result: null, error: null, note: null,
  }))
  await manager.reconcile()

  const removed = await manager.clearFinished()
  assert.equal(removed, 1, '只清掉那一个已结束的')
  assert.equal(manager.get('old'), null)
  assert.equal(io.files.has(oldFile), false, '磁盘记录也删掉')
  assert.equal(manager.get(live.job.id)?.status, 'running', '正在跑的不能被清掉')
  release()
})
