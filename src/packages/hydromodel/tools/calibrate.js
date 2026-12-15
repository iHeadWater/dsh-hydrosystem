// @ts-check
/**
 * tools/calibrate.js — `hydro_calibrate` 的注册层（specs/15 §2.2）。
 *
 * 兼容原有同步调用，Host 接线后也可提交、查询和取消后台率定。
 *
 * @module dsh-hydrosystem/packages/hydromodel/tools/calibrate
 */
import { ERROR_CODES, HydroToolError } from '../../../bridge/errors.js'
import { CALIBRATE_DESCRIPTION, handleCalibrate } from './run.logic.js'
import { calibrateAnyOutputSchema, calibrateParameters } from './run-schemas.js'
import { buildRunTool, registerRunTool } from './run-tool.js'

/**
 * @param {import('./run.logic.js').RunDeps} deps
 * @param {Pick<ReturnType<typeof import('../../../panel/service.js').createPanelService>, 'startCalibration'|'calibrationJob'|'cancelCalibration'>} [jobs]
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
      action: { type: 'string', enum: ['run', 'submit', 'status', 'cancel'], description: '缺省 run 沿用同步率定。大批量用 submit，查询用 status，取消用 cancel。' },
      allBasins: { type: 'boolean', description: '仅 submit 使用。true 选择已登记数据集的全部流域。' },
      basinFilter: { type: 'string', description: '仅 submit 使用。选择编号包含这个关键词的全部流域。与 allBasins、basins 和 basinId 四选一。' },
      jobId: { type: 'string', description: 'status 和 cancel 使用 submit 返回的 job.id。' },
      offset: { type: 'integer', description: 'status 的逐流域结果偏移量，从 0 开始。' },
      limit: { type: 'integer', description: 'status 每页流域数，默认 20，最多 100。' },
    })
    parameters.basins.description = '流域编号数组。run 同步执行最多 32 个，submit 提交后台自动分批。'
    outputSchema.oneOf.push({ type: 'object', additionalProperties: false, properties: {
      job: { type: 'object', additionalProperties: true, required: true },
    } })
  }
  return buildRunTool({
    name: 'hydro_calibrate',
    description: jobs ? CALIBRATE_DESCRIPTION + '\n- 大批量用 action:"submit"。给相同的率定设置，再传 basins、allBasins:true 或 basinFilter。提交后即返回任务号，自动排队、分批运行，逐流域入库。\n- 用 action:"status" 加 jobId 看总体进度及分页结果。用 action:"cancel" 加 jobId 停止剩余率定。任务同时会出现在工作台产物页。' : CALIBRATE_DESCRIPTION,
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
        return handleCalibrate(args, deps)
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
