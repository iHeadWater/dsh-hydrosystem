// @ts-check
/**
 * data/registry.js — 数据集登记表的读写（specs/11 §2.4）。
 *
 * **位置：`<registryDir>/datasets/<id>.json`（静态仓库，不随插件卸载消失）。**
 * 为什么不放插件空间：数据本身在静态仓库会保留，但「这个目录是我的数据集、用哪个
 * reader、时间步长是什么」是**用户意图**，无法从目录名推回来（specs/10 §1.1 的
 * "丢了能否重建"判断标准）。卸载重装后靠 `dataLayer.orphanDirs` 提示重新登记。
 *
 * 本模块只做"读/写单个 JSON + 枚举 + 删"，**不含任何类型推导、不自动登记**。
 * 旧的 `src/datasets/registry.js`（`managed/declared/auto` 三类型 + 自动登记）
 * 已按 specs/11 §2.7 删除——两套注册表比没有功能更有害。
 *
 * 注入 I/O（`io.fs.*`），因此可在零依赖的单测里用内存假 io 跑完。
 *
 * @module dsh-hydrosystem/data/registry
 */

import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { inspectCamelsCh } from './camels-ch.js'
import { downloadability } from './public-sources.js'
import { datasetTimeMetadata } from './layouts.js'

/** 登记表 schema 版本（与 `locations.json` 一样，只在结构不兼容时 +1）。 */
export const REGISTRY_SCHEMA_VERSION = 1

/**
 * 合法数据集 id：小写字母或数字开头，总长 ≤ 64，只允许小写字母、数字、点、下划线、连字符。
 *
 * **不静默规范化**（specs/11 R4）：把 `"My Data!"` 猜成 `"my-data"` 会让两次不同
 * 输入撞成同一个 id，比报错更难排查。
 */
export const DATASET_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/**
 * 登记表目录。
 * @param {string} registryDir
 * @returns {string}
 */
export function datasetsRegistryDir(registryDir) {
  return join(registryDir, 'datasets')
}

/**
 * 单个登记表文件路径。
 * @param {string} registryDir
 * @param {string} id
 * @returns {string}
 */
export function datasetRecordPath(registryDir, id) {
  return join(datasetsRegistryDir(registryDir), `${id}.json`)
}

/**
 * 校验 id 形状；不合法返回原因字符串（调用方转成 INVALID_INPUT）。
 * @param {unknown} id
 * @returns {string|null} 合法 → null
 */
export function invalidDatasetIdReason(id) {
  if (typeof id !== 'string' || id === '') return '数据集 id 不能为空'
  if (!DATASET_ID_PATTERN.test(id)) {
    return '数据集 id 只能用小写字母/数字/点/下划线/连字符，且以字母或数字开头，如 my-basin-set'
  }
  return null
}

/**
 * 数据集来源：`download`（下载进插件数据目录）或 `registered`（登记别处已有目录）。
 *
 * 新登记表直接带 `origin`；更早写下的登记表没有这个字段，此时按路径是否落在
 * `datasetsDir` 内推断——下载的目标永远是 `<datasetsDir>/<id>`，落在别处就是用户
 * 自己登记的外部目录。显式值优先于推断，避免用户移动目录后来源被改写。
 *
 * @param {Record<string, unknown>|null|undefined} record
 * @param {string} datasetsDir
 * @returns {'download'|'registered'}
 */
