// @ts-check
/**
 * data/coverage.js — 数据集的**逐流域时间覆盖**与**可读变量**推导（specs/11 R27）。
 *
 * 核心原则（用户 m22607 定稿）：
 *   1. 时间覆盖是**逐流域**的，从最好可用来源推导，**永不写死**任何年代。
 *   2. 来源优先级：**官方逐流域 metadata > 实际文件扫描**。这是一张声明表
 *      （像 layouts.js / readers.js），核心只有一套引擎，不是 `if reader === 'camels_us'`。
 *   3. **全量扫，不抽样**；坏流域（日期解析不了 / 值全缺）→ 该流域 coverage=null + 告警，
 *      **不进包络**，一个坏文件不带歪整体。
 *   4. 登记表存两样：`timeRange` = 包络 [min start, max end]（仅展示）；
 *      `basinCoverage` = 每流域自己的 {start,end,source,usableYears?}（率定用）。
 *   5. 数据侧只展示真实数据情况，**不因缺 PET 判定「不能率定」**。
 *
 * 注入 I/O（`io.fs.*`），可在零依赖单测里用内存假 io 跑完。
 *
 * @module dsh-hydrosystem/data/coverage
 */

import { join } from 'node:path'
import { CAMELS_CH_LAYOUT, suffixesFor } from './layouts.js'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * 单个流域的覆盖段。`null` 表示「无可用观测期」（官方标 NaN / 文件全缺测 / 读不出来）。
 * @typedef {{start: string, end: string, source: 'official'|'scan', usableYears?: number}|null} BasinSpan
 */

/**
 * 覆盖来源描述符。每个 reader 声明「从哪里、用什么方式」拿逐流域时段。
 * `kind:'official'` 读官方属性表；`kind:'scan'` 全量扫时序文件。
 * @type {Readonly<Record<string, {kind: 'official'|'scan', timeUnits: string[]}>>}
 */
const COVERAGE_SOURCES = Object.freeze({
  camels_ch: Object.freeze({ kind: 'official', timeUnits: ['1D'] }),
  camels_us: Object.freeze({ kind: 'scan', timeUnits: ['1D'] }),
})

/**
 * CAMELS-US 上游 reader 声明的可读变量（来自 hydrodataset/camels_us.py 的列名与单位）。
 * 这是「上游能读什么」的结构性事实，不是编造的时间范围。
 * @type {Readonly<Record<string, string>>}
 */
const US_VARIABLES = Object.freeze({
  streamflow: 'mm/d',
  precipitation: 'mm/d',
  solar_radiation: 'W/m2',
  snow_water_equivalent: 'mm',
  temperature_max: 'degC',
  temperature_min: 'degC',
  vapor_pressure: 'Pa',
  day_length: 's',
  potential_evapotranspiration: 'mm/d',
  evapotranspiration: 'mm/d',
})

/**
 * 把 `YYYY-MM-DD` 是否合法日期判一下（只查形状，调用方已用 DATE_RE 过滤）。
 * @param {unknown} value
 * @returns {string|null}
 */
function asDate(value) {
  const text = String(value ?? '').trim()
  return DATE_RE.test(text) ? text : null
}

/**
 * 读文本，读不出来返回 null（不抛）。
 * @param {any} io
 * @param {string} path
 * @returns {Promise<string|null>}
 */
async function readText(io, path) {
  try {
    return await io.fs.readFile(path, 'utf8')
  } catch {
    return null
  }
}

/**
 * CAMELS-CH 官方逐流域时段：`static_attributes/CAMELS_CH_hydrology_attributes_obs.csv`
 * 的 sign_start_date / sign_end_date / sign_number_of_years（水文年 10-01~09-30）。
 * 首行是 `#` 注释要跳过。sign=NaN/0 年 → 该流域无可用观测期（coverage=null）。
 * @param {any} io
 * @param {string} path 数据集根（uri）
 * @returns {Promise<{basinCoverage: Record<string, BasinSpan>, hints: string[]}>}
 */
