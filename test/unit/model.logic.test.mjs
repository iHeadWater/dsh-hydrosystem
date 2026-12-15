// @ts-check
/**
 * `hydro_model` 纯逻辑单测（specs/15 §2.1 / TC-15-01…09）。
 *
 * 全部零外部依赖：`deps` 是普通对象，`invokePython` 是记录调用的假函数。
 * 真机契约（上游清单、参数范围）由 `test/python/test_model_info.py` 交叉校验。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  MODEL_ACTIONS,
  MODEL_CONCURRENCY,
  MODEL_DESCRIPTION_TAIL,
  handleModelAction,
} from '../../src/packages/hydromodel/tools/model.logic.js'
import {
  ALGORITHMS,
  CALIBRATABLE_MODEL_IDS,
  LOSSES,
  MODELS,
  defaultAlgorithmParams,
  speuBudgetWarning,
  speuLoops,
  nParamsOf,
  speuBudgetProblem,
} from '../../src/packages/hydromodel/models.js'

/** @returns {any} */
function readyEnv() {
  return { status: async () => ({ ready: true, hints: [] }) }
}

/**
 * @param {any} [overrides]
 */
function makeDeps(overrides = {}) {
  /** @type {Array<{script: string, params: any, options: any}>} */
  const calls = []
  const deps = {
    config: {},
    env: readyEnv(),
    paths: { python: '/venv/bin/python', script: '/pkg/python/model_info.py' },
    invokePython: async (call) => {
      const { script, params, options } = call
      calls.push({ script, params, options })
      if (params.op === 'check') {
        return {
          data: {
            ready: true,
            imports: [
              { name: 'numba', ok: true, optional: false, problem: null },
              { name: 'deap', ok: false, optional: true, problem: 'ModuleNotFoundError: deap' },
            ],
            missing: [],
          },
        }
      }
      return {
        data: {
          model: params.model,
          calibratable: true,
          parameters: [
            { name: 'x1', min: 100, max: 1200 },
            { name: 'x2', min: -5, max: 3 },
          ],
        },
        warnings: ['上游提示'],
      }
    },
    ...overrides,
  }
  return { deps, calls }
}

describe('hydro_model：契约常量', () => {
  test('TC-15-01 三个 action 且都只读', () => {
    assert.deepEqual([...MODEL_ACTIONS], ['list', 'describe', 'check'])
    for (const action of MODEL_ACTIONS) {
      assert.equal(MODEL_CONCURRENCY[action], true, `${action} 应可并发`)
    }
  })

  test('TC-15-02 14 个模型，其中 10 个可率定，4 个各有排除原因', () => {
    assert.equal(MODELS.length, 14)
    assert.equal(CALIBRATABLE_MODEL_IDS.length, 10)
    const excluded = MODELS.filter((item) => item.calibratable === false)
    assert.equal(excluded.length, 4)
    for (const item of excluded) {
      assert.ok(item.excludedReason, `${item.id} 必须给出排除原因`)
      assert.equal(item.nParams === null || typeof item.nParams === 'number', true)
    }
    // xaj_slw 的决定性理由：它是唯一输出 m³/s 的模型
    assert.equal(MODELS.find((item) => item.id === 'xaj_slw')?.excludedReason, 'output-unit-m3s')
    // GR1A/GR2M 是年/月尺度模型，现在支持率定（输出按模型步长汇总），时步各自只有一种
    assert.equal(MODELS.find((item) => item.id === 'gr1a')?.calibratable, true)
    assert.deepEqual(MODELS.find((item) => item.id === 'gr1a')?.timeUnits, ['1Y'])
    assert.equal(MODELS.find((item) => item.id === 'gr2m')?.calibratable, true)
    assert.deepEqual(MODELS.find((item) => item.id === 'gr2m')?.timeUnits, ['1M'])
  })

  test('TC-15-03 参数个数与上游一致；三种算法、六个目标函数', () => {
    assert.equal(nParamsOf('xaj'), 15)
    assert.equal(nParamsOf('xaj_mz'), 15)
    assert.equal(nParamsOf('gr4j'), 4)
    assert.equal(nParamsOf('hymod'), 5)
    assert.equal(nParamsOf('dhf'), 18)
    assert.equal(nParamsOf('semi_xaj'), null)
    assert.deepEqual(ALGORITHMS.map((item) => item.id), ['SCE_UA', 'GA', 'scipy'])
    assert.deepEqual(LOSSES.map((item) => item.id), ['NSE', 'KGE', 'LOGNSE', 'RMSE', 'MSE', 'MAE'])
    assert.equal(LOSSES.find((item) => item.id === 'NSE')?.maximize, true)
    assert.equal(LOSSES.find((item) => item.id === 'RMSE')?.maximize, false)
  })

  test('TC-15-04 SCE-UA 默认预算满足 (2n+1)·ngs ≤ rep；不足时给出解释', () => {
    const xaj = defaultAlgorithmParams('SCE_UA', 15)
    assert.equal(xaj.ngs, 20)
    // 默认预算要够跑 3 轮：15 参数 × ngs=20 → 每轮 620 次，3 轮 1860
    assert.equal(xaj.rep, 1860)
    assert.equal(speuBudgetProblem('SCE_UA', 15, xaj), null)
    const problem = speuBudgetProblem('SCE_UA', 15, { ngs: 100, rep: 100 })
    assert.equal(typeof problem, 'string')
    assert.match(problem ?? '', /31 × 100|3100|rep/)
    // 非 SCE-UA 不参与该判定
    assert.equal(speuBudgetProblem('GA', 15, {}), null)
  })

  test('TC-15-04b 预算"合法但不够用"必须提示（真机：两个流域返回了相同参数）', () => {
    // gr4j 4 参数、ngs=10 → 每轮 90 次；rep=200 只够 2 轮
    assert.equal(speuLoops(4, { ngs: 10, rep: 200 }), 2)
    const warning = speuBudgetWarning('SCE_UA', 4, { ngs: 10, rep: 200 })
    assert.equal(typeof warning, 'string')
    assert.match(warning ?? '', /只够跑 2 轮/)
    assert.match(warning ?? '', /完全相同的参数/)
    // 默认预算不该触发
    const defaults = defaultAlgorithmParams('SCE_UA', 4)
    assert.equal(speuBudgetWarning('SCE_UA', 4, defaults), null)
    assert.ok(speuLoops(4, defaults) >= 3)
    // 非 SCE-UA 不参与
    assert.equal(speuBudgetWarning('GA', 4, { ngs: 10, rep: 20 }), null)
    // 参数个数未知（不可率定模型）时也不提示
    assert.equal(speuBudgetWarning('SCE_UA', null, { ngs: 10, rep: 20 }), null)
  })
})

