// @ts-check
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { HYDROLOGIC_AUDIT_VARIABLES, readAuditVariables, readBasinAuditSelection, runDatasetSurvey, surveyRecord } from '../data/dataset-survey.js'
import { lockDataset } from '../data/dataset-removal.js'

const kinds = ['check_integrity', 'check_usability']
const recheckKind = 'recheck_basin'
const repairKind = 'repair_usability'
const adjustKind = 'adjust_usability'
const prefix = 'HYDRO_DATA_AUDIT '
const DEFAULT_PREPARATION_TIMEOUT_MS = 120_000

function repairable(row) {
  return !adjustable(row) && !row.reason && !row.optionalMissing?.length && !row.duplicate && !row.invalidTime && !row.outOfOrder && !row.offGrid &&
    (Object.entries(row.missing ?? {}).some(([name, count]) => count > (row.outsideCoverage?.[name] ?? 0)) ||
      Object.values(row.negative ?? {}).some(count => count > 0))
}

function adjustable(row) {
  return Array.isArray(row.continuousUsableRange) && row.continuousUsableRange.length === 2 &&
    row.continuousUsableSteps > 0 && row.continuousUsableSteps === row.usableSteps && row.usableSteps < row.steps
}

function complete(row) {
  return row.window && (row.status === 'ready' || (row.shortDailyWindow && row.steps > 0 && row.usableSteps === row.steps &&
    !row.duplicate && !row.invalidTime && !row.outOfOrder && !row.offGrid && !row.optionalMissing?.length))
}

function describeRepair(rows) {
  const outcomes = rows.map(row => ({
    id: row.id, unit: row.unit, window: row.window, filled: row.filledValues ?? 0,
    remaining: row.remainingInvalidValues ?? (row.missing
      ? [...Object.values(row.missing), ...Object.values(row.negative ?? {})].reduce((sum, count) => sum + count, 0)
      : null),
    gaps: row.remainingGaps ?? [], message: row.message,
    reason: row.reason ?? (row.duplicate || row.invalidTime || row.outOfOrder || row.offGrid ? 'time-grid' :
      row.optionalMissing?.length ? 'variables' : undefined),
  }))
  const byBasin = new Map()
  for (const row of outcomes) {
    if (!byBasin.has(row.id)) byBasin.set(row.id, [])
    byBasin.get(row.id).push(row)
  }
  return { outcomes,
    complete: [...byBasin.values()].filter(rows => rows.every(row => row.remaining === 0 && !row.reason)).length,
    unchanged: [...byBasin.values()].filter(rows => rows.every(row => !row.filled)).length }
}

function recheckKey(basinId, timeUnit) {
  return JSON.stringify([basinId, timeUnit ?? null])
}

