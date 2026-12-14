// @ts-check
/**
 * tools/catalog.js — `hydro_catalog` 的**注册层**（specs/12 §2.1）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ action, dataset, gageIds?, stationIds?, variables?, unit?, limit? }` |
 * | 输出 | 七个分支（`oneOf` + `const` 判别），字段与 `catalog.logic.js` 整形结果一一对应 |
 * | 边界 | **只读**：不落产物、不改登记表、不建目录 → 七个 action 全部 `isConcurrencySafe: true` |
 *
 * Schema 约定同 `dataset.js`（都是踩过坑的硬约束）：
 *   1. `required` 只写在属性里或顶层数组，**绝不写进 `oneOf` 分支内部**；
 *   2. 数组节点只能有 `type` + `items`（DSH 值 schema DSL 不支持 `minItems`）；
 *   3. `additionalProperties` 必须是布尔，不能是对象；
 *   4. 每个分支 `additionalProperties:false`，字段漏写会立刻暴露。
 *
 * 业务判断全在 `./catalog.logic.js`（零 DSH import，零依赖单测可跑）。
 *
 * @module dsh-hydrosystem/packages/hydrodataset/tools/catalog
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { DECISION_GUIDE } from '../../../data/guidance.js'

import {
  CATALOG_ACTIONS,
  CATALOG_CONCURRENCY,
  handleCatalogAction,
} from './catalog.logic.js'

/**
 * @typedef {import('./catalog.logic.js').CatalogDeps} CatalogDeps
 */

const HINTS_PROPERTY = {
  type: 'array',
  items: { type: 'string' },
  required: true,
  description: '下一步可执行的提示（中文，一句话一条）；无提示时为空数组。',
}

const DATASET_PROPERTY = {
  type: 'string',
  required: true,
  description: '已登记的数据集 id（用 hydro_dataset {action:"list"} 查看）。',
}

const ACTION_PROPERTY = {
  type: 'string',
  enum: [...CATALOG_ACTIONS],
  required: true,
  description:
    'object_ids（流域/站点 id 列表）/ attributes（属性列）/ area（面积 km²）/ mean_prcp（年均降水）/ '
    + 'station_info（站点映射，仅 station）/ tg_info（河网拓扑，仅 tghydro）/ crd_info（水库信息，仅 crd）。',
}

/** 可空数字。 */
function nullableNumber() {
  return { oneOf: [{ type: 'number' }, { type: 'null' }] }
}

/** 可空字符串。 */
function nullableString() {
  return { oneOf: [{ type: 'string' }, { type: 'null' }] }
}

/** 字符串数组。 */
function stringArray() {
  return { type: 'array', items: { type: 'string' } }
}

/** 字符串 → 值 的松散映射（单位表、属性行）。 */
function looseMap() {
  return { type: 'object', additionalProperties: true }
}

/* ------------------------------------------------------------------ *
 * 输出分支
 * ------------------------------------------------------------------ */

const OBJECT_IDS_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'object_ids', required: true },
    dataset: { type: 'string', required: true },
    idKind: {
      type: 'string',
      enum: ['basin', 'station', 'reservoir'],
      required: true,
      description: '这些 id 的含义：basin=流域、station=站点、reservoir=水库。',
    },
    ids: { ...stringArray(), required: true },
    total: { type: 'integer', required: true },
    truncated: { type: 'boolean', required: true },
    groups: { type: 'array', items: {
      type: 'object', additionalProperties: false, properties: {
        field: { type: 'string', required: true },
        options: { type: 'array', required: true, items: {
          type: 'object', additionalProperties: false, properties: {
            value: { type: 'string', required: true }, label: { type: 'string', required: true },
            ids: { ...stringArray(), required: true },
          },
        } },
      },
    } },
    hints: HINTS_PROPERTY,
  },
}

const ATTRIBUTES_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'attributes', required: true },
    dataset: { type: 'string', required: true },
    gageIds: { ...stringArray(), required: true },
    variables: { ...stringArray(), required: true },
    units: { ...looseMap(), required: true, description: '变量 → 单位；上游没给单位时该变量不出现。' },
    data: {
      type: 'array',
      required: true,
      description: '每个流域一行；attrs 里是请求的属性列。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          basinId: { type: 'string', required: true },
          attrs: { ...looseMap(), required: true },
        },
      },
    },
    hints: HINTS_PROPERTY,
  },
}

const AREA_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'area', required: true },
    dataset: { type: 'string', required: true },
    data: {
      type: 'array',
      required: true,
      description: '面积固定为 km²（上游 read_area 的定义）。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          basinId: { type: 'string', required: true },
          area_km2: { ...nullableNumber(), required: true },
        },
      },
    },
    hints: HINTS_PROPERTY,
  },
}