describe('hydro_model：list', () => {
  test('TC-15-05 list 不需要环境，直接返回目录', async () => {
    const { deps, calls } = makeDeps({ env: {}, paths: {}, invokePython: undefined })
    const result = await handleModelAction({ action: 'list' }, deps)
    assert.equal(result.action, 'list')
    assert.equal(/** @type {any[]} */ (result.models).length, 14)
    assert.equal(/** @type {any[]} */ (result.algorithms).length, 3)
    assert.equal(/** @type {any[]} */ (result.losses).length, 6)
    assert.equal(calls.length, 0, 'list 不应起子进程')
    const models = /** @type {any[]} */ (result.models)
    const gr4j = models.find((item) => item.id === 'gr4j')
    assert.equal(gr4j.nParams, 4)
    assert.equal(gr4j.calibratable, true)
    assert.equal(gr4j.excludedReason, null)
  })

  test('TC-15-06 未知 action 报 INVALID_INPUT 并列出可用动作', async () => {
    const { deps } = makeDeps()
    await assert.rejects(
      () => handleModelAction({ action: 'rate' }, deps),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /rate/)
        assert.deepEqual(error.details.actions, ['list', 'describe', 'check'])
        return true
      },
    )
  })

  test('TC-15-07 工具描述尾部包含三个动作与流程', () => {
    assert.match(MODEL_DESCRIPTION_TAIL, /list/)
    assert.match(MODEL_DESCRIPTION_TAIL, /describe/)
    assert.match(MODEL_DESCRIPTION_TAIL, /check/)
    assert.match(MODEL_DESCRIPTION_TAIL, /hydro_calibrate/)
  })
})

