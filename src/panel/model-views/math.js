// @ts-check
/**
 * LaTeX → HTML：用随包分发的 KaTeX 在 **Host 侧** 渲染。
 *
 * 为什么不在客户端渲染：面板客户端是零构建 IIFE，只能 `require('react')`，
 * 既装不了 npm 包也没有构建步骤，拿不到 `require.asset`。而宿主是普通 Node，
 * 可以直接载入 `vendor/katex/katex.min.cjs`（UMD 包改后缀，否则会被本包的
 * `"type":"module"` 当成 ESM 载入、导出一个空对象），一次渲染约 3 ms。
 *
 * 客户端因此只需要把 HTML 放上去，不必关心公式库、字体与 CSP。
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * `vendor/katex/` 的位置。从本文件出发向上两级到 `src/`，再向上到包根。
 * 用 `new URL(..., import.meta.url)` 解析，装到任何目录都能找得到。
 */
const VENDOR_DIR = fileURLToPath(new URL('../../../vendor/katex/', import.meta.url));

/** 可率定参数统一用这个类名，颜色由客户端 CSS 变量决定（跟随主题）。 */
export const PARAM_CLASS = 'hyd-param';

/**
 * @typedef {{ ok: true, html: string } | { ok: false, reason: string, code: string }} MathResult
 */

/**
 * KaTeX 的载入是懒加载且只做一次：
 * 一条公式都不渲染时（比如用户直接看图示）完全不碰这个 272 KB 的文件。
 *
 * @type {{ katex: any } | { error: Error } | null}
 */
let loaded = null;

/** 渲染结果缓存：同一串 LaTeX 在 10 个模型里可能重复出现，没必要重排。 */
const cache = new Map();

function loadKatex() {
  if (loaded !== null) return loaded;
  try {
    const require = createRequire(import.meta.url);
    // UMD 包，require 进来直接是 { renderToString, ... }
    const katex = require(join(VENDOR_DIR, 'katex.min.cjs'));
    if (!katex || typeof katex.renderToString !== 'function') {
      loaded = { error: new Error('katex.min.cjs 没有导出 renderToString') };
    } else {
      loaded = { katex };
    }
  } catch (error) {
    loaded = { error: /** @type {Error} */ (error) };
  }
  return loaded;
}

/**
 * 把 `x1`…`x6` 这类可率定参数在 LaTeX 里裹上强调样式。
 *
 * 用 `\htmlClass` 而不是 `\textcolor{#hex}`：颜色写在客户端的 CSS 变量里，
 * 深色主题下自动跟着换；写死 hex 会在深色面板上瞎一个颜色。KaTeX 的 HTML
 * 扩展默认被 strict 模式禁掉，所以 renderMath 里要 `strict:'ignore'` 且
 * `trust` 只放行 `\htmlClass` 这一个命令。已经包过的不重复包。
 *
 * @param {string} latex
 * @param {string[]} names 参数名（按长度降序匹配，避免 `x1` 命中 `x10` 的前缀）
 * @returns {string}
 */
export function colorizeParams(latex, names) {
  let out = String(latex === null || latex === undefined ? '' : latex);
  const list = Array.from(new Set((names || []).map(String).filter(Boolean)))
    .sort(function (a, b) { return b.length - a.length; });
  for (const name of list) {
    // 参数在 LaTeX 里可能写成 x1、x_1 或 x_{1}，三种都要认。
    const match = /^([A-Za-z]+)(\d+)$/.exec(name);
    const body = match
      ? '(?:' + match[1] + '(?:' + match[2] + '|_' + match[2] + '|_\\{' + match[2] + '\\}))'
      : name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // 已经包过就跳过（三种写法都要认），否则会套出两层 htmlClass
    const wrapPattern = new RegExp('\\\\htmlClass\\{' + PARAM_CLASS + '\\}\\{(?:' + body + ')\\}');
    if (wrapPattern.test(out)) continue;
    // 前后不能紧贴字母数字或反斜杠，避免把 x1 换成 xx1 的一部分、或撞到 \maxxx1
    const pattern = new RegExp('(?<![A-Za-z0-9\\\\])' + body + '(?![A-Za-z0-9])', 'g');
    out = out.replace(pattern, function (hit) {
      return '\\htmlClass{' + PARAM_CLASS + '}{' + hit + '}';
    });
  }
  return out;
}

/**
 * 渲染一条公式。
 *
 * 失败不抛错：调用方要的是「哪怕难看也要看得见」，所以返回 `{ok:false}`，
 * 由上层决定降级成原文还是别的。KaTeX 自己的语法错误也被接住。
 *
 * @param {string} latex
 * @param {{ params?: string[], displayMode?: boolean }} [options]
 * @returns {MathResult}
 */
export function renderMath(latex, options) {
  const source = String(latex === null || latex === undefined ? '' : latex);
  if (source.trim().length === 0) return { ok: false, code: 'EMPTY', reason: '公式是空的' };
  const params = (options && options.params) || [];
  const displayMode = !!(options && options.displayMode);
  const key = (displayMode ? 'D:' : 'I:') + JSON.stringify(params) + '|' + source;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  // Dynamic model graphs can submit new equations over the lifetime of the host.
  if (cache.size >= 256) cache.delete(cache.keys().next().value);

  const state = loadKatex();
  if ('error' in state) {
    const result = { ok: false, code: 'KATEX_UNAVAILABLE', reason: state.error.message };
    cache.set(key, result);
    return result;
  }
  const katex = state.katex;
  try {
    const html = katex.renderToString(colorizeParams(source, params), {
      throwOnError: false,
      displayMode,
      // Only accept the class used to highlight model parameters.
      trust: function (context) { return context.command === '\\htmlClass' && context.class === PARAM_CLASS; },
      strict: 'ignore',
      output: 'htmlAndMathml',
      maxSize: 40,
    });
    // throwOnError:false 会把语法错误画成红色的原文，而不是抛异常；
    // 这种「渲染成功但其实是错误块」的结果必须当失败处理，否则界面上会出现
    // 一段红色的 LaTeX 原文冒充公式。
    if (html.includes('katex-error')) {
      const failed = { ok: false, code: 'LATEX_ERROR', reason: 'LaTeX 解析失败：' + source.slice(0, 80) };
      cache.set(key, failed);
      return failed;
    }
    const result = { ok: true, html };
    cache.set(key, result);
    return result;
  } catch (error) {
    const result = {
      ok: false,
      code: 'LATEX_ERROR',
      reason: error instanceof Error ? error.message : String(error),
    };
    cache.set(key, result);
    return result;
  }
}

/** KaTeX 的样式表内容（由路由下发给客户端）。找不到就返回空串。 */
export async function readKatexCss() {
  const { readFile } = await import('node:fs/promises');
  return readFile(join(VENDOR_DIR, 'katex.min.css'), 'utf8');
}

/** 字体目录的绝对路径，供静态路由按文件名取文件。 */
export function katexFontDir() {
  return join(VENDOR_DIR, 'fonts');
}

/** 仅供测试：清空缓存与载入状态。 */
export function resetMathForTests() {
  loaded = null;
  cache.clear();
}

export { VENDOR_DIR, dirname };
