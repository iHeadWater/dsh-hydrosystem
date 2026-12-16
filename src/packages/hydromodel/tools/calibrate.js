// @ts-check
/**
 * tools/calibrate.js — `hydro_calibrate` 的注册层（specs/15 §2.2）。
 *
 * 兼容原有同步调用，Host 接线后也可提交、查询和取消后台率定。
 *
 * @module dsh-hydrosystem/packages/hydromodel/tools/calibrate
 */
import { ERROR_CODES, HydroToolError } from '../../../bridge/errors.js'
import { CALIBRATE_DESCRIPTION, handleCalibrate, MAX_BATCH_BASINS } from './run.logic.js'
import { calibrateAnyOutputSchema, calibrateParameters } from './run-schemas.js'
import { buildRunTool, registerRunTool } from './run-tool.js'

/**
 * @param {import('./run.logic.js').RunDeps} deps
 * @param {Pick<ReturnType<typeof import('../../../panel/service.js').createPanelService>, 'startCalibration'|'calibrationJob'|'cancelCalibration'> & Partial<Pick<ReturnType<typeof import('../../../panel/service.js').createPanelService>, 'calibrationPreflight'>>} [jobs]
 * @returns {any}
 */
export function createCalibrateToolDefinition(deps, jobs) {
  const parameters = calibrateParameters()
  /** @type {{oneOf: Array<Record<string, any>>}} */
  const outputSchema = calibrateAnyOutputSchema()
  if (jobs) {
    // 提交和同步运行需要数据集与时间窗，按任务号查状态、取消时只需要 jobId。
    for (const key of ['dataset', 'trainPeriod', 'testPeriod']) delete parameters[key].required
    Object.assign(parameters, {
      action: { type: 'string', enum: ['run', 'check', 'submit', 'status', 'cancel'], description: '缺省 run 同步率定。check 核查所选流域的时段覆盖。大批量用 submit，查询用 status，取消用 cancel。' },
      allBasins: { type: 'boolean', description: 'check 或 submit 使用。true 选择已登记数据集的全部流域。' },
      basinFilter: { type: 'string', description: 'check 或 submit 使用。选择编号包含这个关键词的全部流域。与 allBasins、basins 和 basinId 四选一。' },
      excludeIneligible: { type: 'boolean', description: 'run 或 submit 使用。设为 true 时，从本次任务中排除核查不通过的流域；剩余流域仍用同一组日期。' },
      refresh: { type: 'boolean', description: '仅 check 使用。设为 true 时重新读取所选流域的时序。默认优先使用已有核查结果。' },
      suggestSubset: { type: 'boolean', description: '仅 check 使用。比较当前日期和从已有覆盖记录推导的日期，返回实际复核后保留流域最多的日期建议及移除名单。' },
      jobId: { type: 'string', description: 'status 和 cancel 使用 submit 返回的 job.id。' },
      offset: { type: 'integer', description: 'check 或 status 的逐流域结果偏移量，从 0 开始。' },
      limit: { type: 'integer', description: 'check 或 status 每页流域数，默认 20，最多 100。' },
    })
    parameters.basins.description = '流域编号数组。run 同步执行最多 32 个，submit 提交后台自动分批。'
    outputSchema.oneOf.push({ type: 'object', additionalProperties: false, properties: {
      job: { type: 'object', additionalProperties: true, required: true },
    } })
    outputSchema.oneOf.push({ type: 'object', additionalProperties: false, properties: {
      preflight: { type: 'object', additionalProperties: true, required: true },
    } })
  }
  return buildRunTool({
    name: 'hydro_calibrate',
    description: jobs ? CALIBRATE_DESCRIPTION + '\n- 批量可先用 action:"check" 核查所选流域。训练期和验证期都省略时按数据集覆盖给默认日期。check 返回逐流域原因，失败流域优先显示。periodSuggestions 是可用于重新核查的候选日期。\n- run 和 submit 都会先核查所选流域：有输入不足的流域时默认拒绝；用户同意先排除它们时传 excludeIneligible:true，剩余流域仍用同一组日期。\n- 大批量用 action:"submit"，传 basins、allBasins:true 或 basinFilter。提交后返回后台任务号。\n- 用 action:"status" 加 jobId 看总体进度及分页结果。用 action:"cancel" 加 jobId 停止剩余率定。任务同时会出现在工作台产物页。' : CALIBRATE_DESCRIPTION,
    parameters,
    outputSchema,
    // agent 级并发默认关闭（DSH 会串行执行，最安全）；只有显式 allowConcurrentCalls:true 才放行。
    concurrency: (args) => (args?.action === undefined || args.action === 'run') && args?.allowConcurrentCalls === true,
    async handler(args) {
      const action = args?.action ?? 'run'
      if (action === 'run') {
        if (args?.allBasins === true || args?.basinFilter !== undefined) {
          throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '选择全部流域或筛选结果时请用 action:"submit"。')
        }
        if (jobs?.calibrationPreflight) {
          const check = await jobs.calibrationPreflight(args, MAX_BATCH_BASINS)
          if (check.excluded.length && (args?.excludeIneligible !== true || !check.eligible.length)) {
            throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${check.excluded.length} 个流域无法覆盖或读取本次率定输入。`,
              { details: { excluded: check.excluded.slice(0, 20), hint: '用 action:"check" 查看原因；或传 excludeIneligible:true，只率定输入齐全的流域。' } })
          }
          const { timeUnit, warmupLength, trainPeriod, testPeriod } = check
          const basins = check.excluded.length ? check.eligible : args?.basins
          return handleCalibrate({ ...args, ...(Array.isArray(basins) ? { basins } : {}), timeUnit, warmupLength, trainPeriod, testPeriod }, deps)
        }
        return handleCalibrate(args, deps)
      }
      if (jobs?.calibrationPreflight && action === 'check') {
        const { rows, excluded, eligible, dateSuggestion, ...periods } = await jobs.calibrationPreflight(args)
        const offset = Number.isSafeInteger(args.offset) ? Math.max(0, args.offset) : 0
        const limit = Number.isSafeInteger(args.limit) ? Math.min(100, Math.max(1, args.limit)) : 20
        const ordered = [...excluded, ...rows.filter(row => row.status !== 'blocked')]
        const suggestion = dateSuggestion ? { trainPeriod: dateSuggestion.trainPeriod, testPeriod: dateSuggestion.testPeriod,
          retained: dateSuggestion.eligible.length, removeBasins: dateSuggestion.excluded.map(row => row.id) } : null
        return { preflight: { ...periods, ...(args.suggestSubset ? { dateSuggestion: suggestion } : {}),
          total: rows.length, excluded: excluded.length, eligible: eligible.length,
          offset, nextOffset: offset + limit < rows.length ? offset + limit : null, basins: ordered.slice(offset, offset + limit) } }
      }
      if (jobs && action === 'submit') return { job: jobStatus(await jobs.startCalibration(args)) }
      if (jobs && (action === 'status' || action === 'cancel')) {
        const job = await jobs.calibrationJob(args.jobId)
        if (action === 'status') return { job: jobStatus(job, args) }
        await jobs.cancelCalibration(job.id)
        return { job: { ...jobStatus(await jobs.calibrationJob(job.id)), cancelRequested: true } }
      }
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `无法执行率定操作 ${String(action)}。`)
    },
  })
}

function jobStatus(job, page) {
  const rows = job.progress ?? []
  const counts = { waiting: 0, running: 0, saved: 0, failed: 0, cancelled: 0, interrupted: 0 }
  for (const row of rows) counts[Object.hasOwn(counts, row.phase) ? row.phase : 'running'] += 1
  const status = {
    id: job.id, status: job.status, dataset: job.dataset, model: job.model, preset: job.preset,
    modelRef: job.modelRef, submittedAt: job.submittedAt ?? job.startedAt, endedAt: job.endedAt,
    settings: job.settings, error: job.error, note: job.note, requested: job.basins.length,
    finished: counts.saved + counts.failed + counts.cancelled + counts.interrupted,
    elapsedSeconds: job.elapsedSeconds, ...counts,
  }
  if (!page) return status
  const offset = Number.isSafeInteger(page.offset) ? Math.max(0, page.offset) : 0
  const limit = Number.isSafeInteger(page.limit) ? Math.min(100, Math.max(1, page.limit)) : 20
  const result = job.result
  const items = Array.isArray(result?.items) ? result.items : result && job.basins.length === 1 ? [{ ...result, basinId: job.basins[0] }] : []
  const byId = new Map(items.map((item) => [item.basinId, item]))
  return {
    ...status, offset, nextOffset: offset + limit < rows.length ? offset + limit : null,
    basins: rows.slice(offset, offset + limit).map((row) => {
      const item = byId.get(row.basinId)
      return item ? { ...row, metrics: item.metrics, bestParams: item.bestParams, artifactId: item.artifactId, error: item.error } : row
    }),
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./run.logic.js').RunDeps} deps
 * @param {Parameters<typeof createCalibrateToolDefinition>[1]} [jobs]
 * @returns {() => void}
 */
export function registerCalibrateTool(ctx, deps, jobs) {
  return registerRunTool(ctx, createCalibrateToolDefinition(deps, jobs))
}