describe('hydro_model：describe', () => {
  test('TC-15-08 可率定模型问上游要参数，并给出预算提示', async () => {
    const { deps, calls } = makeDeps()
    const result = await handleModelAction({ action: 'describe', model: 'gr4j' }, deps)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].params.op, 'describe')
    assert.equal(calls[0].params.model, 'gr4j')
    assert.equal(result.calibratable, true)
    assert.equal(result.nParams, 2)
    const parameters = /** @type {any[]} */ (result.parameters)
    assert.deepEqual(parameters.map((item) => item.name), ['x1', 'x2'])
    assert.deepEqual(parameters[0], { name: 'x1', min: 100, max: 1200 })
    assert.deepEqual(result.warnings, ['上游提示'])
    assert.match(/** @type {string[]} */ (result.hints).join('\n'), /rep=/)
  })

  test('TC-15-09 不可率定模型不查上游，如实给出原因', async () => {
    const { deps, calls } = makeDeps()
    const result = await handleModelAction({ action: 'describe', model: 'xaj_slw' }, deps)
    assert.equal(calls.length, 0, '不可率定的模型不需要起子进程')
    assert.equal(result.calibratable, false)
    assert.equal(result.excludedReason, 'output-unit-m3s')
    assert.deepEqual(result.parameters, [])
    assert.match(/** @type {string[]} */ (result.warnings).join('\n'), /xaj_slw 不参与率定/)
  })

  test('TC-15-10 未知模型报错并列出可用模型', async () => {
    const { deps } = makeDeps()
    await assert.rejects(
      () => handleModelAction({ action: 'describe', model: 'vic' }, deps),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /vic/)
        assert.ok(Array.isArray(error.details.available))
        assert.equal(error.details.available.length, 14)
        return true
      },
    )
  })

  test('TC-15-11 缺 model 参数 → INVALID_INPUT', async () => {
    const { deps } = makeDeps()
    await assert.rejects(
      () => handleModelAction({ action: 'describe' }, deps),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /model/)
        return true
      },
    )
  })

  test('TC-15-12 环境未就绪 → ENV_NOT_READY（附自救提示）', async () => {
    const { deps, calls } = makeDeps({ env: { status: async () => ({ ready: false, hints: ['正在准备'] }) } })
    await assert.rejects(
      () => handleModelAction({ action: 'describe', model: 'gr4j' }, deps),
      (error) => {
        assert.equal(error.code, 'ENV_NOT_READY')
        assert.match(error.details.hints.join('\n'), /hydro_workspace/)
        return true
      },
    )
    assert.equal(calls.length, 0)
  })

  test('TC-15-13 接线缺失 → INTERNAL；上游抛普通错误 → UPSTREAM_ERROR 可重试', async () => {
    const { deps } = makeDeps({ invokePython: undefined })
    await assert.rejects(
      () => handleModelAction({ action: 'describe', model: 'gr4j' }, deps),
      (error) => {
        assert.equal(error.code, 'INTERNAL')
        return true
      },
    )

    const { deps: failing } = makeDeps({
      invokePython: async () => {
        throw new Error('子进程退出码 1')
      },
    })
    await assert.rejects(
      () => handleModelAction({ action: 'describe', model: 'gr4j' }, failing),
      (error) => {
        assert.equal(error.code, 'UPSTREAM_ERROR')
        assert.equal(error.retryable, true)
        assert.match(error.message, /子进程退出码 1/)
        return true
      },
    )
  })

  test('TC-15-14 上游返回空参数表 → UPSTREAM_ERROR（不当成可用模型）', async () => {
    const { deps } = makeDeps({
      invokePython: async () => ({ data: { model: 'xaj', calibratable: true, parameters: [] } }),
    })
    await assert.rejects(
      () => handleModelAction({ action: 'describe', model: 'xaj' }, deps),
      (error) => {
        assert.equal(error.code, 'UPSTREAM_ERROR')
        assert.match(error.message, /参数范围/)
        return true
      },
    )
  })

  test('TC-15-15 Python 侧 ENV_NOT_READY 原样透传（不降级成 UPSTREAM_ERROR）', async () => {
    const { HydroToolError } = await import('../../src/bridge/errors.js')
    const { deps } = makeDeps({
      invokePython: async () => {
        throw new HydroToolError('ENV_NOT_READY', '率定能力还没装好：导入 hydromodel 失败。')
      },
    })
    await assert.rejects(
      () => handleModelAction({ action: 'describe', model: 'gr4j' }, deps),
      (error) => {
        assert.equal(error.code, 'ENV_NOT_READY')
        return true
      },
    )
  })
})

describe('hydro_model：check', () => {
  test('TC-15-16 环境就绪时如实报告依赖，deap 缺失不算失败', async () => {
    const { deps, calls } = makeDeps()
    const result = await handleModelAction({ action: 'check' }, deps)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].params.op, 'check')
    assert.equal(result.ready, true)
    const imports = /** @type {any[]} */ (result.imports)
    assert.equal(imports.length, 2)
    assert.equal(imports[1].optional, true)
    assert.match(String(imports[1].problem), /deap/)
    assert.deepEqual(result.missing, [])
  })

  test('TC-15-17 环境未就绪时 check 不失败，只报 ready:false', async () => {
    const { deps, calls } = makeDeps({ env: { status: async () => ({ ready: false }) } })
    const result = await handleModelAction({ action: 'check' }, deps)
    assert.equal(result.ready, false)
    assert.deepEqual(result.imports, [])
    assert.equal(calls.length, 0)
    assert.match(/** @type {string[]} */ (result.hints).join('\n'), /hydro_workspace/)
  })

  test('TC-15-18 缺必需依赖时给出安装命令提示', async () => {
    const { deps } = makeDeps({
      invokePython: async () => ({
        data: {
          ready: false,
          imports: [{ name: 'numba', ok: false, optional: false, problem: 'ModuleNotFoundError' }],
          missing: ['numba'],
        },
      }),
    })
    const result = await handleModelAction({ action: 'check' }, deps)
    assert.equal(result.ready, false)
    assert.deepEqual(result.missing, ['numba'])
    assert.match(/** @type {string[]} */ (result.hints).join('\n'), /uv pip install/)
  })

  test('TC-15-19 环境层未接线时 check 也不抛错', async () => {
    const { deps } = makeDeps({ env: {}, paths: {}, invokePython: undefined })
    const result = await handleModelAction({ action: 'check' }, deps)
    assert.equal(result.ready, false)
    assert.deepEqual(result.imports, [])
    assert.deepEqual(result.missing, [])
  })
})