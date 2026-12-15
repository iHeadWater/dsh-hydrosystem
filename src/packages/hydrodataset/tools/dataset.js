// @ts-check
/**
 * tools/dataset.js — `hydro_dataset` 的**注册层**（specs/11）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ action, id?, path?, reader?, timeUnit?, basins?, dataset?, confirm?, kind? }` |
 * | 输出 | 六个分支（`oneOf`），字段与 `dataset.logic.js` 归一后的形状一一对应 |
 * | 边界 | 只登记/建骨架/下载，**不读数据内容、不复制数据、不删数据** |
 *
 * 全部业务判断都在 `./dataset.logic.js`（零 DSH import，零依赖单测可跑）；本文件
 * 只做参数 DSL、输出 JSON Schema、并发标记查表。
 *
 * Schema 约定（两条都是踩过坑的硬约束）：
 *   1. **`required` 只能写在属性里或顶层数组**，绝不写进 `oneOf` 分支内部
 *      （`test/tool-schema-dsl.test.mjs` 守着，违例会整包被 DSH 拒收）。
 *   2. `const` 用于分支判别；每个分支都 `additionalProperties:false`，
 *      这样分支字段漏写会立刻暴露，而不是静默放过。
 *
 * @module dsh-hydrosystem/packages/hydrodataset/tools/dataset
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { DECISION_GUIDE } from '../../../data/guidance.js'

import {
  DATASET_ACTIONS,
  DATASET_CONCURRENCY,
  handleDatasetAction,
} from './dataset.logic.js'
import { DATASET_KINDS, TIME_UNITS } from '../../../data/readers.js'
import { SURVEY_ACTIONS } from '../../../data/dataset-survey.js'

/**
 * 注入依赖（形状见 `dataset.logic.js` 的 `DatasetDeps`）。
 * @typedef {import('./dataset.logic.js').DatasetDeps} DatasetDeps
 */

const HINTS_PROPERTY = {
  type: 'array',
  items: { type: 'string' },
  required: true,
  description: '下一步可执行的提示（中文，一句话一条）；无提示时为空数组。',
}

const WARNINGS_PROPERTY = {
  type: 'array',
  items: { type: 'string' },
  required: true,
  description: '非致命警告（覆盖了旧登记、旧登记已损坏等）；无警告时为空数组。',
}

/** 可空字符串。 */
function nullableString() {
  return { oneOf: [{ type: 'string' }, { type: 'null' }] }
}

/** 可空整数。 */
function nullableInteger() {
  return { oneOf: [{ type: 'integer' }, { type: 'null' }] }
}

function nullableArtifact() {
  return { oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', required: true },
      path: { type: 'string', required: true },
    },
  }, { type: 'null' }] }
}

/** 可空字符串数组（`timeUnits` / `missing` 之类）。 */
function nullableStringArray() {
  return {
    oneOf: [
      { type: 'array', items: { type: 'string' } },
      { type: 'null' },
    ],
  }
}

/** 时间范围 `[start, end]`；未知为 null。 */
function nullableTimeRange() {
  return {
    oneOf: [
      // 只声明 items：DSH 值 schema DSL **不支持** minItems/maxItems，
      // 写了会让整个 hydrodataset 包装配失败（6 个动作一起消失）。
      // 长度恒为 2 由 logic 层保证（scanTimeseries 只会产出 [start, end]）。
      { type: 'array', items: { type: 'string' } },
      { type: 'null' },
    ],
  }
}

/**
 * 变量 → 单位表的 schema（宽表键不固定，故 `additionalProperties` 放开）。
 *
 * DSH 的 `additionalProperties` **只接受布尔**：写 `{type:'string'}` 会被
 * `defineTool` 拒收（整个包装配失败）。键名本来就是变量名（不可枚举），
 * 值的类型由 logic 层保证为字符串。
 */
function nullableVariableUnits() {
  return {
    oneOf: [
      { type: 'object', additionalProperties: true },
      { type: 'null' },
    ],
  }
}

/**
 * 逐流域覆盖摘要（specs/11 R27）：可用流域数 / 无可用观测期流域数。
 * 完整的逐流域 {start,end,source} 表落在登记表 basinCoverage，率定按流域取窗；
 * 工具返回体只给摘要，避免把几百个流域的明细塞进对话。
 */
function nullableCoverageSummary() {
  return {
    oneOf: [
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          coveredBasins: { type: 'integer', required: true, description: '有可用观测期的流域数。' },
          unusableBasins: { type: 'integer', required: true, description: '无可用观测期（官方标 NaN / 全缺测）的流域数，已排除出时间包络。' },
        },
      },
      { type: 'null' },
    ],
  }
}

