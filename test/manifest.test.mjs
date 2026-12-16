// @ts-check
/**
 * 清单自检：只做「文件与清单层面」的静态校验，不 import src/ 下任何文件。
 *
 * 为什么不能 import src/：
 *   src/config.js 依赖 @deepseek-ai/schemastery，仓库无 node_modules，
 *   import 会直接失败。因此这里全部基于 node:fs / node:path 读取文本与元数据。
 *
 * 运行：node --test test/
 * 环境：Node >= 22（使用 import.meta.dirname）
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

/** 仓库根目录 = 本文件所在目录的上一级。 */
const ROOT = path.resolve(import.meta.dirname, '..')

/** 解析为用户可读的相对路径（报错时用）。 */
const rel = (abs) => path.relative(ROOT, abs) || '.'

/** 目标是否为存在的目录。 */
function isDir(relPath) {
  try {
    return fs.statSync(path.join(ROOT, relPath)).isDirectory()
  } catch {
    return false
  }
}

/** 目标是否为存在的普通文件。 */
function isFile(relPath) {
  try {
    return fs.statSync(path.join(ROOT, relPath)).isFile()
  } catch {
    return false
  }
}

/** 读取文本，缺失时给出清晰断言错误。 */
function readText(relPath) {
  const abs = path.join(ROOT, relPath)
  assert.ok(fs.existsSync(abs), `缺少文件：${relPath}`)
  return fs.readFileSync(abs, 'utf8')
}

