// @ts-check
/**
 * 三个运行类工具的参数表与输出 schema（specs/15 §2.2–§2.4）。
 *
 * DSH 的值 schema DSL 有一串硬限制（踩过：整个工具包静默消失）：
 * `oneOf` 分支内不能写 `required`、不能有 `minItems`、`additionalProperties`
 * 只能是布尔、单分支 `oneOf` 会直接非法。所以这里：
 *   - 单 action 工具用**单个 object 根**，必填用属性级 `required: true`；
 *   - `oneOf` 只用在「一个字段有两种形状」这种真正需要的场景。
 */
import { CALIBRATABLE_MODEL_IDS, ALGORITHMS, LOSSES } from '../models.js'

const STRING = { type: 'string' }
// DSH 值 schema DSL 的 `type` 只能是**单个**字符串；可空一律写 oneOf（踩过：整包被拒收）。
const nullable = (type) => ({
  oneOf: [
    type === 'object' ? { type, additionalProperties: true } : { type },
    { type: 'null' },
  ],
})
const NULLABLE_STRING = nullable('string')
const NULLABLE_NUMBER = nullable('number')
const NULLABLE_INTEGER = nullable('integer')
const NUMBER = { type: 'number' }
const BOOLEAN = { type: 'boolean' }
const STRING_ARRAY = { type: 'array', items: { type: 'string' } }
const NUMBER_MAP = { type: 'object', additionalProperties: true }

const DATE_RANGE = {
  type: 'array',
  items: { type: 'string' },
  description: '两元素数组 ["YYYY-MM-DD","YYYY-MM-DD"]，两端含。',
}

const METRIC_NAMES = ['NSE', 'KGE', 'RMSE', 'Bias', 'ubRMSE', 'Corr', 'R2', 'FHV', 'FLV']

/** 九项指标全 nullable（算不出来时是 null，不给假数字）。 */
export function metricsSchema() {
  /** @type {Record<string, any>} */
  const properties = {}
  for (const name of METRIC_NAMES) properties[name] = NULLABLE_NUMBER
  return { type: 'object', additionalProperties: false, properties }
}

const ARTIFACT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    path: { type: 'string', required: true },
    bytes: { type: 'integer' },
  },
}

const ARTIFACTS_PROPERTY = { type: 'array', items: ARTIFACT_SCHEMA }
const HINTS_PROPERTY = { type: 'array', items: { type: 'string' } }
const WARNINGS_PROPERTY = { type: 'array', items: { type: 'string' } }

const DATASET_PROPERTY = {
  ...STRING,
  description: '已登记的数据集 id（用 hydro_dataset list 查看）。率定的数据从它读，不走会话文件。',
}
const MODEL_REF = { ...STRING, description: '已接入模型的完整快照标识，见 hydro_model list。' }

/** 参数表：`hydro_calibrate`。 */
export function calibrateParameters() {
  return {
    model: {
      ...STRING,
      enum: CALIBRATABLE_MODEL_IDS,
      description: '内置模型 id。使用已接入模型时传 modelRef。',
    },
    modelRef: MODEL_REF,
    dataset: { ...DATASET_PROPERTY, required: true },
    basinId: {
      ...STRING,
      description: '单个流域 id（hydro_catalog object_ids 查看）。与 basins 二选一。',
    },
    basins: {
      ...STRING_ARRAY,
      description:
        '多流域并行率定：流域 id 数组（最多 32 个）。每个流域单独入库、单独出指标；某个流域失败不影响其它。与 basinId 二选一。',
    },
    parallel: {
      oneOf: [{ type: 'string', enum: ['auto', 'off'] }, { type: 'integer' }],
      description:
        '多流域并行度：默认 "auto"，运行中按 CPU 负载和空闲内存调整后续启动的流域，已启动的继续运行。1 或 "off" 始终串行，其他整数（2–32）指定固定并行数。',
    },
    allowConcurrentCalls: {
      ...BOOLEAN,
      description:
        '允许 agent 在一轮里同时发起多次本工具调用（默认 false = DSH 串行执行，最安全的回退）。批量率定请优先用 basins，它内部的并发是受控的。',
    },
    trainPeriod: { ...DATE_RANGE, description: '训练期 ["起","止"]，两端都计入。日和小时模型至少 365 天，月模型 12 个整月，年模型 2 个整年。', required: true },
    testPeriod: { ...DATE_RANGE, description: '测试期 ["起","止"]，必须晚于训练期。日和小时模型至少 30 天，月和年模型至少一个完整周期。', required: true },
    algorithm: {
      ...STRING,
      enum: ALGORITHMS.map((item) => item.id),
      description: '率定算法：SCE_UA（默认，稳健）/ GA（需要 deap）/ scipy。',
    },
    loss: { ...STRING, enum: LOSSES.map((item) => item.id), description: '目标函数，默认 NSE。' },
    preset: {
      ...STRING,
      enum: ['fast', 'precise', 'custom'],
      description:
        '率定档位，默认 fast。fast＝时间优先：预算按 30 分钟反推评估次数，先量一次单次模拟耗时，机器快就多跑几次；precise＝质量优先：上限 10 万次评估，跑到收敛判据自己停；custom＝用 algorithmParams 里你给的参数，不做换算。',
    },
    algorithmParams: {
      ...NUMBER_MAP,
      description:
        '算法参数（SCE_UA: rep/ngs/kstop/peps/percento/seed；GA: pop_size/n_generations/…；scipy: max_iterations/ftol/gtol）。preset=custom 时必须给，fast/precise 时忽略。',
    },
    timeUnit: { ...STRING, enum: ['1h','3h','1D','1M'], description: '源数据步长。小时 XAJ 用 1h。年、月模型可由更细步长按自然周期汇总。' },
    warmupLength: { type: 'integer', description: '预热步数，按模型时步计算。' },
    paramRangeFile: { ...STRING, description: '自定义参数上下限文件（YAML/JSON）；不给则用模型默认范围。' },
    paramRanges: {
      ...NUMBER_MAP,
      description:
        '只改几个参数的范围，其余保持模型默认。形如 {"x1": [100, 800], "x3": [10, 120]}：键是参数名（hydro_model {action:"describe"} 可查），值是 [下限, 上限]。与 paramRangeFile 同时给时，这里的项覆盖文件里的同名参数。',
    },
    basinArea: { ...NUMBER, description: '可选的流域面积覆盖值（km²）。默认逐流域读取数据集面积；批量率定建议省略。' },
    mainRiverLength: { ...NUMBER, description: '主河道长度 km；只有 dhf 模型需要。' },
    qc: { ...BOOLEAN, description: '率定前先质检（默认 true）；发现严重问题会拦住并给修复路径。' },
    allowNegativeFlow: {
      ...BOOLEAN,
      description: '观测里有真实负流量（潮汐河段/回水）时设为 true：负值按 0 处理继续率定。默认 false——先让用户用 hydro_qc 确认是填充值还是真实负值。',
    },
    force: { ...BOOLEAN, description: '忽略已有产物，强制重算。' },
    reuse: { ...BOOLEAN, description: '同参数命中已有产物时直接复用（默认 true）。' },
  }
}

