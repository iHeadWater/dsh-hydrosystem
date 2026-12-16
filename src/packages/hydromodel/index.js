// @ts-check
/**
 * packages/hydromodel/index.js — 率定能力域的装配入口（specs/15）。
 *
 * 与 hydroutils / hydrodataset 的分层约定一致：
 *   - 本文件只做「装配」：解释器解析、脚本路径、信封调用器；
 *   - 业务判断在 `tools/*.logic.js`（零 DSH import）；
 *   - Python 侧 `python/*.py` 负责真正调上游。
 *
 * 与另外两个域的唯一差别：率定依赖（hydromodel / numba / spotpy）是**可选能力**。
 * 它不进 `REQUIRED_IMPORTS`——否则存量环境会被判「损坏」并白重装 100MB
 * （specs/15 D8）。因此这里的工具**始终注册**，缺依赖时由 `hydro_model check`
 * 如实回答 `ready:false` 并给出安装命令，而不是让工具凭空消失。
 *
 * @module dsh-hydrosystem/packages/hydromodel
 */

import { availableParallelism, cpus, freemem } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createArtifactStore } from '../../artifacts/store.js'
import { ERROR_CODES, HydroToolError } from '../../bridge/errors.js'
import { invokePython } from '../../bridge/invoke.js'
import { readDatasetRecord } from '../../data/registry.js'
import { readRuntimeState } from '../../env/runtime-state.js'
import { readProvisioning } from '../../env/provision.js'
import { createExternalModels } from './external-models.js'
import { registerCalibrateTool } from './tools/calibrate.js'
import { registerEvaluateTool } from './tools/evaluate.js'
import { registerGraphTool } from './tools/model-graph.js'
import { createGraphService } from './tools/model-graph.logic.js'
import { registerModelTool } from './tools/model.js'
import { registerSimulateTool } from './tools/simulate.js'

/**
 * 装配依赖。
 * @typedef {object} HydromodelDeps
 * @property {import('../../config.normalize.js').ResolvedConfig} config
 * @property {any} io
 * @property {(name: string) => boolean} [isToolEnabled]
 * @property {ReturnType<typeof createHydromodelCore>} [hydromodelCore]
 * @property {Parameters<typeof registerCalibrateTool>[2]} [calibrationJobs]
 */

/**
 * 注册率定能力域的工具。
 * @param {any} ctx - cordis Context。
 * @param {HydromodelDeps} deps
 * @returns {Array<() => void>} disposer 列表。
 */
export function registerHydromodel(ctx, deps) {
  const { config, io } = deps
  const isToolEnabled = deps.isToolEnabled ?? (() => true)
  const core = deps.hydromodelCore ?? createHydromodelCore({ config, io })
  const { env, externalModels, pathsFor, runDeps } = core

  /** @type {Array<() => void>} */
  const disposers = []
  if (isToolEnabled('hydro_model')) {
    disposers.push(
      registerModelTool(ctx, {
        config,
        env,
        paths: pathsFor('model_info.py'),
        invokePython: core.invoker,
        externalModels,
      }),
    )
  }
  if (isToolEnabled('hydro_model_graph')) {
    disposers.push(registerGraphTool(ctx, core.graphs))
  }
  if (isToolEnabled('hydro_calibrate')) {
    disposers.push(registerCalibrateTool(ctx, runDeps('model_run.py'), deps.calibrationJobs))
  }
  if (isToolEnabled('hydro_simulate')) {
    disposers.push(registerSimulateTool(ctx, runDeps('model_run.py')))
  }
  if (isToolEnabled('hydro_evaluate')) {
    disposers.push(registerEvaluateTool(ctx, runDeps('model_run.py')))
  }
  return disposers
}

/**
 * 率定能力域的共享内核：解释器解析、登记表读取、产物库、本机能力、脚本路径、
 * 信封调用器。工具注册（registerHydromodel）与面板（panel/service.js）复用同一份，
 * 避免「面板自己拼一套 deps」与工具行为漂移。
 *
 * @param {{config: any, io: any}} input
 */
