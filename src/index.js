// @ts-check
/**
 * dsh-hydrosystem — Host 入口。
 *
 * 职责边界：本文件只做「装配」，不实现任何水文逻辑。
 *   - 解析并规范化配置（./config.normalize.js）
 *   - 构造生产 I/O（唯一接触 node:fs / node:child_process 的地方在 bridge/node-io.js）
 *   - 按 enabledPackages / enabledTools 装配各水文包的注册函数
 *   - 统一管理生命周期：插件卸载时逆序释放全部注册
 *
 * @module dsh-hydrosystem
 */


import { join } from 'node:path'

import { defaultRoots, normalizeConfig } from './config.normalize.js'
import { createNodeIo } from './bridge/node-io.js'
import { startAutoProvision } from './env/provision.js'
import { createArtifactStore } from './artifacts/store.js'
import { createDataContext } from './data/context.js'
import { createPanelService } from './panel/service.js'
import { registerPanelRoutes } from './panel/routes.js'
import { mountWhenWebServerReady } from './panel/mount.js'
import { registerSkillProvider } from './skills/index.js'
import { makeDatasetInvoker, registerHydrodataset } from './packages/hydrodataset/index.js'
import { createHydromodelCore, registerHydromodel } from './packages/hydromodel/index.js'
import { createEnvAdapter, registerHydroutils } from './packages/hydroutils/index.js'

/**
 * 导出 Config 供 Loader 在激活时校验并填充默认值。
 *
 * 不导出时配置会未经校验直接进入 `apply`，插件行在 inspect 中会显示为
 * `status: absent`，Plugin Manager 的设置面板也拿不到表单。
 */
export { Config } from './config.js'

/** Cordis 插件名，用于 Loader 诊断显示。 */
export const name = 'hydrosystem'

/**
 * 必需服务。
 * `tools` 是工具注册表的宿主；缺失时插件不应激活。
 */
export const inject = ['tools']

/**
 * 已知水文包的装配函数表。
 *
 * 新增水文包只需在此加一项 + 新建 `src/packages/<name>/`，
 * 桥接层、产物层、环境层全部复用，无需改动本文件其余部分。
 *
 * @type {Record<string, (ctx: any, deps: any) => Array<() => void>>}
 */
const PACKAGE_REGISTRARS = {
  // A 域（核验与可视化）：hydroutils 的 6 个工具
  hydroutils: registerHydroutils,
  // B 域（数据管理）：hydro_dataset / hydro_catalog / hydro_series
  hydrodataset: registerHydrodataset,
  // C 域（模型率定）：hydro_model / hydro_calibrate / hydro_simulate / hydro_evaluate
  // 依赖是可选装（hydromodel + numba + spotpy），缺依赖时工具照常注册并如实报 ready:false。
  hydromodel: registerHydromodel,
}

/**
 * 激活插件。
 *
 * 所有注册都包在 `ctx.effect()` 内并返回清理函数，确保禁用插件或 profile
 * 变更时完整卸载、无残留。
 *
 * @param {any} ctx - cordis Context（注册作用域）。
 * @param {Record<string, unknown>} config - 已由 Config 校验的 Loader 配置。
 */