async function officialCamelsCh(io, path) {
  const base = join(path, ...CAMELS_CH_LAYOUT)
  const file = join(base, 'static_attributes', 'CAMELS_CH_hydrology_attributes_obs.csv')
  const text = await readText(io, file)
  /** @type {Record<string, BasinSpan>} */
  const basinCoverage = {}
  /** @type {string[]} */
  const hints = []
  if (text === null) {
    hints.push('读不到 CAMELS-CH 官方水文属性表，逐流域时段未知。')
    return { basinCoverage, hints }
  }
  const lines = String(text).split(/\r?\n/).filter((line) => line.trim() !== '' && !line.startsWith('#'))
  const header = (lines[0] ?? '').split(',').map((cell) => cell.trim())
  const idCol = header.indexOf('gauge_id')
  const startCol = header.indexOf('sign_start_date')
  const endCol = header.indexOf('sign_end_date')
  const yearsCol = header.indexOf('sign_number_of_years')
  if (idCol < 0 || startCol < 0 || endCol < 0) {
    hints.push('CAMELS-CH 官方属性表缺少 gauge_id/sign_start_date/sign_end_date 列，逐流域时段未知。')
    return { basinCoverage, hints }
  }
  let unusable = 0
  for (const line of lines.slice(1)) {
    const cells = line.split(',')
    const id = (cells[idCol] ?? '').trim()
    if (!/^\d+$/.test(id)) continue
    const start = asDate(cells[startCol])
    const end = asDate(cells[endCol])
    const years = yearsCol >= 0 ? Number.parseFloat(cells[yearsCol] ?? '') : NaN
    if (start !== null && end !== null && start <= end && Number.isFinite(years) && years > 0) {
      basinCoverage[id] = { start, end, source: 'official', usableYears: years }
    } else {
      basinCoverage[id] = null
      unusable += 1
    }
  }
  if (unusable > 0) {
    hints.push(`CAMELS-CH 有 ${unusable} 个流域官方标注「无完整可用观测年」（sign=NaN），已排除出时间包络。`)
  }
  return { basinCoverage, hints }
}

/**
 * 全量扫 CAMELS-US 的 usgs_streamflow：空格分列 `gage YYYY MM DD value QC`。
 * 缺测 = value<=-990（即 -999）或 QC=='M'。取每个文件的**首末有效日**。
 * @param {any} io
 * @param {string} path 数据集根（uri）
 * @returns {Promise<{basinCoverage: Record<string, BasinSpan>, hints: string[]}>}
 */
async function scanCamelsUs(io, path) {
  // 复用 layouts.js 的发行布局后缀（单一事实来源，避免两处各写一份漂移）。
  const suffix = suffixesFor('camels_us')[0] ?? ['CAMELS_US', 'basin_timeseries_v1p2_metForcing_obsFlow',
    'basin_dataset_public_v1p2', 'usgs_streamflow']
  const root = join(path, ...suffix)
  /** @type {Record<string, BasinSpan>} */
  const basinCoverage = {}
  /** @type {string[]} */
  const hints = []
  /** @type {string[]} */
  let hucs = []
  try {
    hucs = (await io.fs.readdir(root)).sort()
  } catch {
    hints.push('读不到 CAMELS-US 的 usgs_streamflow 目录，逐流域时段未知。')
    return { basinCoverage, hints }
  }
  let unusable = 0
  for (const huc of hucs) {
    if (huc.startsWith('.')) continue
    const dir = join(root, huc)
    /** @type {string[]} */
    let files = []
    try {
      files = (await io.fs.readdir(dir)).filter((name) => name.endsWith('_streamflow_qc.txt')).sort()
    } catch {
      continue
    }
    for (const name of files) {
      const text = await readText(io, join(dir, name))
      if (text === null) { unusable += 1; continue }
      let start = null
      let end = null
      let gage = null
      for (const line of String(text).split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/)
        if (parts.length < 6) continue
        if (gage === null) gage = parts[0]
        const value = Number.parseFloat(parts[4])
        const qc = parts[5]
        if (!Number.isFinite(value) || value <= -990 || qc === 'M') continue
        const date = `${parts[1]}-${parts[2]}-${parts[3]}`
        if (!DATE_RE.test(date)) continue
        if (start === null) start = date
        end = date
      }
      const id = gage ?? name.replace(/_streamflow_qc\.txt$/, '')
      if (start !== null && end !== null) {
        basinCoverage[id] = { start, end, source: 'scan' }
      } else {
        basinCoverage[id] = null
        unusable += 1
      }
    }
  }
  if (unusable > 0) {
    hints.push(`CAMELS-US 有 ${unusable} 个流域没有有效径流记录，已排除出时间包络。`)
  }
  return { basinCoverage, hints }
}

