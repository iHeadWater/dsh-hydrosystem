#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""``python/qc.py`` 的单元测试 —— specs/13 的 TC-13-25 … TC-13-38。

运行方式（仓库根目录）::

    PYTHONPYCACHEPREFIX=.pycache-tmp python3 test/python/test_qc.py

硬约束：
    - 只用标准库 ``unittest``；脚本模块顶层不得 import numpy/pandas/hydroutils
      （有单独用例守护），因此系统 python3（3.9）能跑「校验 + 读文件」这一半；
    - 检测/修复需要 pandas + numpy，缺这两个包时相关用例 **skip**（不是失败）——
      在 venv 解释器下会全跑：``~/.dsh/data/hydrosystem/venv/bin/python``；
    - 上游 ``StreamflowCleaner`` 用 ``sys.modules`` 桩替换，绝不真的联网或下载。
"""

import contextlib
import csv
import importlib.util
import io
import json
import math
import os
import re
import shutil
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
SCRIPT_PATH = os.path.join(ROOT, 'src', 'packages', 'hydroutils', 'python', 'qc.py')
LOGIC_PATH = os.path.join(ROOT, 'src', 'packages', 'hydroutils', 'tools', 'qc.logic.js')


def _load_script_module():
    spec = importlib.util.spec_from_file_location('qc_under_test', SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


qc = _load_script_module()


def _has_scientific_stack():
    for name in ('numpy', 'pandas'):
        if importlib.util.find_spec(name) is None:
            return False
    return True


HAS_SCIENTIFIC = _has_scientific_stack()
SKIP_SCIENTIFIC = unittest.skipUnless(
    HAS_SCIENTIFIC, '需要 numpy + pandas（用 venv 的 python 跑完整套件）')


# --------------------------------------------------------------------------- #
# 夹具
# --------------------------------------------------------------------------- #
def _daily_csv(rows, value_column='q', time_column='time'):
    """rows: [(days_offset, value|None)] → CSV 文本。"""
    base = datetime(2014, 1, 1)
    lines = ['%s,%s' % (time_column, value_column)]
    for offset, value in rows:
        moment = (base + timedelta(days=offset)).strftime('%Y-%m-%d')
        lines.append('%s,%s' % (moment, '' if value is None else value))
    return '\n'.join(lines) + '\n'


def _series(count=40, spike_at=None, spike_value=40.0, sentinel_at=None,
            constant_from=None, constant_to=None, constant_value=-28.288483,
            missing=()):
    rows = []
    for index in range(count):
        if index in missing:
            rows.append((index, None))
        elif spike_at is not None and index == spike_at:
            rows.append((index, spike_value))
        elif sentinel_at is not None and index == sentinel_at:
            rows.append((index, -999))
        elif constant_from is not None and constant_to is not None and constant_from <= index <= constant_to:
            rows.append((index, constant_value))
        else:
            rows.append((index, 3.9 + 2.0 * math.sin(index / 3.0)))
    return rows


class QcTestBase(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.mkdtemp(prefix='qc-', dir=HERE)
        self._request_seq = 0

    def tearDown(self):
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    # -- 文件 --------------------------------------------------------------
    def write_text(self, name, text):
        path = os.path.join(self.tmpdir, name)
        with open(path, 'w', encoding='utf-8', newline='') as handle:
            handle.write(text)
        return path

    def write_csv(self, name, rows, **kwargs):
        return self.write_text(name, _daily_csv(rows, **kwargs))

    def write_request(self, params, artifact_dir=None):
        self._request_seq += 1
        payload_params = dict(params)
        payload_params.setdefault('workspaceRoot', self.tmpdir)
        payload_params.setdefault('allowedRoots', [self.tmpdir])
        payload = {
            'schemaVersion': 1,
            'operation': 'qc-check',
            'params': payload_params,
            'artifactDir': artifact_dir if artifact_dir is not None else self.tmpdir,
        }
        path = os.path.join(self.tmpdir, 'request-%d.json' % self._request_seq)
        with open(path, 'w', encoding='utf-8') as handle:
            json.dump(payload, handle, ensure_ascii=False)
        return path

    def run_main(self, params, artifact_dir=None, argv=None):
        path = argv if isinstance(argv, str) else self.write_request(params, artifact_dir)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = qc.main([SCRIPT_PATH, path])
        text = out.getvalue().strip()
        self.assertEqual(len(text.splitlines()), 1, 'stdout 必须恰好一行 JSON：%r' % text)
        return code, json.loads(text)

    def ok(self, params, artifact_dir=None):
        code, envelope = self.run_main(params, artifact_dir)
        self.assertEqual(code, 0, envelope)
        self.assertTrue(envelope['ok'])
        return envelope['data']

    def expect_error(self, params, expected_code, artifact_dir=None):
        code, envelope = self.run_main(params, artifact_dir)
        self.assertFalse(envelope['ok'], envelope)
        self.assertEqual(envelope['error']['code'], expected_code, envelope['error'])
        self.assertEqual(code, 2, envelope)
        return envelope['error']


# --------------------------------------------------------------------------- #
# 1. 模块卫生 + 双源常量一致
# --------------------------------------------------------------------------- #
class ModuleHygieneTest(unittest.TestCase):
    def test_top_level_imports_are_stdlib_only(self):
        with open(SCRIPT_PATH, 'r', encoding='utf-8') as handle:
            source = handle.read()
        top = source.split('# --------------------------------------------------------------------------- #', 1)[0]
        for forbidden in ('numpy', 'pandas', 'hydroutils', 'hydrodatasource'):
            self.assertNotRegex(top, r'^\s*(import|from)\s+%s' % re.escape(forbidden),
                                '顶层不得 import %s（惰性加载）' % forbidden)

    def test_constants_match_js_logic(self):
        with open(LOGIC_PATH, 'r', encoding='utf-8') as handle:
            js = handle.read()

        checks = re.search(r'QC_CHECKS\s*=\s*Object\.freeze\(\s*\[(.*?)\]\)', js, re.S)
        self.assertIsNotNone(checks, '没在 qc.logic.js 里找到 QC_CHECKS')
        js_checks = re.findall(r"'([a-z_]+)'", checks.group(1))
        self.assertEqual(js_checks, list(qc._USER_CHECK_IDS))

        methods = re.search(r'SMOOTH_METHODS\s*=\s*Object\.freeze\(\s*\[(.*?)\]\)', js, re.S)
        self.assertIsNotNone(methods, '没在 qc.logic.js 里找到 SMOOTH_METHODS')
        js_methods = re.findall(r"'([A-Za-z_]+)'", methods.group(1))
        self.assertEqual(sorted(js_methods), sorted(qc._SMOOTH_WHITELIST))

    def test_max_rows_is_a_named_constant(self):
        self.assertEqual(qc.QC_MAX_ROWS, 5000000)


# --------------------------------------------------------------------------- #
# 2. 参数与边界校验（不需要 pandas）
# --------------------------------------------------------------------------- #
class ParameterValidationTest(QcTestBase):
    def test_unknown_action(self):
        error = self.expect_error({'action': 'repair'}, 'INVALID_INPUT')
        self.assertIn('check', error['details']['hint'])

    def test_missing_action(self):
        self.expect_error({}, 'INVALID_INPUT')

    def test_inline_empty_array(self):
        self.expect_error({'action': 'check', 'input': {'form': 'inline', 'inline': []}},
                          'DATA_PARSING_FAILED')

    def test_inline_time_range_rejected(self):
        error = self.expect_error(
            {'action': 'check', 'timeRange': ['2014-01-01', '2014-02-01'],
             'input': {'form': 'inline', 'inline': [1, 2, 3]}},
            'INVALID_INPUT')
        self.assertIn('时间轴', error['message'])

    def test_dataset_form_is_rejected_here(self):
        error = self.expect_error(
            {'action': 'check', 'input': {'form': 'dataset', 'dataset': 'x'}}, 'INVALID_INPUT')
        self.assertIn('path', error['message'])

    def test_path_must_be_string(self):
        self.expect_error({'action': 'check', 'input': {'form': 'path'}}, 'INVALID_INPUT')

    def test_path_pointing_to_directory(self):
        folder = os.path.join(self.tmpdir, 'dir')
        os.makedirs(folder, exist_ok=True)
        self.expect_error({'action': 'check', 'input': {'form': 'path', 'path': folder}}, 'INVALID_INPUT')

    def test_path_outside_allowed_roots(self):
        outside = os.path.join(tempfile.gettempdir(), 'qc-outside-%d.csv' % os.getpid())
        with open(outside, 'w', encoding='utf-8') as handle:
            handle.write(_daily_csv([(0, 1.0), (1, 2.0)]))
        try:
            error = self.expect_error({
                'action': 'check',
                'input': {'form': 'path', 'path': outside},
            }, 'INVALID_INPUT')
            self.assertIn('越界', error['message'])
            self.assertIn(self.tmpdir, error['details']['readableRoots'])
        finally:
            os.unlink(outside)

    def test_allow_outside_lets_it_through(self):
        outside = os.path.join(tempfile.gettempdir(), 'qc-outside-ok-%d.csv' % os.getpid())
        with open(outside, 'w', encoding='utf-8') as handle:
            handle.write(_daily_csv([(0, 1.0), (1, 2.0)]))
        try:
            # 只验读文件这一步（检测需要 pandas，见 DetectionTest）
            series = qc._read_series({
                'allowDataOutsideWorkspace': True,
                'workspaceRoot': self.tmpdir,
                'allowedRoots': [self.tmpdir],
                'input': {'form': 'path', 'path': outside},
            })
            self.assertEqual(len(series['values']), 2)
        finally:
            os.unlink(outside)

    def test_max_input_bytes(self):
        path = self.write_csv('big.csv', [(0, 1.0), (1, 2.0)])
        error = self.expect_error({
            'action': 'check',
            'maxInputBytes': 5,
            'input': {'form': 'path', 'path': path},
        }, 'INVALID_INPUT')
        self.assertIn('超过上限', error['message'])

    def test_clean_requires_artifact_dir(self):
        error = self.expect_error({'action': 'clean', 'fix': 'mask',
                                   'input': {'form': 'path', 'path': self.write_csv('a.csv', [(0, 1.0), (1, 2.0)])},
                                   'artifactDir': ''}, 'INVALID_INPUT')
        self.assertIn('artifactDir', error['message'])

    def test_smooth_needs_method_and_rejects_blacklist(self):
        path = self.write_csv('a.csv', [(0, 1.0), (1, 2.0)])
        base = {'action': 'clean', 'fix': 'smooth', 'input': {'form': 'path', 'path': path}}
        missing = self.expect_error(base, 'INVALID_INPUT', artifact_dir=self.tmpdir)
        self.assertIn('moving_average', missing['details']['allowed'])
        blocked = self.expect_error(dict(base, smoothMethod='moving_average_diff'),
                                    'INVALID_INPUT', artifact_dir=self.tmpdir)
        self.assertIn('趋势强度', blocked['message'])

    def test_time_range_validation(self):
        times = [datetime(2014, 1, 1) + timedelta(days=index) for index in range(5)]
        series = {'times': times, 'values': [1.0, 2.0, 3.0, 4.0, 5.0]}
        # 注意 _parse_time 支持 %Y/%m/%d，所以这里用真正无法解析的日期
        for value in (['2014-01-01'], ['2014/13/45', '2014-02-01'], ['2014-02-01', '2014-01-01']):
            with self.assertRaises(qc.HydroError) as caught:
                qc._apply_time_range(series, value)
            self.assertEqual(caught.exception.code, 'INVALID_INPUT', value)
        clipped = qc._apply_time_range(series, ['2014-01-02', '2014-01-03'])
        self.assertEqual(len(clipped['values']), 2)

    def test_time_range_without_intersection(self):
        times = [datetime(2014, 1, 1) + timedelta(days=index) for index in range(3)]
        with self.assertRaises(qc.HydroError) as caught:
            qc._apply_time_range({'times': times, 'values': [1.0, 2.0, 3.0]},
                                 ['2020-01-01', '2020-12-31'])
        self.assertEqual(caught.exception.code, 'INVALID_INPUT')


# --------------------------------------------------------------------------- #
# 3. 读文件（不需要 pandas）
# --------------------------------------------------------------------------- #
class ReadingTest(QcTestBase):
    """读文件这一层（纯标准库）：不经 detect，所以系统 python3 也能跑。"""

    def read(self, path, **extra):
        params = {
            'workspaceRoot': self.tmpdir,
            'allowedRoots': [self.tmpdir],
            'input': dict({'form': 'path', 'path': path}, **extra),
        }
        return qc._read_series(params)

    def test_gbk_csv_falls_back(self):
        path = os.path.join(self.tmpdir, 'gbk.csv')
        text = _daily_csv([(0, 1.0), (1, 2.0), (2, 3.0)]).replace('time,q', '时间,流量')
        with open(path, 'wb') as handle:
            handle.write(text.encode('gbk'))
        series = self.read(path, timeColumn='时间', column='流量')
        self.assertEqual(len(series['values']), 3)
        self.assertEqual(series['values'][2], 3.0)

    def test_missing_sentinels_become_nan(self):
        text = 'time,q\n2014-01-01,3.9\n2014-01-02,n/a\n2014-01-03,NA\n2014-01-04,—\n2014-01-05,4.2\n'
        path = self.write_text('dirty.csv', text)
        series = self.read(path)
        self.assertEqual(len(series['values']), 5)
        # 缺测统一表达为 None（不是 nan）：下游 detect 自己决定怎么看待缺测。
        self.assertIsNone(series['values'][1])
        self.assertIsNone(series['values'][2])
        self.assertIsNone(series['values'][3])
        self.assertAlmostEqual(series['values'][4], 4.2)

    def test_unparseable_time_column_is_fatal(self):
        path = self.write_text('bad.csv', 'time,q\nnot-a-date,1\n2020-01-02,2\n')
        with self.assertRaises(qc.HydroError) as caught:
            self.read(path)
        self.assertEqual(caught.exception.code, 'DATA_PARSING_FAILED')

    def test_epoch_seconds_and_millis_accepted(self):
        # _parse_time 按 UTC 解释 epoch，所以基准也要用 UTC 的 2014-01-01
        base = int(datetime(2014, 1, 1, tzinfo=timezone.utc).timestamp())
        text = 'time,q\n%d,1.5\n%d,2.5\n' % (base, base + 86400)
        path = self.write_text('epoch.csv', text)
        self.assertEqual(len(self.read(path)['values']), 2)
        text_ms = 'time,q\n%d,1.5\n%d,2.5\n' % (base * 1000, (base + 86400) * 1000)
        path_ms = self.write_text('epoch-ms.csv', text_ms)
        series = self.read(path_ms)
        self.assertEqual(len(series['values']), 2)
        self.assertEqual(series['times'][0].year, 2014)

    def test_header_only_csv_is_fatal(self):
        path = self.write_text('empty.csv', 'time,q\n')
        with self.assertRaises(qc.HydroError) as caught:
            self.read(path)
        self.assertEqual(caught.exception.code, 'DATA_PARSING_FAILED')

    def test_column_fallbacks(self):
        path = self.write_text('two.csv', 'date,value\n2014-01-01,1\n2014-01-02,2\n')
        series = self.read(path)
        self.assertEqual(series['timeColumn'], 'date')
        self.assertEqual(series['column'], 'value')


# --------------------------------------------------------------------------- #
# 4. 检测（需要 pandas）
# --------------------------------------------------------------------------- #
@SKIP_SCIENTIFIC
class DetectionTest(QcTestBase):
    def check_for(self, rows, checks=None, **params):
        path = self.write_csv('s.csv', rows)
        body = {'action': 'check', 'input': {'form': 'path', 'path': path}}
        if checks is not None:
            body['checks'] = checks
        body.update(params)
        return {item['id']: item for item in self.ok(body)['checks']}

    def test_spike_detected(self):
        entries = self.check_for(_series(60, spike_at=30, spike_value=40.0))
        self.assertEqual(entries['spike']['count'], 1)
        self.assertEqual(entries['spike']['samples'][0]['at'][:10], '2014-01-31')

    def test_flashy_hydrograph_peaks_are_not_spikes(self):
        """真实洪峰不能误报（真机事故 2026-12-03：CAMELS 01052500 误报 157 个洪峰）。

        构造"重尾但连续"的日流量：基流 3，暴雨期连续几天涨到 18（邻居 12~15），
        也就是峰值是邻居的 1.2~1.5 倍，但比 11 天中位数高 5 倍以上。这种形态
        在真实流量里是常态，判成尖峰等于让每个流域都"脏"。
        """
        rows = []
        for index in range(120):
            if 40 <= index <= 46:            # 一场洪水：整体抬升，峰在中间
                rows.append((index, 12.0 + 6.0 * math.sin((index - 40) / 6.0 * math.pi)))
            else:
                rows.append((index, 3.0 + 0.4 * math.sin(index / 5.0)))
        entries = self.check_for(rows)
        self.assertEqual(entries['spike']['count'], 0,
                         entries['spike']['samples'])

    def test_isolated_glitch_still_detected(self):
        """毛刺：一天之内跳到邻居的 10 倍（真实涨落不可能），必须抓到。"""
        rows = [(index, 3.0 + 0.2 * math.sin(index / 5.0)) for index in range(60)]
        rows[30] = (30, 30.0)
        entries = self.check_for(rows)
        self.assertEqual(entries['spike']['count'], 1)

    def test_spike_ratio_validation(self):
        path = self.write_csv('s.csv', _series(60))
        body = {'action': 'check', 'input': {'form': 'path', 'path': path}}
        for bad in (1, 0.5, 'x'):
            error = self.expect_error(dict(body, parameters={'spikeRatio': bad}), 'INVALID_INPUT')
            self.assertIn('spikeRatio', error['message'])

    def test_constant_fill_detected_and_zero_split(self):
        rows = _series(60, constant_from=10, constant_to=39)
        entries = self.check_for(rows)
        self.assertEqual(entries['constant_fill']['count'], 1)
        self.assertGreaterEqual(entries['constant_fill']['hitsByCheck'], 30)
        self.assertEqual(entries['constant_zero']['count'], 0)

    def test_constant_zero_is_info(self):
        rows = [(index, 0.0 if 10 <= index <= 50 else 3.9 + index / 10.0) for index in range(60)]
        entries = self.check_for(rows)
        self.assertEqual(entries['constant_zero']['severity'], 'info')
        self.assertEqual(entries['constant_zero']['count'], 1)

    def test_sentinel_counts_and_beats_range(self):
        entries = self.check_for(_series(60, sentinel_at=20))
        self.assertEqual(entries['sentinel']['count'], 1)
        # -999 同时越界，但按优先级只算 sentinel（range 不得重复计数）
        self.assertEqual(entries['range']['count'], 0)

    def test_missing_run_groups(self):
        # 默认 maxMissingRun=3：三点连续算一段，孤立单点不算
        entries = self.check_for(_series(60, missing={10, 11, 12, 30}))
        self.assertEqual(entries['missing']['count'], 1)
        self.assertEqual(entries['missing']['hitsByCheck'], 3)
        # 放宽到 1 之后，孤立点也算
        # 阈值下限是 2（单个孤立缺测不算事件），所以用两段各 2 点的缺测
        entries = self.check_for(_series(60, missing={10, 11, 30, 31, 50}),
                                 parameters={'maxMissingRun': 2})
        self.assertEqual(entries['missing']['count'], 2)
        self.assertEqual(entries['missing']['hitsByCheck'], 4)

    def test_mad_zero_does_not_flag_everything(self):
        # 大量相同值 + 少数正值：稳健尺度退化，必须兜底而不是把全部当尖峰
        rows = [(index, 0.0) for index in range(30)] + [(index, 5.0 + index) for index in range(30, 60)]
        entries = self.check_for(rows, checks=['spike'])
        self.assertLess(entries['spike']['count'], 5, entries['spike'])

    def test_interval_and_rows(self):
        path = self.write_csv('a.csv', _series(10))
        data = self.ok({'action': 'check', 'input': {'form': 'path', 'path': path}})
        self.assertEqual(data['rows'], 10)
        self.assertEqual(data['interval'], '1d')
        self.assertEqual(data['timeRange']['start'][:10], '2014-01-01')

    def test_checks_subset_only_reports_requested(self):
        entries = self.check_for(_series(40, spike_at=10), checks=['missing'])
        self.assertEqual([item for item in entries], ['missing'])


# --------------------------------------------------------------------------- #
# 5. 修复（需要 pandas）
# --------------------------------------------------------------------------- #
@SKIP_SCIENTIFIC
class CleanTest(QcTestBase):
    def test_mask_writes_both_files_atomically(self):
        path = self.write_csv('s.csv', _series(40, spike_at=10, sentinel_at=20))
        data = self.ok({'action': 'clean', 'fix': 'mask',
                        'input': {'form': 'path', 'path': path}}, artifact_dir=self.tmpdir)
        names = sorted(item['name'] for item in data['files'])
        self.assertEqual(names, ['data.csv', 'report.json'])
        self.assertEqual(data['fix'], 'mask')
        self.assertEqual(data['verdict'], 'fixed')
        self.assertGreaterEqual(data['summary']['masked'], 2)
        self.assertEqual(data['upstream'], {'cleaner': None, 'method': None})
        # 输出 CSV 的时间升序 + 表头固定两列
        with open(os.path.join(self.tmpdir, 'data.csv'), 'r', encoding='utf-8') as handle:
            rows = list(csv.reader(handle))
        self.assertEqual(rows[0], ['time', 'value'])
        self.assertEqual(len(rows), 41)
        stamps = [row[0] for row in rows[1:]]
        self.assertEqual(stamps, sorted(stamps))
        # 不残留临时文件
        leftovers = [name for name in os.listdir(self.tmpdir) if name.startswith('.qc-')]
        self.assertEqual(leftovers, [])

    def test_missing_filled_as_empty_cell(self):
        path = self.write_csv('s.csv', _series(20, missing={5, 6}))
        self.ok({'action': 'clean', 'fix': 'mask',
                 'input': {'form': 'path', 'path': path}}, artifact_dir=self.tmpdir)
        with open(os.path.join(self.tmpdir, 'data.csv'), 'r', encoding='utf-8') as handle:
            rows = list(csv.reader(handle))
        self.assertEqual(rows[6][1], '')  # 第 6 个数据点被置空

    def test_clean_rejects_inline(self):
        self.expect_error({'action': 'clean', 'fix': 'mask',
                           'input': {'form': 'inline', 'inline': [1, 2, 3]}},
                          'INVALID_INPUT', artifact_dir=self.tmpdir)

    def test_smooth_rejects_negative_before_upstream(self):
        rows = _series(40, sentinel_at=20)
        path = self.write_csv('s.csv', rows)
        # 不清洗直接平滑：-999 还在 → 必须报错（否则总量平衡会把整条翻负）
        # 只勾 missing：哨兵与越界都不检测，-999 会一直留到平滑前
        error = self.expect_error(
            {'action': 'clean', 'fix': 'smooth', 'smoothMethod': 'moving_average',
             'checks': ['missing'], 'smoothPrefill': False,
             'input': {'form': 'path', 'path': path}},
            'INVALID_INPUT', artifact_dir=self.tmpdir)
        self.assertTrue('负值' in error['message'] or '总量' in error['message'], error['message'])

    def test_smooth_uses_injected_upstream_and_reports_volume(self):
        rows = _series(40)
        path = self.write_csv('s.csv', rows)
        fake = _FakeCleanerModule(scale=1.0)
        with _patch_upstream(fake):
            data = self.ok({'action': 'clean', 'fix': 'smooth', 'smoothMethod': 'moving_average',
                            'input': {'form': 'path', 'path': path}}, artifact_dir=self.tmpdir)
        self.assertEqual(data['upstream'], {'cleaner': 'StreamflowCleaner', 'method': 'moving_average'})
        self.assertEqual(data['volume']['observed'], data['volume']['output'])
        self.assertEqual(fake.calls, [['moving_average']])
        self.assertEqual(data['resampled'], None)

    def test_smooth_rejects_irregular_interval(self):
        base = datetime(2014, 1, 1)
        stamps = [base + timedelta(days=index) for index in range(20)]
        stamps.insert(10, stamps[9] + timedelta(days=5))
        lines = ['time,q'] + [t.strftime('%Y-%m-%d') + ',%s' % (3.0 + i) for i, t in enumerate(stamps)]
        path = self.write_text('gap.csv', '\n'.join(lines) + '\n')
        error = self.expect_error(
            {'action': 'clean', 'fix': 'smooth', 'smoothMethod': 'moving_average',
             'input': {'form': 'path', 'path': path}},
            'INVALID_INPUT', artifact_dir=self.tmpdir)
        self.assertIn('断档', error['message'])

    def test_smooth_resample_median_allowed(self):
        base = datetime(2014, 1, 1)
        stamps = [base + timedelta(days=index) for index in range(20)]
        stamps[12] = base + timedelta(days=25)   # 制造 14 天断档（中位 1 天）
        lines = ['time,q'] + [t.strftime('%Y-%m-%d') + ',%s' % (3.0 + i) for i, t in enumerate(stamps)]
        path = self.write_text('gap2.csv', '\n'.join(lines) + '\n')
        with _patch_upstream(_FakeCleanerModule(scale=1.0)):
            data = self.ok({'action': 'clean', 'fix': 'smooth', 'smoothMethod': 'moving_average',
                            'parameters': {'smoothResample': 'median'},
                            'input': {'form': 'path', 'path': path}}, artifact_dir=self.tmpdir)
        self.assertIsNotNone(data['resampled'])
        self.assertEqual(data['resampled']['from'], '1d')
        self.assertGreater(data['resampled']['rowsAfter'], data['resampled']['rowsBefore'] - 1)
        self.assertEqual(sorted(data['resampled']), ['from', 'rowsAfter', 'rowsBefore', 'to'])


# --------------------------------------------------------------------------- #
# 上游桩
# --------------------------------------------------------------------------- #
class _FakeCleaner(object):
    calls = None

    def __init__(self, path):
        self.path = path
        frame = _read_path_as_frame(path)
        self.processed_df = {column: frame[column] for column in frame.columns}

    def anomaly_process(self, methods):
        import pandas as pd
        _FakeCleaner.calls.append(list(methods))
        for method in methods:
            # 上游真实返回的是 Series（qc.py 会 .tolist()），桩必须同形
            self.processed_df[method] = pd.Series(list(self.processed_df['INQ']))


def _read_path_as_frame(path):
    import pandas as pd
    frame = pd.read_csv(path)
    return frame


class _FakeCleanerModule(object):
    def __init__(self, scale=1.0):
        self.scale = scale
        self.calls = []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


@contextlib.contextmanager
def _patch_upstream(fake):
    """把 ``hydrodatasource.cleaner.streamflow_cleaner`` 换成桩模块。"""
    import types

    fake.calls = []
    _FakeCleaner.calls = fake.calls
    module = types.ModuleType('hydrodatasource.cleaner.streamflow_cleaner')
    module.StreamflowCleaner = _FakeCleaner
    package = types.ModuleType('hydrodatasource.cleaner')
    package.streamflow_cleaner = module
    root = sys.modules.get('hydrodatasource')
    saved = {name: sys.modules.get(name) for name in
             ('hydrodatasource', 'hydrodatasource.cleaner',
              'hydrodatasource.cleaner.streamflow_cleaner')}
    sys.modules['hydrodatasource'] = root if root is not None else types.ModuleType('hydrodatasource')
    sys.modules['hydrodatasource.cleaner'] = package
    sys.modules['hydrodatasource.cleaner.streamflow_cleaner'] = module
    try:
        yield fake
    finally:
        for name, value in saved.items():
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


@SKIP_SCIENTIFIC
class WhiteNoiseWarningTest(QcTestBase):
    """白噪声上尖峰判据不可分：必须给 warning，而不是让用户以为数据真的脏。"""

    def test_white_noise_gets_warning(self):
        import random

        random.seed(11)
        rows = ['time,flow']
        for index in range(400):
            stamp = '2020-01-%02d %02d:00:00' % (1 + index // 24, index % 24)
            rows.append('%s,%.4f' % (stamp, random.uniform(0.5, 20.0)))
        path = os.path.join(self.tmpdir, 'noise.csv')
        with open(path, 'w', encoding='utf-8') as handle:
            handle.write('\n'.join(rows) + '\n')

        data = self.ok({
            'action': 'check',
            'fix': 'none',
            'checks': ['spike'],
            'input': {'form': 'path', 'path': path, 'column': 'flow', 'timeColumn': 'time'},
        })
        joined = ' '.join(data.get('warnings', []))
        self.assertIn('SPIKE_WHITE_NOISE', joined)
        self.assertIn('误报率', joined)

    def test_autocorrelated_series_has_no_such_warning(self):
        rows = ['time,flow']
        value = 10.0
        for day in range(1, 401):
            value = 0.9 * value + 0.1 * 10.0
            rows.append('2020-01-01,%0.4f' % value)
        path = os.path.join(self.tmpdir, 'smooth.csv')
        with open(path, 'w', encoding='utf-8') as handle:
            handle.write('\n'.join(rows) + '\n')

        data = self.ok({
            'action': 'check',
            'fix': 'none',
            'checks': ['spike'],
            'input': {'form': 'path', 'path': path, 'column': 'flow', 'timeColumn': 'time'},
        })
        self.assertNotIn('SPIKE_WHITE_NOISE', ' '.join(data.get('warnings', [])))


if __name__ == '__main__':
    unittest.main(verbosity=2)