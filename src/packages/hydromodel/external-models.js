// @ts-check
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { ERROR_CODES, HydroToolError } from '../../bridge/errors.js'

const REF = /^model:sha256:([0-9a-f]{64})$/
const MAX_SOURCE_BYTES = 2 * 1024 * 1024
// JSON escaping can take six bytes per source byte.
export const MAX_MODEL_REQUEST_BYTES = 6 * MAX_SOURCE_BYTES + 4096

function invalid(message) {
  return new HydroToolError(ERROR_CODES.INVALID_INPUT, message)
}

function digest(source, manifest) {
  const hash = createHash('sha256').update('hydrosystem/trusted-local-model/v1\0')
  for (const [name, text] of [['model.py', source], ['model.yaml', manifest]]) {
    const bytes = Buffer.from(text, 'utf8')
    const size = Buffer.alloc(8)
    size.writeBigUInt64BE(BigInt(bytes.length))
    hash.update(name + '\0').update(size).update(bytes)
  }
  return 'model:sha256:' + hash.digest('hex')
}

function inputFiles(input) {
  if (!Array.isArray(input?.files) || input.files.length < 1 || input.files.length > 2) {
    throw invalid('请选择一个 .py、.md、.txt 文件，或同时选择 model.py 和 model.yaml。')
  }
  let size = 0
  return input.files.map((file) => {
    if (typeof file?.name !== 'string' || !/^[^/\\\u0000-\u001f]{1,255}$/.test(file.name)
      || typeof file.text !== 'string' || !file.text.isWellFormed()) {
      throw invalid('模型文件必须有有效文件名，并使用 UTF-8 文本。')
    }
    size += Buffer.byteLength(file.text)
    if (size > MAX_SOURCE_BYTES) throw invalid('选择的模型文件总计不能超过 2 MiB。')
    return { name: file.name, text: file.text }
  })
}

export function externalModelDetails(entry) {
  return {
    id: entry.id,
    name: entry.name,
    version: entry.version,
    modelRef: entry.modelRef,
    entrypoint: entry.entrypoint ?? 'model:simulate',
    schemaVersion: entry.schemaVersion ?? '1.0',
    isUnified: entry.isUnified === true,
    summary: entry.summary,
    nParams: entry.parameters.length,
    parameters: entry.parameters,
    frequency: entry.frequency ?? '1D', timeUnits: [entry.frequency ?? '1D'],
    warmupSteps: entry.warmupSteps,
    basinAreaRequired: entry.basinAreaRequired,
    simulatable: true,
    calibratable: true,
    algorithms: ['SCE_UA'],
  }
}

/** Only approved, successfully probed snapshots appear on disk. */
export function createExternalModels({ config, io, run }) {
  const root = config.hydrosystemRoot ? join(config.hydrosystemRoot, 'models') : null
  const pending = new Map()

  async function read(ref) {
    const match = typeof ref === 'string' ? REF.exec(ref) : null
    if (!match) throw invalid('modelRef 必须是完整的模型快照标识。')
    if (root === null) return null
    const file = join(root, match[1] + '.json')
    let text
    try {
      text = await io.fs.readFile(file)
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
    let entry
    try {
      entry = JSON.parse(text)
    } catch {
      throw invalid('模型快照已损坏，请从原文件重新接入。')
    }
    if (entry?.modelRef !== ref || typeof entry.source !== 'string' || typeof entry.manifest !== 'string'
      || digest(entry.source, entry.manifest) !== ref || !Array.isArray(entry.parameters)
      || typeof entry.id !== 'string') {
      throw invalid('模型快照校验失败，请从原文件重新接入。')
    }
    return entry
  }

  async function get(ref) {
    const entry = await read(ref)
    if (entry === null) throw invalid('这个模型版本尚未接入。请在模型页选择文件并确认试跑。')
    return entry
  }

  async function list() {
    if (root === null) return []
    let names
    try {
      names = await io.fs.readdir(root)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const entries = []
    for (const name of names.sort()) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue
      try {
        const entry = await read('model:sha256:' + name.slice(0, -5))
        if (entry !== null) entries.push(externalModelDetails(entry))
      } catch (error) {
        io.logger?.warn?.('hydrosystem: 无法读取模型快照 ' + name + '：' + error.message)
      }
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
  }

  async function prepare(input) {
    const entry = (await run({ op: 'prepareExternalModel', files: inputFiles(input) })).data
    return { ...entry, modelRef: digest(entry.source, entry.manifest) }
  }

  async function inspect(input) {
    return externalModelDetails(await prepare(input))
  }

  async function publish(entry) {
    const existing = await read(entry.modelRef)
    if (existing !== null) return externalModelDetails(existing)
    await run({ op: 'probeExternalModel', externalModel: { source: entry.source, manifest: entry.manifest } })
    await io.fs.mkdir(root)
    const name = REF.exec(entry.modelRef)[1] + '.json'
    const temporary = join(root, '.' + randomUUID() + '.partial')
    try {
      await io.fs.writeFile(temporary, JSON.stringify(entry))
      await io.fs.rename(temporary, join(root, name))
    } finally {
      await io.fs.rm(temporary).catch(() => {})
    }
    return externalModelDetails(entry)
  }

  async function approve(input) {
    if (input?.trusted !== true) throw invalid('请确认信任这个版本的 Python 代码，再开始试跑。')
    if (root === null) throw new HydroToolError(ERROR_CODES.INTERNAL, '模型资产目录未配置。')
    const entry = await prepare(input)
    if (entry.modelRef !== input.modelRef) throw invalid('文件与刚核对的版本不同，请重新检查。')
    if (pending.has(entry.modelRef)) return pending.get(entry.modelRef)
    const approval = publish(entry)
    pending.set(entry.modelRef, approval)
    try {
      return await approval
    } finally {
      pending.delete(entry.modelRef)
    }
  }

  return { list, get, inspect, approve }
}
