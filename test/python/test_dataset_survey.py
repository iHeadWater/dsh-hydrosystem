#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""`dataset_survey.py` 的单元测试：可用性核查的可选变量降级与 CAMELS-CH PET 来源。

重点锁定一个真机 P0：CAMELS-CH 观测版没有 PET 时序，早期实现注入全 NaN PET 后
`_measure` 仍按「三变量全有效」判 paired=0 → 整流域 blocked。正确行为是把 PET 当作
结构性可选变量：整列缺测时只按降水+径流评估，降级为 review 并给出 optionalMissing。

依赖 numpy/pandas 的用例用 skipUnless 守卫，系统 python3 与插件 venv 都能跑。
"""

import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

HERE = os.path.dirname(os.path.abspath(__file__))
PKG_PYTHON = os.path.join(os.path.dirname(os.path.dirname(HERE)), 'src', 'packages', 'hydrodataset', 'python')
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


HAVE_DATA_LIBS = _has('numpy', 'pandas')


def _load_survey():
    spec = importlib.util.spec_from_file_location('_hydro_survey_test', Path(PKG_PYTHON) / 'dataset_survey.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.ops = SimpleNamespace(
        HydroError=dataset_ops.HydroError, mask_sentinels=dataset_ops.mask_sentinels, _diag=dataset_ops._diag,
        _construct_reader=dataset_ops._construct_reader, _all_object_ids=dataset_ops._all_object_ids,
        _dataset_coverage=dataset_ops._dataset_coverage, _series_read_one=dataset_ops._series_read_one,
        _time_dim=dataset_ops._time_dim, _as_unit_map=dataset_ops._as_unit_map,
    )
    return module


def _write_obs(base, basin, days=400, pet=False):
    """写一个 CAMELS-CH 观测 CSV（date + 降水 + 径流），可选 simulation_based PET。"""
    import pandas as pd
    obs = Path(base) / 'timeseries' / 'observation_based'
    obs.mkdir(parents=True, exist_ok=True)
    idx = pd.date_range('2001-01-01', periods=days, freq='D')
    frame = pd.DataFrame({
        'date': idx.strftime('%Y-%m-%d'),
        'precipitation(mm/d)': [5.0] * days,
        'discharge_vol(m3/s)': [2.0] * days,
    })
    frame.to_csv(obs / ('CAMELS_CH_obs_based_' + basin + '.csv'), index=False)
    if pet:
        sim = Path(base) / 'timeseries' / 'simulation_based'
        sim.mkdir(parents=True, exist_ok=True)
        pd.DataFrame({'date': idx.strftime('%Y-%m-%d'), 'pet_sim(mm/d)': [3.0] * days}).to_csv(
            sim / ('CAMELS_CH_sim_based_' + basin + '.csv'), index=False)


@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas')
class MeasureOptionalTest(unittest.TestCase):
    def setUp(self):
        import numpy as np
        import pandas as pd
        self.module = _load_survey()
        self.idx = pd.date_range('2001-01-01', periods=400, freq='D')
        self.precip = pd.Series(np.full(400, 5.0), index=self.idx)
        self.flow = pd.Series(np.full(400, 2.0), index=self.idx)
        self.pet_nan = pd.Series(np.nan, index=self.idx)
        self.pet_real = pd.Series(np.full(400, 3.0), index=self.idx)
        self.opt = ('potential_evapotranspiration',)

    def test_optional_all_nan_pet_is_review_not_blocked(self):
        row = self.module._measure([self.precip, self.pet_nan, self.flow], 'D', None, self.opt)
        self.assertEqual(row['status'], 'review')
        self.assertEqual(row['usableSteps'], 400)
        self.assertEqual(row['optionalMissing'], ['potential_evapotranspiration'])

    def test_without_optional_flag_all_nan_pet_still_blocked(self):
        # 其它 reader 不传 optional：行为保持不变（整列缺 PET 仍判死）。
        row = self.module._measure([self.precip, self.pet_nan, self.flow], 'D', None)
        self.assertEqual(row['status'], 'blocked')
        self.assertEqual(row['reason'], 'no-usable-steps')
        self.assertNotIn('optionalMissing', row)

    def test_real_pet_with_optional_is_ready(self):
        row = self.module._measure([self.precip, self.pet_real, self.flow], 'D', None, self.opt)
        self.assertEqual(row['status'], 'ready')
        self.assertEqual(row['usableSteps'], 400)
        self.assertNotIn('optionalMissing', row)

    def test_selected_temperature_keeps_repeated_negative_values(self):
        row = self.module._measure([self.precip * -3], 'D', None, variables=['temperature_min'])
        self.assertEqual(row['status'], 'ready')
        self.assertEqual(row['usableSteps'], 400)
        self.assertEqual(row['negative'], {'temperature_min': 0})

    def test_coverage_timeline_preserves_valid_data_after_internal_gap(self):
        import numpy as np
        flow = self.flow.copy()
        flow.iloc[5:7] = np.nan
        flow.iloc[7] = -1
        row = self.module._measure([flow], 'D', None, variables=['streamflow'])
        self.assertEqual(row['coverageRuns'], [[0, 5, 0], [5, 7, 1], [7, 8, 2], [8, 400, 0]])

    def test_repair_interpolates_only_short_internal_runs(self):
        import numpy as np
        flow = self.flow.copy()
        flow.iloc[0] = np.nan
        flow.iloc[20:24] = np.nan
        flow.iloc[10:12] = [-999, -1]
        flow.iloc[9], flow.iloc[12] = 2, 8
        output = []
        row = self.module._measure([flow], 'D', None, variables=['streamflow'],
                                   save_repair=lambda frame, changes: output.append((frame, changes)))
        self.assertEqual(row['filledValues'], 2)
        self.assertEqual(row['remainingInvalidValues'], 5)
        self.assertEqual([(g['reason'], g['longest']) for g in row['remainingGaps']], [('boundary', 1), ('long-gap', 4)])
        self.assertEqual(output[0][0].iloc[10:12, 0].tolist(), [4, 6])
        self.assertEqual([point[2] for point in output[0][1]], ['missing', 'invalid-negative'])

    def test_required_variable_nan_still_blocked_even_with_optional_pet(self):
        import numpy as np
        import pandas as pd
        bad_precip = pd.Series(np.nan, index=self.idx)
        row = self.module._measure([bad_precip, self.pet_nan, self.flow], 'D', None, self.opt)
        self.assertEqual(row['status'], 'blocked')
        self.assertEqual(row['reason'], 'no-usable-steps')

    def test_model_step_counts_whole_target_windows(self):
        """月模型读日数据：缺整月时按目标步数算不够 12 个月，不能拿 334 个有效日放行。"""
        import numpy as np
        import pandas as pd
        idx = pd.date_range('2001-01-01', '2001-12-31', freq='D')
        precip = pd.Series(5.0, index=idx)
        pet = pd.Series(3.0, index=idx)
        flow = pd.Series(2.0, index=idx)
        flow.iloc[59:90] = np.nan  # 2001 年 3 月整月缺测
        row = self.module._measure(
            [precip, pet, flow], 'D', ('2001-01-01', '2001-12-31'),
            variables=['precipitation', 'potential_evapotranspiration', 'streamflow'],
            check_edges=True, minimum_steps=12, model_step='1M')
        self.assertEqual(row['status'], 'insufficient')
        self.assertEqual(row['reason'], 'too-few-steps')
        self.assertEqual(row['usableSteps'], 11)
        usable = np.ones(len(idx), dtype=bool)
        usable[59:90] = False
        self.assertEqual(int(usable.sum()), 334)
        self.assertEqual(self.module._model_step_count(usable, idx, 'D', '1M'), 11)
        self.assertEqual(self.module._model_step_count(np.ones(len(idx), dtype=bool), idx, 'D', '1M'), 12)

    def test_check_edges_reports_leading_gap(self):
        """首段缺测给出边界日期，界面据此把窗口收窄到有数据的范围。"""
        import numpy as np
        import pandas as pd
        idx = pd.date_range('2001-01-01', periods=40, freq='D')
        flow = pd.Series(2.0, index=idx)
        flow.iloc[:3] = np.nan
        row = self.module._measure(
            [flow], 'D', ('2001-01-01', '2001-02-09'), variables=['streamflow'],
            check_edges=True, minimum_steps=30)
        self.assertEqual(row['status'], 'insufficient')
        self.assertEqual(row['reason'], 'coverage')
        self.assertEqual(len(row['edges']), 1)
        edge = row['edges'][0]
        self.assertEqual(edge['variable'], 'streamflow')
        self.assertEqual(edge['start'], '2001-01-04')
        self.assertEqual(edge['end'], '2001-02-09')
        self.assertTrue(edge['missingStart'])
        self.assertFalse(edge['missingEnd'])

    def test_check_edges_trailing_and_middle_gaps(self):
        import numpy as np
        import pandas as pd
        idx = pd.date_range('2001-01-01', periods=40, freq='D')
        tail = pd.Series(2.0, index=idx)
        tail.iloc[-2:] = np.nan
        row = self.module._measure(
            [tail], 'D', ('2001-01-01', '2001-02-09'), variables=['streamflow'],
            check_edges=True, minimum_steps=30)
        self.assertEqual(row['status'], 'insufficient')
        self.assertEqual(row['edges'][0]['start'], '2001-01-01')
        self.assertEqual(row['edges'][0]['end'], '2001-02-07')
        self.assertFalse(row['edges'][0]['missingStart'])
        self.assertTrue(row['edges'][0]['missingEnd'])

        # 中间缺口不是「首尾缺测」，不该被界面当成可 trim 的边界；它会落到 review 而不是被放行。
        middle = pd.Series(2.0, index=idx)
        middle.iloc[10:12] = np.nan
        row = self.module._measure(
            [middle], 'D', ('2001-01-01', '2001-02-09'), variables=['streamflow'],
            check_edges=True, minimum_steps=30)
        self.assertEqual(row['status'], 'review')
        self.assertEqual(row['reason'], 'gaps')
        self.assertNotIn('edges', row)

    def test_allow_negative_flow_makes_negative_observations_valid(self):
        import numpy as np
        import pandas as pd
        idx = pd.date_range('2001-01-01', periods=40, freq='D')
        flow = pd.Series(2.0, index=idx)
        flow.iloc[:2] = -1.0
        strict = self.module._measure(
            [flow], 'D', ('2001-01-01', '2001-02-09'), variables=['streamflow'],
            check_edges=True, minimum_steps=30)
        self.assertEqual(strict['status'], 'insufficient')
        self.assertEqual(strict['edges'][0]['start'], '2001-01-03')
        self.assertTrue(strict['edges'][0]['missingStart'])
        relaxed = self.module._measure(
            [flow], 'D', ('2001-01-01', '2001-02-09'), variables=['streamflow'],
            check_edges=True, minimum_steps=30, allow_negative_flow=True)
        self.assertEqual(relaxed['status'], 'ready')
        self.assertEqual(relaxed['usableSteps'], 40)

    def test_hourly_edges_require_complete_days(self):
        """1h/3h 数据按整天判断端点：缺几个小时的当天不能算有效，否则 trim 后 layout 必失败。"""
        import numpy as np
        import pandas as pd
        idx = pd.date_range('2001-01-01', '2001-01-03 23:00', freq='h')
        flow = pd.Series(2.0, index=idx)
        flow.iloc[:6] = np.nan  # 首日 00:00–05:59 缺测 → 首日不完整
        row = self.module._measure(
            [flow], 'h', ('2001-01-01', '2001-01-03'), variables=['streamflow'],
            check_edges=True, minimum_steps=2, model_step='1D')
        self.assertEqual(row['status'], 'insufficient')
        self.assertEqual(row['reason'], 'coverage')
        edge = row['edges'][0]
        self.assertEqual(edge['start'], '2001-01-02')
        self.assertEqual(edge['end'], '2001-01-03')
        self.assertTrue(edge['missingStart'])
        self.assertFalse(edge['missingEnd'])
        full = self.module._measure(
            [pd.Series(2.0, index=idx)], 'h', ('2001-01-01', '2001-01-03'),
            variables=['streamflow'], check_edges=True, minimum_steps=2, model_step='1D')
        self.assertEqual(full['status'], 'ready')
        self.assertEqual(full['steps'], 72)


@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas')
class CamelsChUsabilityTest(unittest.TestCase):
    def test_observation_only_release_is_review_with_optional_missing(self):
        with tempfile.TemporaryDirectory() as base:
            for basin in ('1', '2'):
                _write_obs(base, basin, pet=False)
            result, _ = dataset_ops.dataset_survey('dataset_usability', {
                'uri': base, 'reader': 'camels_ch', 'camelsCh': {'base': base, 'ids': ['1', '2']},
            })
            self.assertEqual(result['counts'], {'ready': 0, 'review': 2, 'blocked': 0})
            for row in result['results']:
                self.assertEqual(row['status'], 'review')
                self.assertEqual(row['optionalMissing'], ['potential_evapotranspiration'])
                self.assertEqual(row['usableSteps'], 400)

    def test_simulation_based_pet_makes_basins_ready(self):
        with tempfile.TemporaryDirectory() as base:
            for basin in ('1', '2'):
                _write_obs(base, basin, pet=True)
            result, _ = dataset_ops.dataset_survey('dataset_usability', {
                'uri': base, 'reader': 'camels_ch', 'camelsCh': {'base': base, 'ids': ['1', '2']},
            })
            self.assertEqual(result['counts'], {'ready': 2, 'review': 0, 'blocked': 0})
            for row in result['results']:
                self.assertEqual(row['status'], 'ready')
                self.assertNotIn('optionalMissing', row)


@unittest.skipUnless(HAVE_DATA_LIBS, '需要 numpy/pandas')
class CalibrationPhaseChecksTest(unittest.TestCase):
    """率定预检：逐相位汇报 status/window/edges，供界面定位是哪一段缺数据。"""

    def test_calibration_returns_phase_checks_with_window_and_edges(self):
        import numpy as np
        import pandas as pd
        module = _load_survey()
        with tempfile.TemporaryDirectory() as base:
            root = Path(base)
            (root / 'attributes').mkdir(parents=True, exist_ok=True)
            (root / 'timeseries' / '1D').mkdir(parents=True, exist_ok=True)
            (root / 'attributes' / 'attributes.csv').write_text('basin_id,area\nB01,100\n', encoding='utf-8')
            idx = pd.date_range('2001-01-01', '2001-12-31', freq='D')
            frame = pd.DataFrame({
                'time': idx.strftime('%Y-%m-%d'),
                'precipitation': 5.0,
                'potential_evapotranspiration': 3.0,
                'streamflow': 2.0,
            })
            frame.loc[frame.index[:5], 'streamflow'] = np.nan
            frame.to_csv(root / 'timeseries' / '1D' / 'B01.csv', index=False)
            phases = {
                'warmup': ['2001-01-01', '2001-01-31'],
                'train': ['2001-02-01', '2001-11-30'],
                'validationWarmup': ['2001-11-01', '2001-11-30'],
                'validation': ['2001-12-01', '2001-12-31'],
            }
            result, _ = module.usability({
                'uri': base,
                'reader': 'selfmade',
                'variables': ['precipitation', 'potential_evapotranspiration', 'streamflow'],
                'calibration': {
                    'basins': ['B01'],
                    'timeUnit': '1D',
                    'modelStep': '1D',
                    'phases': phases,
                    'allowNegativeFlow': False,
                },
            })
            self.assertEqual(result['total'], 1)
            row = result['results'][0]
            self.assertEqual(row['id'], 'B01')
            self.assertEqual(row['unit'], '1D')
            self.assertEqual(row['status'], 'blocked')  # insufficient 折叠为 blocked
            self.assertEqual([check['phase'] for check in row['phaseChecks']], list(phases))
            checks = {check['phase']: check for check in row['phaseChecks']}
            warmup = checks['warmup']
            self.assertEqual(warmup['status'], 'insufficient')
            self.assertEqual(warmup['reason'], 'coverage')
            self.assertEqual(warmup['window'], ['2001-01-01', '2001-01-31'])
            self.assertEqual(warmup['edges'][0]['variable'], 'streamflow')
            self.assertEqual(warmup['edges'][0]['start'], '2001-01-06')
            self.assertTrue(warmup['edges'][0]['missingStart'])
            for phase in ('train', 'validationWarmup', 'validation'):
                self.assertEqual(checks[phase]['status'], 'ready', phase)
                self.assertEqual(checks[phase]['window'], phases[phase])


if __name__ == '__main__':
    unittest.main(verbosity=2)