export function datasetOrigin(record, datasetsDir) {
  if (record?.origin === 'download' || record?.origin === 'registered') return record.origin
  const path = typeof record?.path === 'string' ? record.path : ''
  if (path === '' || typeof datasetsDir !== 'string' || datasetsDir === '') return 'registered'
  const rel = relative(resolve(datasetsDir), resolve(path))
  if (rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return 'download'
  return 'registered'
}

/**
 * 登记表记录的字段白名单（写盘时按此顺序序列化，便于 diff 与人工阅读）。
 * @type {readonly string[]}
 */
export const RECORD_FIELDS = Object.freeze([
  'schemaVersion',
  'id',
  'kind',
  'reader',
  'path',
  // 来源：download＝下载进插件数据目录；registered＝登记别处已有目录（用户自备）。
  'origin',
  'timeUnits',
  'variables',
  'basinCount',
  'timeRange',
  'basinCoverage',
  'license',
  'resolvedFrom',
  'resolvedHow',
  'layoutVerified',
  'preparedAt',
  'createdAt',
  'updatedAt',
  'lastCheck',
])

/**
 * 把任意对象归一成登记表记录（丢弃未知字段、补齐默认值）。
 * @param {Record<string, unknown>} input
 * @returns {Record<string, unknown>}
 */
function normalizeRecord(input) {
  /** @type {Record<string, unknown>} */
  const record = {}
  for (const field of RECORD_FIELDS) {
    if (field in input) record[field] = input[field]
  }
  record.schemaVersion = REGISTRY_SCHEMA_VERSION
  const time = datasetTimeMetadata(record)
  record.timeUnits = time.timeUnits
  record.variables ??= null
  record.basinCount ??= null
  record.timeRange = time.timeRange
  record.basinCoverage ??= null
  record.license ??= null
  record.origin = record.origin === 'download' || record.origin === 'registered' ? record.origin : null
  record.resolvedFrom ??= null
  record.resolvedHow ??= null
  record.layoutVerified ??= null
  record.preparedAt ??= null
  record.lastCheck ??= null
  return record
}

/**
 * 读单个登记表。
 *
 * 三种结果，调用方必须区分：
 * - `{ ok: true, record }`：正常
 * - `{ ok: false, reason: 'missing' }`：没有这份登记（不是错误）
 * - `{ ok: false, reason: 'corrupt', error }`：文件存在但解析不了/结构不对
 *
 * @param {any} io
 * @param {string} registryDir
 * @param {string} id
 * @returns {Promise<{ok: true, record: Record<string, unknown>} | {ok: false, reason: 'missing'} | {ok: false, reason: 'corrupt', error: string}>}
 */
export async function readDatasetRecord(io, registryDir, id) {
  const file = datasetRecordPath(registryDir, id)
  if ((await io.fs.exists(file)) !== true) return { ok: false, reason: 'missing' }
  /** @type {string} */
  let text
  try {
    text = await io.fs.readFile(file, 'utf8')
  } catch (error) {
    return { ok: false, reason: 'corrupt', error: error instanceof Error ? error.message : String(error) }
  }
  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { ok: false, reason: 'corrupt', error: error instanceof Error ? error.message : String(error) }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'corrupt', error: '登记表内容不是对象' }
  }
  const record = /** @type {Record<string, unknown>} */ (parsed)
  if (typeof record.id !== 'string' || record.id !== id) {
    return { ok: false, reason: 'corrupt', error: `登记表里的 id（${String(record.id)}）与文件名不一致` }
  }
  if (record.schemaVersion !== REGISTRY_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: 'corrupt',
      error: `登记表 schemaVersion=${String(record.schemaVersion)}，本版本只支持 ${REGISTRY_SCHEMA_VERSION}`,
    }
  }
  return { ok: true, record: normalizeRecord(record) }
}

/**
 * 原子写单个登记表（先写 `.tmp` 再 rename，避免中断留下半个 JSON）。
 * @param {any} io
 * @param {string} registryDir
 * @param {Record<string, unknown>} record
 * @returns {Promise<string>} 写入的文件路径
 */
export async function writeDatasetRecord(io, registryDir, record) {
  const id = String(record.id ?? '')
  const dir = datasetsRegistryDir(registryDir)
  const file = datasetRecordPath(registryDir, id)
  await io.fs.mkdir(dir)
  const payload = `${JSON.stringify(normalizeRecord(record), null, 2)}\n`
  const tmp = `${file}.tmp`
  await io.fs.writeFile(tmp, payload)
  await io.fs.rename(tmp, file)
  return file
}

/**
 * 删登记表（**不动数据**，specs/11 R5）。
 * @param {any} io
 * @param {string} registryDir
 * @param {string} id
 * @returns {Promise<boolean>} 是否真的删了
 */
export async function removeDatasetRecord(io, registryDir, id) {
  const file = datasetRecordPath(registryDir, id)
  if ((await io.fs.exists(file)) !== true) return false
  await io.fs.rm(file)
  return true
}

