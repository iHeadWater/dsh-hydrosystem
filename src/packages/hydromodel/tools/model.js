// @ts-check
/**
 * tools/model.js — `hydro_model` 的**注册层**（specs/15 §2.1）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ action, model? }` |
 * | 输出 | 三个分支（`oneOf` + `const` 判别）：`list` / `describe` / `check` |
 * | 边界 | 全部只读，不落产物、不改环境 |
 *
 * Schema 约定（DSH 值 schema DSL 会**整包拒收**，踩过多次）：
 *   1. `required` 只写在属性里，绝不写进 `oneOf` 分支内部；
 *   2. 数组节点只能有 `type` + `items`（不支持 `minItems`）；
 *   3. `additionalProperties` 必须是布尔；
 *   4. 每个分支 `additionalProperties:false`。
 *
 * 业务判断全在 `./model.logic.js`（零 DSH import，可零依赖单测）。
 *
 * @module dsh-hydrosystem/packages/hydromodel/tools/model
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

import { DECISION_GUIDE } from '../../../data/guidance.js'
import {
  MODEL_ACTIONS,
  MODEL_CONCURRENCY,
  MODEL_DESCRIPTION_TAIL,
  handleModelAction,
} from './model.logic.js'

/**
 * 注入依赖（形状见 `model.logic.js`）。
 *
 * @typedef {object} ModelDeps
 * @property {any} config
 * @property {{status?: () => Promise<unknown>}} env
 * @property {{python?: string, script?: string}} paths
 * @property {(call: {python?: string, script: string, params: Record<string, unknown>, options?: Record<string, unknown>}) => Promise<{data?: unknown, warnings?: unknown}>} [invokePython]
 * @property {ReturnType<typeof import('../external-models.js').createExternalModels>} [externalModels]
 */

/* ------------------------------------------------------------------ *
 * 输出 schema 片段
 * ------------------------------------------------------------------ */

/** @type {Record<string, any>} */
const HINTS_PROPERTY = {
  type: 'array',
  items: { type: 'string' },
  description: '下一步提示：不知道该选哪个模型/算法时看这里。',
}

/** @type {Record<string, any>} */
const WARNINGS_PROPERTY = {
  type: 'array',
  items: { type: 'string' },
  description: '上游或插件给出的警告；空数组表示没有。',
}

const NULLABLE_STRING = { oneOf: [{ type: 'string' }, { type: 'null' }] }
const NULLABLE_INTEGER = { oneOf: [{ type: 'integer' }, { type: 'null' }] }

/** @param {string} action */
function commonBranch(action) {
  return {
    action: { type: 'string', const: action, required: true },
    hints: HINTS_PROPERTY,
  }
}

const LIST_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...commonBranch('list'),
    models: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true, description: '模型 id，直接用于 hydro_calibrate 的 model。' },
          timeUnits: { type: 'array', items: { type: 'string' } },
          modelRef: { type: 'string', description: '已接入模型的版本快照。' },
          version: { type: 'string' },
          nParams: { ...NULLABLE_INTEGER, required: true, description: '参数个数；不可率定的模型为 null。' },
          calibratable: { type: 'boolean', required: true, description: '能否直接率定。' },
          excludedReason: { ...NULLABLE_STRING, required: true, description: '不可率定的原因；可率定时为 null。' },
          summary: { type: 'string', required: true, description: '一句话说明。' },
        },
      },
      required: true,
    },
    algorithms: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          name: { type: 'string', required: true },
          params: { type: 'object', additionalProperties: true, required: true, description: '默认参数。' },
          summary: { type: 'string', required: true },
        },
      },
      required: true,
    },
    losses: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          maximize: { type: 'boolean', required: true, description: '是否越大越好（NSE/KGE/LOGNSE 为 true）。' },
          resolved: { type: 'string', required: true, description: '上游内部实际使用的目标函数名。' },
        },
      },
      required: true,
    },
  },
}

const DESCRIBE_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...commonBranch('describe'),
    timeUnits: { type: 'array', items: { type: 'string' } },
    model: { type: 'string', required: true },
    modelRef: { type: 'string' },
    version: { type: 'string' },
    nParams: { ...NULLABLE_INTEGER, required: true },
    calibratable: { type: 'boolean', required: true },
    excludedReason: { ...NULLABLE_STRING, required: true },
    parameters: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          unit: { type: 'string' },
          min: { type: 'number', required: true },
          max: { type: 'number', required: true },
        },
      },
      required: true,
    },
    warnings: WARNINGS_PROPERTY,
  },
}

const CHECK_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...commonBranch('check'),
    ready: { type: 'boolean', required: true, description: '必需依赖是否齐全。' },
    imports: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          ok: { type: 'boolean', required: true },
          optional: { type: 'boolean', required: true },
          problem: { ...NULLABLE_STRING, required: true },
        },
      },
      required: true,
    },
    missing: { type: 'array', items: { type: 'string' }, required: true, description: '缺失的必需依赖。' },
  },
}

/* ------------------------------------------------------------------ *
 * 工具定义
 * ------------------------------------------------------------------ */

/**
 * @param {ModelDeps} deps
 * @returns {any}
 */
export function createModelToolDefinition(deps) {
  return defineTool({
    name: 'hydro_model',
    description: [
      '查询率定能力：有哪些水文模型、哪些率定算法、哪些目标函数、某个模型的参数范围，以及率定依赖是否齐全。',
      '这是"模型选择"这一步的入口——用户说"能用哪些模型率定""这个模型有哪些参数"时用它。',
      MODEL_DESCRIPTION_TAIL,
      DECISION_GUIDE,
    ].join('\n\n'),
    parameters: {
      action: {
        type: 'string',
        enum: [...MODEL_ACTIONS],
        required: true,
        description: 'list（模型/算法/目标函数目录）/ describe（某模型的参数范围）/ check（依赖体检）。',
      },
      model: {
        type: 'string',
        description: 'describe 必填：模型 id（见 list 返回的 models[].id，例如 xaj / gr4j）。',
      },
      modelRef: { type: 'string', description: 'describe 时可指定已接入模型的完整快照标识。' },
    },
    output: {
      schema: { oneOf: [LIST_BRANCH, DESCRIBE_BRANCH, CHECK_BRANCH] },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    isConcurrencySafe(args) {
      return MODEL_CONCURRENCY[args.action] === true
    },
    async execute(args) {
      return handleModelAction(args, deps)
    },
  })
}

/**
 * 注册 `hydro_model` 工具。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {ModelDeps} deps
 * @returns {() => void} 精确 disposer
 */
export function registerModelTool(ctx, deps) {
  const definition = createModelToolDefinition(deps)
  return ctx.tools.register(definition)
}