const COMMON_RUN_OUTPUT = {
  action: { ...STRING, required: true },
  state: { ...STRING, required: true },
  model: { ...STRING, required: true },
  modelRef: MODEL_REF,
  basinId: { ...STRING, required: true },
  metrics: metricsSchema(),
  artifactId: NULLABLE_STRING,
  artifacts: ARTIFACTS_PROPERTY,
  reused: { ...BOOLEAN, required: true },
  warnings: WARNINGS_PROPERTY,
  hints: HINTS_PROPERTY,
}

/** 输出 schema：`hydro_calibrate`。 */
export function calibrateOutputSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...COMMON_RUN_OUTPUT,
      algorithm: { ...STRING, required: true },
      preset: NULLABLE_STRING,
      bestParams: { ...NUMBER_MAP, required: true },
      bestParamsNormalized: nullable('object'),
      bestParamsRaw: nullable('object'),
      objectiveValue: NULLABLE_NUMBER,
      diverged: { ...BOOLEAN, required: true },
      warmupWindow: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              requested: { type: 'integer', required: true },
              effective: { type: 'integer', required: true },
              shortened: { type: 'boolean', required: true },
            },
          },
          { type: 'null' },
        ],
      },
      evalWindow: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              start: { type: 'string', required: true },
              end: { type: 'string', required: true },
            },
          },
          { type: 'null' },
        ],
      },
      nValid: NULLABLE_INTEGER,
      timeUnit: NULLABLE_STRING,
      stepHours: NULLABLE_NUMBER,
      parameterNames: STRING_ARRAY,
      // 档位换算的账本：loops（轮数）/ perLoop（每轮评估数）/ plannedEvaluations /
      // evalSeconds（单次耗时，只用于预告墙钟）/ predictedSeconds /
      // evaluations（真实调用次数）/ converged / algorithmParams（实际下发的那套）。
      evaluationBudget: nullable('object'),
    },
  }
}

/** 输出 schema：`hydro_calibrate` 的多流域批量分支。 */
export function calibrateBatchOutputSchema() {
  const ITEM = {
    type: 'object',
    additionalProperties: false,
    properties: {
      basinId: { type: 'string', required: true },
      ok: { type: 'boolean', required: true },
      state: NULLABLE_STRING,
      preset: NULLABLE_STRING,
      bestParams: nullable('object'),
      metrics: nullable('object'),
      artifactId: NULLABLE_STRING,
      evaluationBudget: nullable('object'),
      reused: { type: 'boolean', required: true },
      warnings: WARNINGS_PROPERTY,
      hints: HINTS_PROPERTY,
      error: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              code: { type: 'string', required: true },
              message: { type: 'string', required: true },
              cancelled: { type: 'boolean' },
            },
          },
          { type: 'null' },
        ],
      },
    },
  }
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { ...STRING, required: true },
      mode: { ...STRING, required: true },
      state: { ...STRING, required: true },
      workers: { type: 'integer', required: true, description: '本次实际达到的最高流域并行数。' },
      parallel: { ...STRING, required: true },
      items: { type: 'array', items: ITEM },
      summary: {
        type: 'object',
        additionalProperties: false,
        properties: {
          requested: { type: 'integer', required: true },
          succeeded: { type: 'integer', required: true },
          failed: { type: 'integer', required: true },
          cancelled: { type: 'integer', required: true },
          workers: { type: 'integer', required: true },
          wallSeconds: { type: 'integer', required: true },
        },
      },
      warnings: WARNINGS_PROPERTY,
      hints: HINTS_PROPERTY,
    },
  }
}