/**
 * `registered` 摘要（register_local 与 download 共用同一形状）。
 * @returns {Record<string, any>}
 */
function registeredSummarySchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', required: true, description: '数据集 id。' },
      kind: { type: 'string', required: true, description: `数据集类别：${DATASET_KINDS.join(' / ')}。` },
      reader: { type: 'string', required: true, description: '使用的 reader 别名（构造上游 reader 类用）。' },
      origin: { type: 'string', enum: ['download', 'registered'], required: true, description: '数据来源：download（下载进插件数据目录）或 registered（登记别处已有目录）。' },
      path: { type: 'string', required: true, description: '数据目录绝对路径（只记录，未复制）。' },
      timeUnits: { ...nullableStringArray(), required: true, description: '时间步长列表；不需要步长的 reader 为 null。' },
      resolvedFrom: { ...nullableString(), required: true, description: '你给的原始路径；插件自动调整过数据根时才非 null。' },
      resolvedHow: { type: 'string', required: true, description: '数据根判定方式：as-given，或 ascend-N / descend-N（相对你给的路径上溯/下沉 N 层）。' },
      layoutVerified: { type: 'boolean', required: true, description: '是否用核对过的目录骨架验证过数据根（false 表示登记成功但不保证能直接读取）。' },
      ready: { type: 'boolean', required: true, description: '轻量就绪检查结果（目录 + attributes 表头）；不是数据完整性保证。' },
      basinCount: { ...nullableInteger(), required: true, description: '流域个数；拿不到时为 null（用 status 补扫）。' },
      timeRange: { ...nullableTimeRange(), required: true, description: '时间包络 [最早开始, 最晚结束]（逐流域推导）；拿不到时为 null。' },
      variables: { ...nullableVariableUnits(), required: true, description: '变量名 → 单位（来自 units info / 属性表 / 观测表头）；拿不到时为 null。' },
      coverage: { ...nullableCoverageSummary(), required: true, description: '逐流域覆盖摘要；未推导时为 null。' },
      missing: {
        type: 'array',
        items: { type: 'string' },
        required: true,
        description: '就绪检查发现的缺失项；ready 为 true 时是空数组。',
      },
    },
  }
}

/* ------------------------------------------------------------------ *
 * 六个输出分支
 * ------------------------------------------------------------------ */

const REGISTER_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'register_local', required: true },
    registered: { ...registeredSummarySchema(), required: true, description: '刚写入的登记摘要。' },
    warnings: WARNINGS_PROPERTY,
    hints: HINTS_PROPERTY,
  },
}

const CREATE_TEMPLATE_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'create_template', required: true },
    path: { type: 'string', required: true, description: '创建的目录绝对路径。' },
    timeUnit: { type: 'string', required: true, description: `生成的时间步长目录名（${TIME_UNITS.join(' / ')}）。` },
    structure: {
      type: 'array',
      items: { type: 'string' },
      required: true,
      description: '生成的骨架条目（相对路径）。',
    },
    rows: { type: 'integer', required: true, description: 'attributes.csv 预填的数据行数（只填 basin_id，area 留空待填）。' },
    hints: HINTS_PROPERTY,
  },
}

const LIST_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'list', required: true },
    items: {
      type: 'array',
      required: true,
      description: '已登记数据集（按 id 排序）。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true, description: '数据集 id。' },
          kind: { type: 'string', required: true, description: `数据集类别：${DATASET_KINDS.join(' / ')}。` },
          reader: { type: 'string', required: true, description: 'reader 别名。' },
          timeUnits: { ...nullableStringArray(), required: true, description: '时间步长列表；不需要步长的 reader 为 null。' },
          ready: { type: 'boolean', required: true, description: '本地文件当前是否通过就绪预检。' },
          path: { type: 'string', required: true, description: '数据目录绝对路径。' },
          layoutVerified: { type: 'boolean', required: true, description: '数据根是否经核对过的目录骨架验证过；false 表示登记成功但不保证能直接读取。' },
          basinCount: nullableInteger(),
          timeRange: { ...nullableTimeRange(), description: '时间包络；未知为 null。与 status 同源。' },
          variables: { ...nullableVariableUnits(), description: '变量 → 单位；未知为 null。' },
          readinessUnverified: { type: 'boolean', description: '缺少可核对的规则，读取状态待确认。' },
          hints: { type: 'array', items: { type: 'string' }, required: true, description: '该条目的提示（一般为空）。' },
        },
      },
    },
    total: { type: 'integer', required: true, description: '返回条目数（过滤后）。' },
    skippedCorrupt: { type: 'integer', required: true, description: '损坏而跳过的登记表数量；>0 时 hints 会说明。' },
    hints: HINTS_PROPERTY,
  },
}