/**
 * 枚举全部登记表。
 *
 * 损坏的 JSON **跳过但不隐瞒**：返回 `skippedCorrupt` 与文件名列表，让 agent 能告诉
 * 用户"有个登记表坏了"（旧实现静默漏报，用户会以为数据丢了）。
 *
 * @param {any} io
 * @param {string} registryDir
 * @returns {Promise<{items: Array<Record<string, unknown>>, skippedCorrupt: number, corruptFiles: string[]}>}
 */
export async function listDatasetRecords(io, registryDir) {
  const dir = datasetsRegistryDir(registryDir)
  /** @type {string[]} */
  let names = []
  try {
    if ((await io.fs.exists(dir)) !== true) return { items: [], skippedCorrupt: 0, corruptFiles: [] }
    names = await io.fs.readdir(dir)
  } catch {
    // 目录不可读：当作没有登记（体检层会把 registry 状态报成不可读）
    return { items: [], skippedCorrupt: 0, corruptFiles: [] }
  }

  /** @type {Array<Record<string, unknown>>} */
  const items = []
  /** @type {string[]} */
  const corruptFiles = []
  for (const name of [...names].sort()) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -'.json'.length)
    const result = await readDatasetRecord(io, registryDir, id)
    if (result.ok === true) {
      items.push(result.record)
    } else if (result.reason === 'corrupt') {
      corruptFiles.push(name)
    }
  }
  return { items, skippedCorrupt: corruptFiles.length, corruptFiles }
}

/**
 * 扫描默认数据根的第一层。登记可能指向目录内部，也可能使用不同的 ID。
 * @param {any} io
 * @param {string} datasetsDir
 * @param {Array<Record<string, unknown>>} records
 */
export async function scanManagedDatasetDirs(io, datasetsDir, records) {
  const orphanDirs = []
  const downloadOnlyDirs = []
  // 删除源文件时先把目录挪进 .hydro-removal-* 暂存；若最后一步清理失败，数据会留在那里。
  // 这些是点目录，普通扫描会跳过——单独收上来，让数据页能看见残留并提示用户手动清理。
  const removalResiduals = []
  /** @type {string[]} */
  let names
  try {
    if ((await io.fs.exists(datasetsDir)) !== true) return { orphanDirs, downloadOnlyDirs, removalResiduals }
    names = await io.fs.readdir(datasetsDir)
  } catch {
    return { orphanDirs, downloadOnlyDirs, removalResiduals }
  }
  const registered = new Set()
  for (const { id, path, resolvedFrom } of records) {
    // 兼容缺少路径的旧登记记录。
    if (typeof path !== 'string') registered.add(id)
    for (const location of [path, resolvedFrom]) {
      if (typeof location !== 'string' || !isAbsolute(location)) continue
      const rel = relative(datasetsDir, location)
      const first = rel.split(sep)[0]
      if (first && first !== '..' && !isAbsolute(rel)) registered.add(first)
    }
  }
  for (const name of [...names].sort()) {
    if (name.startsWith('.hydro-removal-')) {
      const abs = join(datasetsDir, name)
      try {
        if ((await io.fs.stat(abs))?.isDirectory === true) removalResiduals.push(name)
      } catch { /* 读不到就跳过 */ }
      continue
    }
    if (name.startsWith('.') || registered.has(name)) continue
    const abs = join(datasetsDir, name)
    try {
      if ((await io.fs.stat(abs))?.isDirectory !== true) continue
    } catch {
      continue
    }
    try {
      const contents = (await io.fs.readdir(abs)).filter((entry) => !entry.startsWith('.'))
      const cache = contents.includes('_download') && (await io.fs.stat(join(abs, '_download')))?.isDirectory === true
      const partialCamelsCh = cache && name === 'camels_ch' && (await inspectCamelsCh(io, abs)).requiredMissing.length > 0
      const transferFiles = cache && downloadability(name).downloadable &&
        (await io.fs.readdir(join(abs, '_download'))).some((item) =>
          item === '.unpacked' || /\.(zip|tar|gz|tgz|bz2|part)$/i.test(item))
      if (cache && (contents.length === 1 || partialCamelsCh || transferFiles)) {
        downloadOnlyDirs.push(name)
        continue
      }
    } catch {
      // 无法确认只有下载缓存时，仍允许用户检查并手动登记。
    }
    orphanDirs.push(name)
  }
  return { orphanDirs, downloadOnlyDirs, removalResiduals }
}
