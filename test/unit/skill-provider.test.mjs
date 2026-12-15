// @ts-check
/**
 * test/unit/skill-provider.test.mjs — 插件自带 skill 的契约守卫。
 *
 * 为什么值得单独测：
 *   1. 宿主对候选字段有硬校验（名字正则、description 非空、rank 必须是有限数、
 *      `candidate.provider` 必须等于 `provider.name`）。写错任何一个，**整条技能
 *      静默消失**，工具照常可用，只有模型再也看不到手册——从外面完全看不出来。
 *   2. `skills` 是可选服务。宿主没有它时插件必须照常激活（14 个工具都在），
 *      这条以前踩过：把可选服务写进 `inject` 会让整个插件不激活。
 *   3. 正文是"给模型看的"，不能出现仓库内部路径（`specs/`）或本机绝对路径。
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import {
  BUNDLED_SKILL_RANK,
  PROVIDER_NAME,
  SKILL_BODY_PATH,
  SKILL_DESCRIPTION,
  SKILL_NAME,
  createSkillProvider,
  registerSkillProvider,
  skillCandidate,
} from '../../src/skills/index.js'

const SKILL = await readFile(SKILL_BODY_PATH, 'utf8')

test('TC-16-01 候选字段必须满足宿主校验规则', () => {
  const candidate = skillCandidate()

  // 宿主的 SKILL_NAME 正则：小写字母数字，用连字符分段。
  assert.match(candidate.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  assert.equal(candidate.name, SKILL_NAME)

  assert.equal(typeof candidate.description, 'string')
  assert.ok(candidate.description.length > 0)
  assert.ok(
    candidate.description.length <= 500,
    `描述会被目录截断到 500 字符（当前 ${candidate.description.length}），触发器要写在前面`,
  )

  // 宿主校验 provider 与 invocation 的精确形状。
  assert.equal(candidate.provider, PROVIDER_NAME)
  assert.equal(candidate.source, 'bundled')
  assert.equal(candidate.rank, BUNDLED_SKILL_RANK)
  assert.equal(candidate.rank, 600, '宿主 BUNDLED_SKILL_RANK = 600；用户 skill 是 100–500，可覆盖我们')
  assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true })
  assert.equal(candidate.resourceBase.kind, 'directory')
  assert.ok(candidate.locator !== undefined)
})

test('TC-16-02 描述的触发词必须覆盖水文任务的典型说法', () => {
  for (const keyword of ['流域', '流量', '降雨', '率定', 'NSE']) {
    assert.ok(SKILL_DESCRIPTION.includes(keyword), `描述缺少触发词「${keyword}」，模型不会想到加载`)
  }
})

test('TC-16-03 list 返回一个可加载的候选，get 返回正文', async () => {
  const provider = createSkillProvider()
  assert.equal(provider.name, PROVIDER_NAME)

  const candidates = await provider.list()
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].name, SKILL_NAME)

  const definition = await provider.get(candidates[0])
  assert.equal(definition.name, SKILL_NAME)
  assert.equal(definition.provider, PROVIDER_NAME)
  assert.equal(typeof definition.content, 'string')
  assert.ok(definition.content.length > 2000, '正文太短，多半是读错文件')
  assert.match(definition.content, /^# 水文数据与模型率定/)
})

test('TC-16-04 正文在每次加载时重新读取（改文件不必重载插件）', async () => {
  let reads = 0
  const provider = createSkillProvider({
    readContent: async () => {
      reads += 1
      return `# 第 ${reads} 次`
    },
  })
  assert.equal((await provider.get(undefined)).content, '# 第 1 次')
  assert.equal((await provider.get(undefined)).content, '# 第 2 次')
})

test('TC-16-05 宿主没有 skills 服务时必须只 warn，不抛错、不阻塞激活', () => {
  const warnings = []
  const ctx = { get: () => undefined }
  const disposer = registerSkillProvider(ctx, { warn: (message) => warnings.push(message) })

  assert.equal(disposer, null)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /skills/)
  assert.match(warnings[0], /照常可用/)
})

test('TC-16-06 ctx.get 本身抛错时也要降级，而不是把异常带上激活路径', () => {
  const warnings = []
  const ctx = {
    get: () => {
      throw new Error('service lookup failed')
    },
  }
  assert.doesNotThrow(() => registerSkillProvider(ctx, { warn: (m) => warnings.push(m) }))
  assert.equal(warnings.length, 1)
})

test('TC-16-07 有 skills 服务时要注册一次，并透传反注册函数', () => {
  const registered = []
  const dispose = () => {}
  const ctx = {
    get: (name) => {
      assert.equal(name, 'skills')
      return {
        registerProvider: (create) => {
          registered.push(create)
          return dispose
        },
      }
    },
  }

  const result = registerSkillProvider(ctx, { warn: () => {} })
  assert.equal(result, dispose, '必须把宿主的 effect disposer 原样交回，卸载时才能撤销')
  assert.equal(registered.length, 1)

  const provider = registered[0]()
  assert.equal(provider.name, PROVIDER_NAME)
})

test('TC-16-08 正文不得出现仓库内部路径或本机绝对路径', () => {
  assert.ok(!SKILL.includes('specs/'), '模型可见文案不该提 specs/ 路径')
  assert.ok(!/\/Users\/|\\Users\\|C:\\/.test(SKILL), '正文不该含本机绝对路径，发布后必然对不上')
})

test('TC-16-09 正文必须覆盖关键的领域事实（迁移中不许丢）', () => {
  const required = [
    // 数据布局三条硬要求
    'attributes/attributes.csv',
    '_units_info.json',
    'A-Za-z0-9_',
    // 缺测与单位
    '-999',
    'allowNegativeFlow',
    // 率定档位与预算口径
    'fast',
    'precise',
    '模型调用次数',
    // 能力边界
    '积雪',
  ]
  for (const token of required) {
    assert.ok(SKILL.includes(token), `正文缺少关键事实「${token}」`)
  }
})

test('TC-16-10 插件不得再注册常驻系统提示（避免影响其它插件的会话）', async () => {
  const entry = await readFile(new URL('../../src/index.js', import.meta.url), 'utf8')
  assert.ok(!entry.includes('systemPrompt'), '入口不该再碰 systemPrompt：水文知识只在 skill 里')
  assert.ok(!entry.includes('prompt-section'), '入口不该再引用 prompt-section')
  assert.match(entry, /registerSkillProvider/)
})