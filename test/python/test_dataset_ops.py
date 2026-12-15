#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""`dataset_ops.py` 的单元测试（specs/12）。

两条运行方式都要能跑：
- 系统 python3（可能没有 numpy/pandas/xarray）——只跑参数校验与源码卫生；
- 插件 venv（有完整依赖）——额外跑形状归一、CSV、stdout 卫生。
依赖第三方库的用例统一用 ``skipUnless`` 守卫，这样 CI 在两个解释器上都有意义。
"""

import io
import json
import os
import re
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PKG_PYTHON = os.path.join(os.path.dirname(os.path.dirname(HERE)), 'src', 'packages', 'hydrodataset', 'python')
OPS_PATH = os.path.join(PKG_PYTHON, 'dataset_ops.py')

if PKG_PYTHON not in sys.path:
    sys.path.insert(0, PKG_PYTHON)

import dataset_ops  # noqa: E402


def _has(*modules):
    try:
        for name in modules:
            __import__(name)
    except Exception:
        return False
    return True


HAVE_DATA_LIBS = _has('numpy', 'pandas', 'xarray')


def _write_request(directory, payload):
    path = os.path.join(directory, 'request.json')
    with open(path, 'w', encoding='utf-8') as handle:
        json.dump(payload, handle)
    return path


class ModuleHygieneTest(unittest.TestCase):
    """信封脚本必须能在没有上游依赖的解释器上被导入（用于参数校验与语法检查）。"""

    def test_no_toplevel_third_party_imports(self):
        with open(OPS_PATH, 'r', encoding='utf-8') as handle:
            source = handle.read()
        for module in ('numpy', 'pandas', 'xarray', 'hydrodataset', 'hydrodatasource', 'aqua_fetch'):
            pattern = re.compile(r'^import\s+%s' % re.escape(module), re.MULTILINE)
            self.assertIsNone(
                pattern.search(source),
                'dataset_ops.py 顶层不得 import %s（会让参数校验也依赖上游包）' % module,
            )

    def test_reader_map_matches_js_side(self):
        """Python 侧 11 个别名必须与 JS 侧 SELFMADE_READERS 完全一致。"""
        repo_root = os.path.dirname(os.path.dirname(HERE))
        js_path = os.path.join(repo_root, 'src', 'data', 'readers.js')
        self.assertTrue(os.path.isfile(js_path), '找不到 JS 侧 readers.js：%s' % js_path)
        with open(js_path, 'r', encoding='utf-8') as handle:
            text = handle.read()
        match = re.search(r'SELFMADE_READERS\s*=\s*Object\.freeze\(\[(.*?)\]\)', text, re.DOTALL)
        self.assertIsNotNone(match, 'readers.js 里找不到 SELFMADE_READERS 定义')
        js_readers = set(re.findall(r"'([a-z]+)'", match.group(1)))
        py_readers = set(dataset_ops.SELFMADE_READER_CLASSES)
        self.assertEqual(py_readers, js_readers)


class ParameterValidationTest(unittest.TestCase):
    """参数错误必须在任何第三方 import 之前就被拦下（退出码 2）。"""

    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix='ops-test-')
        self._stdout = sys.stdout

    def tearDown(self):
        sys.stdout = self._stdout
        shutil.rmtree(self._tmp, ignore_errors=True)

    def _run(self, payload, argv_override=None):
        """跑 main() 并捕获它写给真正 stdout 的信封。"""
        buffer = io.StringIO()
        sys.stdout = buffer
        if argv_override is None:
            path = _write_request(self._tmp, payload)
            code = dataset_ops.main(['dataset_ops.py', path])
        else:
            code = dataset_ops.main(argv_override)
        captured = buffer.getvalue()
        sys.stdout = self._stdout
        return code, captured

    def test_missing_request_file(self):
        code, out = self._run({}, argv_override=['dataset_ops.py'])
        self.assertEqual(code, 2)
        payload = json.loads(out)
        self.assertFalse(payload['ok'])
        self.assertEqual(payload['error']['code'], 'INVALID_INPUT')

    def test_request_file_not_found(self):
        code, out = self._run({}, argv_override=['dataset_ops.py', os.path.join(self._tmp, 'nope.json')])
        self.assertEqual(code, 2)
        self.assertEqual(json.loads(out)['error']['code'], 'INVALID_INPUT')

    def test_request_file_bad_json(self):
        path = os.path.join(self._tmp, 'bad.json')
        with open(path, 'w', encoding='utf-8') as handle:
            handle.write('{not json')
        code, out = self._run({}, argv_override=['dataset_ops.py', path])
        self.assertEqual(code, 2)
        self.assertIn('不是合法 JSON', json.loads(out)['error']['message'])

    def test_missing_op(self):
        code, out = self._run({'schemaVersion': 1, 'params': {}})
        self.assertEqual(code, 2)
        self.assertIn('params.op', json.loads(out)['error']['message'])

    def test_unknown_op_lists_available(self):
        code, out = self._run({'schemaVersion': 1, 'params': {'op': 'nope'}})
        self.assertEqual(code, 2)
        error = json.loads(out)['error']
        self.assertEqual(error['code'], 'INVALID_INPUT')
        self.assertIn('catalog_object_ids', error['details']['hint'])

    def test_series_requires_artifact_dir(self):
        code, out = self._run({'schemaVersion': 1, 'params': {'op': 'series_read', 'action': 'read_ts'}})
        self.assertEqual(code, 2)
        self.assertIn('artifactDir', json.loads(out)['error']['message'])

    def test_params_must_be_object(self):
        code, out = self._run({'schemaVersion': 1, 'params': [1, 2]})
        self.assertEqual(code, 2)
        self.assertIn('params 必须是对象', json.loads(out)['error']['message'])


@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas/xarray（在插件 venv 下才具备）')
class ShapeNormalizationTest(unittest.TestCase):
    """上游返回形状千差万别（dict / 单 Dataset / None），归一必须稳。"""

    def _dataset(self, variables=('flow',), objects=('a', 'b'), length=3):
        import numpy as np
        import pandas as pd
        import xarray as xr

        times = pd.date_range('2024-01-01', periods=length, freq='D')
        data = {}
        for index, name in enumerate(variables):
            values = np.arange(len(objects) * length, dtype='float64').reshape(len(objects), length)
            data[name] = (('basin', 'time'), values + index)
        dataset = xr.Dataset(data, coords={'basin': list(objects), 'time': times})
        for name in variables:
            dataset[name].attrs['units'] = 'mm/d'
        return dataset

    def test_as_unit_map_dict(self):
        dataset = self._dataset()
        mapped = dataset_ops._as_unit_map({'1D': dataset}, '1D')
        self.assertEqual(list(mapped), ['1D'])
        self.assertIs(mapped['1D'], dataset)

    def test_as_unit_map_single_dataset_uses_hint(self):
        dataset = self._dataset()
        self.assertEqual(list(dataset_ops._as_unit_map(dataset, '3h')), ['3h'])
        # 没有 hint 时不能凭空写 'unknown'：公开数据集类没有 units info，
        # 步长靠实测时间轴间隔（这里夹具是日值）。
        self.assertEqual(list(dataset_ops._as_unit_map(dataset, None)), ['1D'])

    def test_as_unit_map_none(self):
        self.assertEqual(dataset_ops._as_unit_map(None, '1D'), {})

    def test_object_and_time_dim_detection(self):
        dataset = self._dataset()
        self.assertEqual(dataset_ops._object_dim(dataset), 'basin')
        self.assertEqual(dataset_ops._time_dim(dataset), 'time')

    def test_object_dim_station(self):
        import xarray as xr
        import numpy as np
        import pandas as pd

        dataset = xr.Dataset(
            {'flow': (('station', 'time'), np.zeros((2, 3)))},
            coords={'station': ['s1', 's2'], 'time': pd.date_range('2024-01-01', periods=3)},
        )
        self.assertEqual(dataset_ops._object_dim(dataset), 'station')

    def test_flatten_plain(self):
        dataset = self._dataset()
        frame = dataset_ops._flatten_frame(dataset, 'basin', 'time')
        self.assertEqual(list(frame.columns), ['basin', 'time', 'flow'])
        self.assertEqual(len(frame), 6)

    def test_flatten_expands_spare_dim_into_columns(self):
        import numpy as np
        import pandas as pd
        import xarray as xr

        dataset = xr.Dataset(
            {'flow': (('basin', 'time', 'lead_step'), np.arange(2 * 2 * 3, dtype='float64').reshape(2, 2, 3))},
            coords={
                'basin': ['a', 'b'],
                'time': pd.date_range('2024-01-01', periods=2),
                'lead_step': [0, 1, 2],
            },
        )
        frame = dataset_ops._flatten_frame(dataset, 'basin', 'time')
        for column in ('flow_lead_step0', 'flow_lead_step1', 'flow_lead_step2'):
            self.assertIn(column, frame.columns)
        self.assertEqual(len(frame), 4)

    def test_frame_stats_all_missing_is_100_percent(self):
        import numpy as np
        import pandas as pd
        import xarray as xr

        dataset = xr.Dataset(
            {'flow': (('basin', 'time'), np.full((1, 4), np.nan))},
            coords={'basin': ['a'], 'time': pd.date_range('2024-01-01', periods=4)},
        )
        frame = dataset_ops._flatten_frame(dataset, 'basin', 'time')
        stats = dataset_ops._frame_stats(frame, 'basin', 'time', dataset)
        self.assertEqual(stats['objects'], 1)
        self.assertEqual(stats['timeSteps'], 4)
        self.assertIsNone(stats['variables'][0]['min'])
        self.assertEqual(stats['variables'][0]['missingPct'], 100.0)

    def test_frame_stats_partial_missing(self):
        import numpy as np
        import pandas as pd
        import xarray as xr

        values = np.array([[1.0, np.nan], [3.0, 4.0]])
        dataset = xr.Dataset(
            {'flow': (('basin', 'time'), values)},
            coords={'basin': ['a', 'b'], 'time': pd.date_range('2024-01-01', periods=2)},
        )
        frame = dataset_ops._flatten_frame(dataset, 'basin', 'time')
        stats = dataset_ops._frame_stats(frame, 'basin', 'time', dataset)
        self.assertEqual(stats['variables'][0]['missingPct'], 25.0)
        self.assertEqual(stats['variables'][0]['min'], 1.0)
        self.assertEqual(stats['variables'][0]['max'], 4.0)

    def test_write_csv_column_order_and_format(self):
        import numpy as np
        import pandas as pd
        import xarray as xr

        dataset = xr.Dataset(
            {'flow': (('basin', 'time'), np.array([[1.5, 2.5]]))},
            coords={'basin': ['a'], 'time': pd.date_range('2024-01-01', periods=2)},
        )
        frame = dataset_ops._flatten_frame(dataset, 'basin', 'time')
        target = os.path.join(tempfile.mkdtemp(prefix='ops-csv-'), 'data.csv')
        size, rows = dataset_ops._write_csv(frame, 'basin', 'time', target)
        self.assertEqual(rows, 2)
        self.assertGreater(size, 0)
        with open(target, 'r', encoding='utf-8') as handle:
            lines = handle.read().strip().splitlines()
        self.assertEqual(lines[0], 'basin,time,flow')
        self.assertEqual(lines[1], 'a,2024-01-01,1.5')
        shutil.rmtree(os.path.dirname(target), ignore_errors=True)


class TimeFormattingTest(unittest.TestCase):
    """`_format_times_series` 必须返回 list，且日期/日期时间两种粒度都要对。

    真机事故：原来直接 `return parsed.strftime(fmt)`，对 DatetimeIndex 返回的是 Index，
    调用方 `if times:` 立刻抛「The truth value of a Index is ambiguous」，
    整个 DataSpec 第三形态（dataset → 物化 CSV）在 diagnose 里必崩。
    """

    @unittest.skipUnless(HAVE_DATA_LIBS, '需要 pandas')
    def test_returns_plain_list_of_dates(self):
        import pandas as pd

        series = pd.Series(pd.to_datetime(['2024-01-01', '2024-01-02']))
        formatted = dataset_ops._format_times_series(series)
        self.assertIsInstance(formatted, list)
        self.assertEqual(formatted, ['2024-01-01', '2024-01-02'])

    @unittest.skipUnless(HAVE_DATA_LIBS, '需要 pandas')
    def test_returns_plain_list_from_index(self):
        import pandas as pd

        index = pd.DatetimeIndex(pd.to_datetime(['2024-01-01 00:00', '2024-01-02 00:00']))
        self.assertEqual(dataset_ops._format_times_series(index), ['2024-01-01', '2024-01-02'])

    @unittest.skipUnless(HAVE_DATA_LIBS, '需要 pandas')
    def test_keeps_time_of_day_when_not_midnight(self):
        import pandas as pd

        index = pd.DatetimeIndex(pd.to_datetime(['2024-01-01 06:00', '2024-01-01 12:00']))
        self.assertEqual(
            dataset_ops._format_times_series(index),
            ['2024-01-01 06:00:00', '2024-01-01 12:00:00'],
        )

    @unittest.skipUnless(HAVE_DATA_LIBS, '需要 pandas')
    def test_empty_series_does_not_raise(self):
        import pandas as pd

        self.assertEqual(dataset_ops._format_times_series(pd.Series(pd.to_datetime([]))), [])


@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas/xarray（在插件 venv 下才具备）')
class MaterializeVectorTest(unittest.TestCase):
    """DataSpec 第三形态的物化：一个 id + 一个变量 → 两列 CSV。"""

    def _params(self, target, **overrides):
        params = {
            'op': 'materialize_vector',
            'reader': 'selfmade',
            'uri': '/tmp/whatever',
            'basinId': 'a',
            'variable': 'flow',
            'timeRange': ['2024-01-01', '2024-01-03'],
            'outPath': target,
        }
        params.update(overrides)
        return params

    def _patched(self, dataset, captured):
        class FakeReader:
            def __init__(self, **kwargs):
                captured['kwargs'] = kwargs

            def read_ts_xrdataset(self, gage_ids, time_range, var_lst):
                captured['gage_ids'] = gage_ids
                captured['time_range'] = time_range
                captured['var_lst'] = var_lst
                return {'1D': dataset}

        original = dataset_ops._construct_reader
        dataset_ops._construct_reader = lambda params: FakeReader(
            uri=params.get('uri'), time_unit=params.get('timeUnits')
        )
        self.addCleanup(setattr, dataset_ops, '_construct_reader', original)

    def test_writes_two_column_csv(self):
        import numpy as np
        import pandas as pd
        import xarray as xr

        captured = {}
        dataset = xr.Dataset(
            {'flow': (('basin', 'time'), np.array([[1.5, np.nan, 3.5]]))},
            coords={'basin': ['a'], 'time': pd.date_range('2024-01-01', periods=3)},
        )
        dataset['flow'].attrs['units'] = 'mm/d'
        self._patched(dataset, captured)

        directory = tempfile.mkdtemp(prefix='ops-mat-')
        target = os.path.join(directory, 'vec.csv')
        data, warnings = dataset_ops.materialize_vector(self._params(target), directory)

        self.assertEqual(warnings, [])
        self.assertEqual(data['rows'], 3)
        self.assertEqual(data['unit'], 'mm/d')
        self.assertEqual(data['timeRange'], ['2024-01-01', '2024-01-03'])
        self.assertAlmostEqual(data['missingPct'], 33.333333, places=4)
        self.assertEqual(data['min'], 1.5)
        self.assertEqual(data['max'], 3.5)
        with open(target, 'r', encoding='utf-8') as handle:
            lines = handle.read().strip().splitlines()
        self.assertEqual(lines[0], 'time,value')
        self.assertEqual(lines[1], '2024-01-01,1.5')
        self.assertEqual(lines[2], '2024-01-02,')  # 缺测写空单元格
        self.assertEqual(lines[3], '2024-01-03,3.5')
        self.assertEqual(captured['gage_ids'], ['a'])
        self.assertEqual(captured['var_lst'], ['flow'])
        shutil.rmtree(directory, ignore_errors=True)

    def test_unknown_basin_lists_available_ids(self):
        import numpy as np
        import pandas as pd
        import xarray as xr

        dataset = xr.Dataset(
            {'flow': (('basin', 'time'), np.zeros((2, 2)))},
            coords={'basin': ['a', 'b'], 'time': pd.date_range('2024-01-01', periods=2)},
        )
        self._patched(dataset, {})
        directory = tempfile.mkdtemp(prefix='ops-mat-')
        with self.assertRaises(dataset_ops.HydroError) as caught:
            dataset_ops.materialize_vector(
                self._params(os.path.join(directory, 'x.csv'), basinId='zzz'), directory
            )
        self.assertEqual(caught.exception.code, 'INVALID_INPUT')
        self.assertIn('a', caught.exception.details.get('hint', ''))
        shutil.rmtree(directory, ignore_errors=True)

    def test_unknown_variable_lists_available_names(self):
        import numpy as np
        import pandas as pd
        import xarray as xr

        dataset = xr.Dataset(
            {'flow': (('basin', 'time'), np.zeros((1, 2)))},
            coords={'basin': ['a'], 'time': pd.date_range('2024-01-01', periods=2)},
        )
        self._patched(dataset, {})
        directory = tempfile.mkdtemp(prefix='ops-mat-')
        with self.assertRaises(dataset_ops.HydroError) as caught:
            dataset_ops.materialize_vector(
                self._params(os.path.join(directory, 'x.csv'), variable='sediment'), directory
            )
        self.assertEqual(caught.exception.code, 'INVALID_INPUT')
        self.assertIn('flow', caught.exception.details.get('hint', ''))
        shutil.rmtree(directory, ignore_errors=True)


@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas/xarray（在插件 venv 下才具备）')
class OptionalHeavyDependencyTest(unittest.TestCase):
    """瘦身环境里刻意没装的依赖，报错必须说清原因与出路（真机 crd 事故）。"""

    def test_geo_stack_missing_gets_actionable_hint(self):
        error = dataset_ops._upstream_error(
            'crd',
            RuntimeError(
                "The 'read_file' function requires the 'pyogrio' or 'fiona' package, "
                'but neither is installed or imports correctly.'
            ),
        )
        payload = error.to_dict() if hasattr(error, 'to_dict') else error.details
        details = payload.get('details', payload)
        self.assertEqual(details.get('optionalDependency'), 'pyogrio')
        self.assertIn('未捆绑', details.get('hint', ''))
        self.assertIn('pyogrio', details.get('hint', ''))
        self.assertIs(details.get('retryable'), False, '缺依赖重试也不会好，不能标 retryable')

    def test_unrelated_upstream_error_has_no_optional_hint(self):
        error = dataset_ops._upstream_error('grdc', FileNotFoundError(2, 'No such file', '/x'))
        payload = error.to_dict() if hasattr(error, 'to_dict') else error.details
        details = payload.get('details', payload)
        self.assertNotIn('optionalDependency', details)
        self.assertIs(details.get('retryable'), True)


@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas/xarray（在插件 venv 下才具备）')
class ReaderInteractionTest(unittest.TestCase):
    """用假 reader 验证"省略 gageIds 要物化"等与上游的交互约定。"""

    def setUp(self):
        self._original = dataset_ops._construct_reader
        self.calls = []

    def tearDown(self):
        dataset_ops._construct_reader = self._original
        dataset_ops.CATALOG_OPS.pop('__fake__', None)
        dataset_ops.SERIES_OPS.pop('__fake_series__', None)

    def _fake_reader(self):
        import numpy as np
        import pandas as pd
        import xarray as xr

        outer = self

        class Fake(object):
            def read_object_ids(self):
                outer.calls.append('read_object_ids')
                return ['live_a', 'live_b']

            def read_area(self, ids):
                import numpy as np
                import pandas as pd
                import xarray as xr

                outer.calls.append(('read_area', list(ids)))
                return xr.Dataset(
                    {'area': ('basin', np.arange(1.0, len(ids) + 1.0))},
                    coords={'basin': list(ids)},
                )

            def read_ts_xrdataset(self, ids, t_range, var_lst, **kwargs):
                outer.calls.append(('read_ts', list(ids), list(t_range), list(var_lst)))
                return {
                    '1D': xr.Dataset(
                        {'flow': (('basin', 'time'), np.ones((len(ids), 2)))},
                        coords={'basin': list(ids), 'time': pd.date_range('2024-01-01', periods=2)},
                    )
                }

            def read_rsvr_inflow(self):
                outer.calls.append('read_rsvr_inflow')
                return xr.Dataset(
                    {'inflow': (('STCD', 'time'), np.ones((2, 2)))},
                    coords={
                        'STCD': ['r1', 'r2'],
                        'time': pd.date_range('1980-01-01', periods=2),
                    },
                )

            def data_source_dir(self):
                return '/tmp/fake'

        return Fake()

    def test_area_materializes_ids_when_omitted(self):
        dataset_ops._construct_reader = lambda params: self._fake_reader()
        data, warnings = dataset_ops.catalog_area({'reader': 'selfmade', 'uri': '/x'})
        self.assertEqual(data['data'][0]['basinId'], 'live_a')
        self.assertIn('read_object_ids', self.calls)
        self.assertIn(('read_area', ['live_a', 'live_b']), self.calls)
        self.assertEqual(warnings, [])

    def test_area_does_not_materialize_when_ids_given(self):
        dataset_ops._construct_reader = lambda params: self._fake_reader()
        dataset_ops.catalog_area({'reader': 'selfmade', 'uri': '/x', 'gageIds': ['live_a']})
        self.assertNotIn('read_object_ids', self.calls)

    def test_series_read_returns_file_info(self):
        dataset_ops._construct_reader = lambda params: self._fake_reader()
        directory = tempfile.mkdtemp(prefix='ops-series-')
        try:
            data, warnings = dataset_ops.series_read(
                {
                    'reader': 'selfmade',
                    'uri': '/x',
                    'gageIds': ['live_a', 'live_b'],
                    'timeRange': ['2024-01-01', '2024-01-02'],
                    'variables': ['flow'],
                },
                directory,
            )
            self.assertEqual(data['summary']['basins'], 2)
            self.assertEqual(data['files'][0]['name'], 'data.csv')
            self.assertTrue(os.path.isfile(os.path.join(directory, 'data.csv')))
            self.assertEqual(warnings, [])
        finally:
            shutil.rmtree(directory, ignore_errors=True)

    def test_rsvr_truncation_flag(self):
        dataset_ops._construct_reader = lambda params: self._fake_reader()
        directory = tempfile.mkdtemp(prefix='ops-rsvr-')
        try:
            data, warnings = dataset_ops.series_read(
                {'reader': 'rsvrinflow', 'uri': '/x', 'action': 'read_rsvr_inflow'},
                directory,
            )
            self.assertTrue(data['summary']['truncatedBefore1980'])
            self.assertTrue(any('1980' in item for item in warnings))
        finally:
            shutil.rmtree(directory, ignore_errors=True)


@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas/xarray（在插件 venv 下才具备）')
class StdoutHygieneTest(unittest.TestCase):
    """上游会往 stdout print，信封必须仍然只有一行 JSON。"""

    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix='ops-stdout-')
        self._stdout = sys.stdout
        self._stderr = sys.stderr

    def tearDown(self):
        sys.stdout = self._stdout
        sys.stderr = self._stderr
        dataset_ops.CATALOG_OPS.pop('__noisy__', None)
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_upstream_print_does_not_pollute_envelope(self):
        def noisy(params):
            print('Successfully read from data cache: /tmp/x.nc')
            sys.stderr.write('diagnostic line\n')
            return {'ok': True}, []

        dataset_ops.CATALOG_OPS['__noisy__'] = noisy
        path = _write_request(self._tmp, {'schemaVersion': 1, 'params': {'op': '__noisy__'}})

        out_buffer = io.StringIO()
        err_buffer = io.StringIO()
        sys.stdout = out_buffer
        sys.stderr = err_buffer
        try:
            code = dataset_ops.main(['dataset_ops.py', path])
        finally:
            sys.stdout = self._stdout
            sys.stderr = self._stderr

        self.assertEqual(code, 0)
        lines = [line for line in out_buffer.getvalue().splitlines() if line.strip() != '']
        self.assertEqual(len(lines), 1, 'stdout 必须只有一行信封，实际：%r' % lines)
        self.assertTrue(json.loads(lines[0])['ok'])
        self.assertIn('Successfully read from data cache', err_buffer.getvalue())



class AttributeColumnDiscoveryTest(unittest.TestCase):
    """属性列名发现：三种上游家族各有各的取法（真机 CAMELS 撞过）。"""

    def test_hydrodataset_family_falls_back_to_load_attr_dataset(self):
        class FakeHydrodatasetReader:
            def read_object_ids(self):
                return ['b1']

            def _load_attr_dataset(self):
                class _DS:
                    data_vars = {'p_mean': None, 'area': None, 'gauge_name': None}
                return _DS()

        columns = dataset_ops._attribute_columns(FakeHydrodatasetReader())
        self.assertEqual(columns, ['p_mean', 'area', 'gauge_name'])

    def test_hydrodatasource_family_prefers_get_attributes_cols(self):
        class FakeHdsReader:
            def get_attributes_cols(self):
                return ['basin_id', 'area']

            def _load_attr_dataset(self):  # 不该被调用
                raise AssertionError('不应该走到兜底')

        self.assertEqual(dataset_ops._attribute_columns(FakeHdsReader()), ['basin_id', 'area'])

    def test_unknown_family_returns_empty_instead_of_raising(self):
        class Bare:
            pass

        self.assertEqual(dataset_ops._attribute_columns(Bare()), [])




class MeanPrcpConvertedTest(unittest.TestCase):
    """`converted` 必须如实反映上游是否真的做了单位换算。

    真机撞过：CAMELS 请求 mm/d（上游 "No conversion needed"）却报 converted:true。
    """

    class _HdReader:
        def _load_attr_dataset(self):
            return None

    class _CaravanReader:
        pass

    class _SelfMadeReader:
        def get_attributes_cols(self):
            return ['pre_mm_syr']

    def test_hydrodataset_family_mm_per_day_is_not_converted(self):
        obj = self._HdReader()
        obj.__class__.__name__ = 'CamelsUs'
        self.assertFalse(dataset_ops._mean_prcp_converted(obj, 'mm/d', {}))

    def test_hydrodataset_family_mm_per_hour_is_converted(self):
        obj = self._HdReader()
        obj.__class__.__name__ = 'CamelsUs'
        self.assertTrue(dataset_ops._mean_prcp_converted(obj, 'mm/h', {}))

    def test_caravan_never_converts(self):
        obj = self._CaravanReader()
        obj.__class__.__name__ = 'Caravan'
        self.assertFalse(dataset_ops._mean_prcp_converted(obj, 'mm/h', {}))

    def test_selfmade_family_always_converts(self):
        self.assertTrue(dataset_ops._mean_prcp_converted(self._SelfMadeReader(), 'mm/d', {}))


@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas/xarray（在插件 venv 下才具备）')
class TimeUnitInferenceTest(unittest.TestCase):
    """公开数据集类没有 units info，步长只能实测（原先一律写 unknown）。"""

    def _dataset(self, freq, periods=5):
        import numpy as np
        import pandas as pd
        import xarray as xr

        times = pd.date_range('2010-01-01', periods=periods, freq=freq)
        return xr.Dataset({'a': ('time', np.arange(periods, dtype='float64'))}, coords={'time': times})

    def test_maps_common_spacings(self):
        cases = {'1h': '1h', '3h': '3h', 'D': '1D', '8D': '8D', '30D': '1M'}
        for freq, expected in cases.items():
            self.assertEqual(dataset_ops._infer_time_unit(self._dataset(freq)), expected, freq)

    def test_single_point_is_unknown(self):
        self.assertEqual(dataset_ops._infer_time_unit(self._dataset('D', periods=1)), 'unknown')

    def test_without_time_dim_is_unknown(self):
        import xarray as xr

        self.assertEqual(dataset_ops._infer_time_unit(xr.Dataset()), 'unknown')


@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas/xarray（在插件 venv 下才具备）')
class ReadMultiStatsTest(unittest.TestCase):
    """read_multi 的 summary.variables 必须是真实统计。

    真机读 3 个流域 15 年时发现这里原是四个 None 的占位：汇总表"有变量"
    但 unit/min/max/missingPct 全 null，等于没给任何信息。
    """

    def setUp(self):
        self._original = dataset_ops._construct_reader

    def tearDown(self):
        dataset_ops._construct_reader = self._original

    def test_summary_variables_carry_real_stats(self):
        import numpy as np
        import pandas as pd
        import xarray as xr

        class Fake(object):
            def read_ts_xrdataset(self, ids, t_range, var_lst, **kwargs):
                values = np.array([[1.0, 3.0], [5.0, np.nan]])
                dataset = xr.Dataset(
                    {'flow': (('basin', 'time'), values)},
                    coords={'basin': list(ids), 'time': pd.date_range('2024-01-01', periods=2)},
                )
                dataset['flow'].attrs['units'] = 'mm/d'
                return {'1D': dataset}

        dataset_ops._construct_reader = lambda params: Fake()
        directory = tempfile.mkdtemp()
        try:
            data, _warnings = dataset_ops.series_read_multi(
                {
                    'datasets': [{'id': 'ds-a', 'reader': 'fake', 'uri': directory}],
                    'gageIds': ['b1', 'b2'],
                    'timeRange': ['2024-01-01', '2024-01-02'],
                    'variables': ['flow'],
                },
                directory,
            )
        finally:
            shutil.rmtree(directory, ignore_errors=True)

        summary = data['summary']
        self.assertEqual(summary['basins'], 2)
        self.assertEqual(summary['dim'], 'basin')
        variable = summary['variables'][0]
        self.assertEqual(variable['name'], 'flow')
        self.assertEqual(variable['unit'], 'mm/d')
        self.assertEqual(variable['min'], 1.0)
        self.assertEqual(variable['max'], 5.0)
        self.assertEqual(variable['missingPct'], 25.0)
        self.assertEqual(data['files'][0]['variables'], {'flow': 'mm/d'})


class LayoutReadinessTest(unittest.TestCase):
    """构造 reader 之前的目录就绪预检（真机事故 2026-12-03）。"""

    def _write(self, root, files):
        for relative, content in files.items():
            path = os.path.join(root, relative)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, 'w', encoding='utf-8') as handle:
                handle.write(content)

    def test_missing_units_info_and_basin_csv_reported_together(self):
        root = tempfile.mkdtemp(prefix='ops-ready-')
        try:
            self._write(root, {
                'attributes/attributes.csv': 'basin_id,area\na,10\nb,20\n',
                'timeseries/1D/a.csv': 'time,flow\n2024-01-01,1.0\n',
            })
            with self.assertRaises(dataset_ops.HydroError) as caught:
                dataset_ops._assert_layout_ready('selfmade', root, ['1D'])
            error = caught.exception
            self.assertEqual(error.code, 'INVALID_INPUT')
            missing = ' | '.join(error.details['missing'])
            self.assertIn('1D_units_info.json', missing)
            self.assertIn('b.csv', missing)
            self.assertIn('create_template', error.details['hint'])
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_ready_directory_passes(self):
        root = tempfile.mkdtemp(prefix='ops-ready-')
        try:
            self._write(root, {
                'attributes/attributes.csv': 'basin_id,area\na,10\n',
                'timeseries/1D/a.csv': 'time,flow\n2024-01-01,1.0\n',
                'timeseries/1D_units_info.json': '{"flow": "mm/d"}',
            })
            dataset_ops._assert_layout_ready('selfmade', root, ['1D'])
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_non_layout_reader_is_not_checked(self):
        # 公开数据集 / 站点类数据的目录结构由上游包决定，不能拿自制布局去卡它
        dataset_ops._assert_layout_ready('camels_us', '/definitely/not/here', ['1D'])




@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas/xarray')
class EmptyResultDiagnosisTest(unittest.TestCase):
    """「读到 0 行」必须能区分「对象不存在」和「区间越界」（真机盲测 2026-12-03）。"""

    def _reader(self, *, ids=('bsn_a', 'bsn_b'), units=None, coverage=None):
        invocations = []

        class Fake:
            default_t_range = coverage

            def read_object_ids(self):
                return list(ids)

            def read_ts_xrdataset(self, id_lst, t_range, var_lst, **kwargs):
                import numpy as np
                import pandas as pd
                import xarray as xr

                invocations.append(list(id_lst))
                keep = [item for item in id_lst if item in ids]
                if not keep:
                    keep = []
                if not keep:
                    return {'1D': xr.Dataset(
                        {'flow': (('basin', 'time'), np.zeros((0, 0)))},
                        coords={'basin': [], 'time': []},
                    )}
                times = pd.date_range('2024-01-01', periods=2)
                return {'1D': xr.Dataset(
                    {'flow': (('basin', 'time'), np.ones((len(keep), 2)))},
                    coords={'basin': keep, 'time': times},
                )}

        fake = Fake()
        fake.invocations = invocations
        return fake

    def test_unknown_ids_are_named_in_a_warning(self):
        """部分 id 不存在时仍有数据可读 → 不该失败，但必须点名被跳过的 id。

        与"全空"分开：全部 id 都不存在才是错误（见上一个用例），
        这里一个存在一个不存在，静默跳过会让用户以为两个流域都有数据。
        """
        fake = self._reader()
        dataset_ops._construct_reader = lambda params: fake
        directory = tempfile.mkdtemp(prefix='ops-empty-')
        try:
            data, warnings = dataset_ops.series_read({
                'reader': 'selfmade', 'uri': '/x',
                'gageIds': ['bsn_a', 'ghost'],
                'timeRange': ['2024-01-01', '2024-01-02'],
                'variables': ['flow'],
            }, directory)
            text = ' '.join(warnings)
            self.assertIn('ghost', text, '必须点名不存在的 id')
            summary = data['summary']
            objects = summary.get('objects', summary.get('basins'))
            self.assertEqual(objects, 1, '存在的那个 id 仍要读到')
        finally:
            shutil.rmtree(directory, ignore_errors=True)

    def test_empty_window_mentions_coverage(self):
        fake = self._reader(coverage=['1980-01-01', '2014-12-31'])

        def read_ts(id_lst, t_range, var_lst, **kwargs):
            import numpy as np
            import xarray as xr
            return {'1D': xr.Dataset(
                {'flow': (('basin', 'time'), np.zeros((0, 0)))},
                coords={'basin': [], 'time': []},
            )}

        fake.read_ts_xrdataset = read_ts
        dataset_ops._construct_reader = lambda params: fake
        directory = tempfile.mkdtemp(prefix='ops-empty2-')
        try:
            with self.assertRaises(dataset_ops.HydroError) as caught:
                dataset_ops.series_read({
                    'reader': 'selfmade', 'uri': '/x',
                    'gageIds': ['bsn_a'],
                    'timeRange': ['2015-01-01', '2016-12-31'],
                    'variables': ['flow'],
                }, directory)
            self.assertIn('2015-01-01', str(caught.exception))
            self.assertIn('1980-01-01', str(caught.exception), '必须报出数据集真实覆盖范围')
            self.assertEqual(caught.exception.code, 'INVALID_INPUT')
        finally:
            shutil.rmtree(directory, ignore_errors=True)

    def test_partial_unknown_ids_only_warns(self):
        fake = self._reader()
        dataset_ops._construct_reader = lambda params: fake
        directory = tempfile.mkdtemp(prefix='ops-empty3-')
        try:
            data, warnings = dataset_ops.series_read({
                'reader': 'selfmade', 'uri': '/x',
                'gageIds': ['bsn_a', 'ghost'],
                'timeRange': ['2024-01-01', '2024-01-02'],
                'variables': ['flow'],
            }, directory)
            self.assertEqual(data['summary']['basins'], 1)
            self.assertTrue(any('ghost' in item for item in warnings), warnings)
        finally:
            shutil.rmtree(directory, ignore_errors=True)


@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas/xarray')
class AttributeAreaAliasTest(unittest.TestCase):
    """面积别名：`attributes` 要能取 area，并把 p_mean 一起并出来。

    注意 setUp/tearDown 的成对恢复——本类替换的是模块级函数，漏恢复会污染
    同一进程里后面执行的用例（真实事故：AttributeColumnDiscoveryTest 三例被打挂）。
    """

    def setUp(self):
        self._original_construct = dataset_ops._construct_reader
        self._original_columns = dataset_ops._attribute_columns

    def tearDown(self):
        dataset_ops._construct_reader = self._original_construct
        dataset_ops._attribute_columns = self._original_columns

    """`attributes{["area"]}` 必须能用（文档示例就是这么写的）。"""

    def test_area_alias_falls_back_to_read_area(self):
        class Fake:
            def read_object_ids(self):
                return ['bsn_a']

            def read_attr_xrdataset(self, ids, vars):
                import numpy as np
                import xarray as xr
                return xr.Dataset(
                    {'p_mean': ('basin', np.array([3.1]))},
                    coords={'basin': list(ids)},
                )

            def read_area(self, ids):
                import numpy as np
                import xarray as xr
                return xr.Dataset(
                    {'area': ('basin', np.array([383.82]))},
                    coords={'basin': list(ids)},
                )

        dataset_ops._construct_reader = lambda params: Fake()
        dataset_ops._attribute_columns = lambda obj: ['p_mean']
        data, warnings = dataset_ops.catalog_attributes({
            'reader': 'camels_us', 'uri': '/x',
            'gageIds': ['bsn_a'], 'variables': ['area', 'p_mean'],
        })
        attrs = data['data'][0]['attrs']
        self.assertEqual(attrs['area'], 383.82)
        self.assertEqual(attrs['p_mean'], 3.1)
        self.assertEqual(data['units']['area'], 'km^2')
        self.assertEqual(warnings, [])

    def test_unknown_column_lists_available_and_routes(self):
        class Fake:
            def read_object_ids(self):
                return ['bsn_a']

        dataset_ops._construct_reader = lambda params: Fake()
        dataset_ops._attribute_columns = lambda obj: ['p_mean', 'frac_snow']
        with self.assertRaises(dataset_ops.HydroError) as caught:
            dataset_ops.catalog_attributes({
                'reader': 'camels_us', 'uri': '/x', 'variables': ['q_mean'],
            })
        hint = caught.exception.details.get('hint', '')
        self.assertIn('p_mean', hint, '必须列出可用列')
        self.assertIn('area', hint, '要指出面积走哪个 action')
        self.assertEqual(caught.exception.code, 'INVALID_INPUT')


class NoSurpriseDownloadTest(unittest.TestCase):
    """构造自带下载器的 reader 时不能顺手下 GB 级数据（真机事故预防）。"""

    def test_caravan_missing_dir_is_refused(self):
        with self.assertRaises(dataset_ops.HydroError) as caught:
            dataset_ops._assert_no_surprise_download('caravan', '/tmp/definitely-missing-caravan')
        self.assertEqual(caught.exception.code, 'INVALID_INPUT')
        self.assertIn('11.7', caught.exception.message)
        self.assertIn('hydro_dataset', caught.exception.details.get('hint', ''))

    def test_caravan_empty_dir_is_refused(self):
        root = tempfile.mkdtemp(prefix='caravan-empty-')
        self.addCleanup(shutil.rmtree, root, True)
        with self.assertRaises(dataset_ops.HydroError):
            dataset_ops._assert_no_surprise_download('caravan', root)

    def test_caravan_ready_dir_is_allowed(self):
        root = tempfile.mkdtemp(prefix='caravan-ready-')
        self.addCleanup(shutil.rmtree, root, True)
        os.makedirs(os.path.join(root, 'shapefiles'))
        dataset_ops._assert_no_surprise_download('caravan', root)

    def test_other_readers_untouched(self):
        dataset_ops._assert_no_surprise_download('camels_us', '/tmp/whatever')
        dataset_ops._assert_no_surprise_download('selfmade', '/tmp/whatever')

    def test_camels_ch_incomplete_release_is_refused_with_clear_error(self):  # TC-11-47
        """CAMELS-CH 缺文件时要报 INVALID_INPUT，不是 NameError。

        真机事故（2026-12-12）：这段守卫里用了 ``Path`` 但模块只在一个不相关的函数里
        局部 import 过它，于是任何 camels_ch 读序列都变成 INTERNAL
        「NameError: name 'Path' is not defined」。测试现在盯住这个导入。
        """
        root = tempfile.mkdtemp(prefix='camels-ch-empty-')
        self.addCleanup(shutil.rmtree, root, True)
        with self.assertRaises(dataset_ops.HydroError) as caught:
            dataset_ops._assert_no_surprise_download('camels_ch', root)
        self.assertEqual(caught.exception.code, 'INVALID_INPUT')
        self.assertIn('CAMELS-CH', caught.exception.message)


@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas/xarray（在插件 venv 下才具备）')
class SentinelMaskTest(unittest.TestCase):
    """缺测标记必须在读入层摘掉：CAMELS 的 -999 会先被换算成 -28.2885。"""

    def setUp(self):
        self.module = dataset_ops

    def test_scaled_sentinel_is_masked(self):
        import numpy as np

        values = np.array([3.0, 5.0, -28.288483, 7.0, -28.288483] * 40)
        masked, notes = self.module.mask_sentinels(values)
        self.assertEqual(int(np.isnan(masked).sum()), 80)
        self.assertEqual(int((masked == -28.288483).sum()), 0)
        joined = ' '.join(notes)
        self.assertIn('-999', joined)
        self.assertIn('缺测', joined)

    def test_raw_sentinel_is_masked(self):
        import numpy as np

        masked, notes = self.module.mask_sentinels(np.array([1.0, -999.0, 2.0]))
        self.assertTrue(np.isnan(masked[1]))
        self.assertIn('-999', ' '.join(notes))


    def test_dataset_masking_marks_nan(self):
        if not HAVE_DATA_LIBS:
            self.skipTest('缺少 numpy/pandas/xarray')
        import numpy as np
        import xarray as xr

        values = np.array([[1.0, -28.288483, 2.0, -28.288483, 3.0] * 7])
        ds = xr.Dataset(
            {'streamflow': (('basin', 'time'), values)},
            coords={'basin': ['b1'], 'time': np.arange(values.shape[1])},
        )
        notes = self.module._mask_dataset_sentinels(ds)
        self.assertTrue(notes)
        self.assertEqual(int(np.isnan(ds['streamflow'].values).sum()), 14)

    def test_genuine_negative_series_is_left_alone(self):
        import numpy as np

        values = np.array([1.0, 2.0, -0.2, 3.0, -0.15, 4.0, -0.3])
        masked, notes = self.module.mask_sentinels(values)
        self.assertEqual(notes, [])
        self.assertTrue(np.array_equal(masked, values))


if __name__ == '__main__':
    unittest.main(verbosity=2)