const STATUS_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'status', required: true },
    dataset: {
      type: 'object',
      additionalProperties: false,
      required: true,
      description: '完整就绪检查结果。',
      properties: {
        id: { type: 'string', required: true, description: '数据集 id。' },
        kind: { type: 'string', required: true, description: `数据集类别：${DATASET_KINDS.join(' / ')}。` },
        reader: { type: 'string', required: true, description: 'reader 别名。' },
        path: { type: 'string', required: true, description: '数据目录绝对路径。' },
        timeUnits: { ...nullableStringArray(), required: true, description: '时间步长列表；不需要步长的 reader 为 null。' },
        variables: { ...nullableVariableUnits(), required: true, description: '变量 → 单位（公开数据集读观测表头/上游声明，自制读 units_info）；未知为 null。只展示真实变量，不据此判定能否率定。' },
        basinCount: { ...nullableInteger(), required: true, description: '流域个数；未知为 null。' },
        timeRange: { ...nullableTimeRange(), required: true, description: '时间包络 [最早开始, 最晚结束]（逐流域推导，永不写死）；未知为 null。' },
        coverage: { ...nullableCoverageSummary(), required: true, description: '逐流域覆盖摘要；未推导时为 null。' },
        ready: { type: 'boolean', required: true, description: '目录与必需文件是否齐备。' },
        missing: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description: '缺失项（数据目录 / attributes/attributes.csv / timeseries/）；空数组表示齐备。',
        },
        license: { ...nullableString(), required: true, description: '许可标识；未知为 null。' },
        resolvedFrom: { ...nullableString(), required: true, description: '你给的原始路径；插件调整过数据根时才非 null。' },
        resolvedHow: { type: 'string', required: true, description: '数据根判定方式：as-given，或 ascend-N / descend-N（相对你给的路径上溯/下沉 N 层）。' },
        layoutVerified: { type: 'boolean', required: true, description: '数据根是否经核对过的目录骨架验证过。' },
        preparedAt: { ...nullableString(), required: true, description: '数据准备/下载完成时间（ISO8601）；未知为 null。' },
        supportedActions: {
          type: 'object',
          additionalProperties: false,
          required: true,
          description: '这个数据集实际支持的 action（catalog 与 series 分开列）。按它选 action，不要试错。',
          properties: {
            catalog: {
              type: 'array',
              items: { type: 'string' },
              required: true,
              description: '可用的 hydro_catalog action；空数组表示该 reader 不支持元数据查询。',
            },
            series: {
              type: 'array',
              items: { type: 'string' },
              required: true,
              description: '可用的 hydro_series action；空数组表示该 reader 只能取元数据。',
            },
          },
        },
      },
    },
    hints: HINTS_PROPERTY,
  },
}

const REMOVE_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'remove', required: true },
    removed: { type: 'string', required: true, description: '被移除的登记 id。' },
    dataUntouched: { type: 'boolean', required: true, description: '仅移除登记时为 true。' },
    cleanupWarning: { type: 'string', description: '部分文件无法清理时，说明剩余目录。' },
    hints: HINTS_PROPERTY,
  },
}