/**
 * `hydro_calibrate` 的完整输出 schema：单流域分支 + 批量分支。
 *
 * 两个分支靠 `mode` 区分（单流域没有 `mode` 字段），`const` 判别在这里用不上
 * （单流域分支的 `mode` 是缺省的），所以用两个 object 的 oneOf——DSH 只要求
 * 分支数 ≥2，不要求判别字段。
 */
export function calibrateAnyOutputSchema() {
  return { oneOf: [calibrateOutputSchema(), calibrateBatchOutputSchema()] }
}

/** 参数表：`hydro_simulate`。 */
export function simulateParameters() {
  return {
    model: { ...STRING, enum: CALIBRATABLE_MODEL_IDS, description: '内置模型 id。使用已接入模型时传 modelRef。' },
    modelRef: MODEL_REF,
    dataset: { ...DATASET_PROPERTY, required: true },
    basinId: { ...STRING, description: '流域 id。', required: true },
    period: { ...DATE_RANGE, description: '模拟时段 ["起","止"]，两端含。', required: true },
    parameters: { ...NUMBER_MAP, description: '物理参数（hydro_model describe 看名字与范围）。与 fromCalibration 二选一。' },
    fromCalibration: { ...STRING, description: '率定产物里的 calibration.json 路径。与 parameters 二选一。' },
    timeUnit: { ...STRING, enum: ['1h','3h','1D','1M'], description: '源数据步长。小时 XAJ 用 1h。年、月模型可由更细步长按自然周期汇总。' },
    warmupLength: { type: 'integer', description: '模型预热步数。' },
    allowNegativeFlow: {
      ...BOOLEAN,
      description: '观测里有真实负流量时设为 true：负值按 0 处理再算指标。默认 false。',
    },
    unit: { ...STRING, enum: ['mm/h','mm/d','mm/month','mm/year','m^3/s'], description: '输出单位，默认按模型步长输出（径流深）。' },
    basinArea: { ...NUMBER, description: '输出 m³/s 时需要的流域面积 km²。' },
    force: { ...BOOLEAN, description: '忽略已有产物，强制重算。' },
    reuse: { ...BOOLEAN, description: '同参数命中已有产物时直接复用（默认 true）。' },
  }
}

const QSIM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    time: { type: 'string', required: true },
    simulated: NULLABLE_NUMBER,
  },
}

/** 输出 schema：`hydro_simulate` / `hydro_evaluate`（形状一致）。 */
export function simulateOutputSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...COMMON_RUN_OUTPUT,
      period: {
        type: 'object',
        additionalProperties: false,
        required: true,
        properties: {
          start: { type: 'string', required: true },
          end: { type: 'string', required: true },
        },
      },
      unit: { ...STRING, required: true },
      rows: { type: 'integer', required: true },
      warmupSteps: NULLABLE_INTEGER,
      parameters: NUMBER_MAP,
      qsim: { oneOf: [{ type: 'array', items: QSIM_SCHEMA }, { type: 'null' }] },
    },
  }
}

/** 参数表：`hydro_evaluate`。 */
export function evaluateParameters() {
  return {
    fromCalibration: { ...STRING, description: '率定产物里的 calibration.json 路径。', required: true },
    dataset: DATASET_PROPERTY,
    basinId: { ...STRING, description: '流域 id（应与率定时一致）。' },
    model: { ...STRING, enum: CALIBRATABLE_MODEL_IDS, description: '模型；率定结果里没有时必填。' },
    modelRef: MODEL_REF,
    period: { ...DATE_RANGE, description: '评估时段，默认用率定时给的测试期。' },
    metrics: {
      type: 'array',
      items: { type: 'string', enum: METRIC_NAMES },
      description: '要算的指标，默认 NSE/KGE/RMSE。',
    },
    timeUnit: { ...STRING, enum: ['1h','3h','1D','1M'], description: '源数据步长。小时 XAJ 用 1h。年、月模型可由更细步长按自然周期汇总。' },
    warmupLength: { type: 'integer', description: '模型预热步数。' },
    unit: { ...STRING, enum: ['mm/h','mm/d','mm/month','mm/year','m^3/s'], description: '输出单位，默认按模型步长输出。' },
    basinArea: { ...NUMBER, description: '输出 m³/s 时需要的流域面积 km²。' },
    force: { ...BOOLEAN, description: '忽略已有产物，强制重算。' },
    reuse: { ...BOOLEAN, description: '同参数命中已有产物时直接复用（默认 true）。' },
  }
}
