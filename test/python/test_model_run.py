#!/usr/bin/env python3
"""`python/model_run.py` 的单元测试（不需要真数据集、不需要联网）。

覆盖三类：
1. 模块卫生：顶层不得 import numpy/pandas/hydromodel/hydroutils（信封脚本必须
   在系统 python 3.9 下也能被 import，第三方包一律惰性）；
2. 参数校验：缺 op / 缺 model / 缺 period / 未知 op 都必须是 INVALID_INPUT；
3. 契约一致性：JS 侧 `models.js` 的模型与算法清单必须与这里写死的能力集合一致，
   否则工具会让用户选一个脚本认不出的模型。

科学计算部分（真正跑模型）用 `skipUnless` 保护，系统 3.9 环境下跳过。
"""

import contextlib
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.abspath(os.path.join(HERE, "..", "..", "src", "packages", "hydromodel", "python", "model_run.py"))
MODELS_JS = os.path.abspath(os.path.join(HERE, "..", "..", "src", "packages", "hydromodel", "models.js"))

FORBIDDEN_TOP_LEVEL = ("numpy", "pandas", "xarray", "hydromodel", "hydroutils", "hydrodatasource", "hydrodataset")


def load_module():
    spec = importlib.util.spec_from_file_location("model_run_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def has_scientific_stack():
    try:
        import numpy  # noqa: F401
        import pandas  # noqa: F401
        import hydromodel  # noqa: F401
    except Exception:
        return False
    return True


SKIP_SCIENTIFIC = unittest.skipUnless(
    has_scientific_stack(), '需要 numpy/pandas/hydromodel（插件 venv 下才具备）')


class ModuleHygieneTest(unittest.TestCase):
    def test_top_level_imports_are_lazy(self):
        with open(SCRIPT, "r", encoding="utf-8") as handle:
            source = handle.read()
        header = []
        for line in source.splitlines():
            stripped = line.strip()
            if stripped.startswith(("import ", "from ")) and not line.startswith((" ", "\t")):
                header.append(stripped)
            if stripped.startswith("def main"):
                break
        for module in FORBIDDEN_TOP_LEVEL:
            pattern = r"\b(?:import|from)\s+%s\b" % re.escape(module)
            offenders = [line for line in header if re.search(pattern, line)]
            self.assertEqual(offenders, [], "%s 必须在函数内惰性 import（系统 python 3.9 也要能 import 本脚本）" % module)

    def test_module_imports_without_scientific_stack(self):
        module = load_module()
        self.assertTrue(callable(module.main))
        self.assertEqual(module.OPS, ("calibrate", "simulate", "evaluate"))


class ContractTest(unittest.TestCase):
    """JS 侧清单与脚本能力集合必须同源。"""

    def test_ops_match_js_tools(self):
        module = load_module()
        self.assertEqual(module.OPS, ("calibrate", "simulate", "evaluate"))

    def test_model_ids_in_js_are_known_to_script(self):
        """JS 声明的可率定模型必须都在脚本里适配过（漏一个 = 用户选中即报错）。

        `CALIBRATABLE_MODEL_IDS` 在 JS 里是由 MODELS 过滤出来的，正则解析不可靠，
        所以直接让 node 求值后比对。
        """
        module = load_module()
        node = shutil.which("node")
        if node is None:
            self.skipTest("没有 node，跳过 JS↔Python 清单比对")
        script = (
            "import(%s).then((m) => process.stdout.write(JSON.stringify(m.CALIBRATABLE_MODEL_IDS)))"
            % json.dumps("file://" + MODELS_JS)
        )
        output = subprocess.run([node, "-e", script], capture_output=True, text=True, timeout=60)
        self.assertEqual(output.returncode, 0, output.stderr)
        ids = json.loads(output.stdout)
        self.assertGreaterEqual(len(ids), 5)
        for model in ids:
            self.assertIn(model, module.CALIBRATABLE_MODELS, "%s 在脚本侧没有适配" % model)

    def test_algorithms_match(self):
        module = load_module()
        with open(MODELS_JS, "r", encoding="utf-8") as handle:
            source = handle.read()
        for name in ("SCE_UA", "GA", "scipy"):
            self.assertIn(name, source)
        self.assertEqual(set(module.ALGORITHMS), {"SCE_UA", "GA", "scipy"})


class RequestValidationTest(unittest.TestCase):
    def setUp(self):
        self.module = load_module()

    def run_main(self, payload):
        """跑真实入口，返回 (退出码, stdout 里的 JSON)。"""
        handle = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8")
        try:
            json.dump(payload, handle)
            handle.close()
            buffer = io.StringIO()
            with contextlib.redirect_stdout(buffer):
                code = self.module.main([SCRIPT, handle.name])
            text = buffer.getvalue().strip()
            parsed = json.loads(text) if text else None
            return code, parsed
        finally:
            os.unlink(handle.name)

    def expect_error(self, payload, code="INVALID_INPUT"):
        exit_code, envelope = self.run_main(payload)
        self.assertIsNotNone(envelope, "入口必须输出一行 JSON 信封")
        self.assertFalse(envelope.get("ok"), "期望失败信封：%s" % envelope)
        actual = envelope["error"]["code"]
        self.assertEqual(actual, code, "错误码不符：%s" % envelope["error"])
        self.assertNotEqual(exit_code, 0)
        return envelope["error"]

    def test_unknown_op_rejected(self):
        error = self.expect_error({"schemaVersion": 1, "params": {"op": "nope"}})
        self.assertIn("nope", error["message"])

    def test_missing_model_rejected(self):
        self.expect_error({"schemaVersion": 1, "params": {"op": "calibrate", "basinId": "b"}})

    def test_missing_dataset_params_rejected(self):
        self.expect_error({"schemaVersion": 1, "params": {"op": "simulate", "model": "gr4j"}})

    def test_missing_period_without_calibration_rejected(self):
        error = self.expect_error(
            {
                "schemaVersion": 1,
                "params": {
                    "op": "simulate",
                    "model": "gr4j",
                    "basinId": "b",
                    "parameters": {"x1": 100},
                    "reader": "camels_us",
                    "uri": "/data",
                },
            }
        )
        self.assertIn("period", error["message"].lower() + json.dumps(error))

    def test_bad_period_shape_rejected(self):
        self.expect_error(
            {
                "schemaVersion": 1,
                "params": {
                    "op": "simulate",
                    "model": "gr4j",
                    "basinId": "b",
                    "period": ["2020-01-01"],
                    "parameters": {"x1": 100},
                    "reader": "camels_us",
                    "uri": "/data",
                },
            }
        )

    def test_missing_envelope_params_rejected(self):
        self.expect_error({"schemaVersion": 1})



    def test_bound_hint_flags_parameter_at_limit(self):
        """最优参数贴边 → 提示「调蓄能力超出模型范围」。"""
        config = {'gr4j': {'param_range': {'x1': [100.0, 1200.0], 'x2': [-5.0, 3.0]}}}
        hits = self.module._bound_hint('gr4j', {'x1': 1160.0, 'x2': 0.0}, config)
        self.assertEqual(len(hits), 1)
        self.assertIn('x1 到了上限', hits[0])
        self.assertEqual(self.module._bound_hint('gr4j', {'x1': 600.0, 'x2': 0.0}, config), [])

class SentinelMaskTest(unittest.TestCase):
    """模型路径必须用数据层的同一套缺测规则。"""

    @classmethod
    def setUpClass(cls):
        cls.module = load_module()

    def test_mask_delegates_to_data_layer(self):
        """模型路径必须用数据层的同一套缺测规则（-999 换算后的 -28.2885）。"""
        if not has_scientific_stack():
            self.skipTest('缺少科学计算栈')
        import numpy as np

        values = np.array([1.0, -28.288483, 2.0, -28.288483] * 10)
        masked, notes = self.module._mask({}, 'streamflow', values)
        self.assertEqual(int(np.isnan(masked).sum()), 20)
        self.assertTrue(notes)


class UpstreamErrorMappingTest(unittest.TestCase):
    """上游异常必须翻译成可执行的错误（GA 缺 deap 是最典型的一例）。"""

    def test_missing_deap_becomes_env_not_ready_with_uv_command(self):
        error = load_module()._upstream_error(
            ImportError('DEAP is required for genetic algorithm. Install with: pip install deap')
        )
        self.assertEqual(error.code, 'ENV_NOT_READY')
        self.assertIn('deap', error.message)
        self.assertIn('SCE_UA', error.message)  # 告诉用户还有别的算法可用
        self.assertIn('uv pip install', error.message)  # 命令要能直接抄走
        command = (error.details or {}).get('installCommand') or ''
        self.assertTrue(command.startswith('uv pip install --python '), command)
        self.assertIn('deap', command)

    def test_other_upstream_error_stays_upstream_error(self):
        error = load_module()._upstream_error(ValueError('boom'))
        self.assertEqual(error.code, 'UPSTREAM_ERROR')
        self.assertIn('boom', error.message)


class BasinAreaPlumbingTest(unittest.TestCase):
    """面积在 load_inputs 里已经读过，simulate 折算 m^3/s 时不能再要一次。"""

    def test_falls_back_to_inputs_area(self):
        self.assertEqual(load_module()._basin_area_from({}, {'basinArea': 1293.69}), 1293.69)

    def test_explicit_param_wins(self):
        self.assertEqual(
            load_module()._basin_area_from({'basinArea': 10.0}, {'basinArea': 1293.69}), 10.0)

    def test_missing_returns_none(self):
        self.assertIsNone(load_module()._basin_area_from({}, {}))


class ScientificTest(unittest.TestCase):
    """真正跑模型的那部分：只在 venv 解释器下执行。"""

    @classmethod
    def setUpClass(cls):
        cls.module = load_module()

    def test_regime_shift_warning(self):
        """_regime_warning 只在与训练期差 >30% 时开口。"""
        cal = {'trainObsMean': 5.0}
        self.assertEqual(self.module._regime_warning({}, cal, 4.5), [])
        shifted = self.module._regime_warning({}, cal, 2.46)
        self.assertEqual(len(shifted), 1)
        self.assertIn('气候态', shifted[0])
        self.assertIn('49%', shifted[0])

    def test_regime_warning_tolerates_missing_values(self):
        self.assertEqual(self.module._regime_warning({}, {}, 2.0), [])
        self.assertEqual(self.module._regime_warning({}, {'trainObsMean': 0}, 2.0), [])
        self.assertEqual(self.module._regime_warning({}, {'trainObsMean': 3}, None), [])

    def test_low_nse_gets_model_family_hint(self):
        """NSE 很低时必须有"模型族没有积雪模块"的线索，否则用户只看到一个差数字。"""
        hints = self.module._low_score_hint({'NSE': 0.047})
        self.assertEqual(len(hints), 1)
        self.assertIn('积雪', hints[0])
        self.assertIn('0.047', hints[0])

    def test_good_nse_has_no_hint(self):
        self.assertEqual(self.module._low_score_hint({'NSE': 0.538}), [])

    def test_missing_metrics_has_no_hint(self):
        self.assertEqual(self.module._low_score_hint(None), [])
        self.assertEqual(self.module._low_score_hint({}), [])

    def test_evaluate_recovers_period_from_calibration(self):
        with tempfile.TemporaryDirectory() as tmp:
            calibration = os.path.join(tmp, "calibration.json")
            with open(calibration, "w", encoding="utf-8") as handle:
                json.dump({"model": "gr4j", "testPeriod": ["2005-01-01", "2005-02-01"]}, handle)
            # 只验"能从率定产物里恢复时段"这件事，不碰真实 reader
            period = self.module._period_from_calibration({"fromCalibration": calibration}, "period")
            self.assertEqual(period, ["2005-01-01", "2005-02-01"])

    @SKIP_SCIENTIFIC
    def test_repeated_fill_value_becomes_missing(self):
        """CAMELS 02235200 的 780 个 -28.2885 是填充值，不是真实流量。"""
        import numpy as np

        flow = np.array([5.0, 6.0, -28.2885, 7.0, -28.2885] * 40, dtype=float)
        cleaned, warnings = self.module._prepare_observed_flow(flow, {})
        self.assertTrue(np.isnan(cleaned[2]))
        self.assertEqual(int(np.isnan(cleaned).sum()), 80)
        # 认出来还不够，还要说清它是什么：-999 cfs 经 cfs→m³/s 换算正好是 -28.2885。
        message = ' '.join(warnings)
        self.assertIn('缺测标记', message)
        self.assertIn('-999', message)
        self.assertIn('不是真实负流量', message)

    @SKIP_SCIENTIFIC
    def test_generic_repeated_negative_constant_is_fill(self):
        import numpy as np

        flow = np.array([5.0, 6.0, -50.0, 7.0, -50.0] * 40, dtype=float)
        cleaned, warnings = self.module._prepare_observed_flow(flow, {})
        self.assertEqual(int(np.isnan(cleaned).sum()), 80)
        self.assertTrue(any('填充值' in item for item in warnings), warnings)

    @SKIP_SCIENTIFIC
    def test_negative_mean_rejected_with_allow_hint(self):
        import numpy as np

        flow = np.array([1.0] * 90 + [-9.0] * 10, dtype=float)
        with self.assertRaises(self.module.HydroError) as boundary:
            self.module._prepare_observed_flow(flow, {})
        self.assertEqual(boundary.exception.code, 'INVALID_INPUT')
        self.assertIn('allowNegativeFlow', str(boundary.exception.details or boundary.exception))

    @SKIP_SCIENTIFIC
    def test_allow_negative_flow_clips_to_zero(self):
        import numpy as np

        flow = np.array([1.0] * 90 + [-9.0] * 10, dtype=float)
        cleaned, warnings = self.module._prepare_observed_flow(flow, {'allowNegativeFlow': True})
        self.assertEqual(float(np.nanmin(cleaned)), 0.0)
        self.assertTrue(any('按 0 处理' in item for item in warnings))

    @SKIP_SCIENTIFIC
    def test_small_negative_share_only_warns(self):
        import numpy as np

        flow = np.array([5.0] * 95 + [-0.2] * 5, dtype=float)
        cleaned, warnings = self.module._prepare_observed_flow(flow, {})
        self.assertFalse(np.isnan(cleaned).any())
        self.assertTrue(any('负值' in item for item in warnings))

    @SKIP_SCIENTIFIC
    def test_allow_negative_flow_clips_small_share_too(self):
        """允许负流量时应一律按 0 处理，不能因占比小而保留负值。"""
        import numpy as np

        flow = np.array([5.0] * 95 + [-0.2] * 5, dtype=float)
        cleaned, warnings = self.module._prepare_observed_flow(flow, {'allowNegativeFlow': True})
        self.assertFalse(np.isnan(cleaned).any())
        self.assertEqual(int((cleaned == 0.0).sum()), 5)
        self.assertEqual(float(np.nanmin(cleaned)), 0.0)
        self.assertTrue(any('按 0 处理' in item for item in warnings))

    @SKIP_SCIENTIFIC
    def test_clean_flow_no_warning(self):
        import numpy as np

        cleaned, warnings = self.module._prepare_observed_flow(np.array([1.0, 2.0, 3.0]), {})
        self.assertEqual(warnings, [])
        self.assertFalse(np.isnan(cleaned).any())

    def test_unknown_model_rejected_before_touching_data(self):
        """模型名校验必须发生在读数据之前——否则用户会看到"读不到数据"而不是"模型名错了"。"""
        with self.assertRaises(self.module.HydroError) as ctx:
            self.module.op_simulate(
                {
                    "model": "nosuch",
                    "basinId": "b",
                    "period": ["2020-01-01", "2020-02-01"],
                    "parameters": {"x1": 1},
                    "reader": "camels_us",
                    "uri": "/data",
                    "timeUnits": ["1D"],
                }
            )
        self.assertEqual(ctx.exception.code, "INVALID_INPUT")
        self.assertIn("不能率定模型", str(ctx.exception))


class StdoutGuardTest(unittest.TestCase):
    """信封 JSON 必须独占 stdout —— 第三方按 fd 1 直接写会把它冲掉。"""

    def setUp(self):
        self.module = load_module()

    def test_fd_level_write_is_redirected_to_stderr(self):
        import os
        import tempfile

        with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
            saved_out = os.dup(1)
            saved_err = os.dup(2)
            try:
                os.dup2(out.fileno(), 1)
                os.dup2(err.fileno(), 2)
                with self.module._stdout_to_stderr():
                    os.write(1, b'noise-from-saved-stdout\n')
                    print('noise-from-print')
                os.write(1, b'{"ok": true}\n')
            finally:
                os.dup2(saved_out, 1)
                os.dup2(saved_err, 2)
                os.close(saved_out)
                os.close(saved_err)
            out.seek(0)
            err.seek(0)
            stdout_text = out.read().decode('utf-8')
            stderr_text = err.read().decode('utf-8')
        self.assertEqual(stdout_text, '{"ok": true}\n')
        self.assertIn('noise-from-saved-stdout', stderr_text)
        self.assertIn('noise-from-print', stderr_text)




class JsonSafetyTest(unittest.TestCase):
    """信封必须是合法 JSON：NaN/Inf 只能变成 null。"""

    def setUp(self):
        self.module = load_module()

    def test_nan_and_inf_become_null(self):
        cleaned = self.module._json_safe({"a": float("nan"), "b": [float("inf"), 1.5], "c": {"d": float("-inf")}})
        self.assertEqual(cleaned, {"a": None, "b": [None, 1.5], "c": {"d": None}})

    def test_envelope_with_nan_is_parseable(self):
        import io
        import json as json_module
        import sys as sys_module

        buffer = io.StringIO()
        saved = sys_module.stdout
        sys_module.stdout = buffer
        try:
            self.module._emit({"bestParams": {"x1": float("nan")}, "objectiveValue": float("inf")})
        finally:
            sys_module.stdout = saved
        parsed = json_module.loads(buffer.getvalue())
        self.assertIsNone(parsed["data"]["bestParams"]["x1"])
        self.assertIsNone(parsed["data"]["objectiveValue"])


class ParamRangeMergeTest(unittest.TestCase):
    """自定义参数范围：部分覆盖要合并成上游要求的完整文件。

    上游 ``read_model_param_dict(file, strict=True)`` 要求 ``param_name`` 与
    ``param_range`` 完全对齐（少一个就抛 ParamRangeConfigError），所以「只改 x1」
    这种片段必须先与默认范围合并。这个类守住合并本身，并验证上游读合并后的文件
    确实拿到我们改过的范围——只测自己写的字典等于没测。
    """

    def setUp(self):
        if not has_scientific_stack():
            self.skipTest("no scientific stack")
        self.module = load_module()
        self.tmp = tempfile.mkdtemp(prefix="param-range-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _read_merged(self, path):
        import yaml

        with open(path, "r", encoding="utf-8") as handle:
            return yaml.safe_load(handle)

    def test_partial_override_keeps_other_defaults(self):
        from hydromodel.models.model_config import MODEL_PARAM_DICT

        path = self.module._merge_param_range("gr4j", None, {"x1": [200, 800]}, self.tmp)
        merged = self._read_merged(path)
        defaults = MODEL_PARAM_DICT["gr4j"]["param_range"]
        self.assertEqual(merged["gr4j"]["param_range"]["x1"], [200.0, 800.0])
        for name in ("x2", "x3", "x4"):
            self.assertEqual(merged["gr4j"]["param_range"][name], list(defaults[name]))
        self.assertEqual(merged["gr4j"]["param_name"], list(MODEL_PARAM_DICT["gr4j"]["param_name"]))

    def test_upstream_accepts_merged_file_and_uses_new_bounds(self):
        from hydromodel.models.model_config import resolve_model_param_config

        path = self.module._merge_param_range("gr4j", None, {"x1": [200, 800]}, self.tmp)
        resolved = resolve_model_param_config("gr4j", param_range_file=path, strict=True)
        inner = resolved["model_param_config"]
        self.assertEqual(inner["param_range"]["x1"], [200.0, 800.0])
        self.assertEqual(resolved["source"], "explicit")

    def test_unknown_parameter_name_lists_available(self):
        with self.assertRaises(self.module.HydroError) as caught:
            self.module._merge_param_range("gr4j", None, {"nope": [1, 2]}, self.tmp)
        error = caught.exception
        self.assertEqual(error.code, "INVALID_INPUT")
        self.assertIn("nope", error.message)
        self.assertIn("x1", error.message)

    def test_bad_bounds_rejected(self):
        for bad in ([5, 5], [9, 1], [1], "x", [1, "a"]):
            with self.assertRaises(self.module.HydroError) as caught:
                self.module._merge_param_range("gr4j", None, {"x1": bad}, self.tmp)
            self.assertEqual(caught.exception.code, "INVALID_INPUT", repr(bad))

    def test_without_overrides_defaults_are_used(self):
        from hydromodel.models.model_config import MODEL_PARAM_DICT

        path = self.module._merge_param_range("gr4j", None, None, self.tmp)
        merged = self._read_merged(path)
        self.assertEqual(
            merged["gr4j"]["param_range"]["x1"],
            list(MODEL_PARAM_DICT["gr4j"]["param_range"]["x1"]),
        )

    def test_calibration_config_carries_param_range_file(self):
        """config 里必须带 param_range_file，否则上游静默用默认范围。"""
        config = self.module._calibration_config(
            {"model": "gr4j", "trainPeriod": ["2000-01-01", "2001-12-31"]},
            {"basin": "b1"},
            0,
            self.tmp,
            "run",
            "/tmp/merged/param_range.yaml",
        )
        self.assertEqual(
            config["training_cfgs"]["param_range_file"], "/tmp/merged/param_range.yaml"
        )




class PresetPlanTest(unittest.TestCase):
    """档位 → 算法参数的换算（不依赖上游，纯计算）。"""

    @classmethod
    def setUpClass(cls):
        cls.model_run = load_module()

    def test_complex_count_policy(self):
        # 复合形个数：max(2, min(n+1, 4))。不是"最优值"，是一条固定策略：
        # 高维模型每轮评估是 (2n+1)×ngs，ngs 太大就把预算烧在一轮上。
        fn = self.model_run._complex_count
        self.assertEqual(fn(1), 2)
        self.assertEqual(fn(2), 3)
        self.assertEqual(fn(3), 4)
        self.assertEqual(fn(4), 4)
        self.assertEqual(fn(15), 4)

    def test_fast_budget_is_loop_based(self):
        """fast = 50 轮；每轮 (2n+1)×ngs 次评估。与机器、流域无关。"""
        params, meta = self.model_run._plan_algorithm('fast', 'SCE_UA', 4, 0.001)
        self.assertEqual(meta['loops'], 50)
        self.assertEqual(meta['perLoop'], 36)  # (2*4+1)*4
        self.assertEqual(params['rep'], 1800)
        self.assertEqual(params['ngs'], 4)
        self.assertEqual(params['kstop'], 4)
        self.assertAlmostEqual(params['peps'], 0.2)
        self.assertEqual(meta['plannedEvaluations'], 1800)
        self.assertAlmostEqual(meta['predictedSeconds'], 1.8)

    def test_budget_scales_with_parameter_count(self):
        """15 参数的模型每轮 124 次，50 轮就是 6200 次——不需要另设常数。"""
        params, meta = self.model_run._plan_algorithm('fast', 'SCE_UA', 15, 0.001)
        self.assertEqual(meta['perLoop'], 124)  # (2*15+1)*4
        self.assertEqual(params['rep'], 6200)

    def test_budget_is_clamped_by_floor(self):
        """低维模型（每轮次数很少）也不能低于下限 1000 次。"""
        params, meta = self.model_run._plan_algorithm('fast', 'SCE_UA', 1, 0.001)
        self.assertEqual(meta['perLoop'], 6)  # (2*1+1)*2
        self.assertEqual(params['rep'], 1000)

    def test_precise_budget(self):
        params, meta = self.model_run._plan_algorithm('precise', 'SCE_UA', 4, 0.002)
        self.assertEqual(params['rep'], 7200)  # 200 轮 × 36
        self.assertEqual(params['kstop'], 10)
        self.assertAlmostEqual(params['peps'], 0.05)
        _, meta15 = self.model_run._plan_algorithm('precise', 'SCE_UA', 15, 0.002)
        self.assertEqual(meta15['plannedEvaluations'], 24800)  # 200 × 124

    def test_precise_caps_at_100k(self):
        """高维模型（200 参数）也不能因为轮数把预算撑爆。"""
        params, meta = self.model_run._plan_algorithm('precise', 'SCE_UA', 200, 0.002)
        self.assertEqual(params['rep'], 100000)
        self.assertEqual(meta['plannedEvaluations'], 100000)

    def test_ga_translates_to_generations(self):
        params, meta = self.model_run._plan_algorithm('fast', 'GA', 4, 0.001)
        self.assertEqual(params['pop_size'], 40)
        self.assertEqual(params['n_generations'], 45)  # 1800/40=45
        self.assertEqual(meta['plannedEvaluations'], 40 * 46)

    def test_scipy_translates_to_iterations(self):
        params, meta = self.model_run._plan_algorithm('fast', 'scipy', 4, 0.001)
        self.assertEqual(params['method'], 'SLSQP')
        self.assertEqual(params['max_iterations'], 360)  # 1800/(4+1)
        self.assertEqual(meta['plannedEvaluations'], 1800)

    def test_custom_passes_params_through(self):
        params, meta = self.model_run._plan_algorithm(
            'custom', 'SCE_UA', 4, 0.001, {'rep': 777, 'ngs': 3}
        )
        self.assertEqual(params, {'rep': 777, 'ngs': 3})
        self.assertEqual(meta['preset'], 'custom')
        self.assertIsNone(meta['plannedEvaluations'])
        self.assertIsNone(meta['predictedSeconds'])

    def test_predicted_seconds_absent_without_measurement(self):
        """量不出单次耗时就不猜墙钟，预算照旧（由次数决定）。"""
        params, meta = self.model_run._plan_algorithm('fast', 'SCE_UA', 4, 0.0)
        self.assertEqual(params['rep'], 1800)
        self.assertIsNone(meta['predictedSeconds'])


if __name__ == "__main__":
    unittest.main(verbosity=2)