const MEAN_PRCP_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'mean_prcp', required: true },
    dataset: { type: 'string', required: true },
    unit: { type: 'string', required: true },
    converted: {
      type: 'boolean',
      required: true,
      description: '上游是否真的做了单位换算。false 表示返回值量纲来自数据文件本身（caravan 族恒 false）。',
    },
    data: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          basinId: { type: 'string', required: true },
          mean_prcp: { ...nullableNumber(), required: true },
        },
      },
    },
    hints: HINTS_PROPERTY,
  },
}

const STATION_INFO_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'station_info', required: true },
    dataset: { type: 'string', required: true },
    stations: {
      type: 'array',
      required: true,
      description: '一行 = 一对（站点, 流域）映射；同一站点可出现在多个流域。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          name: { ...nullableString(), required: true },
          lat: { ...nullableNumber(), required: true },
          lon: { ...nullableNumber(), required: true },
          basinId: { type: 'string', required: true },
        },
      },
    },
    total: { type: 'integer', required: true },
    hints: HINTS_PROPERTY,
  },
}

const TG_INFO_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'tg_info', required: true },
    dataset: { type: 'string', required: true },
    nodes: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        total: { type: 'integer', required: true },
        types: { ...looseMap(), required: true, description: '节点类型计数（outlet / source 等）。' },
      },
    },
    hints: HINTS_PROPERTY,
  },
}

const CRD_INFO_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'crd_info', required: true },
    dataset: { type: 'string', required: true },
    reservoirs: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          name: { ...nullableString(), required: true },
          capacity_m3: { ...nullableNumber(), required: true },
        },
      },
    },
    total: { type: 'integer', required: true },
    hints: HINTS_PROPERTY,
  },
}

/* ------------------------------------------------------------------ *
 * 工具定义
 * ------------------------------------------------------------------ */

/**
 * 构造工具定义（暴露出来给 schema 守卫测试直接校验，不经过 ctx）。
 *
 * @param {CatalogDeps} deps
 * @returns {any}
 */
export function createCatalogToolDefinition(deps) {
  return defineTool({
    name: 'hydro_catalog',
    description: [
      '读取已登记数据集的元数据：流域/站点 id、属性表、面积、年均降水、站点映射、河网拓扑、水库信息。',
      '',
      '七个动作（action），全部只读、不产生产物文件：',
      '- object_ids：该数据集有哪些流域/站点 id（先调它，再拿 id 去 hydro_series）。',
      '- attributes：取指定属性列（variables 必填）；未登记在 units info 的属性列上游会静默丢弃。',
      '- area / mean_prcp：面积（km²）与年均降水（专用 action，比 attributes 稳）。',
      '- station_info / tg_info / crd_info：站点映射、河网拓扑、水库信息（各自只在对应 reader 上可用）。',
      '',
      '典型流程：hydro_dataset {action:"list"} → hydro_catalog {action:"object_ids"} → '
      + 'hydro_series {action:"read_ts"} → hydro_diagnose / hydro_plot。',
      '',
      DECISION_GUIDE,
    ].join('\n'),
    parameters: {
      action: ACTION_PROPERTY,
      dataset: DATASET_PROPERTY,
      gageIds: {
        type: 'array',
        items: { type: 'string' },
        description:
          '流域 ID 数组。attributes / area / mean_prcp 可选（省略=全部，由插件先取 object_ids 物化）；'
          + '与 stationIds 不要同时给。',
      },
      stationIds: {
        type: 'array',
        items: { type: 'string' },
        description: '站点 ID 数组（站点类数据集用；与 gageIds 二选一）。',
      },
      variables: {
        type: 'array',
        items: { type: 'string' },
        description: 'attributes 必填：要取哪些属性列（如 ["area"] 或 ["area","p_mean"]）。',
      },
      unit: {
        type: 'string',
        enum: ['mm/d', 'mm/h', 'mm/3h', 'mm/8d', 'mm/M'],
        description: 'mean_prcp 的目标单位，默认 mm/d。',
      },
      limit: {
        type: 'integer',
        description: 'object_ids 可选：最多返回多少条 id（截断时 truncated=true，total 仍是真实总数）。',
      },
      includeBasinGroups: {
        type: 'boolean',
        description: 'object_ids 可选：返回本地发行包的原生水文分区，以及每个分区对应的流域编号。',
      },
    },
    output: {
      schema: {
        oneOf: [
          OBJECT_IDS_BRANCH,
          ATTRIBUTES_BRANCH,
          AREA_BRANCH,
          MEAN_PRCP_BRANCH,
          STATION_INFO_BRANCH,
          TG_INFO_BRANCH,
          CRD_INFO_BRANCH,
        ],
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    // 单一事实来源：并发标记只在 logic 层定义。
    isConcurrencySafe(args) {
      return CATALOG_CONCURRENCY[args.action] === true
    },
    async execute(args) {
      return handleCatalogAction(args, deps)
    },
  })
}

/**
 * 注册 `hydro_catalog` 工具。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {CatalogDeps} deps
 * @returns {() => void} 精确 disposer
 */
export function registerCatalogTool(ctx, deps) {
  const definition = createCatalogToolDefinition(deps)
  return ctx.tools.register(definition)
}
