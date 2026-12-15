// @ts-check
/**
 * 每条工具描述都必须告诉模型「不确定就查 guide、要用户拍板就列选项」。
 *
 * 用户原话：「这个意图，到时候也不应该是填空题，而是选择题，不确定的可以问用户，
 * 给几个选择让用户自己决定，因为用户有可能第一次也不知道你参数的含义呀」。
 *
 * 模型能看见工具的**唯一**通道是 name + description + parameters。description 里
 * 没写这条，模型就会去猜——猜错之后用户看到的是"参数不对"，而不是"这里有三个选项"。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import '../../test/shims/register-dsh-tools.mjs'

import { createConvertToolDefinition } from '../../src/packages/hydroutils/tools/convert.js'
import { createDiagnoseToolDefinition } from '../../src/packages/hydroutils/tools/diagnose.js'
import { createInspectToolDefinition } from '../../src/packages/hydroutils/tools/inspect.js'
import { createPlotToolDefinition } from '../../src/packages/hydroutils/tools/plot.js'
import { createWorkspaceToolDefinition } from '../../src/packages/hydroutils/tools/workspace.js'
import { createCatalogToolDefinition } from '../../src/packages/hydrodataset/tools/catalog.js'
import { createDatasetToolDefinition } from '../../src/packages/hydrodataset/tools/dataset.js'
import { createSeriesToolDefinition } from '../../src/packages/hydrodataset/tools/series.js'
import { createQcToolDefinition } from '../../src/packages/hydroutils/tools/qc.js'
import { createModelToolDefinition } from '../../src/packages/hydromodel/tools/model.js'
import { createCalibrateToolDefinition } from '../../src/packages/hydromodel/tools/calibrate.js'
import { createSimulateToolDefinition } from '../../src/packages/hydromodel/tools/simulate.js'
import { createEvaluateToolDefinition } from '../../src/packages/hydromodel/tools/evaluate.js'
import { createModelGraphToolDefinition } from '../../src/packages/hydromodel/tools/model-graph.js'

const deps = { config: {}, io: {}, artifacts: {}, invoke: async () => ({}) }

const FACTORIES = {
  hydro_convert: createConvertToolDefinition,
  hydro_diagnose: createDiagnoseToolDefinition,
  hydro_inspect: createInspectToolDefinition,
  hydro_plot: createPlotToolDefinition,
  hydro_workspace: createWorkspaceToolDefinition,
  hydro_catalog: createCatalogToolDefinition,
  hydro_dataset: createDatasetToolDefinition,
  hydro_series: createSeriesToolDefinition,
  hydro_qc: createQcToolDefinition,
  hydro_model: createModelToolDefinition,
  hydro_calibrate: createCalibrateToolDefinition,
  hydro_simulate: createSimulateToolDefinition,
  hydro_evaluate: createEvaluateToolDefinition,
  hydro_model_graph: () => createModelGraphToolDefinition({ handle: async () => ({}) }),
}

test('14 个工具的描述都写了「不确定先查 guide」', () => {
  for (const [name, factory] of Object.entries(FACTORIES)) {
    const definition = factory(deps)
    assert.ok(
      definition.description.includes('hydro_workspace({action:"guide"})'),
      `${name} 的描述必须指向 guide（模型只看得见描述）`,
    )
  }
})

test('14 个工具的描述都写了「需要用户拍板就列选项，不要自己猜」', () => {
  for (const [name, factory] of Object.entries(FACTORIES)) {
    const description = factory(deps).description
    assert.match(description, /列给用户选/, `${name} 必须说明把候选项交给用户`)
    assert.match(description, /不要自己猜/, `${name} 必须禁止替用户猜一个值`)
  }
})

test('guide 自己的描述里也要有这条（它是"菜单"入口）', () => {
  const workspace = createWorkspaceToolDefinition(deps)
  assert.match(workspace.description, /guide/)
  assert.match(workspace.description, /列给用户选/)
})
