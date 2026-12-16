#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""``python/diagnose.py`` 的单元测试 —— specs/07 的 TC-07-13 … TC-07-30。

运行方式（仓库根目录）::

    PYTHONPYCACHEPREFIX=.pycache-tmp python3 test/python/test_diagnose.py

硬约束（specs/07 §6 B）：
    - 只用标准库 ``unittest``；
    - 注入假 ``stat_fn``，**不依赖 hydroutils / numpy / pandas**，因此系统
      python3（3.9.6）可直接跑通；
    - 被测脚本模块顶层不得 import hydroutils（有单独用例守护）。

测试本身会建临时目录（放在本文件同级），结束即删；脚本不写任何产物文件，
失败时会把原因写 stderr、stdout 仍只有一行 JSON 信封。
"""

import contextlib
import importlib.util
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import types
import unittest

# 本机沙箱禁止写 ~/Library/Caches；同时避免在源码目录留下 __pycache__
sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT_PATH = os.path.abspath(
    os.path.join(HERE, '..', '..', 'src', 'packages', 'hydroutils', 'python', 'diagnose.py')
)


def _load_script_module():
    """按文件路径加载被测脚本，模块名与文件名解耦（避免污染 sys.modules 里的 diagnose）。"""
    spec = importlib.util.spec_from_file_location('diagnose_under_test', SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


diagnose = _load_script_module()

# 与 specs/07 §2.3 一致；脚本自己的常量必须完全相同
EXPECTED_METRICS = ['NSE', 'KGE', 'RMSE', 'Bias', 'ubRMSE', 'Corr', 'R2', 'FHV', 'FLV']

# sys.modules 里「原本没有这个键」的哨兵。
_MISSING = object()


def fake_stat(obs, sim):
    """确定性的假 ``stat_error_i``：只依赖成对样本的求和，因此与样本顺序无关。

    真实实现来自 ``hydroutils.hydro_stat``；测试注入它可以证明脚本的
    「对齐 → 缺测处理 → 取子集」逻辑，而不把 hydroutils 拖进测试环境。
    返回全部 9 个键，供 TC-07-13 的「只回子集」断言使用。
    """
    n = float(len(obs))
    mean_obs = sum(obs) / n
    mean_sim = sum(sim) / n
    bias = mean_sim - mean_obs
    sse = sum((s - o) ** 2 for o, s in zip(obs, sim))
    rmse = math.sqrt(sse / n)
    var_obs = sum((o - mean_obs) ** 2 for o in obs) / n
    var_sim = sum((s - mean_sim) ** 2 for s in sim) / n
    cov = sum((o - mean_obs) * (s - mean_sim) for o, s in zip(obs, sim)) / n
    corr = cov / math.sqrt(var_obs * var_sim) if var_obs > 0 and var_sim > 0 else 0.0
    if var_obs > 0:
        nse = 1.0 - sse / (var_obs * n)
    else:
        nse = 0.0
    if var_obs > 0 and mean_obs != 0:
        kge = 1.0 - math.sqrt(
            (corr - 1.0) ** 2
            + (math.sqrt(var_sim / var_obs) - 1.0) ** 2
            + (mean_sim / mean_obs - 1.0) ** 2
        )
    else:
        kge = 0.0
    return {
        'NSE': nse,
        'KGE': kge,
        'RMSE': rmse,
        'Bias': bias,
        'ubRMSE': math.sqrt(max(var_obs + var_sim - 2.0 * cov, 0.0)),
        'Corr': corr,
        'R2': corr * corr,
        'FHV': 0.10,
        'FLV': 0.05,
    }


def pairs_of(obs_values, sim_values):
    """构造 ``align`` 的输出形状：(时间, 观测, 模拟)。内联序列没有时间 → None。"""
    return [(None, float(o), float(s)) for o, s in zip(obs_values, sim_values)]


class DiagnoseTestBase(unittest.TestCase):
    """提供临时目录与「跑一次 main」的公共夹具。"""

    def setUp(self):
        self.tmpdir = tempfile.mkdtemp(prefix='diagnose-', dir=HERE)
        self._request_seq = 0

    def tearDown(self):
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    # ------------------------------------------------------------------
    # 夹具
    # ------------------------------------------------------------------

    def write_text(self, name, text):
        path = os.path.join(self.tmpdir, name)
        with open(path, 'w', encoding='utf-8', newline='') as handle:
            handle.write(text)
        return path

    def write_json(self, name, payload):
        return self.write_text(name, json.dumps(payload, ensure_ascii=False))

    def write_request(self, params, artifact_dir=None):
        self._request_seq += 1
        # 请求体默认把临时目录当作会话工作区（R15）：文件路径的边界校验需要一个 root。
        payload_params = dict(params)
        payload_params.setdefault('workspaceRoot', self.tmpdir)
        payload = {
            'schemaVersion': 1,
            'operation': 'diagnose',
            'params': payload_params,
            'artifactDir': artifact_dir if artifact_dir is not None else self.tmpdir,
        }
        return self.write_json('request-%d.json' % self._request_seq, payload)

    def run_main(self, params, stat_fn=fake_stat, request_path=None, argv=None):
        """跑一次 ``main``，返回 (退出码, 信封 dict)。断言 stdout 恰好一行 JSON。"""
        path = request_path if request_path is not None else self.write_request(params)
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            if argv is not None:
                code = diagnose.main(argv, stat_fn=stat_fn)
            else:
                code = diagnose.main([SCRIPT_PATH, path], stat_fn=stat_fn)
        text = out.getvalue().strip()
        self.assertEqual(len(text.splitlines()), 1, 'stdout 必须恰好一行 JSON，实际：%r' % text)
        return code, json.loads(text)

    def assertMetricsAlmostEqual(self, left, right, places=9):
        self.assertEqual(sorted(left.keys()), sorted(right.keys()))
        for key in left:
            self.assertAlmostEqual(left[key], right[key], places=places, msg='指标 %s 不一致' % key)


# ----------------------------------------------------------------------
# TC-07-13 … TC-07-20
# ----------------------------------------------------------------------


class CoreComputeTest(DiagnoseTestBase):
    def test_tc_07_13_compute_returns_all_nine_keys_and_subset(self):
        """TC-07-13：等长无缺测 → 返回全部 9 个键；请求子集时只回子集。"""
        self.assertEqual(list(diagnose.SUPPORTED_METRICS), EXPECTED_METRICS)

        pairs = pairs_of([1, 2, 3, 4], [1.2, 2.1, 2.8, 4.4])
        full = diagnose.compute(pairs, EXPECTED_METRICS, fake_stat)
        self.assertEqual(sorted(full.keys()), sorted(EXPECTED_METRICS))

        subset = diagnose.compute(pairs, ['NSE', 'RMSE'], fake_stat)
        self.assertEqual(list(subset.keys()), ['NSE', 'RMSE'])

    def test_tc_07_13b_main_returns_only_requested_metrics(self):
        """TC-07-13（主流程）：请求 3 项时 data.metrics 不含其余 6 项。"""
        code, envelope = self.run_main({
            'observed': {'inline': [1, 2, 3, 4]},
            'simulated': {'inline': [1.2, 2.1, 2.8, 4.4]},
            'metrics': ['NSE', 'KGE', 'RMSE'],
        })
        self.assertEqual(code, 0, envelope)
        self.assertTrue(envelope['ok'])
        self.assertEqual(list(envelope['data']['metrics'].keys()), ['NSE', 'KGE', 'RMSE'])
        self.assertEqual(envelope['data']['nValid'], 4)
        self.assertEqual(envelope['data']['nMissing'], 0)

    def test_tc_07_13c_compute_rejects_unknown_metric(self):
        """TC-07-20（compute 层）：非法指标列出支持项。"""
        with self.assertRaises(diagnose.HydroError) as ctx:
            diagnose.compute(pairs_of([1, 2], [1.5, 2.5]), ['FOO'], fake_stat)
        self.assertEqual(ctx.exception.code, 'INVALID_INPUT')
        for metric in EXPECTED_METRICS:
            self.assertIn(metric, str(ctx.exception))


class UnitScaleTest(DiagnoseTestBase):
    """同族单位换算：JS 下发 observedScale/simulatedScale，Python 必须真的折算（方案 A）。"""

    def _write(self, name, values):
        rows = ['date,q']
        for index, value in enumerate(values):
            rows.append('2020-01-%02d,%s' % (index + 1, value))
        return self.write_text(name, '\n'.join(rows) + '\n')

    def test_scales_are_applied(self):
        obs = self._write('obs.csv', [10, 20, 30, 40])
        sim = self._write('sim.csv', [1, 2, 3, 4])
        code, envelope = self.run_main({
            'observed': {'path': obs, 'column': 'q', 'timeColumn': 'date', 'unit': 'mm/d'},
            'simulated': {'path': sim, 'column': 'q', 'timeColumn': 'date', 'unit': 'mm/h'},
            'observedScale': 1,
            'simulatedScale': 24,
            'metrics': ['Bias'],
        })
        self.assertEqual(code, 0, envelope)
        # 模拟 1..4 mm/h ×24 = 24..96 mm/d（均值 60），观测 10..40（均值 25）→ Bias = +35。
        # 不折算的话是 2.5 − 25 = −22.5，所以这个断言能真正区分"折了"和"没折"。
        self.assertAlmostEqual(envelope['data']['metrics']['Bias'], 35.0, places=6)

    def test_missing_scale_defaults_to_one(self):
        obs = self._write('obs2.csv', [5, 5, 5])
        sim = self._write('sim2.csv', [10, 10, 10])
        code, envelope = self.run_main({
            'observed': {'path': obs, 'column': 'q', 'timeColumn': 'date'},
            'simulated': {'path': sim, 'column': 'q', 'timeColumn': 'date'},
            'metrics': ['Bias'],
        })
        self.assertEqual(code, 0, envelope)
        self.assertAlmostEqual(envelope['data']['metrics']['Bias'], 5.0, places=6)


class AlignTest(DiagnoseTestBase):
    def test_tc_07_14_time_alignment_is_order_independent(self):
        """TC-07-14：两侧带时间且顺序不同 → 按时间对齐后结果与顺序无关。"""
        # 基准：时间升序
        obs_a = self.write_text(
            'obs_a.csv',
            'date,q\n2018-01-01,1.0\n2018-01-02,2.0\n2018-01-03,3.0\n2018-01-04,4.0\n',
        )
        sim_a = self.write_text(
            'sim_a.csv',
            'date,q\n2018-01-01,1.2\n2018-01-02,2.1\n2018-01-03,2.8\n2018-01-04,4.4\n',
        )
        # 打乱：观测倒序、模拟换一种顺序
        obs_b = self.write_text(
            'obs_b.csv',
            'date,q\n2018-01-04,4.0\n2018-01-02,2.0\n2018-01-01,1.0\n2018-01-03,3.0\n',
        )
        sim_b = self.write_text(
            'sim_b.csv',
            'date,q\n2018-01-03,2.8\n2018-01-01,1.2\n2018-01-04,4.4\n2018-01-02,2.1\n',
        )

        params_a = {
            'observed': {'path': obs_a, 'column': 'q'},
            'simulated': {'path': sim_a, 'column': 'q'},
            'metrics': EXPECTED_METRICS,
        }
        params_b = {
            'observed': {'path': obs_b, 'column': 'q'},
            'simulated': {'path': sim_b, 'column': 'q'},
            'metrics': EXPECTED_METRICS,
        }
        code_a, envelope_a = self.run_main(params_a)
        code_b, envelope_b = self.run_main(params_b)
        self.assertEqual(code_a, 0, envelope_a)
        self.assertEqual(code_b, 0, envelope_b)
        self.assertMetricsAlmostEqual(
            envelope_a['data']['metrics'],
            envelope_b['data']['metrics'],
        )
        self.assertEqual(envelope_a['data']['nValid'], 4)

    def test_tc_07_14b_alignment_by_time_only_keeps_intersection(self):
        """对齐取交集：多出来的日期不参与计算，且丢弃数必须披露（R14）。"""
        obs = (['2018-01-01', '2018-01-02', '2018-01-03'], [1.0, 2.0, 3.0])
        sim = (['2018-01-02', '2018-01-03', '2018-01-04'], [2.2, 3.1, 4.0])
        pairs, warnings, n_dropped = diagnose.align_detail(obs, sim)
        self.assertEqual([pair[0] for pair in pairs], ['2018-01-02', '2018-01-03'])
        self.assertEqual(n_dropped, 2, '两侧各丢掉 1 条无交集样本')
        self.assertEqual(len(warnings), 1)
        self.assertIn('丢弃', warnings[0])

    def test_tc_07_15_empty_time_intersection_fails(self):
        """TC-07-15：时间无交集 → 抛数据错误（退出码 2）。"""
        obs = (['2018-01-01', '2018-01-02'], [1.0, 2.0])
        sim = (['2019-01-01', '2019-01-02'], [1.1, 2.2])
        with self.assertRaises(diagnose.HydroError) as ctx:
            diagnose.align(obs, sim)
        self.assertEqual(ctx.exception.code, 'DATA_PARSING_FAILED')
        self.assertEqual(ctx.exception.exit_code, 2)

        obs_csv = self.write_text('obs_empty.csv', 'date,q\n2018-01-01,1.0\n2018-01-02,2.0\n')
        sim_csv = self.write_text('sim_empty.csv', 'date,q\n2019-01-01,1.1\n2019-01-02,2.2\n')
        code, envelope = self.run_main({
            'observed': {'path': obs_csv, 'column': 'q'},
            'simulated': {'path': sim_csv, 'column': 'q'},
        })
        self.assertEqual(code, 2)
        self.assertFalse(envelope['ok'])
        self.assertEqual(envelope['error']['code'], 'DATA_PARSING_FAILED')
        self.assertEqual(envelope['error']['retryable'], False)

    def test_positional_alignment_warns_when_only_one_side_has_time(self):
        """R5：仅一侧有时间 → 按位置对齐并写 warning。"""
        obs = (['2018-01-01', '2018-01-02'], [1.0, 2.0])
        sim = (None, [1.2, 2.1])
        pairs, warnings = diagnose.align(obs, sim)
        self.assertEqual(len(pairs), 2)
        self.assertEqual([pair[0] for pair in pairs], [None, None])
        self.assertEqual(len(warnings), 1)
        self.assertIn('按位置对齐', warnings[0])


class UnparseableTokenTest(DiagnoseTestBase):
    """P0-a：数值列里非空但无法解析的 token 一律视为缺测（specs/07 R7）。"""

    def test_tc_07_31_unparseable_token_with_error_policy_fails_actionably(self):
        obs_csv = self.write_text(
            'obs_dirty.csv',
            'date,q\n2020-01-01,1.0\n2020-01-02,n/a\n2020-01-03,3.0\n',
        )
        code, envelope = self.run_main({
            'observed': {'path': obs_csv, 'column': 'q'},
            'simulated': {'inline': [1.1, 2.1, 3.1]},
            'missingPolicy': 'error',
        })
        self.assertEqual(code, 2, envelope)
        self.assertFalse(envelope['ok'])
        self.assertEqual(envelope['error']['code'], 'DATA_PARSING_FAILED')
        message = envelope['error']['message']
        self.assertIn('无法解析', message)
        self.assertIn('n/a', message, 'message 必须给出示例值')
        self.assertIn("missingPolicy:'drop'", message, 'message 必须给出可执行出路')
        self.assertIn('空值', message, 'message 必须说明可以改成空值')
        self.assertEqual(envelope['error']['retryable'], False)

    def test_tc_07_32_unparseable_token_with_drop_policy_succeeds(self):
        obs_csv = self.write_text(
            'obs_drop_dirty.csv',
            'date,q\n2020-01-01,1.0\n2020-01-02,n/a\n2020-01-03,3.0\n',
        )
        code, envelope = self.run_main({
            'observed': {'path': obs_csv, 'column': 'q'},
            'simulated': {'inline': [1.1, 2.1, 3.1]},
            'missingPolicy': 'drop',
        })
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['nMissing'], 1, 'n/a 必须计入 nMissing')
        self.assertEqual(envelope['data']['nValid'], 2)
        self.assertEqual(envelope['data']['observed']['samples'], 3, 'samples 仍是文件真实行数')
        joined = '\n'.join(envelope['warnings'])
        self.assertIn('q', joined, 'warnings 必须点名列名')
        self.assertIn('n/a', joined, 'warnings 必须给出示例值')

    def test_tc_07_32b_dash_and_null_tokens_are_missing_too(self):
        """`-` / `null` / `—` 与 `n/a` 同等对待：drop 下都必须成功。"""
        obs_csv = self.write_text(
            'obs_tokens.csv',
            'q\n1.0\n-\n3.0\nnull\n5.0\n—\n',
        )
        code, envelope = self.run_main({
            'observed': {'path': obs_csv, 'column': 'q'},
            'simulated': {'inline': [1.1, 2.1, 3.1, 4.1, 5.1, 6.1]},
            'missingPolicy': 'drop',
        })
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['nMissing'], 3)
        self.assertEqual(envelope['data']['nValid'], 3)

    def test_tc_07_32c_json_string_null_is_missing(self):
        obs_json = self.write_json('obs_null.json', {'q': [1.0, 'null', 3.0]})
        code, envelope = self.run_main({
            'observed': {'path': obs_json, 'column': 'q'},
            'simulated': {'inline': [1.1, 2.1, 3.1]},
            'missingPolicy': 'drop',
        })
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['nMissing'], 1)


class PositionalAlignmentTest(DiagnoseTestBase):
    """P0-b：按位置对齐时长度不等必须报错，绝不静默截断（specs/07 R5）。"""

    def test_tc_07_33_positional_length_mismatch_fails(self):
        obs = [float(index) for index in range(12)]
        sim = [float(index) + 0.5 for index in range(13)]
        code, envelope = self.run_main({
            'observed': {'inline': obs},
            'simulated': {'inline': sim},
        })
        self.assertEqual(code, 2, envelope)
        self.assertFalse(envelope['ok'])
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')
        message = envelope['error']['message']
        self.assertIn('12', message, 'message 必须给出观测侧长度')
        self.assertIn('13', message, 'message 必须给出模拟侧长度')
        self.assertIn('timeColumn', message, '必须提示补 timeColumn 按时间对齐')
        self.assertIn('等长', message, '必须提示先把数据裁到等长')

    def test_tc_07_34_one_side_has_time_and_lengths_differ_fails(self):
        obs_csv = self.write_text(
            'obs_t.csv',
            'date,q\n2020-01-01,1.0\n2020-01-02,2.0\n2020-01-03,3.0\n',
        )
        code, envelope = self.run_main({
            'observed': {'path': obs_csv, 'column': 'q'},
            'simulated': {'inline': [1.1, 2.1]},
        })
        self.assertEqual(code, 2, envelope)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')
        self.assertIn('3', envelope['error']['message'])
        self.assertIn('2', envelope['error']['message'])

    def test_tc_07_34b_equal_length_positional_alignment_still_works(self):
        code, envelope = self.run_main({
            'observed': {'inline': [1.0, 2.0, 3.0]},
            'simulated': {'inline': [1.1, 2.1, 3.1]},
        })
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['nValid'], 3)
        self.assertEqual(envelope['data']['nDropped'], 0)


class MissingTest(DiagnoseTestBase):
    def test_tc_07_16_nan_with_error_policy_fails_with_count(self):
        """TC-07-16：存在 NaN 且 error 策略 → 失败，message 含缺测数。"""
        obs_json = self.write_json('obs_nan.json', {'q': [1.0, 2.0, None, 4.0]})
        code, envelope = self.run_main({
            'observed': {'path': obs_json, 'column': 'q'},
            'simulated': {'inline': [1.2, 2.1, 3.0, 4.4]},
            'missingPolicy': 'error',
        })
        self.assertEqual(code, 2)
        self.assertFalse(envelope['ok'])
        self.assertEqual(envelope['error']['code'], 'DATA_PARSING_FAILED')
        self.assertIn('1', envelope['error']['message'])
        self.assertIn('缺测', envelope['error']['message'])
        self.assertIn('drop', json.dumps(envelope['error'], ensure_ascii=False))

    def test_tc_07_17_nan_with_drop_policy_reports_n_missing(self):
        """TC-07-17：存在 NaN 且 drop 策略 → 成功，nMissing 等于剔除数。"""
        obs_json = self.write_json('obs_drop.json', {'q': [1.0, 2.0, None, 4.0]})
        code, envelope = self.run_main({
            'observed': {'path': obs_json, 'column': 'q'},
            'simulated': {'inline': [1.2, 2.1, 3.0, 4.4]},
            'missingPolicy': 'drop',
        })
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['nMissing'], 1)
        self.assertEqual(envelope['data']['nValid'], 3)
        self.assertEqual(envelope['data']['observed']['samples'], 4)

    def test_tc_07_17b_nan_on_simulated_side_is_dropped_too(self):
        """缺测不分侧：模拟侧含 NaN 与观测侧同等对待（R7）。"""
        sim_json = self.write_json('sim_nan.json', {'q': [1.2, None, 3.0, 4.4]})
        code, envelope = self.run_main({
            'observed': {'inline': [1.0, 2.0, 3.0, 4.0]},
            'simulated': {'path': sim_json, 'column': 'q'},
            'missingPolicy': 'error',
        })
        self.assertEqual(code, 2, envelope)
        self.assertEqual(envelope['error']['code'], 'DATA_PARSING_FAILED')
        self.assertEqual(envelope['error']['details']['nMissing'], 1)

        code, envelope = self.run_main({
            'observed': {'inline': [1.0, 2.0, 3.0, 4.0]},
            'simulated': {'path': sim_json, 'column': 'q'},
            'missingPolicy': 'drop',
        })
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['nMissing'], 1)
        self.assertEqual(envelope['data']['nValid'], 3)
        self.assertEqual(envelope['data']['simulated']['samples'], 4)

    def test_tc_07_18_insufficient_valid_samples_fails(self):
        """TC-07-18：有效样本 1 → 失败（样本不足）。"""
        obs_json = self.write_json('obs_one.json', {'q': [1.0, None, None]})
        code, envelope = self.run_main({
            'observed': {'path': obs_json, 'column': 'q'},
            'simulated': {'inline': [1.1, 2.1, 3.1]},
            'missingPolicy': 'drop',
        })
        self.assertEqual(code, 2)
        self.assertFalse(envelope['ok'])
        self.assertEqual(envelope['error']['code'], 'DATA_PARSING_FAILED')
        self.assertIn('样本', envelope['error']['message'])

        with self.assertRaises(diagnose.HydroError) as ctx:
            diagnose.compute(pairs_of([1.0], [1.1]), ['NSE'], fake_stat)
        self.assertEqual(ctx.exception.code, 'DATA_PARSING_FAILED')


class LoaderTest(DiagnoseTestBase):
    def test_tc_07_19_csv_single_column_with_explicit_column(self):
        """TC-07-19：CSV 单列 + 显式 column → 正确读出。"""
        csv_path = self.write_text('single.csv', 'q\n1\n2\n3\n4\n')
        times, values = diagnose.load_series({'path': csv_path, 'column': 'q'})
        self.assertIsNone(times, '单列 CSV 没有时间列')
        self.assertEqual(values, [1.0, 2.0, 3.0, 4.0])

    def test_tc_07_19b_csv_two_columns_auto_identifies_time(self):
        """R4：恰有两列（时间+数值）时自动识别，无需 column。"""
        csv_path = self.write_text('auto.csv', 'date,streamflow\n2018-01-01,1.5\n2018-01-02,2.5\n')
        times, values = diagnose.load_series({'path': csv_path})
        self.assertEqual(times, ['2018-01-01', '2018-01-02'])
        self.assertEqual(values, [1.5, 2.5])

    def test_tc_07_19c_csv_missing_cell_becomes_nan_and_bad_text_is_missing(self):
        """空单元格与非空但无法解析的 token 都是缺测（R7，与 inspect 统一）。"""
        csv_path = self.write_text('nan.csv', 'q\n1\n\n3\n')
        _times, values = diagnose.load_series({'path': csv_path, 'column': 'q'})
        self.assertEqual(len(values), 3)
        self.assertTrue(math.isnan(values[1]))

        bad_path = self.write_text('bad.csv', 'q\n1\nabc\n3\n')
        problems = []
        _times, values = diagnose.load_series({'path': bad_path, 'column': 'q'}, problems=problems)
        self.assertEqual(len(values), 3)
        self.assertTrue(math.isnan(values[1]), '无法解析的 token 必须变成缺测')
        self.assertEqual(len(problems), 1, '无法解析的 token 必须被记录，供 warnings/错误文案使用')
        self.assertEqual(problems[0]['value'], 'abc')

    def test_tc_07_19d_csv_missing_column_fails(self):
        csv_path = self.write_text('nocol.csv', 'date,q\n2018-01-01,1.5\n')
        with self.assertRaises(diagnose.HydroError) as ctx:
            diagnose.load_series({'path': csv_path, 'column': 'sim'})
        self.assertEqual(ctx.exception.code, 'DATA_PARSING_FAILED')
        self.assertIn('sim', str(ctx.exception))

    def test_json_dict_with_column_and_time(self):
        json_path = self.write_json(
            'series.json',
            {'date': ['2018-01-01', '2018-01-02'], 'q': [1.0, 2.0]},
        )
        times, values = diagnose.load_series({'path': json_path, 'column': 'q'})
        self.assertEqual(times, ['2018-01-01', '2018-01-02'])
        self.assertEqual(values, [1.0, 2.0])

    def test_json_plain_array(self):
        json_path = self.write_json('plain.json', [1.0, 2.0, 3.0])
        times, values = diagnose.load_series({'path': json_path})
        self.assertIsNone(times)
        self.assertEqual(values, [1.0, 2.0, 3.0])

    def test_unsupported_extension_fails_with_supported_list(self):
        path = self.write_text('data.xlsx', 'irrelevant')
        with self.assertRaises(diagnose.HydroError) as ctx:
            diagnose.load_series({'path': path})
        self.assertEqual(ctx.exception.code, 'INVALID_INPUT')
        for ext in ('csv', 'json', 'npz'):
            self.assertIn(ext, str(ctx.exception))

    def test_missing_file_fails_as_data_parsing(self):
        with self.assertRaises(diagnose.HydroError) as ctx:
            diagnose.load_series({'path': os.path.join(self.tmpdir, 'nope.csv'), 'column': 'q'})
        self.assertEqual(ctx.exception.code, 'DATA_PARSING_FAILED')

    @unittest.skipUnless(
        importlib.util.find_spec('numpy') is not None,
        'npz 读取需要 numpy（惰性 import）；本机系统 python3 未安装时跳过',
    )
    def test_npz_roundtrip(self):
        import numpy

        npz_path = os.path.join(self.tmpdir, 'series.npz')
        numpy.savez(npz_path, q=numpy.array([1.0, 2.0, 3.0]))
        _times, values = diagnose.load_series({'path': npz_path, 'column': 'q'})
        self.assertEqual(values, [1.0, 2.0, 3.0])


class ContractTest(DiagnoseTestBase):
    def test_tc_07_20_unknown_metric_fails_and_lists_supported(self):
        """TC-07-20：请求非法指标 → 失败并列出支持项。"""
        code, envelope = self.run_main({
            'observed': {'inline': [1, 2, 3]},
            'simulated': {'inline': [1.2, 2.1, 3.1]},
            'metrics': ['NSE', 'FOO'],
        })
        self.assertEqual(code, 2)
        self.assertFalse(envelope['ok'])
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')
        for metric in EXPECTED_METRICS:
            self.assertIn(metric, envelope['error']['message'])

    def test_time_range_filters_after_alignment_inclusive(self):
        """R6：timeRange 在对齐之后按日期字符串比较，两端含。"""
        obs = (
            ['2018-01-01', '2018-01-02', '2018-01-03', '2018-01-04'],
            [1.0, 2.0, 3.0, 4.0],
        )
        sim = (
            ['2018-01-01', '2018-01-02', '2018-01-03', '2018-01-04'],
            [1.1, 2.1, 3.1, 4.1],
        )
        pairs, _warnings = diagnose.align(obs, sim)
        kept = diagnose.filter_time_range(pairs, ['2018-01-02', '2018-01-03'])
        self.assertEqual([pair[0] for pair in kept], ['2018-01-02', '2018-01-03'])

    def test_time_range_without_time_column_fails(self):
        code, envelope = self.run_main({
            'observed': {'inline': [1, 2, 3]},
            'simulated': {'inline': [1.2, 2.1, 3.1]},
            'timeRange': ['2018-01-01', '2018-12-31'],
        })
        self.assertEqual(code, 2)
        self.assertFalse(envelope['ok'])
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

    def test_request_file_argument_missing(self):
        code, envelope = self.run_main({}, argv=[SCRIPT_PATH])
        self.assertEqual(code, 2)
        self.assertFalse(envelope['ok'])
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

    def test_request_file_unparseable(self):
        path = self.write_text('broken.json', '{not json')
        code, envelope = self.run_main({}, request_path=path)
        self.assertEqual(code, 2)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

    def test_no_artifact_or_side_effect_files(self):
        """边界：只出数，不落产物——成功调用后临时目录只多出 request 文件。"""
        self.run_main({
            'observed': {'inline': [1, 2, 3]},
            'simulated': {'inline': [1.2, 2.1, 3.1]},
        })
        leftovers = [name for name in os.listdir(self.tmpdir) if not name.startswith('request-')]
        self.assertEqual(leftovers, [], 'diagnose 不得写任何产物文件')

    def test_script_top_level_imports_no_third_party(self):
        """模块顶层不得 import hydroutils / numpy / pandas（3.9 + 零依赖可测的前提）。

        新起解释器单独加载本模块再检查：直接断言 ``sys.modules`` 会随本进程里
        先跑过哪些用例而变化（全量 discover 时其他用例会先导入第三方包），
        既可能是假绿也可能是假红。
        """
        probe = (
            'import importlib.util, sys\n'
            'spec = importlib.util.spec_from_file_location("diagnose_probe", %r)\n'
            'mod = importlib.util.module_from_spec(spec)\n'
            'spec.loader.exec_module(mod)\n'
            'leaked = [n for n in ("hydroutils", "pandas", "numpy") if n in sys.modules]\n'
            'print(",".join(leaked))\n'
        ) % SCRIPT_PATH
        done = subprocess.run([sys.executable, '-c', probe], capture_output=True, text=True, check=False)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout.strip(), '', '顶层 import 引入了第三方包：%s' % done.stdout.strip())

    def test_both_sides_inline_ok(self):
        """内联数组是最快路径：不经文件 I/O。"""
        times, values = diagnose.load_series({'inline': [1, 2, 3]}, None)
        self.assertIsNone(times)
        self.assertEqual(values, [1.0, 2.0, 3.0])

        with self.assertRaises(diagnose.HydroError) as ctx:
            diagnose.load_series({'inline': [1, 2], 'path': 'x.csv'}, None)
        self.assertEqual(ctx.exception.code, 'INVALID_INPUT')

    def test_units_are_echoed(self):
        code, envelope = self.run_main({
            'observed': {'inline': [1, 2, 3], 'basinId': '001', 'unit': 'mm/d'},
            'simulated': {'inline': [1.2, 2.1, 3.1], 'basinId': '001', 'unit': 'mm/d'},
        })
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['observed'], {'basinId': '001', 'unit': 'mm/d', 'samples': 3})
        self.assertEqual(envelope['data']['simulated'], {'basinId': '001', 'unit': 'mm/d', 'samples': 3})
        self.assertEqual(envelope['artifacts'], [])

    def test_non_finite_metric_becomes_null(self):
        """Corr 等指标可能算出 NaN；信封必须是 JSON 合法值（null），不能输出 NaN 字面量。"""

        def nan_stat(obs, sim):
            return {
                'NSE': float('nan'),
                'KGE': 0.5,
                'RMSE': 1.0,
                'Bias': 0.0,
                'ubRMSE': 1.0,
                'Corr': float('nan'),
                'R2': float('nan'),
                'FHV': 0.1,
                'FLV': 0.05,
            }

        code, envelope = self.run_main({
            'observed': {'inline': [1, 2, 3]},
            'simulated': {'inline': [1, 2, 3]},
            'metrics': ['NSE', 'KGE'],
        }, stat_fn=nan_stat)
        self.assertEqual(code, 0, envelope)
        self.assertIsNone(envelope['data']['metrics']['NSE'])
        self.assertEqual(envelope['data']['metrics']['KGE'], 0.5)
        self.assertTrue(envelope['warnings'], '非有限值降级为 null 时应给出 warning')


# ----------------------------------------------------------------------
# TC-07-21 … TC-07-30：R13–R19 新增契约（重复时间戳 / 丢弃披露 /
# 路径边界 / 编码与字段数 / 非有限值 / 数据退化 / 指标表一致性）
# ----------------------------------------------------------------------


class DuplicateTimestampTest(DiagnoseTestBase):
    """R13：同一侧重复时间戳不得静默复用另一侧同一天的值。"""

    def _fixtures(self):
        obs = self.write_text(
            'obs_dup.csv',
            'date,q\n2020-01-01,1.0\n2020-01-01,2.0\n2020-01-02,3.0\n',
        )
        sim = self.write_text('sim_dup.csv', 'date,q\n2020-01-01,1.1\n2020-01-02,3.3\n')
        return obs, sim

    def test_tc_07_21_duplicate_timestamp_with_error_policy_fails(self):
        obs, sim = self._fixtures()
        code, envelope = self.run_main({
            'observed': {'path': obs, 'column': 'q'},
            'simulated': {'path': sim, 'column': 'q'},
        })
        self.assertEqual(code, 2, envelope)
        self.assertFalse(envelope['ok'])
        error = envelope['error']
        self.assertEqual(error['code'], 'DATA_PARSING_FAILED')
        self.assertIn('重复', error['message'])
        self.assertIn('2020-01-01', error['message'], 'message 必须点名重复的日期')
        self.assertIn('2', error['message'], 'message 必须给出该日期的次数')
        self.assertIn('drop', json.dumps(error, ensure_ascii=False))
        # 用户最可能的来路是 hydro_series 的多流域产物（宽表）：提示要指到能用的路径上
        self.assertIn('dataset 形态', json.dumps(error, ensure_ascii=False))

    def test_tc_07_21b_empty_timestamp_is_rejected_not_mispaired(self):
        """时间列有空值时不能按时间对齐（否则空串会被当成同一个时间复用）。"""
        obs = self.write_text(
            'obs_empty_time.csv',
            'date,q\n2020-01-01,1.0\n,2.0\n2020-01-03,3.0\n',
        )
        sim = self.write_text(
            'sim_empty_time.csv',
            'date,q\n2020-01-01,1.1\n2020-01-02,2.1\n2020-01-03,3.1\n',
        )
        code, envelope = self.run_main({
            'observed': {'path': obs, 'column': 'q'},
            'simulated': {'path': sim, 'column': 'q'},
        })
        self.assertEqual(code, 2, envelope)
        self.assertEqual(envelope['error']['code'], 'DATA_PARSING_FAILED')
        self.assertIn('空值', envelope['error']['message'])

    def test_tc_07_22_duplicate_timestamp_with_drop_policy_keeps_first(self):
        obs, sim = self._fixtures()
        code, envelope = self.run_main({
            'observed': {'path': obs, 'column': 'q'},
            'simulated': {'path': sim, 'column': 'q'},
            'missingPolicy': 'drop',
            'metrics': ['Bias'],
        })
        self.assertEqual(code, 0, envelope)
        data = envelope['data']
        self.assertEqual(data['nValid'], 2)
        self.assertEqual(data['nMissing'], 0)
        self.assertEqual(data['nDropped'], 1, '重复日期丢弃数必须计入 nDropped')
        self.assertEqual(data['observed']['samples'], 3, 'samples 是文件真实行数')
        self.assertEqual(data['simulated']['samples'], 2)
        warnings = envelope['warnings']
        self.assertTrue(
            any('重复' in line and '丢弃' in line for line in warnings),
            'drop 策略必须写一条含重复与丢弃数的 warning，实际：%r' % (warnings,),
        )
        self.assertAlmostEqual(data['metrics']['Bias'], 0.2, places=9)


class DropReportingTest(DiagnoseTestBase):
    """R14：因无交集 / timeRange 丢弃的样本必须写进 nDropped。"""

    def test_tc_07_23_partial_overlap_reports_n_dropped_and_real_samples(self):
        obs = self.write_text(
            'obs_partial.csv',
            'date,q\n2020-01-01,1.0\n2020-01-02,2.0\n2020-01-03,3.0\n2020-01-04,4.0\n',
        )
        sim = self.write_text('sim_partial.csv', 'date,q\n2020-01-02,2.2\n2020-01-03,3.3\n')
        code, envelope = self.run_main({
            'observed': {'path': obs, 'column': 'q'},
            'simulated': {'path': sim, 'column': 'q'},
        })
        self.assertEqual(code, 0, envelope)
        data = envelope['data']
        self.assertEqual(data['nValid'], 2)
        self.assertEqual(data['nDropped'], 2, '观测丢了 2 行、模拟没有多余行 → nDropped=2')
        self.assertEqual(data['observed']['samples'], 4)
        self.assertEqual(data['simulated']['samples'], 2)
        self.assertTrue(envelope['warnings'], 'nDropped>0 时必须有 warning')

    def test_tc_07_23b_time_range_dropped_is_counted(self):
        obs = self.write_text(
            'obs_range.csv',
            'date,q\n2020-01-01,1.0\n2020-01-02,2.0\n2020-01-03,3.0\n2020-01-04,4.0\n',
        )
        sim = self.write_text(
            'sim_range.csv',
            'date,q\n2020-01-01,1.1\n2020-01-02,2.1\n2020-01-03,3.1\n2020-01-04,4.1\n',
        )
        code, envelope = self.run_main({
            'observed': {'path': obs, 'column': 'q'},
            'simulated': {'path': sim, 'column': 'q'},
            'timeRange': ['2020-01-02', '2020-01-03'],
        })
        self.assertEqual(code, 0, envelope)
        data = envelope['data']
        self.assertEqual(data['nValid'], 2)
        self.assertEqual(data['nDropped'], 2, 'timeRange 过滤掉的 2 个对齐样本必须披露')
        self.assertEqual(data['observed']['samples'], 4, 'samples 不受 timeRange 影响')
        self.assertTrue(any('timeRange' in line for line in envelope['warnings']))

    def test_tc_07_23c_duplicate_rows_do_not_inflate_samples(self):
        """R13+R14：观测同日 2 条、模拟同日 1 条 → 两侧 samples 各自真实行数。"""
        obs = self.write_text(
            'obs_dup2.csv',
            'date,q\n2020-01-01,1.0\n2020-01-01,2.0\n2020-01-02,3.0\n',
        )
        sim = self.write_text('sim_dup2.csv', 'date,q\n2020-01-01,1.1\n2020-01-02,3.3\n')
        code, envelope = self.run_main({
            'observed': {'path': obs, 'column': 'q'},
            'simulated': {'path': sim, 'column': 'q'},
            'missingPolicy': 'drop',
        })
        self.assertEqual(code, 0, envelope)
        data = envelope['data']
        self.assertEqual(data['observed']['samples'], 3)
        self.assertEqual(data['simulated']['samples'], 2)
        self.assertEqual(data['nDropped'], 1)


class PathBoundaryTest(DiagnoseTestBase):
    """R15：相对路径按会话工作目录解析，绝对路径不得越界（除非显式开启）。"""

    def _session(self):
        path = os.path.join(self.tmpdir, 'session')
        if not os.path.isdir(path):
            os.makedirs(path)
        return path

    def _write_outside_secret(self):
        outside = os.path.join(self.tmpdir, 'outside')
        if not os.path.isdir(outside):
            os.makedirs(outside)
        path = os.path.join(outside, 'secret.csv')
        with open(path, 'w', encoding='utf-8', newline='') as handle:
            handle.write('date,q\n2020-01-01,9.0\n2020-01-02,9.0\n')
        return path

    def test_tc_07_24_relative_escape_is_rejected_without_reading(self):
        session = self._session()
        self._write_outside_secret()
        code, envelope = self.run_main({
            'observed': {'path': '../outside/secret.csv', 'column': 'q'},
            'simulated': {'inline': [9.0, 9.0]},
            'workspaceRoot': session,
        })
        self.assertEqual(code, 2, envelope)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')
        self.assertIn('工作区', envelope['error']['message'])
        self.assertIn('allowDataOutsideWorkspace', json.dumps(envelope['error'], ensure_ascii=False))

    def test_tc_07_24b_absolute_outside_requires_explicit_flag(self):
        session = self._session()
        secret = self._write_outside_secret()
        params = {
            'observed': {'path': secret, 'column': 'q'},
            'simulated': {'inline': [9.0, 9.0]},
            'workspaceRoot': session,
        }
        code, envelope = self.run_main(dict(params))
        self.assertEqual(code, 2, envelope)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

        allowed = dict(params)
        allowed['allowDataOutsideWorkspace'] = True
        code, envelope = self.run_main(allowed)
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['nValid'], 2)

    def test_tc_07_24c_symlink_escape_is_rejected(self):
        session = self._session()
        secret = self._write_outside_secret()
        link = os.path.join(session, 'link.csv')
        try:
            os.symlink(secret, link)
        except (OSError, NotImplementedError):
            self.skipTest('本机不支持创建符号链接')
        code, envelope = self.run_main({
            'observed': {'path': 'link.csv', 'column': 'q'},
            'simulated': {'inline': [9.0, 9.0]},
            'workspaceRoot': session,
        })
        self.assertEqual(code, 2, envelope)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

    def test_tc_07_24d_path_without_workspace_root_is_rejected(self):
        obs = self.write_text('obs_rootless.csv', 'date,q\n2020-01-01,1.0\n2020-01-02,2.0\n')
        request = self.write_json('request-rootless.json', {
            'schemaVersion': 1,
            'operation': 'diagnose',
            'params': {
                'observed': {'path': obs, 'column': 'q'},
                'simulated': {'inline': [1.0, 2.0]},
            },
            'artifactDir': self.tmpdir,
        })
        code, envelope = self.run_main({}, request_path=request)
        self.assertEqual(code, 2, envelope)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')
        self.assertIn('workspaceRoot', envelope['error']['message'])

    def test_tc_07_25_relative_path_resolves_against_workspace_root(self):
        session = self._session()
        with open(os.path.join(session, 'obs.csv'), 'w', encoding='utf-8', newline='') as handle:
            handle.write('date,q\n2020-01-01,1.0\n2020-01-02,2.0\n')
        with open(os.path.join(session, 'sim.csv'), 'w', encoding='utf-8', newline='') as handle:
            handle.write('date,q\n2020-01-01,1.1\n2020-01-02,2.1\n')
        code, envelope = self.run_main({
            'observed': {'path': 'obs.csv', 'column': 'q'},
            'simulated': {'path': 'sim.csv', 'column': 'q'},
            'workspaceRoot': session,
        })
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['nValid'], 2)

    def test_tc_07_25c_allowed_roots_whitelist_is_honoured(self):
        """TC-12-40/41：插件物化缓存（<cacheRoot>/series）在会话工作区之外，
        但作为显式白名单必须被放行；白名单之外的目录仍然拒绝。"""
        session = self._session()
        cache = os.path.join(self.tmpdir, 'cache', 'series')
        if not os.path.isdir(cache):
            os.makedirs(cache)
        materialized = os.path.join(cache, 'abc123.csv')
        with open(materialized, 'w', encoding='utf-8', newline='') as handle:
            handle.write('time,value\n2020-01-01,1.0\n2020-01-02,2.0\n')
        secret = self._write_outside_secret()

        params = {
            'observed': {'path': materialized, 'timeColumn': 'time', 'column': 'value'},
            'simulated': {'inline': [1.0, 2.0]},
            'workspaceRoot': session,
        }
        code, envelope = self.run_main(dict(params))
        self.assertEqual(code, 2, envelope)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

        allowed = dict(params)
        allowed['allowedRoots'] = [cache]
        code, envelope = self.run_main(allowed)
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['nValid'], 2)

        # 白名单只认列出的目录：别处的绝对路径仍被拒
        not_allowed = {
            'observed': {'path': secret, 'column': 'q'},
            'simulated': {'inline': [9.0, 9.0]},
            'workspaceRoot': session,
            'allowedRoots': [cache],
        }
        code, envelope = self.run_main(not_allowed)
        self.assertEqual(code, 2, envelope)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

    def test_tc_07_25b_absolute_path_inside_workspace_is_allowed(self):
        session = self._session()
        obs = os.path.join(session, 'obs_in.csv')
        with open(obs, 'w', encoding='utf-8', newline='') as handle:
            handle.write('date,q\n2020-01-01,1.0\n2020-01-02,2.0\n')
        code, envelope = self.run_main({
            'observed': {'path': obs, 'column': 'q'},
            'simulated': {'inline': [1.0, 2.0]},
            'workspaceRoot': session,
        })
        self.assertEqual(code, 0, envelope)


class DirtyFileTest(DiagnoseTestBase):
    """R16 / R17 / R18：编码、字段数、非有限值。"""

    def _write_bytes(self, name, payload):
        path = os.path.join(self.tmpdir, name)
        with open(path, 'wb') as handle:
            handle.write(payload)
        return path

    def test_tc_07_26_gbk_csv_reports_encoding_and_utf8_hint(self):
        path = self._write_bytes(
            'gbk.csv',
            b'\xc8\xd5\xc6\xda,\xc1\xf7\xc1\xbf\n2020-01-01,1.0\n2020-01-02,2.0\n',
        )
        code, envelope = self.run_main({
            'observed': {'path': path, 'column': 'q'},
            'simulated': {'inline': [1.0, 2.0]},
        })
        self.assertEqual(code, 2, envelope)
        self.assertEqual(envelope['error']['code'], 'DATA_PARSING_FAILED')
        self.assertIn('另存为 UTF-8', envelope['error']['message'])

    def test_tc_07_26b_bom_csv_is_tolerated(self):
        path = self._write_bytes(
            'bom.csv',
            b'\xef\xbb\xbfdate,q\n2020-01-01,1.0\n2020-01-02,2.0\n',
        )
        code, envelope = self.run_main({
            'observed': {'path': path, 'column': 'q'},
            'simulated': {'inline': [1.0, 2.0]},
        })
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['nValid'], 2)

    def test_tc_07_27_unquoted_thousands_separator_fails(self):
        path = self.write_text('thousands.csv', 'q\n1234\n1,234\n5\n6\n')
        code, envelope = self.run_main({
            'observed': {'path': path, 'column': 'q'},
            'simulated': {'inline': [1234.0, 1234.0, 5.0, 6.0]},
        })
        self.assertEqual(code, 2, envelope)
        self.assertEqual(envelope['error']['code'], 'DATA_PARSING_FAILED')
        message = envelope['error']['message']
        self.assertTrue(
            '千分位' in message or '引号' in message or '字段' in message,
            'message 必须解释字段数超表头的常见原因，实际：%s' % message,
        )

    def test_tc_07_28_inf_is_treated_as_missing(self):
        path = self.write_text('inf.csv', 'q\n1e999\n2\n3\n4\n')
        error_code, error_envelope = self.run_main({
            'observed': {'path': path, 'column': 'q'},
            'simulated': {'inline': [1.0, 2.0, 3.0, 4.0]},
        })
        self.assertEqual(error_code, 2, error_envelope)
        self.assertEqual(error_envelope['error']['code'], 'DATA_PARSING_FAILED')
        self.assertEqual(error_envelope['error']['details']['nMissing'], 1)

        code, envelope = self.run_main({
            'observed': {'path': path, 'column': 'q'},
            'simulated': {'inline': [1.0, 2.0, 3.0, 4.0]},
            'missingPolicy': 'drop',
        })
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['nMissing'], 1)
        self.assertEqual(envelope['data']['nValid'], 3)


class DegenerateDataTest(DiagnoseTestBase):
    """R19：数据退化不得报成上游故障。"""

    def test_tc_07_29_zero_division_is_data_error_with_actionable_hint(self):
        def zero_stat(_obs, _sim):
            raise ZeroDivisionError('float division by zero')

        code, envelope = self.run_main({
            'observed': {'inline': [0, 0, 0, 0]},
            'simulated': {'inline': [1, 2, 3, 4]},
            'metrics': ['FHV'],
        }, stat_fn=zero_stat)
        self.assertEqual(code, 2, '数据退化属于输入问题，退出码必须是 2')
        self.assertEqual(envelope['error']['code'], 'DATA_PARSING_FAILED')
        hint = str(envelope['error']['details'].get('hint', ''))
        self.assertTrue('全零' in hint or '常量' in hint, hint)
        self.assertNotIn('hydroutils 版本', hint, '不得把方向指向上游版本')

    def test_tc_07_29b_value_error_and_index_error_are_data_errors(self):
        for exception in (ValueError('need at least 2 valid points'), IndexError('index out of bounds')):
            def failing(_obs, _sim, _error=exception):
                raise _error

            code, envelope = self.run_main({
                'observed': {'inline': [1, 2, 3]},
                'simulated': {'inline': [1.1, 2.1, 3.1]},
                'metrics': ['NSE'],
            }, stat_fn=failing)
            self.assertEqual(code, 2, envelope)
            self.assertEqual(envelope['error']['code'], 'DATA_PARSING_FAILED')

    def test_tc_07_29c_nan_metrics_degrade_to_null_with_warning(self):
        def nan_stat(_obs, _sim):
            return {
                'NSE': float('nan'),
                'KGE': 0.5,
                'RMSE': 1.0,
                'Bias': 0.0,
                'ubRMSE': 1.0,
                'Corr': float('nan'),
                'R2': float('nan'),
                'FHV': float('inf'),
                'FLV': 0.05,
            }

        code, envelope = self.run_main({
            'observed': {'inline': [0, 0, 0, 0]},
            'simulated': {'inline': [1, 2, 3, 4]},
            'metrics': ['NSE', 'KGE', 'FHV'],
        }, stat_fn=nan_stat)
        self.assertEqual(code, 0, envelope)
        metrics = envelope['data']['metrics']
        self.assertIsNone(metrics['NSE'])
        self.assertEqual(metrics['KGE'], 0.5)
        self.assertIsNone(metrics['FHV'], 'inf 与 NaN 一样必须降级为 null')
        warnings = envelope['warnings']
        self.assertTrue(any('NSE' in line for line in warnings))
        self.assertTrue(any('FHV' in line for line in warnings))


class NullReasonWarningsTest(DiagnoseTestBase):
    """D7：指标为 null 时 warning 必须说清原因，而不是只说“不是有限数值”。"""

    def test_tc_07_36_constant_series_null_explains_zero_variance(self):
        def nan_stat(obs, sim):
            return {
                'NSE': float('nan'),
                'KGE': float('nan'),
                'RMSE': 1.0,
                'Bias': 0.0,
                'ubRMSE': 1.0,
                'Corr': float('nan'),
                'R2': float('nan'),
                'FHV': 0.1,
                'FLV': 0.05,
            }

        code, envelope = self.run_main({
            'observed': {'inline': [0, 0, 0, 0]},
            'simulated': {'inline': [1, 2, 3, 4]},
            'metrics': ['NSE', 'KGE'],
        }, stat_fn=nan_stat)
        self.assertEqual(code, 0, envelope)
        self.assertIsNone(envelope['data']['metrics']['NSE'])
        self.assertIsNone(envelope['data']['metrics']['KGE'])
        joined = '\n'.join(envelope['warnings'])
        self.assertIn('NSE', joined)
        self.assertIn('KGE', joined)
        self.assertIn('方差', joined, '必须说明方差为 0：%r' % (envelope['warnings'],))
        self.assertIn('常量', joined, '必须说明是常量序列：%r' % (envelope['warnings'],))
        self.assertNotIn('不是有限数值，已置为 null', joined, '不得只给泛泛的“不是有限数值”')

    def test_tc_07_37_small_sample_null_explains_percentile(self):
        def nan_stat(obs, sim):
            return {
                'NSE': 0.5, 'KGE': 0.5, 'RMSE': 1.0, 'Bias': 0.0,
                'ubRMSE': 1.0, 'Corr': 0.5, 'R2': 0.25,
                'FHV': float('nan'), 'FLV': float('nan'),
            }

        observed = [1, 2, 3, 4, 5, 6, 7, 8]
        code, envelope = self.run_main({
            'observed': {'inline': observed},
            'simulated': {'inline': [1.1, 2.1, 3.1, 4.1, 5.1, 6.1, 7.1, 8.1]},
            'metrics': ['FHV', 'FLV'],
        }, stat_fn=nan_stat)
        self.assertEqual(code, 0, envelope)
        joined = '\n'.join(envelope['warnings'])
        self.assertIn('FHV', joined)
        self.assertIn('2%', joined, '必须说明取不到 2%% 分位：%r' % (envelope['warnings'],))
        self.assertIn('样本', joined, '必须说明样本太少：%r' % (envelope['warnings'],))

    def test_tc_07_38_directory_path_is_rejected_explicitly(self):
        directory = os.path.join(self.tmpdir, 'a-directory.csv')
        os.makedirs(directory, exist_ok=True)
        code, envelope = self.run_main({
            'observed': {'path': directory},
            'simulated': {'inline': [1, 2]},
        })
        self.assertEqual(code, 2, envelope)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')
        self.assertIn('目录', envelope['error']['message'])
        self.assertNotIn('不受支持', envelope['error']['message'])


class StatInputContractTest(DiagnoseTestBase):
    """P0-A 回归：上游 `stat_error_i` 的第一行就按 ndarray 索引，绝不能收到 list。"""

    def test_tc_07_30a_stat_fn_receives_numpy_asarray_result(self):
        captured = {}

        def fake_asarray(values, dtype=None):
            captured['dtype'] = dtype
            return ('ndarray', tuple(float(value) for value in values))

        seen = {}

        def spy(obs, sim):
            seen['obs'] = obs
            seen['sim'] = sim
            return {name: 0.0 for name in EXPECTED_METRICS}

        real = sys.modules.get('numpy', _MISSING)
        sys.modules['numpy'] = types.SimpleNamespace(asarray=fake_asarray)
        try:
            diagnose.compute(pairs_of([1, 2], [1.5, 2.5]), ['NSE'], spy)
        finally:
            if real is _MISSING:
                del sys.modules['numpy']
            else:
                sys.modules['numpy'] = real

        self.assertEqual(captured.get('dtype'), float, '必须显式 asarray(values, dtype=float)')
        self.assertEqual(seen['obs'], ('ndarray', (1.0, 2.0)), '观测侧必须经 numpy.asarray 后再传上游')
        self.assertEqual(seen['sim'], ('ndarray', (1.5, 2.5)))

    @unittest.skipUnless(
        importlib.util.find_spec('numpy') is not None,
        '真实 ndarray 断言需要 numpy（惰性 import）；系统 python3 未安装时跳过',
    )
    def test_tc_07_30b_real_numpy_arrays_are_passed(self):
        import numpy

        seen = {}

        def spy(obs, sim):
            seen['obs_type'] = type(obs)
            seen['sim_type'] = type(sim)
            seen['obs_dtype'] = getattr(obs, 'dtype', None)
            return {name: 0.0 for name in EXPECTED_METRICS}

        diagnose.compute(pairs_of([1, 2, 3], [1.1, 2.1, 3.1]), ['NSE'], spy)
        self.assertIs(seen['obs_type'], numpy.ndarray)
        self.assertIs(seen['sim_type'], numpy.ndarray)
        self.assertEqual(str(seen['obs_dtype']), 'float64')


class MetricsTableConsistencyTest(unittest.TestCase):
    """TC-07-30：JS 与 Python 的 SUPPORTED_METRICS 必须完全一致（静态比对）。"""

    def test_tc_07_30_js_and_python_metric_lists_match(self):
        js_path = os.path.abspath(os.path.join(
            HERE, '..', '..', 'src', 'packages', 'hydroutils', 'tools', 'diagnose.logic.js'
        ))
        with open(js_path, 'r', encoding='utf-8') as handle:
            source = handle.read()
        match = re.search(r'SUPPORTED_METRICS\s*=\s*Object\.freeze\([^[]*\[([^\]]*)\]', source)
        self.assertIsNotNone(match, '无法从 diagnose.logic.js 解析 SUPPORTED_METRICS')
        js_metrics = re.findall(r"['\"]([A-Za-z0-9_]+)['\"]", match.group(1))
        self.assertEqual(list(diagnose.SUPPORTED_METRICS), EXPECTED_METRICS)
        self.assertEqual(js_metrics, EXPECTED_METRICS, 'JS 与 Python 的指标表必须完全一致')
        self.assertEqual(list(diagnose.DEFAULT_METRICS), ['NSE', 'KGE', 'RMSE'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