/** 读取并解析 JSON，语法错误时给出清晰断言错误。 */
function readJson(relPath) {
  const text = readText(relPath)
  try {
    return JSON.parse(text)
  } catch (error) {
    assert.fail(`${relPath} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** package.json 只解析一次。 */
let pkgCache
function pkg() {
  if (pkgCache === undefined) pkgCache = readJson('package.json')
  return pkgCache
}

/** 断言某值是「非空字符串」。 */
function assertNonEmptyString(value, label) {
  assert.equal(typeof value, 'string', `${label} 必须是字符串`)
  assert.ok(value.trim().length > 0, `${label} 不能是空字符串`)
}

/* ------------------------------------------------------------------ *
 * 1. package.json
 * ------------------------------------------------------------------ */

test('package.json 是合法 JSON 对象', () => {
  const value = pkg()
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'package.json 顶层必须是对象')
})

test("package.json: name 是 'dsh-hydrosystem'", () => {
  assert.equal(pkg().name, 'dsh-hydrosystem')
})

test("package.json: type 是 'module'", () => {
  assert.equal(pkg().type, 'module')
})

test('package.json: dsh.bundle.patch 存在且指向真实文件', () => {
  const patch = pkg().dsh?.bundle?.patch
  assertNonEmptyString(patch, 'dsh.bundle.patch')
  const target = patch.replace(/^\.\//, '')
  assert.ok(isFile(target), `dsh.bundle.patch 指向的文件不存在：${target}`)
})

/* ---- 版本范围自检：只支持 `>=` / `<` 空格分隔的比较器，足够覆盖清单写法 ---- */

/** 把版本字符串拆成主.次.补丁与预发布标识数组。 */
function parseVersion(version) {
  const [core, prerelease = ''] = version.split('-')
  const nums = core.split('.').map((part) => {
    assert.match(part, /^\d+$/, `版本号格式不对：${version}`)
    return Number(part)
  })
  assert.equal(nums.length, 3, `版本号必须是 主.次.补丁：${version}`)
  return { nums, pre: prerelease === '' ? [] : prerelease.split('.') }
}

/** 按 semver 2.0 的优先级比较两个版本（预发布版低于同号正式版）。 */
function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (let i = 0; i < 3; i++) {
    if (a.nums[i] !== b.nums[i]) return a.nums[i] < b.nums[i] ? -1 : 1
  }
  if (a.pre.length === 0 || b.pre.length === 0) {
    if (a.pre.length === b.pre.length) return 0
    return a.pre.length === 0 ? 1 : -1
  }
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    if (i >= a.pre.length) return -1
    if (i >= b.pre.length) return 1
    const av = a.pre[i]
    const bv = b.pre[i]
    if (av === bv) continue
    const aNum = /^\d+$/.test(av)
    const bNum = /^\d+$/.test(bv)
    if (aNum && bNum) return Number(av) < Number(bv) ? -1 : 1
    if (aNum !== bNum) return aNum ? -1 : 1
    return av < bv ? -1 : 1
  }
  return 0
}

/** version 是否满足 `>=lower <upper` 形式的范围（与 DSH 的 includePrerelease 对应）。 */
function satisfiesRange(version, range) {
  const parts = range.trim().split(/\s+/)
  assert.ok(parts.length > 0, '版本范围不能为空')
  return parts.every((part) => {
    const match = /^(>=|>|<=|<|=)(.+)$/.exec(part)
    assert.ok(match, `无法解析版本范围：${part}`)
    const cmp = compareVersions(version, match[2])
    switch (match[1]) {
      case '>': return cmp > 0
      case '>=': return cmp >= 0
      case '<': return cmp < 0
      case '<=': return cmp <= 0
      default: return cmp === 0
    }
  })
}

test('package.json: DSH 兼容范围写在顶层 engines.dsh', () => {
  assertNonEmptyString(pkg().engines?.dsh, 'engines.dsh')
  assert.equal(pkg().dsh?.engines, undefined, 'dsh.engines 不会被 DSH 读取；兼容范围必须写在顶层 engines.dsh')
})

test('package.json: engines.dsh 同时覆盖 0.2.2 与 0.3.x', () => {
  const range = pkg().engines?.dsh
  assertNonEmptyString(range, 'engines.dsh')
  for (const version of ['0.2.2-rc.1', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0']) {
    assert.ok(satisfiesRange(version, range), `engines.dsh=${range} 应接受 ${version}`)
  }
  for (const version of ['0.2.1', '0.2.2-0', '0.3.1-rc.1', '0.4.0']) {
    assert.ok(!satisfiesRange(version, range), `engines.dsh=${range} 不应接受 ${version}`)
  }
})

/* ------------------------------------------------------------------ *
 * 2. exports 与 files
 * ------------------------------------------------------------------ */

test('exports 中每个指向具体文件的条目都存在于磁盘', () => {
  const exportsField = pkg().exports
  assert.ok(exportsField !== null && typeof exportsField === 'object', 'package.json 必须声明 exports 对象')

  const concrete = []
  for (const [key, value] of Object.entries(exportsField)) {
    assertNonEmptyString(value, `exports["${key}"]`)
    assert.ok(value.startsWith('./'), `exports["${key}"] 必须以 "./" 开头，实际：${value}`)
    if (value.includes('*')) continue // 通配条目由下一条测试覆盖
    concrete.push([key, value])
  }

  assert.ok(concrete.length > 0, 'exports 里至少应有一个指向具体文件的条目')

  const missing = concrete.filter(([, value]) => !isFile(value.slice(2))).map(([key, value]) => `${key} -> ${value}`)
  assert.deepEqual(missing, [], `exports 指向的文件缺失：\n${missing.join('\n')}`)
})

test('exports 通配条目对应的 locale/ 目录存在', () => {
  const exportsField = pkg().exports
  const wildcardEntries = Object.entries(exportsField).filter(([, value]) => String(value).includes('*'))
  assert.ok(wildcardEntries.length > 0, 'exports 应当声明 locale 通配条目（./locale/*.json）')

  for (const [key, value] of wildcardEntries) {
    // 取通配部分之前的目录前缀：./locale/*.json -> locale
    const prefix = String(value).slice(2).split('*')[0].replace(/\/$/, '')
    assert.ok(prefix.length > 0, `exports["${key}"] 通配条目必须有静态目录前缀`)
    assert.ok(isDir(prefix), `exports["${key}"] 通配条目对应的目录不存在：${prefix}/`)
  }
})

test('files 中每个非通配条目都存在', () => {
  const files = pkg().files
  assert.ok(Array.isArray(files), 'package.json 必须声明 files 数组')

  const concrete = files.filter((entry) => {
    assertNonEmptyString(entry, 'files 条目')
    return !entry.includes('*')
  })
  assert.ok(concrete.length > 0, 'files 里至少应有一个非通配条目')

  const missing = concrete.filter((entry) => !fs.existsSync(path.join(ROOT, entry)))
  assert.deepEqual(missing, [], `files 声明的条目缺失：\n${missing.join('\n')}`)
})

/* ------------------------------------------------------------------ *
 * 3. locale 元数据
 * ------------------------------------------------------------------ */

for (const lang of ['en', 'zh']) {
  test(`locale/${lang}.json 是合法 JSON 且 meta 完整`, () => {
    const file = `locale/${lang}.json`
    const data = readJson(file)
    assert.ok(data !== null && typeof data === 'object', `${file} 顶层必须是对象`)
    assert.ok(data.meta !== null && typeof data.meta === 'object', `${file} 缺少 meta 对象`)

    assertNonEmptyString(data.meta.title, `${file} 的 meta.title`)
    assertNonEmptyString(data.meta.description, `${file} 的 meta.description`)
    assertNonEmptyString(data.meta.detail, `${file} 的 meta.detail`)

    const detail = data.meta.detail.replace(/^\.\//, '')
    assert.ok(isFile(detail), `${file} 的 meta.detail 指向的文件不存在：${detail}`)
  })
}

/* ------------------------------------------------------------------ *
 * 4. icon.svg
 * ------------------------------------------------------------------ */

test('icon.svg 存在、体积合规且内容是 SVG', () => {
  const size = (() => {
    try {
      return fs.statSync(path.join(ROOT, 'icon.svg')).size
    } catch {
      return -1
    }
  })()
  assert.ok(size >= 0, '缺少文件：icon.svg')
  assert.ok(size > 0, 'icon.svg 不能是空文件')
  assert.ok(size < 262144, `icon.svg 体积过大：${size} 字节（上限 262144）`)

  const text = readText('icon.svg')
  assert.ok(startsAsSvg(text), 'icon.svg 内容必须以 <svg 开头（允许前置 XML 声明或注释）')
})

/**
 * 判断文本在去掉前导空白、XML 声明与注释之后是否以 `<svg` 开头。
 * @param {string} text
 * @returns {boolean}
 */
function startsAsSvg(text) {
  let rest = text.replace(/^\s+/, '')
  const declaration = /^<\?xml[\s\S]*?\?>/i.exec(rest)
  if (declaration) rest = rest.slice(declaration[0].length)

  for (;;) {
    const comment = /^\s*<!--[\s\S]*?-->/.exec(rest)
    if (!comment) break
    rest = rest.slice(comment[0].length)
  }

  return rest.replace(/^\s+/, '').toLowerCase().startsWith('<svg')
}

/* ------------------------------------------------------------------ *
 * 5. cordis.patch.yml
 * ------------------------------------------------------------------ */

test('cordis.patch.yml 包含必需的 Loader 行要素', () => {
  const text = readText('cordis.patch.yml')

  assert.ok(text.includes('- insert:'), "cordis.patch.yml 缺少 '- insert:' 行")
  assert.ok(text.includes('id: hydrosystem'), "cordis.patch.yml 缺少 'id: hydrosystem'")
  assert.ok(text.includes("name: 'dsh-hydrosystem'"), "cordis.patch.yml 缺少 \"name: 'dsh-hydrosystem'\"")

  // patch 用 dshHomePath（跨版本可用）；dshPath 在 0.2.2 系列的 patch 上下文里
  // 并不存在，插件代码另有兜底（见 src/config.js 的 defaultRoots）。
  const helperCount = text.split('!!js dshHomePath(').length - 1
  assert.equal(helperCount, 3, `cordis.patch.yml 应包含 3 处 '!!js dshHomePath('，实际 ${helperCount} 处`)

  for (const category of ['data', 'state', 'cache']) {
    const pattern = new RegExp(`!!js dshHomePath\\(\\s*'${category}'`)
    assert.match(text, pattern, `cordis.patch.yml 缺少 ${category} 路径：!!js dshHomePath('${category}', ...)`)
  }

  assert.ok(
    !/!!js\s+dshPath\(/.test(text),
    '不应使用 !!js dshPath(...)：该助手在部分已发布版本的 patch 上下文中不可用',
  )
})

/* ------------------------------------------------------------------ *
 * 6. UTF-8 BOM 全仓扫描
 * ------------------------------------------------------------------ */

/** 参与 BOM 扫描的扩展名。 */
const SCAN_EXTENSIONS = new Set(['.js', '.mjs', '.json', '.yml', '.md', '.svg'])
/**
 * 不进入的目录。
 *
 * `.tmp` / `.smoke-p4` / `.dsh-hydrosystem` 是测试与联调运行期创建又删除的临时目录：
 * `node --test` 并行跑多个测试文件时，本用例会在别人清理目录的瞬间读到 ENOENT
 * （与文件内容无关的竞态）。这些目录不进版本库，也不该参与"仓库文本"扫描。
 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.tmp', '.smoke-p4', '.dsh-hydrosystem',
])

/**
 * 递归收集待扫描文件。
 * @param {string} dir
 * @param {string[]} [out]
 * @returns {string[]}
 */
function collectScannedFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) collectScannedFiles(abs, out)
    else if (entry.isFile() && SCAN_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) out.push(abs)
  }
  return out
}

test('仓库内文本文件都没有 UTF-8 BOM', () => {
  const files = collectScannedFiles(ROOT)
  assert.ok(files.length > 0, '没有扫描到任何文本文件，扫描逻辑可能失效')

  const offenders = []
  for (const abs of files) {
    const head = fs.readFileSync(abs).subarray(0, 3)
    if (head.length === 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) offenders.push(rel(abs))
  }

  assert.deepEqual(offenders, [], `以下文件带 UTF-8 BOM，必须去掉：\n${offenders.join('\n')}`)
})

/* ------------------------------------------------------------------ *
 * 7. src/ 下每个 .js 首行 // @ts-check
 * ------------------------------------------------------------------ */

/**
 * 递归收集 src/ 下的 .js 文件（跳过 src/packages/<pkg>/python 这类 Python 目录）。
 * @param {string} dir
 * @param {string[]} [out]
 * @returns {string[]}
 */
function collectSrcJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'python') continue
      collectSrcJsFiles(abs, out)
    } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.js') {
      out.push(abs)
    }
  }
  return out
}

test('src/ 下每个 .js 文件第一行都是 // @ts-check', () => {
  assert.ok(isDir('src'), '缺少目录：src/')
  const files = collectSrcJsFiles(path.join(ROOT, 'src'))
  assert.ok(files.length > 0, 'src/ 下没有扫描到 .js 文件')

  const offenders = []
  for (const abs of files) {
    const firstLine = fs.readFileSync(abs, 'utf8').split('\n', 1)[0].replace(/\r$/, '')
    if (firstLine.trim() !== '// @ts-check') offenders.push(`${rel(abs)}: ${JSON.stringify(firstLine)}`)
  }

  assert.deepEqual(offenders, [], `以下 .js 文件缺少首行 // @ts-check：\n${offenders.join('\n')}`)
})
