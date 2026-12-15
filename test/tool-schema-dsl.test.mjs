// @ts-check
/**
 * 工具参数 schema 的静态体检：拦截 DSH 参数 DSL 会**整体拒收**的写法。
 *
 * 真实事故（2026-11-29）：`hydro_convert` 的 `parameters.input.oneOf[0]` 里写了
 * `required: true`，DSH 的 `defineTool` 报
 *   `unsupported JSON schema: parameters.input.oneOf[0].required is not supported`
 * 于是**整个 hydroutils 装配失败**——所有工具一起消失，而单测全绿（单测不经过
 * 真实 `defineTool`）。
 *
 * 第二起真实事故（2026-11-30）：`hydro_dataset` 的**输出** schema 里写了
 * `minItems` / `maxItems`，DSH 报
 *   `unsupported JSON schema: ...timeRange.oneOf[0].minItems is not supported`
 * 同样导致整个包装配失败，`hydro_dataset` 的 6 个动作全部消失，而 724 个单测全绿
 * （单测用自己的校验器，不经过真实 `defineTool`）。
 *
 * 教训：**文本分析守不住整个 DSL**。现在的做法是双管齐下：
 *   ① 仍然静态扫两类历史文本形态（快、报错直白）；
 *   ② 真正 import 每个工具定义，用 `test/support/dsh-schema-dsl.mjs`（逐条镜像
 *      DSH 编译器 allowed-key 表）校验 `parameters` **和** `output.schema`。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { DSH_NODE_KEYS, assertDshParameterMap, assertDshSchema } from './support/dsh-schema-dsl.mjs'

// 工具定义模块会 `import { defineTool } from '@deepseek-ai/dsh-tools'`；
// 仓库零依赖，靠垫片提供同名导出。
await import('./shims/register-dsh-tools.mjs')

/**
 * 参与检查的包目录（rev3：新包不纳入扫描等于没有守卫，而 DSL 违例会让**整个包**
 * 被 DSH 拒收——历史上 `hydro_convert` 一处 `required: true` 就让 5 个工具一起消失）。
 *
 * 用 `readdirSync` 动态发现 `src/packages/<pkg>/tools/`，避免每加一个能力域都要
 * 记得来这里补一行。
 */
const PACKAGES_DIR = fileURLToPath(new URL('../src/packages/', import.meta.url))
const TOOLS_DIRS = readdirSync(PACKAGES_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(PACKAGES_DIR, entry.name, 'tools'))
  .filter((dir) => {
    try {
      return readdirSync(dir).length > 0
    } catch {
      return false
    }
  })

/**
 * 取出 `oneOf:` 后面方括号内的文本（按括号配对，忽略字符串）。
 * @param {string} text
 * @returns {string[]}
 */
function oneOfBlocks(text) {
  /** @type {string[]} */
  const blocks = []
  let index = 0
  while (true) {
    const found = text.indexOf('oneOf:', index)
    if (found === -1) break
    const start = text.indexOf('[', found)
    if (start === -1) break
    let depth = 1
    let cursor = start + 1
    let inString = null
    while (cursor < text.length && depth > 0) {
      const ch = text[cursor]
      if (inString !== null) {
        if (ch === '\\') cursor += 1
        else if (ch === inString) inString = null
      } else if (ch === '\'' || ch === '"' || ch === '`') {
        inString = ch
      } else if (ch === '[') depth += 1
      else if (ch === ']') depth -= 1
      cursor += 1
    }
    blocks.push(text.slice(start + 1, cursor - 1))
    index = cursor
  }
  return blocks
}

/**
 * 取出 defineTool 选项里的 `parameters:` 段（到下一个 `output:` 之前）。
 *
 * 只查这一段：`output.schema` 用的是**值** schema DSL，其 oneOf 变体允许
 * `required: true`（workspace/inspect 的输出一直这么写且工作正常）。
 *
 * @param {string} text
 * @returns {string}
 */
function parametersSection(text) {
  const start = text.indexOf('parameters:')
  if (start === -1) return ''
  const end = text.indexOf('output:', start)
  return end === -1 ? text.slice(start) : text.slice(start, end)
}

/**
 * 工具目录里不是「工具定义」的纯函数模块：没有 defineTool，不该被 DSL 校验，
 * 但也不能被当成"漏登记的工具"。新增这类文件要写进这里并说明用途。
 */
const NON_TOOL_FILES = new Set([
  // 单位规划：同族换算系数与跨族拒绝，被 plot / diagnose 共用
  'unit-plan.js',
  // 率定/模拟/评估三个工具的共享外壳与 schema 片段：不是工具本身，被三者共用
  'run-tool.js',
  'run-schemas.js',
  // 模型图谱的离线指南/示例数据：不是工具本身，被 model-graph.js 共用
  'graph-guide.js',
  // 图谱诊断的纯函数格式化：被 model-graph.logic.js 共用（graphDiagnosis/graphError）
  'graph-diagnosis.js',
])

