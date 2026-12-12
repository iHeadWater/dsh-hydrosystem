// @ts-check
import { join } from 'node:path'
import { CAMELS_CH_LAYOUT } from './layouts.js'

const expected = 331
const glacier = 'static_attributes/CAMELS_CH_glacier_attributes.csv'
const attributes = [
  'climate_attributes_obs', 'geology_attributes', 'glacier_attributes',
  'humaninfluence_attributes', 'hydrogeology_attributes', 'hydrology_attributes_obs',
  'landcover_attributes', 'soil_attributes', 'topographic_attributes',
].map((name) => 'static_attributes/CAMELS_CH_' + name + '.csv')
const boundaries = ['shp', 'shx', 'dbf', 'prj'].map((ext) => 'catchment_delineations/CAMELS_CH_catchments.' + ext)
const seriesDir = 'timeseries/observation_based'

async function isDataFile(io, path) {
  try {
    const info = await io.fs.stat(path)
    return info?.isFile === true && info.size > 0
  } catch {
    return false
  }
}

/**
 * 一份观测 CSV 的日期跨度（首行与末行的 date 列）。
 * CAMELS-CH 的 CSV 第一行是表头，日期列固定叫 date。
 * @param {any} io
 * @param {string} path
 * @returns {Promise<{start: string, end: string}|null>}
 */
async function seriesSpan(io, path) {
  let text
  try {
    text = await io.fs.readFile(path, 'utf8')
  } catch {
    return null
  }
  let start = null
  let end = null
  for (const line of String(text).split(/\r?\n/)) {
    if (line === '') continue
    const date = line.slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
    if (start === null) start = date
    end = date
  }
  return start === null || end === null ? null : { start, end }
}

/**
 * CAMELS-CH 的时间覆盖：抽样读若干流域的观测 CSV，取它们的**交集**。
 * 不同流域起止可能不同，交集才是"整份数据都能覆盖"的窗口；各流域的差异另外报出来，
 * 不做隐藏。返回 null 表示一份都读不到（调用方当作未知处理，不要编一个范围）。
 * @param {any} io
 * @param {string} base
 * @param {string[]} ids
 * @param {{samples?: number}} [options]
 * @returns {Promise<{timeRange: [string, string], sampled: number, uniform: boolean,
 *   starts: {id: string, start: string}[], ends: {id: string, end: string}[]}|null>}
 */
export async function camelsChTimeRange(io, base, ids, options = {}) {
  const list = (Array.isArray(ids) ? ids : []).map(String).filter((id) => /^\d+$/.test(id))
  if (list.length === 0) return null
  const wanted = Math.max(1, Math.min(Number(options.samples) || 7, list.length))
  const step = Math.max(1, Math.floor(list.length / wanted))
  /** @type {string[]} */
  const picks = []
  for (let index = 0; index < list.length && picks.length < wanted; index += step) picks.push(list[index])
  /** @type {{id: string, start: string, end: string}[]} */
  const spans = []
  for (const id of picks) {
    const span = await seriesSpan(io, join(base, seriesDir, 'CAMELS_CH_obs_based_' + id + '.csv'))
    if (span) spans.push({ id, ...span })
  }
  if (spans.length === 0) return null
  let start = spans[0].start
  let end = spans[0].end
  for (const span of spans) {
    if (span.start > start) start = span.start
    if (span.end < end) end = span.end
  }
  const uniform = spans.every((span) => span.start === spans[0].start && span.end === spans[0].end)
  return {
    timeRange: [start, end],
    sampled: spans.length,
    uniform,
    starts: spans.map((span) => ({ id: span.id, start: span.start })),
    ends: spans.map((span) => ({ id: span.id, end: span.end })),
  }
}

/** Check the extracted CAMELS-CH observation release without constructing an upstream reader. */
export async function inspectCamelsCh(io, uri) {
  const base = join(uri, ...CAMELS_CH_LAYOUT)
  const files = await Promise.all(attributes.map((path) => isDataFile(io, join(base, path))))
  const requiredMissing = attributes.filter((_, index) => !files[index])
  let ids = []
  if (files[attributes.indexOf(glacier)]) {
    try {
      const lines = (await io.fs.readFile(join(base, glacier), 'utf8')).split(/\r?\n/).filter((line) => line.trim() && !line.startsWith('#'))
      if (lines[0]?.replace(/^\uFEFF/, '').split(',')[0] === 'gauge_id') {
        ids = [...new Set(lines.slice(1).map((line) => line.split(',')[0].trim()).filter((id) => /^\d+$/.test(id)))].sort()
      }
    } catch {
      // The release inventory below records an unreadable or empty gauge list.
    }
    if (ids.length !== expected) requiredMissing.push(`${glacier} · 流域清单 ${ids.length}/${expected}`)
  }
  if (!ids.length) requiredMissing.push(seriesDir + '/')
  const paths = ids.map((id) => `${seriesDir}/CAMELS_CH_obs_based_${id}.csv`)
  const series = await Promise.all(paths.map((path) => isDataFile(io, join(base, path))))
  requiredMissing.push(...paths.filter((_, index) => !series[index]))
  const shapes = await Promise.all(boundaries.map((path) => isDataFile(io, join(base, path))))
  const missing = [...requiredMissing, ...boundaries.filter((_, index) => !shapes[index])]
    .map((path) => CAMELS_CH_LAYOUT.join('/') + '/' + path)
  return {
    base, ids, requiredMissing: missing.slice(0, requiredMissing.length),
    integrity: {
      status: missing.length ? 'incomplete' : 'complete',
      scope: 'camels-ch-observations', expected, present: series.filter(Boolean).length,
      missing, missingCount: missing.length,
    },
  }
}