export function createHydromodelCore({ config, io }) {
  /** 解释器路径在**调用时**解析：venv 可能在注册之后才装好。 */
  const runtime = { python: '' }
  const env = createEnvAdapter({ config, io, runtime })

  // 率定/模拟的产物不进工作区镜像（calibration 永久保留、simulation 30 天），
  // 所以不需要 getWorkspaceRoot。
  const artifacts = createArtifactStore({ config, io })

  /** 登记表读取器：`get(id)` 返回 null 表示未登记（由 logic 层给可行动的报错）。 */
  const datasets = {
    async get(id) {
      const result = await readDatasetRecord(io, config.registryDir, String(id))
      if (result?.ok === true) return result.record
      if (result?.reason === 'corrupt') {
        throw new HydroToolError(
          ERROR_CODES.INVALID_INPUT,
          `数据集 "${id}" 的登记表已损坏，无法读取。`,
          { details: { hint: '重新登记一次即可覆盖损坏的登记表（{action:"register_local"}）。' } },
        )
      }
      return null
    },
    async list() {
      const { listDatasetRecords } = await import('../../data/registry.js')
      const result = await listDatasetRecords(io, config.registryDir)
      return result.items
    },
  }

  const pathsFor = (scriptName) => ({
    get python() {
      return runtime.python
    },
    script: fileURLToPath(new URL(`./python/${scriptName}`, import.meta.url)),
  })

  // 两次 CPU 时间快照的差值反映采样区间内的实际负载。
  const system = {
    cpuCount: typeof availableParallelism === 'function' ? availableParallelism() : cpus().length,
    get freeMemBytes() { return freemem() },
    readCpuTimes() {
      let idle = 0
      let total = 0
      for (const { times } of cpus()) {
        idle += times.idle
        total += times.user + times.nice + times.sys + times.idle + times.irq
      }
      return { idle, total }
    },
  }

  const invoker = makeInvoker({ config, io, runtime })
  const externalModels = createExternalModels({
    config,
    io,
    async run(params) {
      const status = await env.status()
      if (!status.ready) throw new HydroToolError(ERROR_CODES.ENV_NOT_READY, '请先准备水文工作台的 Python 环境。')
      return invoker({ ...pathsFor('model_run.py'), params, options: { timeoutMs: 20_000 } })
    },
  })
  const graphs = createGraphService({
    config, io, externalModels,
    async run(params) {
      if (!(await env.status()).ready) throw new HydroToolError(ERROR_CODES.ENV_NOT_READY, '请先准备水文工作台的 Python 环境。')
      return invoker({ ...pathsFor('model_run.py'), params, options: { timeoutMs: params.action === 'verify' ? 240000 : 20000 } })
    },
  })
  const runDeps = (scriptName) => ({
    config,
    io,
    env,
    system,
    paths: pathsFor(scriptName),
    datasets,
    artifacts,
    externalModels,
    invokePython: invoker,
  })

  return { env, artifacts, datasets, system, pathsFor, invoker, runDeps, runtime, externalModels, graphs }
}

/**
 * 环境适配器：只读 runtime.json，不起子进程。
 *
 * `ready` 的判据比 hydroutils 宽松一档：率定能力是可选装，venv 存在且能解析出
 * 解释器就算「环境就绪」；hydromodel 本身装没装由 `hydro_model check` 回答。
 *
 * @param {{config: any, io: any, runtime: {python: string}}} input
 */
function createEnvAdapter({ config, io, runtime }) {
  return {
    async status() {
      /** @type {any} */
      const state = await readRuntimeState(config.stateRoot, io)
      const python = typeof state?.venv?.python === 'string' ? state.venv.python : null
      const exists = python !== null && await io.fs.exists(python)
      const ready = Boolean(state) && exists
      runtime.python = python ?? ''
      const provisioning = ready
        ? null
        : await readProvisioning({ stateRoot: config.stateRoot, io, installTimeoutMs: config.installTimeoutMs })
      return {
        ready,
        provisioning,
        env: {
          python: ready ? python : null,
          version: state?.base?.version ?? null,
          base: state?.base ?? null,
          own: python !== null && String(python).startsWith(config.dataRoot),
        },
        capabilities: state?.capabilities ?? { plotKinds: [], missing: [], chineseFont: false },
        hints: ready ? [] : ['Python 环境尚未就绪；率定需要 venv 里的 hydromodel/numba/spotpy。'],
      }
    },
  }
}

/**
 * 收窄的 `invokePython`：每次调用前解析解释器，转发 `artifactDir`。
 *
 * **对象签名** `invoke({script, params, options})`——与 `run.logic.js` 一致。
 * `model.logic.js` 也按对象签名调用（曾误用位置签名导致真实装配下 describe/check
 * 必挂，单测用位置 stub 掩盖了它；见 test/integration/model-assembly.test.mjs）。
 *
 * @param {{config: any, io: any, runtime: {python: string}}} input
 */
export function makeInvoker({ config, io, runtime }) {
  /**
   * @param {{python?: string, script: string, operation?: string,
   *   params: Record<string, unknown>, options?: {artifactDir?: string, timeoutMs?: number, signal?: AbortSignal, onStderr?: (chunk: string) => void}}} call
   */
  return async function invoke(call) {
    const { script, params } = call
    const options = call.options ?? {}
    const python = call.python !== undefined && call.python !== '' ? call.python : runtime.python
    if (python === '' || python === undefined) {
      throw new HydroToolError(
        ERROR_CODES.ENV_NOT_READY,
        'Python 解释器路径还没解析出来，无法调用率定脚本。',
        { details: { hint: "先调用 hydro_workspace({action:'ensure'}) 准备环境。" } },
      )
    }
    runtime.python = python
    return invokePython({
      io,
      python,
      script,
      operation: options.operation ?? 'hydromodel',
      params,
      artifactDir: options.artifactDir ?? join(config.stateRoot, 'tmp', 'hydromodel'),
      timeoutMs: options.timeoutMs ?? config.installTimeoutMs,
      signal: options.signal,
      onStderr: options.onStderr,
    })
  }
}