const DOWNLOAD_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'download', required: true },
    dataset: { type: 'string', required: true, description: '要下载的公开数据集 id。' },
    downloaded: {
      type: 'object',
      additionalProperties: false,
      required: true,
      description: '下载结果；未确认时为全零占位（不是已下载）。',
      properties: {
        path: { type: 'string', required: true, description: '目标目录绝对路径。' },
        bytes: { type: 'integer', required: true, description: '写入字节数；未下载为 0。' },
        files: { type: 'integer', required: true, description: '写入文件数；未下载为 0。' },
        durationMs: { type: 'integer', required: true, description: '耗时毫秒；未下载为 0。' },
        zipPath: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          required: true,
          description: '压缩包绝对路径（插件自己断点续传的那份）；未下载为 null。',
        },
        resumedFrom: {
          type: 'integer',
          required: true,
          description: '本次从第几个字节继续（0 表示从头下载）。',
        },
        skipped: {
          type: 'boolean',
          required: true,
          description: 'true 表示压缩包已完整、本次没有下载，只做了校验与解压。',
        },
        archives: {
          type: 'integer',
          required: true,
          description: '本次下载的压缩包个数（下载后默认解压并删除压缩包以省磁盘）。',
        },
        extractedFiles: {
          type: 'integer',
          required: true,
          description: '从压缩包里解压出的文件数；没有压缩包时为 0。',
        },
      },
    },
    registered: {
      oneOf: [registeredSummarySchema(), { type: 'null' }],
      required: true,
      description: '下载成功后写入的登记摘要；未确认或不下载时为 null。',
    },
    requiresUserConsent: {
      type: 'boolean',
      required: true,
      description: 'true 表示还没下载：必须先向用户确认，再带 confirm:true 重新调用。',
    },
    estimatedBytes: { ...nullableInteger(), required: true, description: '预计下载体积（字节）；未知为 null。' },
    largeDownload: {
      type: 'boolean',
      required: true,
      description: '预估体积是否超过 1 GiB：为 true 时必须把体积与预计耗时原样告诉用户，不要替他决定。',
    },
    resumeSupported: {
      type: 'boolean',
      required: true,
      description: 'true 表示该数据集支持断点续传（插件自己按 Range 下载，中断后带 resume:true 可接着下）。',
    },
    hints: HINTS_PROPERTY,
  },
}

/* ------------------------------------------------------------------ *
 * 参数 DSL
 * ------------------------------------------------------------------ */

/**
 * 构造 `hydro_dataset` 的 DSH 工具定义（供注册层与静态检查复用）。
 *
 * 六个 action 共用一份平铺参数表（`action` 之外的都可选）：DSH 参数 DSL 不支持
 * 「按 action 条件必填」，把条件校验放在 logic 层能给出更准确的中文错误。
 *
 * @param {DatasetDeps} deps
 * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition}
 */