/** 参与检查的工具文件（带包前缀，避免两个包同名文件互相掩盖）。 */
const files = TOOLS_DIRS.flatMap((dir) =>
  readdirSync(dir)
    .filter((name) => name.endsWith('.js') && !name.endsWith('.logic.js') && !NON_TOOL_FILES.has(name))
    .map((name) => ({ label: `${basename(dirname(dir))}/${name}`, path: join(dir, name) })),
)

test('工具文件存在（扫描逻辑未失效）', () => {
  assert.ok(files.length >= 5, `应至少 5 个工具文件，实际 ${files.length}`)
})

for (const { label: file, path: filePath } of files) {
  test(`${file}：oneOf 变体内不得出现 required（DSH DSL 会整体拒收该工具）`, () => {
    const text = parametersSection(readFileSync(filePath, 'utf8'))
    const offenders = oneOfBlocks(text)
      .filter((block) => /\brequired\s*:/.test(block))
      .map((block) => block.trim().slice(0, 120))
    assert.deepEqual(
      offenders,
      [],
      `这些 oneOf 变体里出现了 required，必须删掉（必填性写在外层）：\n${offenders.join('\n---\n')}`,
    )
  })

  test(`${file}：属性级 required 必须是布尔，不得写成数组`, () => {
    const text = parametersSection(readFileSync(filePath, 'utf8'))
    // JSON-Schema 风格 `required: ['a','b']` 在参数 DSL 里不合法
    assert.doesNotMatch(text, /required\s*:\s*\[/, 'required 不能是数组（应写成属性上的 required: true）')
  })
}

/* ------------------------------------------------------------------ *
 * 运行时校验：真正构造工具定义，喂给镜像出来的 DSH DSL 校验器
 * ------------------------------------------------------------------ */

/**
 * 找当前机器的 DSH 安装里的真实 `schema.js`（用于防止镜像漂移）。
 *
 * 找不到就返回 null（CI/其它平台没有安装 DSH），由调用方 skip。
 *
 * @returns {string|null}
 */
function findDshSchemaFile() {
  const candidates = [
    // macOS 应用包
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked',
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar',
  ]
  const relative = 'dsh/node_modules/@deepseek-ai/dsh-tools/lib/types/schema.js'
  // asar 内文件不能直接 readFileSync，先看用户 profile 里有没有解出来的副本。
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  if (home !== '') {
    const unpacked = join(home, '.dsh', 'tools', relative)
    if (existsSync(unpacked)) return unpacked
  }
  for (const base of candidates) {
    const direct = join(base, relative)
    if (existsSync(direct)) return direct
  }
  return null
}

/**
 * 每个工具文件导出的 `createXxxToolDefinition` 名字 → 需要的最小假 deps。
 *
 * 只要求「能构造出定义」，不执行 `execute`：这里查的是 schema 形状。
 */
/**
 * 每个工具文件的「工厂函数名 + 最小依赖」。
 *
 * 这里没法自动发现工厂名（约定之外还有依赖形状），但**必须**在末尾加一条守卫：
 * 扫描 `src/packages/<pkg>/tools/*.js`，凡是没登记的工具文件就直接失败——
 * 早先靠人肉维护，结果 `hydrodataset` 三个工具里有两次漏加（真机整包消失）。
 */
const DEFINITION_FACTORIES = [
  ['hydroutils/workspace.js', 'createWorkspaceToolDefinition', { io: {}, config: {}, env: {} }],
  ['hydroutils/inspect.js', 'createInspectToolDefinition', {}],
  ['hydroutils/diagnose.js', 'createDiagnoseToolDefinition', {}],
  ['hydroutils/plot.js', 'createPlotToolDefinition', {}],
  ['hydroutils/convert.js', 'createConvertToolDefinition', {}],
  ['hydroutils/qc.js', 'createQcToolDefinition', { config: {}, env: {}, artifacts: {} }],
  ['hydrodataset/dataset.js', 'createDatasetToolDefinition', { config: {}, io: {} }],
  ['hydrodataset/catalog.js', 'createCatalogToolDefinition', { config: {}, io: {}, invoke: async () => ({}) }],
  ['hydrodataset/series.js', 'createSeriesToolDefinition', { config: {}, io: {}, artifacts: {}, invoke: async () => ({}) }],
  ['hydromodel/model.js', 'createModelToolDefinition', { config: {}, env: {}, paths: {} }],
  ['hydromodel/model-graph.js', 'createModelGraphToolDefinition', { handle: async () => ({}) }],
  ['hydromodel/calibrate.js', 'createCalibrateToolDefinition', { config: {}, env: {}, paths: {} }],
  ['hydromodel/simulate.js', 'createSimulateToolDefinition', { config: {}, env: {}, paths: {} }],
  ['hydromodel/evaluate.js', 'createEvaluateToolDefinition', { config: {}, env: {}, paths: {} }],
]

test('所有工具文件都必须登记在上面（漏登 = 没被真机 DSL 校验过）', () => {
  /** @type {string[]} */
  const registered = DEFINITION_FACTORIES.map(([label]) => String(label))
  /** @type {string[]} */
  const onDisk = []
  for (const pkg of readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
    if (pkg.isDirectory() !== true) continue
    const toolsDir = join(PACKAGES_DIR, pkg.name, 'tools')
    let entries
    try {
      entries = readdirSync(toolsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isFile() !== true || entry.name.endsWith('.logic.js') || entry.name.endsWith('.test.mjs')) continue
      if (entry.name === 'dataspec-params.js' || entry.name === 'dataspec-roots.js') continue
      if (NON_TOOL_FILES.has(entry.name)) continue
      onDisk.push(`${pkg.name}/${entry.name}`)
    }
  }
  const missing = onDisk.filter((item) => registered.includes(item) === false)
  assert.deepEqual(missing, [], `这些工具文件没有被 DEFINITION_FACTORIES 覆盖：${missing.join(', ')}`)
})

for (const [label, factoryName, deps] of DEFINITION_FACTORIES) {
  test(`${label}：parameters 与 output.schema 都必须落在 DSH 值 schema DSL 内`, async () => {
    const modulePath = `../src/packages/${label.replace('/', '/tools/')}`
    const mod = await import(modulePath)
    const factory = mod[factoryName]
    assert.equal(typeof factory, 'function', `${label} 必须导出 ${factoryName}`)
    const definition = factory(deps)
    assert.equal(typeof definition.name, 'string')
    assertDshParameterMap(definition.parameters, `${definition.name}.parameters`)
    assertDshSchema(definition.output?.schema, `${definition.name}.output.schema`)
  })
}

test('镜像校验器自身：认识的键通过，不认识的键被抓出来', () => {
  // 正例：四种节点形态 + 属性级 required
  assertDshSchema({
    type: 'object',
    additionalProperties: false,
    properties: {
      a: { type: 'string', required: true, description: 'ok' },
      b: { oneOf: [{ type: 'null' }, { type: 'array', items: { type: 'string' } }] },
      c: { type: 'json' },
    },
  })
  // 反例：DSH 不认识的数组约束
  assert.throws(
    () => assertDshSchema({ type: 'array', items: { type: 'string' }, minItems: 2 }),
    /minItems 不被 DSH 值 schema DSL 支持/,
  )
  // 反例：object 不写 additionalProperties
  assert.throws(
    () => assertDshSchema({ type: 'object', properties: {} }),
    /additionalProperties 必须显式写明/,
  )
  // 反例：required 写成数组
  assert.throws(
    () => assertDshSchema({ type: 'object', additionalProperties: false, properties: { a: { type: 'string', required: ['x'] } } }),
    /required 只能是 true/,
  )
})

test('镜像表与真实 DSH 编译器一致（找不到 DSH 安装则跳过）', async () => {
  const schemaFile = findDshSchemaFile()
  if (schemaFile === null) {
    // CI 上没有 DSH 安装；本镜像的准确性由上面的正/反例测试保底。
    return
  }
  const source = readFileSync(schemaFile, 'utf8')
  /** 取出 `assertAuthorKeys(input, path, [...authorKeys, 'a', 'b'])` 里的字面键 */
  const groups = [...source.matchAll(/assertAuthorKeys\(input, path, \[([^\]]*)\]\)/g)].map((match) =>
    [...match[1].matchAll(/'([a-z]+)'/g)].map((item) => item[1]).filter((key) => key !== 'required'),
  )
  assert.ok(groups.length >= 4, '真实 schema.js 里应能找到多处 allowed-key 列表')
  const upstream = new Set(groups.flat())
  const mirrored = new Set([
    ...DSH_NODE_KEYS.oneOf,
    ...DSH_NODE_KEYS.object,
    ...DSH_NODE_KEYS.array,
    ...DSH_NODE_KEYS.scalar,
    ...DSH_NODE_KEYS.json,
  ])
  const missing = [...mirrored].filter((key) => !upstream.has(key))
  assert.deepEqual(missing, [], `这些键本地镜像里有、上游没有：${missing.join(', ')}`)
})