/**
 * 全量扫自制/长序列数据集的 timeseries/<unit>/<basin>.csv：首列必须是 time，
 * 取每个文件首末个可解析日期。
 * @param {any} io
 * @param {string} path
 * @param {string[]} units
 * @returns {Promise<{basinCoverage: Record<string, BasinSpan>, hints: string[]}>}
 */
async function scanCsv(io, path, units) {
  const root = join(path, 'timeseries')
  /** @type {Record<string, BasinSpan>} */
  const basinCoverage = {}
  /** @type {string[]} */
  const hints = []
  /** @type {string[]} */
  let resolved = units
  if (resolved.length === 0) {
    try {
      resolved = (await io.fs.readdir(root)).filter((name) => !name.endsWith('_units_info.json')).sort()
    } catch {
      return { basinCoverage, hints }
    }
  }
  let unusable = 0
  for (const unit of resolved) {
    const dir = join(root, unit)
    /** @type {string[]} */
    let files = []
    try {
      files = (await io.fs.readdir(dir)).filter((name) => name.toLowerCase().endsWith('.csv')).sort()
    } catch {
      continue
    }
    for (const name of files) {
      const text = await readText(io, join(dir, name))
      if (text === null) { unusable += 1; continue }
      const lines = String(text).split(/\r?\n/).filter((line) => line.trim() !== '')
      const basinId = name.slice(0, -4)
      if (lines.length < 2) { basinCoverage[basinId] = null; unusable += 1; continue }
      let start = null
      let end = null
      for (const line of lines.slice(1)) {
        const date = asDate((line.split(',')[0] ?? '').trim())
        if (date === null) continue
        if (start === null) start = date
        end = date
      }
      if (start !== null && end !== null) {
        // 同一流域可能在多个步长里都有：取并集（最早开始、最晚结束）。
        const prev = basinCoverage[basinId]
        if (prev && prev.source === 'scan') {
          basinCoverage[basinId] = {
            start: prev.start < start ? prev.start : start,
            end: prev.end > end ? prev.end : end,
            source: 'scan',
          }
        } else {
          basinCoverage[basinId] = { start, end, source: 'scan' }
        }
      } else {
        basinCoverage[basinId] = null
        unusable += 1
      }
    }
  }
  if (unusable > 0) {
    hints.push(`有 ${unusable} 个流域的时序文件没有可解析日期，已排除出时间包络。`)
  }
  return { basinCoverage, hints }
}

/**
 * 从逐流域覆盖算包络 [min start, max end]；没有任何可用流域时返回 null。
 * @param {Record<string, BasinSpan>} basinCoverage
 * @returns {[string, string]|null}
 */
function envelope(basinCoverage) {
  let start = null
  let end = null
  for (const span of Object.values(basinCoverage)) {
    if (span === null) continue
    if (start === null || span.start < start) start = span.start
    if (end === null || span.end > end) end = span.end
  }
  return start !== null && end !== null ? [start, end] : null
}

