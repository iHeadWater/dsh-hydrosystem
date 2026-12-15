// @ts-check
// Shared by hydro_model_graph and the workbench. Formula coverage, native
// execution, and numerical agreement are deliberately independent.
import { catalog } from './graph-guide.js'
import { ERROR_CODES, HydroToolError } from '../../../bridge/errors.js'

const labels = {
  complete: '解析完成', agent: '需要 AI 补全', materials: '需要补充材料', unsupported: '当前引擎不支持',
}

function finding(state, code, reason, impact, nextStep, location = null) {
  return { state, label: labels[state], code, reason, impact, nextStep, location }
}

function position(message) {
  return String(message).match(/(?:[\w./-]+\.py:\d+|(?:line|第)\s*\d+\s*行?)/i)?.[0]?.trim() ?? null
}

function failure(message, code) {
  const reason = String(message || '未取得解析结果。')
  const at = position(reason)
  if (code === 'ENV_NOT_READY' || /未安装 hydromodel|缺少模型解析依赖/.test(reason)) {
    return finding('materials', 'environment', reason, '暂时无法读取模型或校验方程。',
      '先在工作台准备 Python 和率定环境，再刷新模型。', at)
  }
  if (/DHF 核验需要/.test(reason)) return dhfLimit()
  if (/附.*sourceDigest|获取当前 sourceAnalysis|解析材料已更新|模型记录正在|其他窗口已更新/.test(reason)) {
    return finding('materials', 'stale_record', reason, '此次操作没有更新当前版本。',
      '刷新模型，重新 diagnose 并核对源码摘要。不要沿用旧的版本标识。', at)
  }
  if (/确认运行|授权|不可覆盖|内置模型直接用|请提供完整 modelRef|需要模型标识|选.*模型 ID|不支持此解析操作/.test(reason)) {
    return finding('materials', 'request', reason, '请求未完成，模型保持不变。',
      '核对操作、模型标识及授权范围。运行代码前需要用户明确确认。', at)
  }
  if (/binding must map|invalid (inputs|basin_attributes) mapping|needs unit|warmup_index must|streamflow must|方程绑定与原模型/.test(reason)) {
    return finding('materials', 'input_binding', reason, '运行接口与方程变量没有一一对应。',
      '核对输入映射、径流输出、流域属性和预热步数，按原时步确认单位后重新 validate。', at)
  }
  if (/整数参数|连续域率定器|运行时步需为|非日步长模型仅支持|当前时步或输入绑定仅支持/.test(reason)) {
    return finding('unsupported', 'runtime_contract', reason, '当前引擎不能按此约束运行统一版。',
      '保留原始约束和方程，待运行器支持后再转换。不要擅自取整或替换时步。', at)
  }
  if (/未找到|找不到|缺少|不存在|源码目录|定位.*入口|无法静态解析|无法读取模型入口|未解析的依赖|未提供|编码|UTF-8|超出|不能超过|清单|manifest|model\.yaml|schema_version|bounds|初值|单位|时步|输入必须|文件名|参数范围|注册表/i.test(reason)) {
    return finding('materials', 'missing_evidence', reason, '缺少可核实的源码、声明或接口信息。',
      '按提示核对完整源文件、模型清单和参数定义，补齐后重新检查。', at)
  }
  if (code && code !== 'INVALID_INPUT') {
    return finding('materials', 'service_unavailable', reason, '这次请求没有取得可用结果。',
      '检查插件环境和宿主连接后重试。无需修改模型方程。', at)
  }
  return finding('agent', 'translation', reason, '尚未确认方程能完整表达原始计算。',
    '让 Agent 对照源码拆解分支、函数和跨步状态，先验证再提交。', at)
}

function dhfLimit() {
  return finding('unsupported', 'dhf_verification', 'DHF 还需要主河道长度和流域面积。',
    '可解析方程。当前统一核验接口不接收主河道长度。',
    '使用原生入口并提供 mainRiverLength 和 basinArea。不要用猜测的常量替代流域属性。')
}

const sourceHints = {
  opaque_call: '函数调用的内部计算或副作用尚不明确',
  recursive_call: '递归调用或调用深度超出静态分析范围',
  argument_binding: '调用参数与函数形参未能一一对应',
  possible_alias: '多处引用可能同时改写同一状态',
  loop_control: '循环中存在提前退出或额外分支',
  unresolved_name: '变量或常量的定义尚未定位',
  unsupported_expression: '表达式的依赖尚未完全识别',
  unsupported_statement: '语句的执行顺序和依赖需要核对',
}