export function createDatasetToolDefinition(deps) {
  return defineTool({
    name: 'hydro_dataset',
    description: [
      '管理水文数据集登记（只记录路径，不复制数据）。',
      '',
      '支持以下动作（action）：',
      '- register_local：登记已有数据目录。自制数据需给 reader（如 selfmade/longterm/station/floodevent）与 timeUnit；',
      '  公开数据集（camels_us、caravan、lamuh_ce 等 27 个别名）可只给 id。',
      '- create_template：生成自制数据骨架（attributes/attributes.csv + timeseries/<unit>/）。',
      '- list / status：查看已登记数据集与就绪情况；status 会给出 basinCount 与近似时间范围。',
      '- remove：默认只移除登记。仅当用户明确要求删除插件数据根内的源文件时，才使用 deleteManagedFiles:true 和 confirm:true。外部数据目录禁止删除。',
      '- download：下载提供下载来源的公开数据集。不带 confirm:true 时不会下载，',
      '  只返回 requiresUserConsent 与预计体积——必须先把体积告诉用户并得到同意。',
      '- size：测量登记目录大小，单位字节。',
      '- basin_map：读取真实的流域边界或坐标，返回 GeoJSON 产物。缺少可靠空间信息时返回 unavailable。',
      '- check_integrity：按已核对的发行清单或本地目录约定检查文件与流域齐全性。没有可比对清单时返回 unverified。',
      '- check_usability：默认检查降水、潜在蒸散和径流，覆盖全部流域。可用 variables 选择数据集的时序变量，也可用 basinId 和 timeRange 复查一个流域。日序列可计算时给出最长连续有效时段（continuousUsableRange）。',
      '  可用 timeRange 指定日期范围，始终检查全部流域。完整逐流域报告可从 result 附带的 artifact 路径读取。',
      '',
      '典型流程：register_local → hydro_catalog 看流域/属性 → hydro_series 取时序 → hydro_diagnose / hydro_plot。',
      '',
      DECISION_GUIDE,
    ].join('\n'),
    parameters: {
      action: {
        type: 'string',
        enum: [...DATASET_ACTIONS],
        required: true,
        description: '要执行的动作。',
      },
      id: {
        type: 'string',
        description: '数据集 id（小写字母/数字/点/下划线/连字符，≤64 字符，如 my-basin-set）。register_local/status/remove 用。',
      },
      path: {
        type: 'string',
        description:
          '数据目录绝对路径（只记录，不复制、不创建）。register_local 对自制数据集必填；'
          + '公开数据集可省（默认 <datasetsDir>/<id>，必须已存在）。create_template 用它指定要创建的目录。',
      },
      reader: {
        type: 'string',
        description:
          'reader 别名：自制/外部数据必填（selfmade / longterm / station / tghydro / gages / grdc / '
          + 'rainfall / crd / rsvrinflow / forecast / floodevent）；公开数据集留空（自动取 id）。',
      },
      timeUnit: {
        type: 'string',
        enum: [...TIME_UNITS],
        description: `时间步长（注意大小写：${TIME_UNITS.join(' / ')}）。selfmade/longterm/floodevent 必填；`
          + '一个目录下有多个步长时改用 timeUnits。check_usability 与 basinId 同时给时，可指定复查步长。',
      },
      timeUnits: {
        type: 'array',
        items: { type: 'string', enum: [...TIME_UNITS] },
        description: '时间步长列表（同一数据集包含多个步长时用，如 ["3h","1D"]）。'
          + `可选值：${TIME_UNITS.join(' / ')}。与 timeUnit 同时给时按并集处理。`,
      },
      basins: {
        type: 'array',
        items: { type: 'string' },
        description: 'create_template 用：预填到 attributes.csv 的流域 id 列表（area 列留空待填）。',
      },
      variables: {
        oneOf: [
          { type: 'array', items: { type: 'string' } },
          { type: 'object', additionalProperties: true },
        ],
        description:
          'check_usability 用：选择数据集中的时序变量，传字符串数组。'
          + 'create_template 用：要登记到 units info 的变量。给字符串数组则单位按时间步长自动取'
          + '（如 ["flow","rain"]）；给对象则显式指定单位（如 {"flow":"mm/d","rain":"mm/d"}）。省略等价于 ["flow"]。',
      },
      dataset: {
        type: 'string',
        description: '数据集 ID，用于下载、大小、流域地图及两类核查。',
      },
      basinId: {
        type: 'string',
        description: 'check_usability 可选：指定一个流域复查，保留编号前导零，并提供 timeRange。',
      },
      timeRange: {
        type: 'array',
        items: { type: 'string' },
        description: 'check_usability 的可选日期范围 [YYYY-MM-DD, YYYY-MM-DD]。默认使用已知的数据集时间覆盖，覆盖未知时逐流域检查三项序列的共同覆盖段。',
      },
      resume: {
        type: 'boolean',
        description: '带 confirm:true 时是否按 Range 断点续传（默认 true 同样会续传已存在的 .part；'
          + '显式 false 表示从头下载）。中断后重跑即可接着下，不会丢掉已下载的部分。',
      },
      confirm: {
        type: 'boolean',
        description: '确认下载或删除插件管理的源文件，须先得到用户明确同意。',
      },
      deleteManagedFiles: {
        type: 'boolean',
        description: 'remove 用。默认为 false。显式 true 可一并删除插件范围内的数据目录，必须带 confirm:true。',
      },
      expectedPath: {
        type: 'string',
        description: 'remove 用（可选）：你预期该数据集当前登记的目录绝对路径。给了它时，若实际登记路径与之不符'
          + '（登记在你查看后被改过）会拒绝删除并提示刷新，避免误删到别的目录。面板删除会自动带上它。',
      },
      kind: {
        type: 'string',
        enum: [...DATASET_KINDS],
        description: 'list 用：按类别过滤（public / selfmade / station / event / forecast / other）。',
      },
    },
    output: {
      schema: {
        oneOf: [
          REGISTER_BRANCH,
          CREATE_TEMPLATE_BRANCH,
          LIST_BRANCH,
          STATUS_BRANCH,
          REMOVE_BRANCH,
          DOWNLOAD_BRANCH,
          ...SURVEY_ACTIONS.map((action) => ({
            type: 'object',
            additionalProperties: false,
            properties: {
              action: { type: 'string', const: action, required: true },
              dataset: { type: 'string', required: true },
              result: { type: 'object', additionalProperties: true, required: true },
              artifact: { ...nullableArtifact(), required: true },
            },
          })),
        ],
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    // 单一事实来源：并发安全标记只在 logic 层定义，这里只查表。
    isConcurrencySafe(args) {
      return DATASET_CONCURRENCY[args.action] === true
    },
    async execute(args) {
      return handleDatasetAction(args, deps)
    },
  })
}

/**
 * 注册 `hydro_dataset` 工具。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {DatasetDeps} deps
 * @returns {() => void} 精确 disposer（调用即卸载工具）
 */
export function registerDatasetTool(ctx, deps) {
  const definition = createDatasetToolDefinition(deps)
  return ctx.tools.register(definition)
}
