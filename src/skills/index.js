// @ts-check
/**
 * skills/index.js — 把水文知识做成**插件自带的 skill**。
 *
 * 为什么不是 preset（用户原话）：
 *   「我现在觉得就是不用 preset 了，本身加载插件以后，如果 agent 要调用工具本身
 *    自己就会去看怎么使用，以及水文知识完全可以加在 skill 里，preset 的意义何在？」
 *
 * 为什么不是常驻系统提示（用户原话）：
 *   「注意是用这插件才需要水文知识吧，而不是影响其余插件使用等」
 *   —— 常驻提示节会钻进每一个会话，哪怕这一句完全和无关。skill 的目录只有一行
 *   （名字 + 一句描述），正文只有模型判断任务匹配后才加载。
 *
 * 注册方式是「可选服务」：宿主有 `skills` 服务就注册，没有就留一条 warn 继续跑。
 * 不能把 `'skills'` 写进 `inject`，否则在没有该服务的 profile 里整个插件都不会激活
 * （14 个工具会一起消失），而水文工具本身并不依赖 skill。
 *
 * 优先级：宿主给「打包自带的 skill」定的 rank 是 600，而用户与项目的 skill 目录是
 * 100–500。所以用户想改我的理解时，往 `~/.dsh/skills/hydro-expert/SKILL.md` 放一份
 * 同名的就行，不需要动插件。
 *
 * @module dsh-hydrosystem/skills
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

/** 技能名。宿主要求 `^[a-z0-9]+(?:-[a-z0-9]+)*$`。 */
export const SKILL_NAME = 'hydro-expert'

/** 提供方名。宿主会校验 `candidate.provider === provider.name`。 */
export const PROVIDER_NAME = 'dsh-hydrosystem'

/**
 * 打包自带 skill 的优先级。
 *
 * 宿主常量 `BUNDLED_SKILL_RANK = 600`（`@deepseek-ai/dsh-skill`）。这里写成字面量
 * 而不是 import：本插件没有任何运行时依赖，宿主包在安装态也不一定能被解析到。
 * 值变了也不影响功能，只影响同名覆盖顺序。
 */
export const BUNDLED_SKILL_RANK = 600

/**
 * 目录里显示的一句话描述（宿主会截断到 500 字符）。
 *
 * 这段文字是**唯一的自动触发面**：模型只有看到它，才知道该在什么任务上加载正文。
 * 所以要把触发词写全，而不是写内部术语。
 */
export const SKILL_DESCRIPTION =
  '水文数据处理与模型率定的操作手册：读取流域/站点时间序列、数据体检与质检修复、' +
  '观测与模拟指标对比（NSE/KGE 等）、水文绘图、单位换算、数据集登记，以及率定模型' +
  '（xaj/gr4j/hymod 等）与验证期评估。用户提到流域、水文站、流量、水位、降雨、径流、' +
  '洪水、水库、率定或 NSE 时使用。'

/** 正文与资源目录（技能内可用相对路径引用同目录的资源）。 */
const BODY_URL = new URL('./hydrosystem/SKILL.md', import.meta.url)
const RESOURCE_BASE = Object.freeze({
  kind: 'directory',
  path: fileURLToPath(new URL('./hydrosystem/', import.meta.url)),
})

/** 正文的绝对路径，便于诊断与测试断言。 */
export const SKILL_BODY_PATH = fileURLToPath(BODY_URL)

/** 目录候选（宿主磁盘上的形态是 `{ name, description, invocation, provider, source, resourceBase, rank, locator }`）。 */
export function skillCandidate() {
  return {
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: PROVIDER_NAME,
    source: 'bundled',
    resourceBase: RESOURCE_BASE,
    rank: BUNDLED_SKILL_RANK,
    locator: BODY_URL,
  }
}

/**
 * 构造技能提供方。
 *
 * `readContent` 可注入：测试用它避免依赖真实文件，也用来断言「每次加载都重新读盘」
 * （用户在开发时可以改正文而无须重载插件）。
 *
 * @param {{ readContent?: () => Promise<string> }} [options]
 */
export function createSkillProvider(options = {}) {
  const readContent =
    options.readContent ?? (async () => readFile(BODY_URL, 'utf8'))

  return {
    name: PROVIDER_NAME,
    list: async () => [skillCandidate()],
    get: async (_candidate) => {
      const candidate = skillCandidate()
      return {
        name: candidate.name,
        description: candidate.description,
        invocation: candidate.invocation,
        provider: candidate.provider,
        source: candidate.source,
        resourceBase: candidate.resourceBase,
        content: await readContent(),
      }
    },
  }
}

/**
 * 向宿主注册技能提供方（可选服务）。
 *
 * @param {any} ctx - Cordis Context。
 * @param {{ warn?: (message: string) => void }} [logger]
 * @returns {(() => void) | null} 反注册函数；没有 skills 服务时返回 null。
 */
export function registerSkillProvider(ctx, logger) {
  let skills
  try {
    skills = typeof ctx?.get === 'function' ? ctx.get('skills') : undefined
  } catch {
    skills = undefined
  }

  if (!skills || typeof skills.registerProvider !== 'function') {
    logger?.warn?.(
      '未注册水文技能：当前宿主没有 skills 服务。14 个水文工具照常可用，' +
        '只是模型不会自动看到水文操作手册。',
    )
    return null
  }

  const provider = createSkillProvider()
  return skills.registerProvider(() => provider)
}