/**
 * 推导一份数据集的逐流域时间覆盖 + 包络。
 *
 * @param {any} io
 * @param {{reader: string, path: string, timeUnits?: unknown}} input
 * @returns {Promise<{timeRange: [string, string]|null, basinCoverage: Record<string, BasinSpan>,
 *   source: 'official'|'scan'|null, timeUnits: string[]|null, hints: string[]}>}
 */
export async function deriveCoverage(io, { reader, path, timeUnits }) {
  const descriptor = COVERAGE_SOURCES[reader]
  const units = Array.isArray(timeUnits) ? timeUnits.map(String) : []
  /** @type {Record<string, BasinSpan>} */
  let basinCoverage = {}
  /** @type {string[]} */
  let hints = []
  /** @type {'official'|'scan'|null} */
  let source = null
  if (descriptor?.kind === 'official' && reader === 'camels_ch') {
    const result = await officialCamelsCh(io, path)
    basinCoverage = result.basinCoverage
    hints = result.hints
    source = 'official'
  } else if (reader === 'camels_us') {
    const result = await scanCamelsUs(io, path)
    basinCoverage = result.basinCoverage
    hints = result.hints
    source = 'scan'
  } else {
    const result = await scanCsv(io, path, units)
    basinCoverage = result.basinCoverage
    hints = result.hints
    source = Object.keys(basinCoverage).length > 0 ? 'scan' : null
  }
  const declaredUnits = descriptor?.timeUnits ?? null
  return {
    timeRange: envelope(basinCoverage),
    basinCoverage,
    source,
    timeUnits: units.length > 0 ? units : declaredUnits,
    hints,
  }
}

/**
 * 解析 `name(unit)` 形式的列名 → {name, unit}。无括号时 unit 为空串。
 * @param {string} column
 * @returns {{name: string, unit: string}}
 */
function parseColumn(column) {
  const match = /^(.*?)\((.*)\)$/.exec(column.trim())
  if (match) return { name: match[1].trim(), unit: match[2].trim() }
  return { name: column.trim(), unit: '' }
}

/**
 * 推导一份数据集**实际可读取的变量**（供数据页展示，不判定能否率定）。
 *
 * @param {any} io
 * @param {{reader: string, path: string, timeUnits?: unknown}} input
 * @returns {Promise<Record<string, string>|null>}
 */
export async function deriveVariables(io, { reader, path, timeUnits }) {
  if (reader === 'camels_us') return { ...US_VARIABLES }
  if (reader === 'camels_ch') {
    const base = join(path, ...CAMELS_CH_LAYOUT)
    const dir = join(base, 'timeseries', 'observation_based')
    /** @type {string[]} */
    let files = []
    try {
      files = (await io.fs.readdir(dir)).filter((name) => name.endsWith('.csv')).sort()
    } catch {
      return null
    }
    if (files.length === 0) return null
    const text = await readText(io, join(dir, files[0]))
    if (text === null) return null
    const header = String(text).split(/\r?\n/)[0] ?? ''
    /** @type {Record<string, string>} */
    const variables = {}
    for (const column of header.split(',')) {
      const { name, unit } = parseColumn(column)
      if (name === '' || name.toLowerCase() === 'date') continue
      variables[name] = unit
    }
    return Object.keys(variables).length > 0 ? variables : null
  }
  // 自制/长序列：读 units_info.json
  const root = join(path, 'timeseries')
  const units = Array.isArray(timeUnits) && timeUnits.length > 0
    ? timeUnits.map(String)
    : await (async () => {
      try {
        return (await io.fs.readdir(root)).filter((name) => !name.endsWith('_units_info.json')).sort()
      } catch {
        return []
      }
    })()
  /** @type {Record<string, string>} */
  const variables = {}
  for (const unit of units) {
    const text = await readText(io, join(root, `${unit}_units_info.json`))
    if (text === null) continue
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [name, value] of Object.entries(parsed)) {
          if (typeof value === 'string') variables[name] = value
        }
      }
    } catch {
      // 坏 JSON：变量未知，不编造
    }
  }
  return Object.keys(variables).length > 0 ? variables : null
}