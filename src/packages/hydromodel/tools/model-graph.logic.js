// @ts-check
import { graphGuide, catalog } from './graph-guide.js'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ERROR_CODES, HydroToolError } from '../../../bridge/errors.js'
import { MODELS } from '../models.js'

export const ACTIONS = ['capabilities', 'schema', 'examples', 'reference', 'normalize', 'compare', 'inspect', 'parse', 'describe', 'convert', 'diagnose', 'submit', 'validate', 'verify', 'export', 'build']
const invalid = message => { throw new HydroToolError(ERROR_CODES.INVALID_INPUT, message) }
const builtins = new Set(MODELS.map(({ id }) => id))
const CACHE_VERSION = 3

/** Shared by the DSH tool and the local workbench. Never take executable snapshots from graph requests. */
export function createGraphService({ config, io, externalModels, run }) {
  const root = config.hydrosystemRoot && join(config.hydrosystemRoot, 'model-graphs')
  const tasks = new Map()
  // Only an explicit handoff may expose a failed upload. Keep the source out of
  // chat prompts and persistent storage. References expire on reload or timeout.
  const drafts = new Map()
  function handoff(files) {
    if (!Array.isArray(files) || files.length < 1 || files.length > 2 ||
        files.some(item => typeof item?.text !== 'string' || typeof item.name !== 'string' || item.name.length > 255) ||
        files.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0) > 2 * 1024 * 1024) invalid('待解析文件无效或超过 2 MiB。')
    const draftRef = randomUUID()
    if (drafts.size >= 4) drafts.delete(drafts.keys().next().value)
    const timeout = setTimeout(() => drafts.delete(draftRef), 30 * 60 * 1000)
    timeout.unref?.()
    drafts.set(draftRef, files.map(({ name, text }) => ({ name, text })))
    return { draftRef }
  }

  async function read(file) {
    if (!file) return null
    try { return JSON.parse(await io.fs.readFile(file)) }
    catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }

  async function write(file, value) {
    await io.fs.mkdir(root)
    const tmp = join(root, randomUUID() + '.partial')
    try {
      await io.fs.writeFile(tmp, JSON.stringify(value))
      await io.fs.rename(tmp, file)
    } finally {
      await io.fs.rm(tmp).catch(() => {})
    }
  }

  async function perform(args, panel, key) {
    const { model, modelRef, action, source, sourceFormat, metadata, hydrology, binding, target } = args
    const file = root && key && join(root, key + '.json')
    const cached = await read(file)
    async function publish(value) {
      const current = await read(file)
      if ((current?.revision ?? current?.digest) !== (cached?.revision ?? cached?.digest)) {
        invalid('其他窗口已更新解析记录，请刷新后再操作。')
      }
      await write(file, { ...value, revision: randomUUID() })
    }
    // Old daily-loop graphs and external checks without a recorded origin
    // can both contain results from before aliases became states.
    const compatible = cached?.version === CACHE_VERSION || cached?.version === 2 ||
      (cached?.version === 1 && (!modelRef || (cached.origin && cached.origin !== 'daily-loop')))
    const saved = compatible ? cached : null
    const request = { action, op: 'modelGraph' }
    if (panel && action === 'parse') request.presentation = true
    if (modelRef) {
      const entry = await externalModels.get(modelRef)
      request.bundle = { source: entry.source, manifest: entry.manifest }
      if (panel && action === 'sources') {
        const original = [{ name: 'model.py', text: entry.source }, { name: 'model.yaml', text: entry.manifest }]
        return { original, unified: saved?.unified ?? null, digest: saved?.digest }
      }
      if (panel && action === 'parse' && args.declaration) request.declaration = args.declaration
      if (!panel && action === 'inspect' && args.includeSource === true) {
        return { modelRef, ...request.bundle, entrypoint: entry.entrypoint ?? 'model:simulate' }
      }
      if (saved?.modelRef === modelRef && saved.material) request.material = saved.material
    } else if (model) {
      request.model = model
      request.timeUnits = MODELS.find(item => item.id === model)?.timeUnits
      if (saved?.origin === 'submitted' && saved.material && !catalog.includes(model)) {
        request.material = saved.material
      }
      if (action === 'submit') request.sourceDigest = args.sourceDigest
      if (!panel && action === 'inspect' && args.includeSource === true) {
        Object.assign(request, { includeSource: true, fileIndex: args.fileIndex ?? 0, offset: args.offset ?? 0 })
        return (await run(request)).data
      }
    }
    if (source !== undefined) {
      if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > 1024 * 1024) invalid('请提交不超过 1 MiB 的方程文本。')
      if ((model || modelRef) && !['submit', 'validate'].includes(action)) invalid('仅 validate 或 submit 可以将材料与模型关联。')
      if (model && sourceFormat === 'python') invalid('内置模型补全请提交方程或语义图，保留原生入口。')
      Object.assign(request, { source, sourceFormat, metadata, hydrology, binding })
    } else if (action === 'submit' || !key) invalid('需要模型标识或方程材料。')
    if (action === 'submit' && !file) invalid('补全需要内置模型 ID 或完整 modelRef。')
    if (action === 'verify' && (args.confirmRun !== true || !key || !file)) invalid('请先确认运行原模型和转换模型，再设置 confirmRun=true。')
    if (action === 'verify') {
      request.profile = args.profile ?? 'standard'
      if (args.comparison !== undefined) request.comparison = args.comparison
    }
    if (action === 'convert' || action === 'export') Object.assign(request, { action: 'export', target })
    if (action === 'build' && saved?.verified?.passed === false) invalid('本次核验有差异，请先修正方程并重新核验。')
    if (panel && key && ['build', 'verify'].includes(action) && args.expectedDigest !== undefined &&
        args.expectedDigest !== saved?.digest) invalid('解析材料已更新，请刷新后再操作。')
    const result = (await run(request)).data
    if (result.status === 'partial') return modelRef === undefined ? result : { ...result, modelRef }
    if (request.action === 'export') return result
    const evidenceFile = file && result.checkKey && join(root, 'check-' + key + '-' + result.checkKey + '.json')
    const same = saved?.checkKey ? saved.checkKey === result.checkKey : saved?.digest === result.digest
    const prior = await read(evidenceFile) ?? (same && (saved?.version === CACHE_VERSION || saved?.verified?.passed === false) ? saved?.verified : undefined)
    if (action === 'build' && prior?.passed === false) invalid('此版本已有失败记录，请修正方程后重新核验。')
    if (action === 'build') {
      const candidate = await externalModels.inspect({ files: result.files })
      // Keep the generated source next to its parent, outside the approved executable store.
      if (panel && modelRef && (!saved?.material || saved.digest !== result.digest)) invalid('请刷新解析后再生成统一版。')
      if (modelRef && file && !same) invalid('请先解析当前版本，再生成统一版。')
      if (modelRef && file && saved?.material && saved.digest === result.digest) {
        const unified = { candidate, files: result.files }
        await publish({ ...saved, unified })
      }
      // Save pending bundles separately. Only model-approve can publish executable code.
      if (root && (!panel || result.declaration)) {
        const destination = join(root, 'candidate-' + candidate.modelRef.slice(13) + '.json')
        const inline = panel && !!modelRef
        if (!inline || !await read(destination)) {
          await write(destination, { candidate, files: result.files, declaration: result.declaration, inline, originalRef: modelRef, expectedDigest: result.digest, expectedCheckKey: result.checkKey })
        }
      }
      return { candidate, ...(panel || args.includeSource === true ? result : {}), status: 'pending_approval' }
    }
    if (action === 'verify') {
      const { digest, identity, checkKey, ...summary } = result
      const verified = { ...summary, checkedAt: new Date().toISOString() }
      if (prior?.passed === false && verified.passed && ((prior.scenario === 'user' && prior.inputDigest !== verified.inputDigest) || (prior.profile === 'extended' && verified.profile !== 'extended'))) {
        invalid('本次通过未覆盖之前的失败样例。请修正方程或使用完整的对照配置。')
      }
      if (evidenceFile) await write(evidenceFile, verified)
      await publish({ ...saved, digest, checkKey, identity, modelRef, version: CACHE_VERSION, verified })
      return verified
    }
    // DSH snapshots the result before rendering, so omit absent JSON fields.
    const { view, material, ...report } = result
    if (file && (source === undefined || action === 'submit')) {
      if (prior && result.identity?.matched !== false) {
        report.verified = prior
        if (evidenceFile && saved?.version !== CACHE_VERSION) await write(evidenceFile, prior)
      }
      if (action === 'submit' || request.declaration || !saved?.material || saved?.digest !== result.digest ||
          saved?.version !== CACHE_VERSION || !same || saved?.identity?.matched !== result.identity?.matched) {
        if (saved?.material && !same && saved.checkKey) {
          await write(join(root, 'revision-' + key + '-' + saved.checkKey + '.json'), saved)
        }
        const paired = same && saved?.unified ? { unified: saved.unified } : {}
        await publish({ ...report, ...paired, version: CACHE_VERSION, modelRef, material })
      }
    }
    if (panel) return { ...report, view, hasUnified: !!saved?.unified && same }
    const brief = {
      ...report,
      ...(model !== undefined && { model }),
      ...(modelRef !== undefined && { modelRef }),
      equationCount: view.equations.length,
      outputs: view.outputs,
      diagnostic: view.diagnostic ?? null,
      ...(view.hydrology && { modules: view.hydrology.nodes }),
    }
    if (action !== 'describe') return brief
    const matches = view.equations.filter(eq => (!args.parameter || eq.external.includes(args.parameter)) &&
      (!args.equation || args.equation === eq.name))
    return { ...brief, variables: view.variables, ...(view.hydrology && { connections: view.hydrology.edges }),
      equations: matches.map(({ math, root, ...eq }) => eq) }
  }

  async function handle(args, panel = false) {
    const { action, model, modelRef } = args
    if (panel && action === 'handoff') return handoff(args.files)
    if (args.draftRef !== undefined) {
      const files = drafts.get(args.draftRef)
      if (panel || !files || action !== 'inspect' || args.includeSource !== true) invalid('请使用 inspect 和 includeSource 读取有效的待解析文件。')
      const index = args.fileIndex ?? 0
      const offset = args.offset ?? 0
      if (!Number.isInteger(index) || !files[index] || !Number.isInteger(offset) || offset < 0) invalid('文件序号或起始位置无效。')
      const { name, text } = files[index]
      return { files: files.map(item => item.name), name, offset, text: text.slice(offset, offset + 12000),
        nextOffset: offset + 12000 < text.length ? offset + 12000 : null }
    }
    if (panel && action === 'candidates') {
      if (!root || !await io.fs.exists(root)) return []
      const items = []
      for (const name of await io.fs.readdir(root)) {
        if (!/^candidate-[0-9a-f]{64}\.json$/.test(name)) continue
        const data = await read(join(root, name))
        if (data?.candidate && !data.inline) items.push(data.candidate)
      }
      return items
    }
    if (panel && action === 'candidate' && /^model:sha256:[0-9a-f]{64}$/.test(modelRef)) {
      const data = await read(join(root, 'candidate-' + modelRef.slice(13) + '.json'))
      if (!data) invalid('找不到候选模型。')
      return data
    }
    if (panel ? !['parse', 'verify', 'export', 'build', 'sources'].includes(action) : !ACTIONS.includes(action)) invalid('不支持此解析操作。')
    if (model !== undefined && (!builtins.has(model) || modelRef !== undefined)) invalid('请选择一个内置模型 ID 或单个已接入模型的 modelRef。')
    if (modelRef !== undefined && (typeof modelRef !== 'string' || !/^model:sha256:[0-9a-f]{64}$/.test(modelRef))) invalid('请提供完整 modelRef。')
    if (['capabilities','schema','examples','reference'].includes(action)) return graphGuide(action, MODELS.find(item => item.id === model))
    if (action === 'compare') return handle({ ...args, action: 'verify' }, panel)
    if (action === 'normalize') {
      if (args.source === undefined || model || modelRef) invalid('normalize 只接受独立 source，返回规范方程及图摘要。')
      return perform({ ...args, action: 'export', target: args.target ?? 'formula' }, panel, null)
    }
    if (action === 'sources' && !modelRef) invalid('请选择已接入的模型版本。')
    if (action === 'build' && model) invalid('内置模型直接用原生入口运行。可用 export 查看方程，或在用户确认后用 verify 核验。')
    const key = modelRef?.slice(13) ?? model
    if (!key) return perform(args, panel, key)
    const task = (tasks.get(key) ?? Promise.resolve()).catch(() => {}).then(() => perform(args, panel, key))
    tasks.set(key, task)
    try { return await task } finally { if (tasks.get(key) === task) tasks.delete(key) }
  }

  async function afterApproval(modelRef) {
    const file = root && join(root, 'candidate-' + modelRef.slice(13) + '.json')
    const pending = await read(file)
    await handle({ action: 'parse', modelRef, declaration: pending?.declaration }, true)
    if (file) await io.fs.rm(file).catch(() => {})
  }

  async function approveUnified(input) {
    const { originalRef, expectedDigest, modelRef, trusted } = input
    if (!root || typeof originalRef !== 'string' || !/^model:sha256:[0-9a-f]{64}$/.test(originalRef)) invalid('原版标识无效。')
    const key = originalRef.slice(13)
    const task = (tasks.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      await externalModels.get(originalRef)
      const saved = await read(join(root, key + '.json'))
      if (!saved?.unified || saved.modelRef !== originalRef || saved.digest !== expectedDigest ||
          (input.expectedCheckKey && input.expectedCheckKey !== saved.checkKey) || saved.unified.candidate.modelRef !== modelRef || saved.verified?.passed === false) {
        invalid('解析结果已改变或核验有差异，请刷新后重新核对。')
      }
      return externalModels.approve({ modelRef, trusted, files: saved.unified.files })
    })
    tasks.set(key, task)
    try { return await task } finally { if (tasks.get(key) === task) tasks.delete(key) }
  }

  async function approve(input) {
    if (input.originalRef !== undefined) return approveUnified(input)
    if (root && /^model:sha256:[0-9a-f]{64}$/.test(input.modelRef)) {
      const pending = await read(join(root, 'candidate-' + input.modelRef.slice(13) + '.json'))
      if (pending?.originalRef) return approveUnified({ ...input, originalRef: pending.originalRef,
        expectedDigest: pending.expectedDigest, expectedCheckKey: pending.expectedCheckKey })
    }
    return externalModels.approve(input)
  }

  return { handle, afterApproval, approveUnified, approve }
}