export function apply(ctx, config) {
  const resolved = normalizeConfig(config)

  ctx.effect(() => {
    // 固定 Python 缓存目录：见 packages/hydroutils/index.js 的同名说明。
    // 这里创建一次（后台准备也可能在目录不存在时先跑起来）。
    const pythonEnv = {
      MPLCONFIGDIR: join(resolved.cacheRoot, 'matplotlib'),
      PYTHONPYCACHEPREFIX: join(resolved.cacheRoot, 'pycache'),
    }
    const io = createNodeIo({ logger: pickLogger(ctx), extraEnv: pythonEnv })
    void io.fs.mkdir(pythonEnv.MPLCONFIGDIR).catch(() => {})
    void io.fs.mkdir(pythonEnv.PYTHONPYCACHEPREFIX).catch(() => {})
    // bridge/node-io.js 与其它包共用，保持最小面；因此在装配层补这一项。
    const isToolEnabled = (toolName) =>
      resolved.enabledTools.length === 0 || resolved.enabledTools.includes(toolName)

    /**
     * 激活即在后台准备 Python 环境（specs/04 §3.5 A1）。
     *
     * **绝不 await**：`startAutoProvision` 是同步函数，只登记一个后台任务就返回；
     * 首次安装要 3–8 分钟，await 会把 DSH 激活一起卡住。
     * 同步路径只读 runtime.json（A2：零子进程、零写入）；随后在后台做一次
     * 真实 `import hydroutils` 校验（A2b）：通过就什么都不做，失败则把状态标记
     * 失效并重建。失败只写 `last-failure.json` 与日志，不影响激活（A5）。
     * `autoProvision: false` 时 `startAutoProvision` 直接返回未启动的句柄（A6）。
     */
    const autoProvision = startAutoProvision({ config: resolved, io })

    /**
     * 数据层装配（specs/10 §2.2–§2.5）。
     *
     * `defaults` 用来判定 `locations.source`（generated vs user）：必须用**同一份
     * normalize 输入**算默认值，否则用户改了 `dshHome` 会被误判成"自定义"。
     *
     * 解释器不在这里注入：它由工具层在调用 `collect()` 时传入（自动化准备可能在
     * 注册之后才写回路径，启动期取到的必然是空串）。
     */
    const data = createDataContext({
      config: resolved,
      io,
      defaults: defaultRoots(io.env ?? {}),
      env: io.env,
      logger: io.logger,
    })
    // 数据层启动准备是后台任务，绝不 await：首次写 locations/yml 可能落在慢盘上
    void data.ready

    /** @type {Array<() => void>} */
    const disposers = []

    // 水文知识做成**插件自带的 skill**（specs/16）：
    //   - 目录只占一行（名字 + 一句话描述），正文只在模型判断任务匹配后才加载；
    //   - 绝不写进常驻系统提示，否则用户不用水文时也被这段知识影响（用户明确要求）；
    //   - `skills` 是可选服务：宿主没有时只 warn，14 个工具照常注册。
    // 放在包装配之前注册，卸载时最后释放。
    const skillDisposer = registerSkillProvider(ctx, io.logger)
    if (skillDisposer !== null) disposers.push(skillDisposer)

    const hydromodelCore = createHydromodelCore({ config: resolved, io })
    // 后台任务由插件宿主管理，率定工具和面板共享同一实例。
    const panelService = createPanelService({
      config: resolved,
      io,
      env: createEnvAdapter({ config: resolved, io }),
      data,
      artifacts: createArtifactStore({ config: resolved, io }),
      invoke: makeDatasetInvoker({ config: resolved, io }),
      hydromodel: hydromodelCore,
      jobsDir: join(resolved.stateRoot, 'panel-jobs'),
      logger: io.logger,
    })
    const calibrationJobs = {
      calibrationPreflight: panelService.calibrationPreflight,
      startCalibration: panelService.startCalibration,
      calibrationJob: panelService.calibrationJob,
      cancelCalibration: panelService.cancelCalibration,
    }
    for (const packageName of resolved.enabledPackages) {
      const register = PACKAGE_REGISTRARS[packageName]
      if (register === undefined) {
        io.logger.warn(
          `hydrosystem: 未知的水文包 "${packageName}"，已跳过（已知：${Object.keys(PACKAGE_REGISTRARS).join(', ')}）`,
        )
        continue
      }
      try {
        disposers.push(...register(ctx, { config: resolved, io, isToolEnabled, data, autoProvision, hydromodelCore, calibrationJobs }))
      } catch (error) {
        io.logger.warn(
          `hydrosystem: 装配 "${packageName}" 失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    // 面板端点等宿主把 webServer 服务准备好再挂：重启后激活顺序会变，
    // 直接 ctx.get('webServer') 有可能拿到 undefined（端点会静默丢失）。
    disposers.push(
      mountWhenWebServerReady({
        ctx,
        register: (scope) => registerPanelRoutes({ ctx: scope.ctx, service: panelService, io }),
        logger: io.logger,
      }),
      () => panelService.dispose(),
    )

    return () => {
      // 数据层先标记释放：未完成的启动准备不再继续写盘
      try {
        data.dispose()
      } catch {
        // 释放失败不影响卸载
      }
      // 先停后台任务：卸载后不得留下悬挂的定时器/子进程引用
      try {
        autoProvision.stop()
      } catch (error) {
        io.logger.warn(
          `hydrosystem: 停止后台环境准备失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
      // 逆序释放：后注册的先卸载，避免依赖顺序倒挂
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch (error) {
          io.logger.warn(
            `hydrosystem: 卸载失败：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
  })
}

/**
 * 从 Context 上挑出可用日志器；拿不到就退化为静默实现。
 *
 * 只在 `warn` 存在时采用，避免不同 DSH 版本的 logger 形状差异导致报错。
 *
 * @param {any} ctx
 * @returns {{info?: Function, warn?: Function, debug?: Function} | undefined}
 */
function pickLogger(ctx) {
  const logger = ctx?.logger
  return typeof logger?.warn === 'function' ? logger : undefined
}
