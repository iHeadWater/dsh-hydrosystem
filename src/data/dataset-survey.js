// @ts-check
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { directoryBytes } from './doctor.js'
import { DATASET_ID_PATTERN, readDatasetRecord } from './registry.js'
import { inspectCamelsCh } from './camels-ch.js'
import { TIME_UNITS } from './readers.js'

export const SURVEY_ACTIONS = Object.freeze(['size', 'basin_map', 'check_integrity', 'check_usability'])
export const HYDROLOGIC_AUDIT_VARIABLES = Object.freeze(['precipitation', 'potential_evapotranspiration', 'streamflow'])

export function readAuditVariables(value) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.length || value.length > 128 ||
      value.some(name => typeof name !== 'string' || !name.trim() || name.length > 128 || /[\u0000-\u001f]/.test(name))) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请选择至少一个有效的核查变量。')
  }
  return [...new Set(value)]
}
const PYTHON_OPS = {
  basin_map: 'dataset_basin_map',
  check_integrity: 'dataset_integrity',
  check_usability: 'dataset_usability',
}

export async function surveyRecord(dataset, { config, io }) {
  if (typeof dataset !== 'string' || !DATASET_ID_PATTERN.test(dataset)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请提供有效的数据集 ID。')
  }
  const found = await readDatasetRecord(io, config.registryDir, dataset)
  if (found.ok !== true) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `数据集 ${dataset} 的登记不存在或已损坏。`)
  }
  return found.record
}

function validTimeRange(value) {
  function valid(day) {
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false
    const date = new Date(day + 'T00:00:00Z')
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day
  }
  return Array.isArray(value) && value.length === 2 && value.every(valid) && value[0] <= value[1] &&
    value[0] >= '1678-01-01' && value[1] <= '2261-12-31'
}

function auditTimeRange(value, record) {
  if (value != null) {
    if (validTimeRange(value)) return value
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '日期范围必须由两个有效且按顺序排列的 YYYY-MM-DD 组成。')
  }
  if (validTimeRange(record.timeRange)) return record.timeRange
  const covered = record.lastCheck?.timeRange
  const legacyRange = covered && [covered.start, covered.end]
  return validTimeRange(legacyRange) ? legacyRange : null
}

export function readBasinAuditSelection(input) {
  const { basinId, timeRange, timeUnit } = input ?? {}
  if (typeof basinId !== 'string' || !basinId.trim() || basinId === '.' || basinId === '..' || /[/\\\0]/.test(basinId)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请提供有效的流域编号。')
  }
  if (!validTimeRange(timeRange)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '单流域复查需要有效的起止日期（YYYY-MM-DD）。')
  }
  if (timeUnit !== undefined && !TIME_UNITS.includes(timeUnit)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '单流域复查的时间步长不受支持。')
  }
  return { basinId, timeRange, timeUnit }
}

export async function runDatasetSurvey(action, input, deps, options = {}) {
  const dataset = input.dataset
  const record = options.record ?? await surveyRecord(dataset, deps)
  if (action === 'size') {
    return { bytes: await directoryBytes(deps.io, record.path, 0, true) }
  }
  const selection = action === 'check_usability' && input.basinId !== undefined ? readBasinAuditSelection(input) : null
  const timeRange = action === 'check_usability' ? selection?.timeRange ?? auditTimeRange(input.timeRange, record) : null
  const variables = action === 'check_usability' ? readAuditVariables(input.variables) : undefined
  let camelsCh = null
  if (record.reader === 'camels_ch' && (action === 'check_integrity' || action === 'check_usability')) {
    const scan = await inspectCamelsCh(deps.io, record.path)
    if (action === 'check_integrity') return scan.integrity
    if (!selection && scan.requiredMissing.length) {
      return { status: 'blocked', reason: 'incomplete-release', timeRange, total: 0,
        missing: scan.requiredMissing, missingCount: scan.requiredMissing.length }
    }
    camelsCh = { base: scan.base, ids: scan.ids }
  }
  const op = PYTHON_OPS[action]
  if (!op || typeof deps.invoke !== 'function') {
    throw new HydroToolError(ERROR_CODES.ENV_NOT_READY, '当前 Python 环境无法执行数据集检查。')
  }
  const response = await deps.invoke('./python/dataset_ops.py', {
    op, reader: record.reader, uri: record.path, timeUnits: record.timeUnits, timeRange,
    ...(variables ? { variables } : {}),
    ...(options.repair ? { repairBasins: options.repair } : {}),
    ...(options.auditWindows ? { auditWindows: options.auditWindows } : {}),
    ...(options.calibration ? { calibration: options.calibration } : {}),
    ...(selection ? { basinId: selection.basinId, timeUnit: selection.timeUnit } : {}),
    ...(camelsCh ? { camelsCh } : {}),
  }, { operation: action, ...options.python })
  return response.data
}

function mapGeoJson(features) {
  return {
    type: 'FeatureCollection',
    features: features.map(({ id, name, area, point, polygons }) => {
      const geometry = polygons?.length
        ? { type: polygons.length === 1 ? 'Polygon' : 'MultiPolygon',
            coordinates: polygons.length === 1 ? polygons[0] : polygons }
        : { type: 'Point', coordinates: point }
      return { type: 'Feature', id, properties: { basin_id: id, name, area_km2: area }, geometry }
    }),
  }
}

export async function datasetSurveyTool(action, input, deps) {
  const dataset = input.dataset ?? input.id
  const result = await runDatasetSurvey(action, { ...input, dataset }, deps)
  const { features, results, missing, ...summary } = result
  if (features) {
    summary.status = features.length ? 'available' : 'unavailable'
    summary.total = features.length
    summary.boundaries = features.filter((row) => row.polygons?.length).length
    summary.points = summary.total - summary.boundaries
  }
  if (missing) summary.examples = missing.slice(0, 15)
  if (results) summary.examples = result.basinId ? results : results.filter((row) => row.status !== 'ready').slice(0, 10)
  const output = { action, dataset, result: summary, artifact: null }
  if ((!features?.length && !results?.length && !missing?.length) || !deps.artifacts) return output
  const name = features ? 'basins.geojson' : 'report.json'
  const body = JSON.stringify(features ? mapGeoJson(features) : result)
  const { dir } = await deps.artifacts.newStaging()
  try {
    await deps.io.fs.writeFile(join(dir, name), body, 'utf8')
    const meta = await deps.artifacts.commit({
      stagingDir: dir, class: features ? 'plot' : 'qc', kind: action.replaceAll('_', '-'), dataset,
      params: { reportHash: createHash('sha256').update(body).digest('hex') }, payloads: [name],
    })
    output.artifact = { id: meta.artifactId, path: join(meta.dir, name) }
    return output
  } finally {
    await deps.io.fs.rm(dir).catch((error) => deps.io.logger?.warn?.('hydrosystem: 清理数据核查暂存目录失败：' + error))
  }
}
