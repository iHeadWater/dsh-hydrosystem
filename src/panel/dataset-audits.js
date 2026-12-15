// @ts-check
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { readBasinAuditSelection, runDatasetSurvey, surveyRecord } from '../data/dataset-survey.js'
import { lockDataset } from '../data/dataset-removal.js'

const kinds = ['check_integrity', 'check_usability']
const recheckKind = 'recheck_basin'
const prefix = 'HYDRO_DATA_AUDIT '
const DEFAULT_PREPARATION_TIMEOUT_MS = 120_000

function recheckKey(basinId, timeUnit) {
  return JSON.stringify([basinId, timeUnit ?? null])
}

export function createDatasetAudits(deps) {
  const { config, io } = deps
  const measurements = new Map()
  const active = new Map()
  const unsaved = new Map()
  const storage = typeof config.stateRoot === 'string' ? join(config.stateRoot, 'dataset-audits') : null

  function keyFor(record) {
    return createHash('sha256').update(JSON.stringify([record.id, record.path, record.reader, record.updatedAt])).digest('hex')
  }

  async function sizeFor(record) {
    if (!record?.path) return null
    const key = record.path
    const cached = measurements.get(key)
    if (cached && io.now() - cached.at < 120_000) return cached.value
    const value = runDatasetSurvey('size', { dataset: record.id }, deps, { record }).then((size) => size.bytes)
    measurements.set(key, { at: io.now(), value })
    return value
  }

  function fileOf(key, kind) {
    return storage ? join(storage, key + '-' + kind + '.json') : null
  }

  // A completed check is actionable as soon as it is visible. Wait until the
  // result is saved and the dataset lock released before advertising completion.
  function visibleState(job) {
    if (job.state.status !== 'done') return job.state
    const total = job.state.result?.total ?? null
    return { ...job.selection, status: 'running', done: total ?? 0, total }
  }

  async function readAudit(key, kind) {
    const live = active.get(key)
    if (kind !== recheckKind && live?.kind === kind) return visibleState(live)
    const file = fileOf(key, kind)
    const cached = unsaved.get(key + kind)
    if (cached) return cached
    if (!file) return null
    try {
      return JSON.parse(await io.fs.readFile(file))
    } catch {
      return null
    }
  }

  async function status(dataset, includeRechecks = false) {
    return statusForRecord(await surveyRecord(dataset, deps), includeRechecks)
  }

  async function statusForRecord(record, includeRechecks) {
    const key = keyFor(record)
    const queries = includeRechecks ? [...kinds, recheckKind] : kinds
    const [integrity, usability, savedRechecks] = await Promise.all(queries.map((kind) => readAudit(key, kind)))
    if (!includeRechecks) return { integrity, usability }
    const live = active.get(key)
    const rechecks = { ...savedRechecks, ...(live?.selectionKey ? { [live.selectionKey]: visibleState(live) } : {}) }
    return { integrity, usability, rechecks }
  }

  function stop(job, status, message) {
    if (job.state.status !== 'running') return
    job.state = { ...job.selection, status, message, at: new Date(io.now()).toISOString() }
    job.controller.abort()
  }

  async function cancel(dataset, basinId, timeUnit) {
    const key = keyFor(await surveyRecord(dataset, deps))
    const job = active.get(key)
    const selectionKey = basinId === undefined ? null : recheckKey(basinId, timeUnit)
    if (job && job.selectionKey === selectionKey) stop(job, 'cancelled', '已取消核查。')
    return status(dataset, true)
  }

  async function start(input) {
    const { dataset, kind, timeRange } = input ?? {}
    const recheck = kind === recheckKind
    if (!recheck && !kinds.includes(kind)) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请选择有效的核查类型。')
    if (!recheck && input?.basinId !== undefined) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '指定流域时请选择单流域复查。')
    }
    const selection = recheck ? readBasinAuditSelection(input) : null
    const selectionKey = selection ? recheckKey(selection.basinId, selection.timeUnit) : null
    const record = await surveyRecord(dataset, deps)
    const key = keyFor(record)
    if (active.has(key)) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '该数据集已有核查在进行。')
    if (active.size >= 2) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '已有两个数据集在核查，请稍后再启动。')
    const unlock = lockDataset(config, dataset)
    const controller = new AbortController()
    const job = { kind, controller, selection, selectionKey,
      state: { ...selection, status: 'running', done: 0, total: recheck ? 1 : null } }
    active.set(key, job)
    const timeoutMs = config.installTimeoutMs > 0 ? config.installTimeoutMs : 900_000
    const preparationMs = config.surveyPreparationTimeoutMs > 0
      ? config.surveyPreparationTimeoutMs : DEFAULT_PREPARATION_TIMEOUT_MS
    const preparation = kind !== 'check_integrity' ? setTimeout(() => {
      stop(job, 'failed', '核查准备阶段超时（还没开始逐流域检查）。可能是数据量较大或读取较慢，'
        + '请稍后重试，或在插件配置里调大 surveyPreparationTimeoutMs。')
    }, preparationMs) : null
    preparation?.unref?.()
    const deadline = setTimeout(() => {
      stop(job, 'failed', '核查超时，任务已停止。请核对本地文件后重试。')
    }, timeoutMs)
    deadline.unref?.()
    let pending = ''
    const onStderr = (chunk) => {
      if (job.state.status !== 'running') return
      const lines = (pending + chunk).split('\n')
      pending = lines.pop().slice(-4096)
      for (const line of lines) {
        if (!line.startsWith(prefix)) continue
        try {
          const { done, total } = JSON.parse(line.slice(prefix.length))
          if (Number.isInteger(done) && Number.isInteger(total) && done >= 0 && done <= total) {
            if (preparation) clearTimeout(preparation)
            job.state = { ...job.state, done, total }
          }
        } catch {
          // Other stderr text has no effect on progress.
        }
      }
    }
    void (async () => {
      try {
        const result = await runDatasetSurvey(recheck ? 'check_usability' : kind, { dataset, timeRange, ...selection }, deps, {
          record, python: { signal: controller.signal, onStderr, timeoutMs },
        })
        if (job.state.status === 'running') job.state = { ...selection, status: 'done', at: new Date(io.now()).toISOString(), result }
      } catch (error) {
        if (job.state.status === 'running') {
          job.state = { ...selection, status: 'failed', at: new Date(io.now()).toISOString(), message: error.message ?? String(error) }
        }
      } finally {
        if (preparation) clearTimeout(preparation)
        clearTimeout(deadline)
      }
      const file = fileOf(key, kind)
      const cacheKey = key + kind
      // 单流域报告单独保存，按流域和步长保留最近一次复查。
      const output = selectionKey ? { ...await readAudit(key, kind), [selectionKey]: job.state } : job.state
      try {
        if (!file) throw new Error('没有核查结果目录')
        await io.fs.mkdir(storage)
        await io.fs.writeFile(file + '.tmp', JSON.stringify(output), 'utf8')
        await io.fs.rename(file + '.tmp', file)
        unsaved.delete(cacheKey)
      } catch (error) {
        io.logger?.warn?.(`hydrosystem: 未能保存数据集核查结果：${error}`)
        if (unsaved.size >= 8) unsaved.delete(unsaved.keys().next().value)
        unsaved.set(cacheKey, output)
      } finally {
        active.delete(key)
        unlock()
      }
    })()
    return job.state
  }

  return {
    sizeFor, status, statusForRecord, start, cancel,
    map: (dataset) => runDatasetSurvey('basin_map', { dataset }, deps),
    dispose: () => { for (const job of active.values()) stop(job, 'cancelled', '插件已关闭，核查已停止。') },
  }
}