function collectConfirmed(saved = {}) {
  const confirmed = new Map()
  function key(row) {
    return JSON.stringify([row.id, row.unit, row.window, [...row.variables].sort()])
  }
  for (const row of saved._confirmed ?? []) confirmed.set(key(row), row)
  for (const audit of Object.values(saved)) {
    if (audit?.status !== 'done') continue
    for (const row of audit.result?.results ?? []) {
      if (!row.window) continue
      const result = { id: row.id, unit: row.unit, window: row.window, at: audit.at,
        variables: audit.result.variables ?? HYDROLOGIC_AUDIT_VARIABLES }
      if (complete(row)) confirmed.set(key(result), result)
      else confirmed.delete(key(result))
    }
  }
  return [...confirmed.values()]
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

  async function readAudit(key, kind, savedOnly = false) {
    const live = active.get(key)
    if (!savedOnly && kind !== recheckKind && live?.kind === kind) return visibleState(live)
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

  async function continuousPeriods(dataset, timeUnit) {
    const key = keyFor(await surveyRecord(dataset, deps))
    const [usability, rechecks] = await Promise.all([
      readAudit(key, 'check_usability', true), readAudit(key, recheckKind, true),
    ])
    const report = usability?.status === 'done' ? usability.result : null
    const variables = report?.variables ?? HYDROLOGIC_AUDIT_VARIABLES
    // coverageRuns 只用于数据页的逐流域时间轴；数据页读的是完整报告，
    // 向导每次只轮询这张轻表，不带 coverageRuns，避免 600+ 流域的响应体膨胀。
    const rows = (report?.results ?? []).filter(row => row.unit === timeUnit).map(row => ({
      id: row.id, unit: row.unit, status: row.status, window: row.window,
      continuousUsableRange: row.continuousUsableRange, continuousUsableSteps: row.continuousUsableSteps,
      steps: row.steps, usableSteps: row.usableSteps, reason: row.reason, negative: row.negative,
      duplicate: row.duplicate, invalidTime: row.invalidTime, outOfOrder: row.outOfOrder, offGrid: row.offGrid,
      missingVariables: row.missingVariables, optionalMissing: row.optionalMissing,
    }))
    const confirmed = collectConfirmed(rechecks ?? {}).filter(entry => entry.unit === timeUnit &&
      variables.every(name => entry.variables.includes(name))).map(({ id, window }) => ({ id, window }))
    return { continuousCoverage: { rows, confirmed }, checking: active.has(key) }
  }

  async function statusForRecord(record, includeRechecks, savedOnly = false) {
    const key = keyFor(record)
    const queries = includeRechecks ? [...kinds, recheckKind, repairKind, adjustKind] : kinds
    const [integrity, usability, savedRechecks, repair, adjustment] = await Promise.all(queries.map((kind) => readAudit(key, kind, savedOnly)))
    if (!includeRechecks) return { integrity, usability }
    const live = active.get(key)
    const { _confirmed, ...latest } = savedRechecks ?? {}
    const rechecks = savedOnly ? latest : { ...latest, ...(live?.selectionKey ? { [live.selectionKey]: visibleState(live) } : {}) }
    return { integrity, usability, rechecks, confirmed: collectConfirmed(savedRechecks ?? {}),
      ...(savedOnly ? { checking: Boolean(live) } : {}),
      ...(repair ? { repair: await withLegacyRepairDetails(repair) } : {}), ...(adjustment ? { adjustment } : {}) }
  }

  async function withLegacyRepairDetails(repair) {
    const result = repair.result
    if (!result?.artifact || result.outcomes || typeof deps.artifacts?.read !== 'function') return repair
    try {
      const artifact = await deps.artifacts.read(result.artifact)
      if (artifact?.meta.kind !== 'basin-gap-repair') return repair
      const saved = JSON.parse(await io.fs.readFile(join(artifact.dir, 'report.json')))
      return { ...repair, result: { ...result, ...describeRepair(saved.results) } }
    } catch {
      return repair
    }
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
    const repair = kind === repairKind
    const adjust = kind === adjustKind
    if (!recheck && !repair && !adjust && !kinds.includes(kind)) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请选择有效的核查类型。')
    if (!recheck && !repair && input?.basinId !== undefined) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '指定流域时请选择单流域复查。')
    }
    const selection = recheck ? readBasinAuditSelection(input) : null
    const variables = kind === 'check_integrity' ? undefined : readAuditVariables(input?.variables)
    const selectionKey = selection ? recheckKey(selection.basinId, selection.timeUnit) : null
    const record = await surveyRecord(dataset, deps)
    const key = keyFor(record)
    const report = repair || adjust ? await readAudit(key, 'check_usability') : null
    const reportRows = report?.result?.results ?? []
    const targets = repair ? reportRows.filter(row => repairable(row) &&
      (input.timeUnit === undefined || row.unit === input.timeUnit) &&
      (input.basinId === undefined || row.id === input.basinId)).map(row => [row.id, row.unit]) : null
    if (repair && (!targets.length || !deps.artifacts)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '当前报告没有可尝试修复的内部缺测或异常，或产物库不可用。')
    }
    const variablesChecked = report?.result?.variables ?? HYDROLOGIC_AUDIT_VARIABLES
    const confirmed = adjust ? collectConfirmed(await readAudit(key, recheckKind) ?? {}) : []
    const windows = adjust ? reportRows.filter(row => adjustable(row) &&
      (input.timeUnit === undefined || row.unit === input.timeUnit) &&
      !confirmed.some(item => item.id === row.id && item.unit === row.unit &&
        variablesChecked.every(name => item.variables.includes(name)) &&
        item.window[0] <= row.continuousUsableRange[0] && item.window[1] >= row.continuousUsableRange[1]))
      .map(row => [row.id, row.unit, row.continuousUsableRange]) : null
    if (adjust && !windows.length) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '没有待调整首尾时段的流域。')
    if (active.has(key)) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '该数据集已有核查在进行。')
    if (active.size >= 2) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '已有两个数据集在核查，请稍后再启动。')
    const unlock = lockDataset(config, dataset)
    const controller = new AbortController()
    const job = { kind, controller, selection, selectionKey,
      state: { ...selection, status: 'running', done: 0,
        total: recheck ? 1 : repair || adjust ? new Set((targets ?? windows).map(item => item[0])).size : null } }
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
        const python = { signal: controller.signal, onStderr, timeoutMs }
        let result
        if (repair) result = await repairAudit(record, report.result, targets, python)
        else if (adjust) {
          const checked = await runDatasetSurvey('check_usability', {
            dataset, timeRange: report.result.timeRange, variables: variablesChecked,
          }, deps, { record, auditWindows: windows, python })
          if (job.state.status === 'running') {
            const passed = checked.results.filter(complete)
            const previous = await readAudit(key, recheckKind) ?? {}
            if (job.state.status === 'running') {
              const output = { ...previous, _confirmed: collectConfirmed(previous) }
              const at = new Date(io.now()).toISOString()
              for (const row of passed) {
                output[recheckKey(row.id, row.unit)] = { status: 'done', basinId: row.id, timeUnit: row.unit,
                  timeRange: row.window, at, result: { results: [row], variables: variablesChecked } }
              }
              output._confirmed = collectConfirmed(output)
              await saveAudit(key, recheckKind, output)
              result = { total: checked.total, confirmed: new Set(passed.map(row => row.id)).size }
            }
          }
        } else result = await runDatasetSurvey(recheck ? 'check_usability' : kind, { dataset, timeRange, ...selection, variables }, deps, { record, python })
        if (job.state.status === 'running') job.state = { ...selection, status: 'done', at: new Date(io.now()).toISOString(), result }
      } catch (error) {
        if (job.state.status === 'running') {
          job.state = { ...selection, status: 'failed', at: new Date(io.now()).toISOString(), message: error.message ?? String(error) }
        }
      } finally {
        if (preparation) clearTimeout(preparation)
        clearTimeout(deadline)
      }
      // 单流域报告单独保存，按流域和步长保留最近一次复查。
      let output = job.state
      if (selectionKey) {
        const previous = await readAudit(key, kind) ?? {}
        output = { ...previous, [selectionKey]: job.state, _confirmed: collectConfirmed(previous) }
        output._confirmed = collectConfirmed(output)
      }
      try {
        await saveAudit(key, kind, output)
      } finally {
        active.delete(key)
        unlock()
      }
    })()
    return job.state
  }

  async function saveAudit(key, kind, output) {
    const file = fileOf(key, kind)
    const cacheKey = key + kind
    const temporary = file ? file + '.' + randomUUID() + '.tmp' : null
    try {
      if (!temporary) throw new Error('没有核查结果目录')
      await io.fs.mkdir(storage)
      await io.fs.writeFile(temporary, JSON.stringify(output), 'utf8')
      await io.fs.rename(temporary, file)
      unsaved.delete(cacheKey)
    } catch (error) {
      io.logger?.warn?.(`hydrosystem: 未能保存数据集核查结果：${error}`)
      if (unsaved.size >= 8) unsaved.delete(unsaved.keys().next().value)
      unsaved.set(cacheKey, output)
      if (temporary) await io.fs.rm(temporary).catch(() => {})
    }
  }

  function readCatalog(record, groups) {
    return readAudit(keyFor(record), groups ? 'basin_catalog_groups' : 'basin_catalog')
  }

  function saveCatalog(record, groups, catalog) {
    return saveAudit(keyFor(record), groups ? 'basin_catalog_groups' : 'basin_catalog', catalog)
  }

  async function readCalibrationChecks(record, scope) {
    const saved = await readAudit(keyFor(record), 'calibration_preflight')
    const rows = new Map()
    for (const entry of Array.isArray(saved) ? saved : []) {
      if (!Array.isArray(entry?.rows) || entry.scope !== scope) continue
      for (const row of entry.rows) {
        if (row?.id && !rows.has(row.id)) rows.set(row.id, row)
      }
    }
    return [...rows.values()]
  }

  // 同一数据集可能同时有两个预检请求各自保存结果（比如调整日期后再核查）；
  // 按数据集串行化「读—改—写」，避免后写覆盖先写丢掉刚保存的批次。
  const calibrationWrites = new Map()

  async function saveCalibrationChecks(record, scope, rows) {
    const key = keyFor(record)
    const run = async () => {
      const saved = await readAudit(key, 'calibration_preflight')
      const previous = Array.isArray(saved) ? saved.filter(entry => entry.scope !== scope) : []
      await saveAudit(key, 'calibration_preflight', [{ scope, rows }, ...previous].slice(0, 8))
    }
    const queued = (calibrationWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(run)
    calibrationWrites.set(key, queued)
    try {
      await queued
    } finally {
      if (calibrationWrites.get(key) === queued) calibrationWrites.delete(key)
    }
  }

  async function coverage(dataset, basinId, timeUnit) {
    const record = await surveyRecord(dataset, deps)
    const saved = await readAudit(keyFor(record), 'check_usability', true)
    const result = saved?.status === 'done' ? saved.result : null
    const row = result?.results?.find(item => item.id === basinId && item.unit === timeUnit)
    if (!row?.window || timeUnit !== '1D') {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '当前报告没有可绘制的日尺度核查时段。')
    }
    if (row.coverageRuns) return row
    const fresh = await runDatasetSurvey('check_usability', {
      dataset, basinId, timeUnit, timeRange: row.window, variables: result.variables,
    }, deps, { record, python: { timeoutMs: 30_000 } })
    return fresh.results?.[0] ?? null
  }

  async function repairAudit(record, report, targets, python) {
    const staging = await deps.artifacts.newStaging()
    try {
      const result = await runDatasetSurvey('check_usability', {
        dataset: record.id, timeRange: report.timeRange, variables: report.variables,
      }, deps, { record, repair: targets, python: { ...python, artifactDir: staging.dir } })
      const changed = result.results.filter(row => row.filledValues)
      const summary = { total: result.total, repaired: new Set(changed.map(row => row.id)).size,
        filled: changed.reduce((sum, row) => sum + row.filledValues, 0), artifact: null,
        ...describeRepair(result.results) }
      if (!changed.length || python.signal.aborted) return summary
      const manifest = { dataset: record.id, timeRange: result.timeRange, variables: result.variables,
        units: { ...record.variables, ...(record.reader === 'camels_us' ? { streamflow: 'ft3/s' } : {}),
          ...(record.reader === 'camels_ch' ? { streamflow: 'm3/s', precipitation: 'mm/d', potential_evapotranspiration: 'mm/d' } : {}) },
        method: 'linear-interpolation', maxGapSteps: 3, results: result.results }
      const body = JSON.stringify(manifest)
      await io.fs.writeFile(join(staging.dir, 'report.json'), body, 'utf8')
      const meta = await deps.artifacts.commit({
        stagingDir: staging.dir, class: 'qc', kind: 'basin-gap-repair', dataset: record.id,
        params: { reportHash: createHash('sha256').update(body).digest('hex') },
        payloads: ['report.json', 'repaired-series.zip'],
      })
      return { ...summary, artifact: meta.artifactId }
    } finally {
      await io.fs.rm(staging.dir).catch(error => io.logger?.warn?.('hydrosystem: 修复产物暂存清理失败：' + error))
    }
  }

  return {
    sizeFor, status, statusForRecord, continuousPeriods, start, cancel, coverage, readCatalog, saveCatalog,
    readCalibrationChecks, saveCalibrationChecks,
    map: (dataset) => runDatasetSurvey('basin_map', { dataset }, deps),
    dispose: () => { for (const job of active.values()) stop(job, 'cancelled', '插件已关闭，核查已停止。') },
  }
}
