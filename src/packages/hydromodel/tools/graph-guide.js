// @ts-check
/** The guidance is available without a configured Python environment. */
export const catalog = ['gr4j', 'xaj', 'xaj_mz']
const steps = { '1H': 'mm/hour', '1D': 'mm/day', '1M': 'mm/month', '1Y': 'mm/year' }
const formula = {
  model: 'Linear reservoir', timestep: '1D', time: 't', outputs: ['Q'],
  variables: {
    P: { role: 'input', unit: 'mm/day' }, E: { role: 'input', unit: 'mm/day' },
    k: { role: 'parameter', unit: 'dimensionless', bounds: [0.01, 0.9] },
    S: { role: 'state', initial: 0 }, Q: { role: 'output', unit: 'mm/day' },
  },
  equations: ['Water = S[t] + P[t] - E[t]', 'Water = max(Water, 0)', 'Q = k * Water', 'S[t+1] = Water - Q'],
}
const binding = { schema: 'hydrosystem.daily-model-binding/v1', model_id: 'reservoir', version: '1.0.0',
  inputs: { P: 'precipitation', E: 'potential_evapotranspiration' }, streamflow: 'Q', warmup_steps: 30 }
const schema = {
  source: 'JSON.stringify(formula)，亦可输入带 model-metadata 的 Markdown 或 LaTeX。graph 需要完整 hydrosystem.semantic-graph/v1，可通过 export 获取。',
  formula: { type: 'object', required: ['model', 'time', 'timestep', 'variables', 'outputs', 'equations'],
    properties: { model: { type: 'string' }, time: { type: 'string' }, timestep: { enum: Object.keys(steps) },
      variables: { type: 'object', additionalProperties: { type: 'object', required: ['role'], properties: {
        role: { enum: ['input','parameter','state','constant','local','output'] }, unit: { type: 'string' },
        bounds: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
        description: { type: 'string' }, initial: { description: '数值、参数名或从远到近的历史初值数组' },
      } } }, outputs: { type: 'array', items: { type: 'string' } },
      equations: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'object', required: ['expression'] }] } } } },
  units: steps, binding: { ...binding, schema: 'hydrosystem.step-model-binding/v1' }, hydrology: { schema: 'hydrosystem.hydrology-view/v1', equations_sha256: 'validate.digest',
    modules: ['id','label','kind','symbols','ports','states (store)'], connections: ['from: module.port','to: module.port'] },
  constraints: ['参数需给 unit 和 bounds，状态需给 initial，运行绑定须覆盖全部输入。', 'WARM 声明为 step 输入并绑定 warmup_index。外部运行按单流域步长总深度。'],
}
export function graphGuide(action, entry) {
  if (action === 'schema') return schema
  if (action === 'examples') return {
    reservoir: { sourceFormat: 'formula', source: JSON.stringify(formula), binding },
    routing: { ...formula, variables: { ...formula.variables, X: { role: 'state', initial: [0,0] } },
      equations: [...formula.equations.slice(0,2), 'X[t] = k * Water', 'S[t+1] = Water - X[t]', 'Q = conv(X, [0.5,0.3,0.2], t)'] },
    materials: catalog.map(model => ({ action: 'export', model, target: 'formula' })),
    compare: { action: 'compare', model: 'xaj_mz', profile: 'extended', confirmRun: false },
  }
  if (action === 'reference') return {
    model: entry?.id ?? null,
    available: catalog.filter(id => !entry || id === entry.id || (entry.id === 'xaj_mz' && id === 'xaj'))
      .map(model => ({ model, request: { action: 'export', model, target: 'formula' } })),
    reuse: entry?.id === 'xaj_mz' ? '仅同版本 XAJ 产流和 HF 分水源可参考。A、THETA、地表 Gamma 汇流与预热边界独立核对。'
      : '使用本模型源码和入口，不按名称或相似度套用其他模型。',
  }
  return {
    ...(entry && { model: entry.id, timeUnits: entry.timeUnits, summary: entry.summary }), catalog,
    guides: ['plan','schema','examples','reference'], diagnosisStates: ['complete','agent','materials','unsupported'], example: formula, units: steps,
    syntax: [
      'normalize 依次拆分同一左值的多次赋值。条件用 x if a < b else y，限幅用 clip(x, lo, hi)。',
      'S[t+1] 读取 S[t]。历史序列 X[t] 要声明 role=state 及初值，sum_over(j, 0, N-1, X[t-j]) 上界包含在内。',
      'conv(X, [w0,w1,...], Age) 为因果卷积，Age 可省略。gamma_uh(X, Alpha, Scale, KernelSize, Age) 使用正的有效参数、半步采样、全核归一化。Age 是重置后的步号。',
      '具名入口支持部分 zip、range(len(...))、标量条件、纯函数和 NumPy 逐元素运算。先 inspect 核实原模型时步、版本、参数、状态和边界。内置模型不 build。',
    ],
    calendar: '时步 1H、1D、1M、1Y。新绑定使用 hydrosystem.step-model-binding/v1。仅从完整的同频或更细数据生成模型输入。',
    checks: 'validate 只检查静态材料。verify 或 compare 需用户明确确认。自检不能证明与原模型等价。',
  }
}