export function graphDiagnosis(report, model) {
  const view = report.view
  const partial = report.status === 'partial'
  const mismatch = report.verified?.passed === false
  const issues = []
  const native = report.origin === 'native-source'
  const canSupplement = !model || !catalog.includes(model.id)
  if (report.identity?.matched === false) {
    issues.push(finding('materials', 'reference_version', '本机安装的源码与方程参考版本不匹配。',
      '方程仅供参考，无法据此核验本机模型。', '核对 hydromodel 版本和依赖文件，再刷新解析。'))
  }
  if (mismatch) {
    const v = report.verified
    issues.push(finding('agent', 'numerical_difference', v.failure || (v.variable || '径流') + ' 与原模型不一致。',
      '当前方程未通过数值对照。', canSupplement ? '核对首个差异步的输入、状态更新和预热边界，修正后重新核验。'
        : '先核对参考源码版本、参数和预热边界，保留差异报告。内置方程不可覆盖。',
      [v.scenario, Number.isInteger(v.timestep) ? '第 ' + (v.timestep + 1) + ' 步' : ''].filter(Boolean).join(' · ') || null))
  }
  if (partial && native) {
    const source = report.sourceAnalysis
    const entry = source?.entryLine ? source.entryFile + ':' + source.entryLine : report.entrypoint
    const first = source?.issues?.[0]
    const location = first?.source ? first.source.file + ':' + first.source.line : entry
    const gap = first ? (sourceHints[first.code] || '需要核对源码依赖') + '。' :
      source?.nodes == null ? (report.diagnostics?.find(line => line.includes('源码分析未完成')) || '') : ''
    if (!source?.files?.length || source.entryLocated === false) {
      issues.push(finding('materials', 'entry_missing', '未定位可核对的 Python 入口。',
        '无法将补充方程绑定到这个模型版本。', '检查安装包是否包含入口源码和依赖，补齐后刷新。', entry))
    } else {
      issues.push(finding('agent', report.sourceChanged ? 'source_changed' : 'native_equations',
        (report.sourceChanged ? '源码版本已改变，旧版方程已停用。' : '已找到模型入口，尚未关联完整方程。') + gap,
        '当前只能查看源码信息，原生运行入口保持不变。',
        '允许 Agent 阅读入口和依赖，按实际时步整理方程、状态、初值和水文结构。', location))
    }
  } else if (partial) {
    issues.push(failure(report.diagnostics?.[0], null))
  }
  if (model && !model.calibratable) {
    issues.unshift(finding('unsupported', model.excludedReason, model.summary, '支持源码分析，无法通过当前单流域接口率定。',
      '保留输入形式和单位，报告缺少的接口。仅在证据完整时整理展示方程。'))
  } else if (model?.id === 'dhf') {
    issues.push(dhfLimit())
  }
  if (report.bindingIssue) {
    const issue = failure(report.bindingIssue, null)
    issues.push({ ...issue, impact: '可查看方程，当前绑定无法用于数值核验或生成统一版。' })
  }
  if (view?.diagnostic) {
    issues.push(finding('agent', 'hydrology', view.diagnostic, '缺少可信的水文结构图，已有公式和计算图仍可查看。',
      '按实际储量、通量和连接补充水文声明，用当前方程摘要校验。'))
  }
  const main = issues[0] ?? finding('complete', 'equations_ready', '已解析方程和依赖关系。',
    '可以查看公式与计算过程。', report.verified?.passed ? '查看已核验的变量和误差范围。'
      : report.canVerify ? '如需比对原版，请先确认运行数值核验。' : '核对原始计算与模型声明。')
  return {
    ...main, issues, canAskAgent: canSupplement && (!model || model.calibratable) && issues.some(issue => issue.state === 'agent') &&
      !issues.some(issue => ['entry_missing','reference_version'].includes(issue.code)),
    equationsReady: !!view, hydrologyReady: !!view?.hydrology,
    verification: mismatch ? 'failed' : report.verified?.passed ? (report.verified.selfCheck ? 'self_check' : 'passed')
      : report.canVerify ? 'pending' : 'unavailable',
  }
}

export function graphError(error) {
  if (error?.details?.diagnosis) return error
  const diagnosis = failure(error?.message, error?.code || 'INTERNAL')
  return new HydroToolError(error?.code || ERROR_CODES.INTERNAL, diagnosis.reason, {
    cause: error, retryable: !!error?.retryable,
    details: { ...error?.details, diagnosis, hint: error?.details?.hint || diagnosis.nextStep },
  })
}
