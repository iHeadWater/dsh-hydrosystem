#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""率定 / 模拟 / 评估三个动作的 Python 侧实现（specs/15 §2.2–§2.4）。

一个脚本三个 op
===============
``calibrate`` / ``simulate`` / ``evaluate`` 共用同一套「读数据 → 调模型」逻辑，
分成三个脚本只会重复数据通道代码，所以按 ``params["op"]`` 分派。

为什么不用上游 ``UnifiedDataLoader``
===================================
上游 ``hydromodel/datasets/unified_data_loader.py`` 的 ``__init__`` 里调
``open_dataset``（依赖注册表 ``path``，25/27 条是 ``"."``，与「一数据集一子目录」
布局冲突）。插件在 B 域早已裁决绕开它，这里用同一套「按登记表 + ``READER_ALIASES``
直接构造 reader」的通路（复用 ``dataset_ops.py`` 的构造与读取函数，单一实现）。

注入点：``unified_calibrate`` 在 ``UnifiedCalibrator.__init__`` 里
``self.data_loader = UnifiedDataLoader(data_config)`` 然后立刻 ``load_data()``，
因此**替换模块级名字**即可完全绕开，不用改上游源码、不用 monkey-patch 实例。

单位口径（specs/15 §1.4，实测得出）
==================================
模型内部是 **runoff depth（mm / 时间步）**；观测若是 m³/s 必须用流域面积折算。
上游 ``_check_and_convert_units`` 只在「降水单位 ≠ 流量单位」时才换算，且
datasource 没有 ``read_area`` 时**只打一行 warning 就原样返回**（静默错）。
所以这里**在进入模型前**就把三条序列统一成 mm/步长，让上游的换算分支永不触发。

语法兼容 **Python 3.9**：不用 ``X | Y`` 注解、不用 ``match``；第三方包全部惰性 import。
"""

import contextlib
import json
import math
import os
import shutil
import sys
import tempfile
import time

ENVELOPE_SCHEMA_VERSION = 1

#: 支持的动作。
OPS = ('calibrate', 'simulate', 'evaluate')

#: 可率定模型（与 ``src/packages/hydromodel/models.js`` 的 CALIBRATABLE_MODEL_IDS 同源；
#: 契约测试会逐项比对，漏适配会让用户选到一个脚本认不出的模型）。
CALIBRATABLE_MODELS = (
    'xaj', 'xaj_mz', 'gr1a', 'gr2m', 'gr3j', 'gr4j', 'gr5j', 'gr6j', 'hymod', 'dhf',
)

#: 率定算法（上游没有注册表，这里写死；与 JS 侧 ALGORITHMS 的键一致）。
ALGORITHMS = ('SCE_UA', 'GA', 'scipy')

#: 输入错误 → 退出码 2（与其它脚本一致）。
_INPUT_ERROR_CODES = ('INVALID_INPUT', 'DATA_PARSING_FAILED', 'UNIT_MISMATCH')

#: 目标函数名（用户面）→ 上游 ``resolve_loss_config`` 认的键是 ``obj_func``。
DEFAULT_LOSS = 'NSE'
DEFAULT_WARMUP = 365
MIN_TRAIN_DAYS = 365
MIN_WARMUP_DAYS = 30
MIN_TEST_DAYS = 30

#: 第二位置参数名按模型分派（实测签名，specs/15 §1.6 事实 8）。
_PARAMS_KEYWORD = {'xaj': 'params', 'xaj_mz': 'params'}

#: 率定档位：预算以**模型调用次数**为单位，不以墙钟为准。
#:
#: 依据：SCE-UA 的停止条件本来就是「相对改进 < peps 连续 kstop 轮」或「评估次数用完」
#: （Duan et al. 1992/1994）；水文学界横比算法时通用口径也是 NOFC（number of objective
#: function calls，如 Ersoy et al. 2025, Earth Sci. Inform. 18:2 用 500/1000/2500 等档位）；
#: DDS（Tolson & Shoemaker 2007）把 10^3–10^4 次当「有限预算」的公认区间。
#: 设备快慢只改变「等多久」，不改变「算多少次」——所以结果可复现、可跨流域比较。
#:
#: 预算用「轮」表示：一轮（一次洗牌）成本 R = (2n+1)×ngs，轮数不随模型维数变化，
#: 而 kstop/peps 本来就按轮计。rep = clamp(loops×R, min_evals, max_evals)。
PRESETS = {
    'fast': {
        'loops': 50,
        'min_evals': 1000,
        'max_evals': 20000,
        'kstop': 4,
        'peps': 0.2,
        'ga_max_generations': 200,
        'scipy_max_iterations': 2000,
        'ftol': 1e-4,
        'gtol': 1e-3,
    },
    'precise': {
        'loops': 200,
        'min_evals': 2000,
        'max_evals': 100000,
        'kstop': 10,
        'peps': 0.05,
        'ga_max_generations': 1000,
        'scipy_max_iterations': 20000,
        'ftol': 1e-8,
        'gtol': 1e-8,
    },
}

DEFAULT_PRESET = 'fast'
DEFAULT_SEED = 1234

#: 体积流量单位 → 1 秒多少 m³/s。
_VOLUME_UNITS = {'m^3/s': 1.0, 'm3/s': 1.0, 'cms': 1.0, 'l/s': 0.001,
                 'ft^3/s': 0.028316846592, 'ft3/s': 0.028316846592, 'cfs': 0.028316846592}

#: 深度单位 → 多少 mm。
_DEPTH_UNITS = {'mm': 1.0, 'cm': 10.0, 'm': 1000.0, 'in': 25.4, 'inch': 25.4, 'inches': 25.4}


class HydroError(Exception):
    """信封里的错误对象（与其它脚本同形）。"""

    def __init__(self, code, message, details=None, retryable=False, exit_code=None):
        Exception.__init__(self, message)
        self.code = code
        self.message = message
        self.details = details or {}
        self.retryable = retryable
        self.exit_code = exit_code if exit_code is not None else (
            2 if code in _INPUT_ERROR_CODES else 1
        )


def _diag(message):
    sys.stderr.write('%s\n' % message)


def _report_progress(params, phase, **fields):
    if params.get('reportProgress') is True:
        _diag('\nHYDROSYSTEM_PROGRESS ' + json.dumps(_json_safe(dict(phase=phase, **fields)), allow_nan=False))


def _evaluation_reporter(params):
    if params.get('reportProgress') is not True:
        return None
    last = float('-inf')

    def report(count):
        nonlocal last
        now = time.monotonic()
        if now - last >= 2:
            last = now
            _report_progress(params, 'optimizing', evaluations=count)

    return report


def _json_safe(value):
    """把 NaN/Inf 换成 null。

    Python 的 json.dumps 默认会写出 `NaN`/`Infinity`——那不是合法 JSON，
    宿主的 JSON.parse 直接报「无法解析 Python 输出为信封 JSON」。KGE 在退化
    输入上算出的就是 NaN（真机踩过：02235200 + loss=KGE）。
    """
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {key: _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    return value


def _emit(data, warnings=None, artifacts=None, *, ascii_only=False):
    payload = {
        'schemaVersion': ENVELOPE_SCHEMA_VERSION,
        'ok': True,
        'data': data,
        'artifacts': artifacts or [],
        'warnings': warnings or [],
    }
    sys.stdout.write(json.dumps(_json_safe(payload), ensure_ascii=ascii_only, allow_nan=False) + '\n')


def _emit_failure(error):
    payload = {
        'schemaVersion': ENVELOPE_SCHEMA_VERSION,
        'ok': False,
        'error': {
            'code': error.code,
            'message': error.message,
            'retryable': bool(error.retryable),
            'details': error.details,
        },
    }
    sys.stdout.write(json.dumps(_json_safe(payload), ensure_ascii=True, allow_nan=False) + '\n')


@contextlib.contextmanager
def _stdout_to_stderr():
    """把 fd 1 临时指到 fd 2，拦住所有写 stdout 的第三方输出。

    只换 `sys.stdout` 不够：上游（hydromodel/spotpy/rich）在 import 期就把
    `sys.stdout` 存进了 Console 之类的对象，之后按 fd 1 直接写，把信封 JSON
    冲掉——真机表现为「无法解析 Python 输出为信封 JSON（exitCode=0）」，
    前面还夹着 "All calibrations completed successfully!"。
    """
    try:
        saved = os.dup(1)
    except OSError:
        # 没有真实 fd 1（某些测试环境）：退回纯 Python 层重定向。
        original = sys.stdout
        sys.stdout = sys.stderr
        try:
            yield
        finally:
            sys.stdout = original
        return
    try:
        sys.stdout.flush()
        os.dup2(2, 1)
        original = sys.stdout
        sys.stdout = sys.stderr
        try:
            yield
        finally:
            sys.stdout = original
            try:
                sys.stdout.flush()
            except ValueError:
                pass
            os.dup2(saved, 1)
    finally:
        os.close(saved)


def _require(params, key):
    value = params.get(key)
    if value is None or (isinstance(value, str) and value.strip() == ''):
        raise HydroError('INVALID_INPUT', '缺少参数 %s。' % key)
    return value


def _period(params, key):
    value = _require(params, key)
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise HydroError('INVALID_INPUT', '%s 必须是 [起始日, 结束日]。' % key)
    return [str(value[0]), str(value[1])]


# ----------------------------------------------------------------------
# 数据通道
# ----------------------------------------------------------------------


def _dataset_ops():
    """加载 B 域的 ``dataset_ops.py``（同一插件内的兄弟包，路径固定）。"""
    import importlib.util

    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.abspath(os.path.join(here, '..', '..', 'hydrodataset', 'python', 'dataset_ops.py'))
    if not os.path.exists(path):
        raise HydroError(
            'ENV_NOT_READY',
            '找不到数据域脚本（%s）。' % path,
            {'hint': '插件安装不完整，请重新安装后重试。'},
        )
    spec = importlib.util.spec_from_file_location('_hydromodel_dataset_ops', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _depth_factor(unit, step_hours):
    """把深度/时间单位换成「mm / 时间步」的乘数。"""
    text = str(unit or '').strip().lower().replace(' ', '')
    if text in _DEPTH_UNITS:
        return _DEPTH_UNITS[text]
    for separator in ('/', 'per'):
        if separator in text:
            head, tail = text.split(separator, 1)
            head = head.strip()
            tail = tail.strip()
            if head not in _DEPTH_UNITS:
                break
            scale = _DEPTH_UNITS[head]
            hours = _span_hours(tail)
            if hours is None:
                break
            return scale * (step_hours / hours)
    return None


def _span_hours(text):
    """``h`` / ``3h`` / ``d`` / ``1d`` / ``day`` / ``hours`` → 小时数。"""
    raw = str(text).strip().lower()
    aliases = {'h': 1.0, 'hr': 1.0, 'hrs': 1.0, 'hour': 1.0, 'hours': 1.0,
               'd': 24.0, 'day': 24.0, 'days': 24.0}
    if raw in aliases:
        return aliases[raw]
    digits = ''
    for char in raw:
        if char.isdigit():
            digits += char
        else:
            break
    unit = raw[len(digits):]
    if not digits or unit not in aliases:
        return None
    return float(digits) * aliases[unit]


def _step_hours(times, explicit):
    if explicit:
        return float(explicit)
    if len(times) < 2:
        return 24.0
    try:
        import pandas as pd

        delta = pd.to_datetime(times[1]) - pd.to_datetime(times[0])
        hours = delta.total_seconds() / 3600.0
        return hours if hours > 0 else 24.0
    except Exception:  # pragma: no cover - 时间解析失败按日值兜底
        return 24.0


def _object_values(dataset, name):
    """取出某个变量在唯一对象维上的值（``basin`` / ``station`` / ``STCD`` …）。"""
    import numpy as np

    data = dataset[name]
    for dim in ('basin', 'station', 'STCD', 'gage_id', 'basin_id', 'object_id'):
        if dim in data.dims:
            if data.sizes[dim] != 1:
                raise HydroError(
                    'INVALID_INPUT',
                    '变量 %s 在这一步还有 %d 个对象，率定一次只能一个流域。' % (name, data.sizes[dim]),
                )
            data = data.isel({dim: 0})
            break
    values = np.asarray(data.values, dtype=float).reshape(-1)
    return values, dict(getattr(data, 'attrs', {}) or {})


def _basin_area(obj, params, basin):
    explicit = params.get('basinArea')
    if explicit is not None:
        try:
            area = float(explicit)
        except (TypeError, ValueError):
            raise HydroError('INVALID_INPUT', 'basinArea 必须是数字（km²）。')
        if not math.isfinite(area) or area <= 0:
            raise HydroError('INVALID_INPUT', 'basinArea 必须是大于零的有限数值（km²）。')
        return area
    try:
        areas = obj.read_area([basin])
        # 上游两种返回形状都见过：Dataset（``data_vars['area']``）与 DataArray。
        if hasattr(areas, 'data_vars'):
            names = list(areas.data_vars)
            if not names:
                return None
            areas = areas[names[0]]
        values = getattr(areas, 'values', areas)
        flat = list(values.flatten()) if hasattr(values, 'flatten') else list(values)
        if flat:
            area = float(flat[0])
            if math.isfinite(area) and area > 0:
                return area
    except Exception:  # noqa: BLE001 - 上游取不到就是取不到，走统一报错
        pass
    return None


def _fill_forcing(values, name):
    """把强迫序列里的 NaN 补成可用值，返回 (filled, notes)。

    真机上 CAMELS daymet 的 PET 在记录开头有连续 639 天是 NaN（上游用 vp 计算 PET，
    缺测时直接得到 NaN）。xaj 这类模型会把 NaN 一路传下去，整条模拟变成 NaN，
    率定的目标函数于是恒为惩罚值 —— 表现为"这个模型完全不能用"。
    处理方式按变量的物理含义区分：
    - 降水缺测按 0 处理（没有记录就不假设下雨），并明确告知；
    - 其余（PET 等）按时间线性插值，首尾用最近的有效值。
    """
    import numpy as np

    array = np.asarray(values, dtype=float)
    missing = ~np.isfinite(array)
    count = int(missing.sum())
    if count == 0:
        return array, []
    if count == array.size:
        raise HydroError(
            'INVALID_INPUT',
            '%s 整条序列都是缺测，无法率定。' % name,
            {'hint': '换一个时段或数据集；先用 hydro_qc check 看数据。'},
        )
    filled = array.copy()
    if name == 'precipitation':
        filled[missing] = 0.0
        note = '%s 有 %d 天缺测，已按 0 降水处理（没有记录就不假设下雨）。' % (name, count)
    else:
        index = np.arange(array.size)
        valid = np.isfinite(array)
        filled = np.interp(index, index[valid], array[valid])
        note = '%s 有 %d 天缺测，已按时间线性插值补齐（首尾取最近的有效值）。' % (name, count)
    return filled, [note]


def _mask(_params, _name, values):
    """用数据层的统一缺测规则清洗一条序列（返回 (values, notes)）。"""
    try:
        ops = _dataset_ops()
        module = getattr(ops, 'mask_sentinels', None)
        if module is None:
            return values, []
        return module(values)
    except Exception:
        return values, []


def _fill_value_of(values):
    """找出"看起来是缺测填充值"的那个常数。

    依据：真实观测里同一个负值**精确重复**很多次是不可能的；CAMELS 的
    02235200 有 780 个一模一样的 -28.2885（正是该数据集的填充值），
    01013500 也出现过同样的值。判据取「出现次数 ≥ max(5, 0.5%)」**且
    值 ≤ -10**：真实负流量的量级通常很小（潮汐/回水造成的 -0.2 之类，
    实测有站点的负值中位数就在 -0.2 附近），而填充值往往是个离谱的常数。
    只看重复次数会把"连续 5 天 -0.2"误判成填充，所以必须再看量级。
    """
    import numpy as np

    finite = values[np.isfinite(values)]
    if not finite.size:
        return None, 0
    negatives = finite[finite < 0]
    if not negatives.size:
        return None, 0
    unique, counts = np.unique(negatives, return_counts=True)
    index = int(np.argmax(counts))
    count = int(counts[index])
    threshold = max(5, int(round(finite.size * 0.005)))
    candidate = float(unique[index])
    if count < threshold or candidate > -10.0:
        return None, 0
    return candidate, count


# 常见缺测标记经过 cfs → m³/s 换算后的样子（0.028316846592 = 1 cfs）。
# CAMELS 的原始 usgs_streamflow_qc.txt 用 -999 表示缺测；hydrodataset 读入时
# 只换单位、不屏蔽标记，于是插件拿到的是 -28.2885 —— 用户会误以为"数据里有
# 负流量"。把这条换算写在提示里，比"看起来像填充值"有用得多。
_FILL_ORIGINS = (
    (-999.0 * 0.028316846592, '这是原始数据里的 -999 缺测标记按 cfs→m³/s 换算后的结果（原始值 -999，不是真实负流量），'),
    (-9999.0 * 0.028316846592, '这是原始数据里的 -9999 缺测标记按 cfs→m³/s 换算后的结果（原始值 -9999，不是真实负流量），'),
)


def _fill_origin(fill):
    for value, text in _FILL_ORIGINS:
        if abs(float(fill) - value) <= max(0.01, abs(value) * 1e-4):
            return text
    return None


def _prepare_observed_flow(flow, params):
    """清洗观测流量里的"填充值"，并决定要不要拒绝率定。

    返回 (清洗后的序列, 提示清单)。三条规则：
    1. 精确重复的负常数 → 当缺测（NaN），并说明发现的是什么值、多少个；
    2. 清洗后仍有负值 → 只提示（含个数、占比、最小值），不拦；
    3. 清洗后均值 ≤0 或负值占比 >20% → 拒绝；用户显式 allowNegativeFlow 时
       负值一律按 0 截断并提示。
    """
    import numpy as np

    warnings = []
    values = np.asarray(flow, dtype=float).copy()
    fill, count = _fill_value_of(values)
    if fill is not None:
        values[values == fill] = np.nan
        origin = _fill_origin(fill)
        warnings.append(
            '观测流量里有 %d 个完全相同的负值 %.4f，%s已按缺测处理。'
            % (count, fill, origin or '看起来是缺测填充值（不是真实流量），')
        )

    finite = values[np.isfinite(values)]
    if not finite.size:
        raise HydroError(
            'INVALID_INPUT',
            '去掉填充值后观测流量没有可用数据了，无法率定。',
            {'hint': '先用 hydro_qc {action:"check"} 看这份数据；或换一段时期/换一个流域。'},
        )

    negative = int((finite < 0).sum())
    share = float(negative) / float(finite.size)
    allow = params.get('allowNegativeFlow') is True
    if negative:
        detail = '观测流量里有 %d 个负值（%.2f%%，最小值 %.4f）。' % (
            negative, share * 100.0, float(finite.min()))
        if allow:
            values = np.where(np.isfinite(values) & (values < 0), 0.0, values)
            warnings.append(detail + '已按你的要求继续，负值按 0 处理。')
        elif float(finite.mean()) <= 0.0 or share > 0.2:
            raise HydroError(
                'INVALID_INPUT',
                detail + '负值占比或均值已经超过率定的合理范围，直接拟合会把参数带偏。',
                {
                    'hint': '两条路：①先用 hydro_qc {action:"check"} 与 hydro_inspect 看这段'
                            '时期的缺测/异常值分布，确认是填充值、单位问题还是真实负流量'
                            '（潮汐河段/回水）；②确认数据没问题、只是要硬跑，就传 '
                            'allowNegativeFlow:true，负值按 0 处理后再率定。',
                    'negativeCount': negative,
                    'negativeShare': round(share, 4),
                    'meanFlow': round(float(finite.mean()), 4),
                },
            )
        else:
            warnings.append(detail + '负流量通常是站点基准或面积换算问题，会让目标函数失真。')
    return values, warnings


def _snow_warning(params):
    """积雪比例提示。插件里的模型都没有积雪模块，雪主导流域的 NSE 会天然很低。"""
    snow = _basin_attribute(params, 'frac_snow')
    if snow is None or snow <= 0.05:
        return []
    return [
        '该流域积雪比例 frac_snow = %.2f。插件里的模型都没有积雪模块，'
        '雪主导流域的 NSE 会明显偏低——这是模型族的能力边界，不是率定出错。' % snow
    ]


# 最佳参数与上下限的距离在量程的 5% 以内就算「贴边」。
_BOUND_TOLERANCE = 0.05


def _bound_hint(model, physical, param_config):
    """最佳参数贴在上下限上时给一条提示。

    真机证据：喀斯特泉流域 02235200 上 gr4j 的最优 x1 总是贴着上限 1200 mm
    （随机扫 1500 组的全局最好 NSE 也只有 −3.83），说明该流域需要的地下蓄水
    远超 GR4J 能表达的范围 —— 放宽范围通常也没用，这属于模型结构边界。
    """
    try:
        config = (param_config or {}).get(model) or {}
        ranges = config.get('param_range') or {}
        hits = []
        for name, value in (physical or {}).items():
            bounds = ranges.get(name)
            if not bounds:
                continue
            low, high = float(bounds[0]), float(bounds[1])
            span = abs(high - low) or 1.0
            if abs(float(value) - low) <= _BOUND_TOLERANCE * span:
                hits.append('%s 到了下限 %g' % (name, low))
            elif abs(float(value) - high) <= _BOUND_TOLERANCE * span:
                hits.append('%s 到了上限 %g' % (name, high))
        if not hits:
            return []
        return [
            '最佳参数贴在边界上：%s。这通常说明该流域需要的调蓄能力超出模型可表达的范围'
            '（例如喀斯特、强地下蓄水流域），单纯放宽范围多半也没用。' % '、'.join(hits)
        ]
    except Exception:  # noqa: BLE001
        return []


def _low_score_hint(metrics):
    """NSE 明显偏低时给一条"可能是流域不适配"的提示（不是失败）。

    为什么需要它：`_snow_warning` 依赖数据集把 frac_snow 登记成标准静态变量，
    而 CAMELS 的 reader 没登记（23 个标准名里没有它）。实测 01052500（frac_snow
    0.35）率定 NSE 只有 0.047，用户看到的只是一个"很差"的数字，没有任何线索。
    """
    try:
        nse = None if metrics is None else metrics.get('NSE')
        if nse is None or float(nse) >= 0.3:
            return []
        return [
            'NSE = %.3f 偏低。常见原因是流域机制超出了模型结构，而不是率定出错：'
            '①有稳定积雪期的流域——插件里的模型都没有积雪模块，融雪径流会被当成即时'
            '降雨径流；②喀斯特、大裂隙或强地下蓄水的流域（退水极慢、基流占比高）——'
            'GR4J/xaj 这类几个到十几个参数的桶模型表达不了巨大的地下水库。'
            '判据：拿一份已知效果不错的模拟序列（例如数据集自带的模型输出）用 '
            'hydro_diagnose 算一遍；如果那份能到 0.6 以上而这里上不去，就说明是模型'
            '结构问题。可以换少雪/雨养流域对比，或先用 hydro_catalog '
            '{action:"attributes", variables:["frac_snow"]} 看能否取到积雪比例。' % float(nse)
        ]
    except Exception:  # noqa: BLE001
        return []


def load_inputs(params):
    """读 prcp / pet / flow 三条序列，统一成 mm/步长（specs/15 §1.4）。"""
    import numpy as np

    reader = _require(params, 'reader')
    uri = _require(params, 'uri')
    basin = _require(params, 'basinId')
    period = _period(params, 'period')
    _external_adapter()
    import model_clock as clock
    target = params.get('_target', '1D')
    if str(params.get('timeUnit')).upper() in ('1H','3H') or target == '1H':
        from datetime import date, timedelta
        read_end = (date.fromisoformat(period[1]) + timedelta(days=1)).isoformat()
    else:
        read_end = period[1]
    names = params.get('variables') or {}
    prcp_name = names.get('precipitation') or 'precipitation'
    pet_name = names.get('pet') or 'potential_evapotranspiration'
    flow_name = names.get('streamflow') or 'streamflow'

    ops = _dataset_ops()
    obj = ops._construct_reader({
        'reader': reader,
        'uri': uri,
        'timeUnits': params.get('timeUnits'),
    })
    read_params = {
        'gageIds': [basin],
        'timeRange': [period[0], read_end],
        'variables': [prcp_name, pet_name, flow_name],
        'timeUnit': params.get('timeUnit'),
    }
    try:
        raw = ops._series_read_one(read_params, 'read_ts', reader, obj)
    except HydroError:
        raise
    except Exception as error:  # noqa: BLE001 - 上游异常类型不可控
        raise HydroError(
            'UPSTREAM_ERROR',
            '读取 %s 的序列失败：%s' % (reader, error),
            {'retryable': True,
             'hint': '先确认 hydro_series read_ts 能读到这三条序列（变量名见数据集说明）。'},
        )

    unit_map = ops._as_unit_map(raw, None)
    if not unit_map:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '数据集 %s 在 %s 没有返回任何数据。' % (reader, '~'.join(period)),
            {'hint': '检查时段是否落在数据范围内；自制数据集还要确认 timeseries/<步长>/ 与 units info。'},
        )
    preferred = params.get('timeUnit')
    if preferred is not None and preferred not in unit_map:
        if list(unit_map) == ['unknown']:
            unit_map = {preferred: unit_map['unknown']}
        else:
            raise HydroError('INVALID_INPUT', '流域没有返回所选时间步长 %s 的数据。' % preferred,
                             {'available': sorted(unit_map)})
    if preferred is None:
        order = [params.get('_target', '1D'), '1D', '1H', '3H', '1M']
        preferred = next((key for label in order for key in unit_map if str(key).upper() == label), None)
    dataset = unit_map.get(preferred) if preferred else None
    if dataset is None:
        dataset = unit_map[sorted(unit_map)[0]]
    time_unit = None
    for key, value in unit_map.items():
        if value is dataset:
            time_unit = key
            break

    available = set(dataset.data_vars)
    missing = [name for name in (prcp_name, pet_name, flow_name) if name not in available]
    if missing:
        raise HydroError(
            'INVALID_INPUT',
            '数据集里没有变量 %s。' % '、'.join(missing),
            {'available': sorted(available),
             'hint': '公开数据集用标准化变量名（如 streamflow / precipitation / potential_evapotranspiration）；'
                     '自制数据集用 timeseries/<步长>_units_info.json 里登记的列名。'},
        )

    prcp, prcp_attrs = _object_values(dataset, prcp_name)
    pet, pet_attrs = _object_values(dataset, pet_name)
    flow, flow_attrs = _object_values(dataset, flow_name)
    times = [str(item)[:19].replace('T', ' ') for item in
             np.asarray(dataset['time'].values).reshape(-1)]
    if not (len(prcp) == len(pet) == len(flow) == len(times)):
        raise HydroError(
            'DATA_PARSING_FAILED',
            '三条序列长度不一致（%d / %d / %d / 时间 %d）。' % (len(prcp), len(pet), len(flow), len(times)),
        )

    step_hours = _step_hours(times, params.get('timeIntervalHours'))
    try:
        indices, durations, times, starts, output_hours, source = clock.layout(
            times, time_unit, target, period, params.get('_warm', 0), step_hours)
    except (ValueError, OverflowError) as error:
        raise HydroError('INVALID_INPUT', str(error)) from error
    prcp, pet, flow = prcp[indices], pet[indices], flow[indices]
    def scale(unit, _):
        label = str(unit).lower().replace(' ', '')
        if source == '1M' and label in ('mm/month', 'mm/mon', 'mm/1m'):
            return 1.
        if source == '1Y' and label in ('mm/year', 'mm/yr', 'mm/1y'):
            return 1.
        return _depth_factor(unit, durations)
    prcp_scale = scale(prcp_attrs.get('units') or params.get('prcpUnit'), step_hours)
    pet_scale = scale(pet_attrs.get('units') or params.get('petUnit') or
                              prcp_attrs.get('units'), step_hours)
    flow_unit = str(flow_attrs.get('units') or params.get('flowUnit') or '').strip()
    warnings = []

    if prcp_scale is None:
        raise HydroError(
            'UNIT_MISMATCH',
            '降水的单位无法识别（%r）。' % (prcp_attrs.get('units'),),
            {'hint': '先在数据集里把 units 写成 mm/d、mm/h、mm/3h 这类「深度/时间步」形式。'},
        )
    if pet_scale is None:
        warnings.append('蒸散发的单位无法识别，按与降水同单位处理（毫米/步长）。')
        pet_scale = prcp_scale

    # 填充值必须按"原始单位"识别：同一个 -28.2885 m³/s 折算成径流深后是 -8.21，
    # 只看折算后量级的判据会漏掉它（真机踩过：02235200 的 809 个填充值）。
    # 缺测标记先按统一规则摘掉（-999 家族，含被单位换算成 -28.2885 的那种），
    # 再做"负值比例"这道兜底判断。否则 -999 cfs 会以 -28.2885 m³/s 的身份穿过所有检查。
    prcp, prcp_notes = _mask(params, 'precipitation', prcp)
    pet, pet_notes = _mask(params, 'potential_evapotranspiration', pet)
    flow, flow_notes = _mask(params, 'streamflow', flow)
    for note in prcp_notes + pet_notes + flow_notes:
        if note not in warnings:
            warnings.append(note)
    for values, label in ((prcp, '降水'), (pet, '潜在蒸散')):
        if not np.isfinite(values[[0, -1]]).all():
            raise HydroError('INVALID_INPUT', f'{label}缺少预热或计算时段的边界数据，不能以补值延长覆盖期。')
    prcp, prcp_fill = _fill_forcing(prcp, 'precipitation')
    pet, pet_fill = _fill_forcing(pet, 'potential_evapotranspiration')
    for note in prcp_fill + pet_fill:
        if note not in warnings:
            warnings.append(note)

    flow, flow_warnings = _prepare_observed_flow(flow, params)
    warnings.extend(flow_warnings)

    area = _basin_area(obj, params, basin)
    river_length = params.get('mainRiverLength')
    if params.get('model') == 'dhf' and params.get('externalModel') is None:
        if area is None:
            raise HydroError('INVALID_INPUT', '大伙房模型需要流域 %s 的面积（km²）。' % basin,
                             {'hint': '请在数据集属性中补充有效的流域面积。'})
        if river_length is None or not math.isfinite(float(river_length)) or float(river_length) <= 0:
            raise HydroError('INVALID_INPUT', '大伙房模型需要有效的主河道长度（km）。')
        river_length = float(river_length)
    if flow_unit.lower() in _VOLUME_UNITS or flow_unit == '' and float(np.nanmax(flow)) > 50.0:
        if not area:
            raise HydroError(
                'UNIT_MISMATCH',
                '流量单位是体积流量（%s），但我拿不到流域面积，无法折算成径流深。' % (flow_unit or 'm^3/s'),
                {'hint': '在登记表的 attributes.csv 里补 area 列，或用 basinArea 参数直接给 km²。'},
            )
        factor = _VOLUME_UNITS.get(flow_unit.lower(), 1.0) * durations * 3600.0 / (area * 1e6) * 1000.0
        flow = flow * factor
        warnings.append('观测流量按 %.4g km² 折算成径流深（逐步使用实际时长）。' % area)
    else:
        flow_scale = scale(flow_unit, step_hours)
        if flow_scale is None:
            raise HydroError(
                'UNIT_MISMATCH',
                '流量的单位无法识别（%r）。' % (flow_unit,),
                {'hint': '写成 mm/d、mm/h（径流深）或 m^3/s（体积流量）之一。'},
            )
        flow = flow * flow_scale

    prcp = prcp * prcp_scale
    pet = pet * pet_scale

    if source != target:
        warnings.append(f'按完整时间段将 {source} 径流深和驱动累加到 {target}。')
        prcp, pet, flow = (np.add.reduceat(x, starts) for x in (prcp, pet, flow))
    if np.isnan(prcp).all() or np.isnan(flow).all():
        raise HydroError(
            'DATA_PARSING_FAILED',
            '降水或流量全是缺测，无法率定。',
            {'hint': '先用 hydro_qc check 看这个时段的数据质量。'},
        )

    warnings.extend(_snow_warning(params))

    return {
        'basin': str(basin),
        'times': times,
        'prcp': prcp,
        'pet': pet,
        'flow': flow,
        'basinArea': area,
        'mainRiverLength': river_length,
        'timeUnit': target, 'durations': output_hours,
        'stepHours': {'1D': 24., '1H': 1.}.get(target),
        'warnings': warnings,
    }


# ----------------------------------------------------------------------
# 工具函数
# ----------------------------------------------------------------------


def _finite(values):
    import numpy as np

    array = np.asarray(values, dtype=float)
    return array[np.isfinite(array)]


def _metrics(observed, simulated, names):
    """用与 ``hydro_diagnose`` 相同的上游函数算指标（同一口径）。"""
    import numpy as np

    try:
        from hydroutils.hydro_stat import stat_error_i
    except Exception as error:  # pragma: no cover - 环境未就绪由 JS 先拦
        raise HydroError('ENV_NOT_READY', '导入 hydroutils 失败：%s' % error)

    obs = np.asarray(observed, dtype=float)
    sim = np.asarray(simulated, dtype=float)
    mask = np.isfinite(obs) & np.isfinite(sim)
    if int(mask.sum()) < 2:
        return {name: None for name in names}
    try:
        full = stat_error_i(obs[mask], sim[mask])
    except Exception as error:  # noqa: BLE001 - 数据条件导致的上游异常
        raise HydroError('DATA_PARSING_FAILED', '计算指标失败：%s' % error)
    out = {}
    for name in names:
        value = full.get(name) if isinstance(full, dict) else None
        try:
            number = float(value)
        except (TypeError, ValueError):
            number = None
        out[name] = number if number is not None and math.isfinite(number) else None
    return out


def _bounds_pair(value, name):
    """校验一组范围是「两个有限数、下限小于上限」。"""
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise HydroError(
            'INVALID_INPUT',
            'paramRanges.%s 必须是 [下限, 上限] 两个数。' % name,
            {'hint': '例如 {"x1": [100, 800]}；没列出的参数保持默认范围。'},
        )
    try:
        low = float(value[0])
        high = float(value[1])
    except (TypeError, ValueError):
        raise HydroError(
            'INVALID_INPUT',
            'paramRanges.%s 的下限和上限都必须是数字，收到 %r。' % (name, list(value)),
        )
    if not math.isfinite(low) or not math.isfinite(high):
        raise HydroError('INVALID_INPUT', 'paramRanges.%s 的下限和上限都必须是有限数字。' % name)
    if not low < high:
        raise HydroError(
            'INVALID_INPUT',
            'paramRanges.%s 的下限必须小于上限（收到 %s 与 %s）。' % (name, low, high),
            {'hint': '下限等于上限会让该参数被钉死，上游会直接拒绝这份范围。'},
        )
    return [low, high]


def _merge_param_range(model, param_range_file, overrides, workdir):
    """把「只改几个参数」的覆盖合并成上游要求的那份**完整**范围文件。

    上游 ``read_model_param_dict(file, strict=True)`` 要求文件里该模型的
    ``param_name`` 与 ``param_range`` 完全对齐（少一个就抛
    ``ParamRangeConfigError``），所以「只改 x1、x3」的片段不能直接丢给它：
    必须先与 ``MODEL_PARAM_DICT`` 的默认范围合并，写出一份完整文件再传。

    参数名写错时给出可用参数名——这是这里而不是 JS 侧做校验的原因：只有装了
    hydromodel 的一侧才有权威的 ``MODEL_PARAM_DICT``。
    """
    from hydromodel.models.model_config import MODEL_PARAM_DICT, read_model_param_dict

    try:
        base = read_model_param_dict(param_range_file) if param_range_file else MODEL_PARAM_DICT
    except Exception as error:  # noqa: BLE001 - 上游对坏文件抛多种异常
        raise HydroError(
            'INVALID_INPUT',
            '参数范围文件不可用：%s' % error,
            {'hint': 'paramRangeFile 要指向一份包含该模型全部参数上下限的 YAML/JSON；只想改几个参数请用 paramRanges。'},
        )

    entry = base.get(model) if isinstance(base, dict) else None
    if not isinstance(entry, dict):
        raise HydroError(
            'INVALID_INPUT',
            '参数范围里没有模型 %r 的定义。' % model,
            {'hint': 'paramRangeFile 是完整范围文件时，必须包含被率定的那个模型。'},
        )
    names = [str(item) for item in (entry.get('param_name') or [])]
    ranges = entry.get('param_range') or {}
    if not names or not isinstance(ranges, dict):
        raise HydroError('UPSTREAM_ERROR', '读不到模型 %s 的参数名与范围。' % model, {'retryable': False})

    if overrides:
        if not isinstance(overrides, dict):
            raise HydroError('INVALID_INPUT', 'paramRanges 必须是对象，形如 {"x1": [100, 800]}。')
        unknown = [str(key) for key in overrides if str(key) not in names]
        if unknown:
            raise HydroError(
                'INVALID_INPUT',
                '模型 %s 没有这些参数：%s（可用：%s）。' % (model, '、'.join(unknown), ' / '.join(names)),
                {'hint': '用 hydro_model {action:"describe", model:"%s"} 看参数名与默认范围。' % model},
            )

    merged_ranges = {}
    for name in names:
        if overrides and name in overrides:
            merged_ranges[name] = _bounds_pair(overrides[name], name)
        else:
            bounds = ranges.get(name)
            if not isinstance(bounds, (list, tuple)) or len(bounds) != 2:
                raise HydroError('UPSTREAM_ERROR', '模型 %s 的参数 %s 没有可用的默认范围。' % (model, name), {'retryable': False})
            merged_ranges[name] = [float(bounds[0]), float(bounds[1])]

    merged = {model: {'param_name': names, 'param_range': merged_ranges}}
    os.makedirs(workdir, exist_ok=True)
    path = os.path.join(workdir, 'param_range.yaml')
    try:
        import yaml

        with open(path, 'w', encoding='utf-8') as handle:
            yaml.safe_dump(merged, handle, allow_unicode=True, sort_keys=False)
    except Exception:  # noqa: BLE001 - 没有 pyyaml 时用 JSON（YAML 是 JSON 的超集）
        with open(path, 'w', encoding='utf-8') as handle:
            json.dump(merged, handle, ensure_ascii=False, indent=2)
    return path


def _model_param_config(model, param_range_file):
    from hydromodel.models.model_config import resolve_model_param_config

    try:
        resolved = resolve_model_param_config(
            model, param_range_file=param_range_file, strict=bool(param_range_file)
        )
    except Exception as error:  # noqa: BLE001 - 上游对坏文件抛多种异常
        raise HydroError(
            'INVALID_INPUT',
            '参数范围文件不可用：%s' % error,
            {'hint': 'paramRangeFile 要指向一份包含该模型全部参数上下限的 YAML/JSON。'},
        )
    # 上游 ``get_model_param_config(model, kwargs)`` 认的是 ``kwargs['param_config']``，
    # 且要求它按模型名分键（见 model_config.py 的实现），所以这里再包一层。
    inner = resolved.get('model_param_config') if isinstance(resolved, dict) else None
    if not isinstance(inner, dict):
        inner = resolved
    return {model: inner}


def _parameter_names(model, param_config):
    # 两种形状都接：``{model: {param_range}}``（本脚本 _model_param_config 的返回）
    # 与 ``{param_range}``（上游 get_model_param_config 的返回）。
    if isinstance(param_config, dict) and model in param_config:
        param_config = param_config[model]
    try:
        return list(param_config['param_range'].keys())
    except Exception:  # noqa: BLE001 - 上游结构变动
        raise HydroError('UPSTREAM_ERROR', '读不到模型 %s 的参数名列表。' % model, {'retryable': False})


def _denormalize(model, normalized, param_config):
    from hydromodel.models.model_config import denormalize_parameter_dict

    vector = [float(item) for item in normalized]
    names = _parameter_names(model, param_config)
    if len(vector) != len(names):
        raise HydroError(
            'UPSTREAM_ERROR',
            '参数向量长度 %d 与参数名个数 %d 不一致。' % (len(vector), len(names)),
            {'retryable': False},
        )
    mapping = dict(zip(names, vector))
    try:
        physical = denormalize_parameter_dict(mapping, param_config)
    except Exception as error:  # noqa: BLE001
        raise HydroError('UPSTREAM_ERROR', '参数反归一化失败：%s' % error, {'retryable': False})
    return {name: float(physical[name]) for name in names}


def _simulate_model(model, inputs, physical, warmup, time_step_hours):
    """调上游模型函数，返回与 ``inputs['flow']`` 等长的模拟序列。"""
    import numpy as np

    from hydromodel.models.model_dict import MODEL_DICT
    from hydromodel.models.model_config import inject_model_param_config

    function = MODEL_DICT.get(model)
    if function is None:
        raise HydroError('INVALID_INPUT', '模型 %s 不在上游注册表里。' % model)
    p_and_e = np.stack([inputs['prcp'], inputs['pet']], axis=1)[:, None, :]
    params_config = _model_param_config(model, None)
    ordered = _parameter_names(model, params_config[model])
    missing = [name for name in ordered if name not in physical]
    if missing:
        raise HydroError(
            'INVALID_INPUT',
            '缺少参数 %s。' % '、'.join(missing),
            {'expected': ordered,
             'hint': '用 hydro_model describe 看这个模型的参数清单。'},
        )
    vector = np.array([[float(physical[name]) for name in ordered]], dtype=float)
    kwargs = {
        'name': model,
        'param_config': params_config,
        'warmup_length': int(warmup),
        'normalized_params': False,
        **({'time_interval_hours': float(time_step_hours)} if time_step_hours else {}),
    }
    if model == 'dhf':
        kwargs.update(basin_area=inputs['basinArea'], main_river_length=inputs['mainRiverLength'])
    trace = inputs.get('_comparison')
    if trace is not None:
        kwargs['return_state'] = True
    keyword = _PARAMS_KEYWORD.get(model, 'parameters')
    try:
        result = function(p_and_e, **{keyword: vector}, **kwargs)
    except TypeError:
        # 少数模型不接受 param_config/time_interval_hours（签名更老）。
        for key in ('param_config', 'time_interval_hours'):
            kwargs.pop(key, None)
        result = function(p_and_e, **{keyword: vector}, **kwargs)
    except Exception as error:  # noqa: BLE001 - 上游模型内部异常
        raise HydroError(
            'UPSTREAM_ERROR',
            '模型 %s 运行失败：%s' % (model, error),
            {'retryable': False,
             'hint': '先用 hydro_model describe 核对参数范围；dhf 还需要 mainRiverLength。'},
        )
    if trace is not None:
        trace['ET'] = np.asarray(result[1], dtype=float).reshape(-1)
        trace['end'] = [float(np.asarray(v).reshape(-1)[0]) for v in result[2:]]
    simulated = result[0] if isinstance(result, tuple) else result
    simulated = np.asarray(simulated, dtype=float)
    if simulated.ndim > 1:
        simulated = simulated.reshape(-1)
    # 上游模型只返回"预热之后"的结果（``p_and_e.shape[0] - warmup_length``），
    # 前面补 NaN 让它与完整时间轴对齐——否则所有下标都会偏 warmup 天。
    if len(simulated) == len(inputs['flow']) - int(warmup):
        padding = np.full(int(warmup), np.nan, dtype=float)
        simulated = np.concatenate([padding, simulated])
    if len(simulated) != len(inputs['flow']):
        raise HydroError(
            'UPSTREAM_ERROR',
            '模型输出长度 %d 与输入 %d 不一致。' % (len(simulated), len(inputs['flow'])),
            {'retryable': False},
        )
    return simulated


def _parameter_order(model, name):
    from hydromodel.models.model_config import MODEL_PARAM_DICT

    names = list(MODEL_PARAM_DICT[model]['param_range'].keys())
    return names.index(name) if name in names else 0


def _inject_param_config():
    """让上游模型拿到参数元数据，避免每条 RuntimeWarning 回落默认值。"""
    try:
        import hydromodel.models as models_module

        return getattr(models_module, 'inject_model_param_config', None) is not None
    except Exception:  # pragma: no cover
        return False

def _date_offset(start_text, days):
    """把 ``YYYY-MM-DD`` 往前推 ``days`` 天（纯标准库，不依赖 numpy）。"""
    import datetime

    try:
        base = datetime.date.fromisoformat(str(start_text)[:10])
    except ValueError:
        raise HydroError('INVALID_INPUT', '日期格式应为 YYYY-MM-DD，收到 %r。' % (start_text,))
    try:
        return (base - datetime.timedelta(days=int(days))).isoformat()
    except OverflowError as error:
        raise HydroError('INVALID_INPUT', '预热天数超出这个时段可支持的日期范围。') from error


def _index_of(times, date_text):
    """第一条 >= ``date_text`` 的位置；找不到返回 ``len(times)``。"""
    prefix = str(date_text)[:10]
    for index, value in enumerate(times):
        if str(value)[:10] >= prefix:
            return index
    return len(times)


def _window(inputs, start, end):
    """按日期切片（含两端）。"""
    begin = _index_of(inputs['times'], start)
    finish = _index_of(inputs['times'], end)
    while finish < len(inputs['times']) and str(inputs['times'][finish])[:10] == str(end)[:10]:
        finish += 1
    return begin, max(begin, finish)


def _to_volume_rate(depth_mm, area_km2, step_hours):
    """mm/步长 → m³/s。"""
    if not area_km2:
        raise HydroError(
            'INVALID_INPUT',
            '要输出 m^3/s 需要流域面积（basinArea 参数或 attributes.csv 的 area 列）。',
        )
    seconds = float(step_hours) * 3600.0
    return [None if value is None else float(value) * area_km2 * 1e6 / 1000.0 / seconds
            for value in depth_mm]


def _staging_dir(params):
    directory = params.get('artifactDir')
    if not directory:
        raise HydroError('INTERNAL', '缺少 artifactDir。')
    os.makedirs(directory, exist_ok=True)
    return directory


def _write_series(path, times, observed, simulated, qsim_unit):
    """两列 CSV：``time,simulated``；同时把观测写成第二列（便于下游 diagnose）。"""
    lines = ['time,simulated,observed']
    for index, stamp in enumerate(times):
        sim = simulated[index] if index < len(simulated) else None
        obs = observed[index] if index < len(observed) else None
        lines.append('%s,%s,%s' % (
            str(stamp)[:19].replace('T', ' '),
            '' if sim is None else repr(float(sim)),
            '' if obs is None else repr(float(obs)),
        ))
    partial = path + '.partial'
    with open(partial, 'w', encoding='utf-8') as handle:
        handle.write('\n'.join(lines) + '\n')
    os.replace(partial, path)
    return {'path': path, 'rows': len(times), 'unit': qsim_unit}


# ----------------------------------------------------------------------
# calibrate
# ----------------------------------------------------------------------


class _StaticLoader(object):
    """替换上游 ``UnifiedDataLoader``：把插件读好的数组直接交出去。"""

    payload = None

    def __init__(self, data_config=None, *args, **kwargs):
        payload = type(self).payload or {}
        self.basin_ids = list(payload.get('basinIds') or [])
        self.basin_data_separate = None
        self._payload = payload
        self.data_config = data_config

    def load_data(self):
        return self._payload['pAndE'], self._payload['qobs']

    def get_basin_configs(self):
        config = {'basin_area': self._payload.get('basinArea')}
        length = self._payload.get('mainRiverLength')
        if length is not None:
            config['main_river_length'] = length
        return {basin: dict(config) for basin in self.basin_ids}


def _masked_loss(name, invalid_value=1e6, minimum=30):
    """包一层"忽略缺测"的目标函数。

    上游直接把观测数组喂给 spotpy 的目标函数；观测里有 NaN 时（缺测在真机数据里很常见，
    例如 02235200 有 26% 的 -999），NSE 这类统计量会被 NaN 污染或者被隐式当成 0，
    优化器就会去拟合"并不存在的枯水段"，最后 Bias 高达 +0.78、NSE 变成 -4.2。
    这里只保留两侧都有限的配对，样本不足时给一个大惩罚值把优化器推开。
    """
    import numpy as np

    from hydromodel.models.model_dict import LOSS_DICT, resolve_loss_config

    resolved = resolve_loss_config({'type': 'time_series', 'obj_func': name})['resolved_obj_func']
    func = LOSS_DICT[resolved]

    def objective(observation, simulation):
        obs = np.asarray(observation, dtype=float).ravel()
        sim = np.asarray(simulation, dtype=float).ravel()
        if obs.shape != sim.shape:
            return invalid_value
        valid = np.isfinite(obs) & np.isfinite(sim)
        if int(valid.sum()) < minimum:
            return invalid_value
        value = float(func(obs[valid], sim[valid]))
        return value if np.isfinite(value) else invalid_value

    objective.__name__ = 'masked_%s' % str(name)
    return objective


def _calibration_config(params, inputs, warmup_steps, output_dir, experiment, param_range_file=None):
    model = _require(params, 'model')
    algorithm = str(params.get('algorithm') or 'SCE_UA')
    algorithm_params = dict(params.get('algorithmParams') or {})
    if algorithm == 'SCE_UA':
        if 'percento' in algorithm_params:
            algorithm_params.setdefault('pcento', algorithm_params['percento'])
        if 'seed' in algorithm_params:
            algorithm_params.setdefault('random_seed', algorithm_params['seed'])
    config = {
        'data_cfgs': {
            'basin_ids': [inputs['basin']],
            'warmup_length': int(warmup_steps),
            'train_period': [str(params['trainPeriod'][0]), str(params['trainPeriod'][1])],
        },
        'model_cfgs': {'name': model},
        'training_cfgs': {
            'algorithm': algorithm,
            'loss': str(params.get('loss') or DEFAULT_LOSS),
            # 上游把 loss 字符串再包成 {'type':'time_series','obj_func': ...}；
            # 这里显式给一个 callable，让目标函数自己跳过缺测配对的步骤。
            'loss_config': {
                'type': 'time_series',
                'obj_func': _masked_loss(str(params.get('loss') or DEFAULT_LOSS)),
            },
            'output_dir': output_dir,
            'experiment_name': experiment,
            # 上游 UnifiedCalibrator.__init__ 用 training_cfgs['param_range_file'] 设置
            # 参数范围（`_setup_model_params(param_file)`），不给就用默认范围——
            # 这条路径不接上，用户自定义的范围就是一张废纸。
            'param_range_file': param_range_file,
            # callable 没法写进 YAML，关掉上游的配置文件写出，改由我们自己写
            'save_config': False,
        },
    }
    key = {'SCE_UA': 'SCE_UA', 'GA': 'GA', 'scipy': 'scipy'}.get(algorithm, algorithm)
    config['training_cfgs'][key] = algorithm_params
    return config


def _write_run_configs(run_dir, config, param_config):
    """把本次率定用到的配置与参数范围落成文件。

    上游在 `save_config=False` 时不写；它的 YAML 写出也无法序列化我们传进去的
    callable 目标函数。这里自己写：优先用 pyyaml，缺了就把 JSON 写进 .yaml
    （YAML 是 JSON 的超集，机器和人都能读）。
    """
    os.makedirs(run_dir, exist_ok=True)
    config_path = os.path.join(run_dir, 'calibration_config.yaml')
    range_path = os.path.join(run_dir, 'param_range.yaml')
    payload = {
        'data_cfgs': config['data_cfgs'],
        'model_cfgs': config['model_cfgs'],
        'training_cfgs': {
            key: value
            for key, value in config['training_cfgs'].items()
            if key != 'loss_config'
        },
    }
    # 落盘时把绝对路径换成同目录的相对名：staging 目录提交后会被移动，留一个
    # 指向 staging 的绝对路径，复现时必然 404。
    training = payload['training_cfgs']
    if training.get('param_range_file'):
        training['param_range_file'] = 'param_range.yaml'
    try:
        import yaml

        with open(config_path, 'w', encoding='utf-8') as handle:
            yaml.safe_dump(payload, handle, allow_unicode=True, sort_keys=False)
        with open(range_path, 'w', encoding='utf-8') as handle:
            yaml.safe_dump(param_config, handle, allow_unicode=True, sort_keys=False)
    except Exception:  # noqa: BLE001 - 没有 pyyaml 时退化成 JSON
        with open(config_path, 'w', encoding='utf-8') as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2, default=str)
        with open(range_path, 'w', encoding='utf-8') as handle:
            json.dump(param_config, handle, ensure_ascii=False, indent=2, default=str)


def _complex_count(n_params):
    """SCE-UA 的复合形个数 p。

    这里没有「对所有流域都最优」的标准值：p 属搜索设计，p 大则每轮评估多、
    洗牌次数少。SCE-UA 的原始建议是 p ∈ [2, n+1]（每个复合形 2n+1 个点）。
    我们取固定策略 ``max(2, min(n+1, 4))``：不随流域乱变（可复现、可解释），
    也避免 15 参数模型每轮 31×p 次评估把预算烧在一轮上。想改就显式给
    ``preset='custom'`` + ``algorithmParams.ngs``。
    """
    return max(2, min(int(n_params) + 1, 4))


def _midpoint_params(model, param_config):
    """参数范围的中间值，只用于测「单次模拟多贵」。"""
    ranges = param_config[model]['param_range']
    return {name: (float(bounds[0]) + float(bounds[1])) / 2.0 for name, bounds in ranges.items()}


def _measure_eval_seconds(model, inputs, warmup, hours):
    """进程内量一次模型模拟的耗时（JIT 预热一次，再跑 3 次取中位数）。

    为什么还要量：预算按「轮数」给（与机器无关），但用户需要事先知道要等多久。
    有了本机、本序列的单次成本，才能给出 ``predictedSeconds`` 这个预告，
    并给超时保护留出合理余量。快机器只是等得短，不会改算多少次。
    """
    try:
        param_config = _model_param_config(model, None)
        physical = _midpoint_params(model, param_config)
        _simulate_model(model, inputs, physical, warmup, hours)  # 预热（含 numba 编译）
        samples = []
        for _ in range(3):
            started = time.perf_counter()
            _simulate_model(model, inputs, physical, warmup, hours)
            samples.append(time.perf_counter() - started)
        return max(min(samples), 1e-6)
    except HydroError:
        raise
    except Exception:  # noqa: BLE001 - 量不出来就退回 0，由评估次数上限兜底
        return 0.0


def _plan_algorithm(preset, algorithm, n_params, eval_seconds, override=None):
    """把档位翻译成本算法的参数，并把换算过程如实交回给用户。

    ``eval_seconds`` 只用于**预告墙钟**（``predictedSeconds``），不参与决定预算：
    预算由「轮数 × 每轮次数」决定，与机器无关。
    """
    ngs = _complex_count(n_params)
    per_loop = (2 * int(n_params) + 1) * ngs
    if preset == 'custom':
        params = dict(override or {})
        return params, {
            'preset': 'custom',
            'evalSeconds': round(float(eval_seconds), 9),
            'loops': None,
            'perLoop': int(per_loop),
            'plannedEvaluations': None,
            'predictedSeconds': None,
            'complexes': int(params.get('ngs') or ngs),
        }
    spec = PRESETS[preset]
    loops = int(spec['loops'])
    budget = loops * int(per_loop)
    budget = max(int(spec['min_evals']), min(int(spec['max_evals']), budget))
    if algorithm == 'GA':
        pop_size = max(40, min(10 * int(n_params), 200))
        generations = int(round(budget / float(pop_size)))
        generations = max(5, min(int(spec['ga_max_generations']), generations))
        params = {
            'pop_size': int(pop_size),
            'n_generations': int(generations),
            'cx_prob': 0.7,
            'mut_prob': 0.2,
            'seed': DEFAULT_SEED,
        }
        planned = int(pop_size) * (int(generations) + 1)
    elif algorithm == 'scipy':
        per_iteration = int(n_params) + 1
        iterations = int(round(budget / float(per_iteration)))
        iterations = max(20, min(int(spec['scipy_max_iterations']), iterations))
        params = {
            'method': 'SLSQP',
            'max_iterations': int(iterations),
            'ftol': float(spec['ftol']),
            'gtol': float(spec['gtol']),
        }
        planned = int(iterations) * per_iteration
    else:  # SCE_UA
        params = {
            'rep': int(budget),
            'ngs': int(ngs),
            'kstop': int(spec['kstop']),
            'peps': float(spec['peps']),
            'seed': DEFAULT_SEED,
        }
        planned = int(budget)
    predicted = round(planned * float(eval_seconds), 3) if eval_seconds > 0 else None
    return params, {
        'preset': preset,
        'evalSeconds': round(float(eval_seconds), 9),
        'loops': int(loops),
        'perLoop': int(per_loop),
        'plannedEvaluations': int(planned),
        # 预告墙钟：只让用户事先知道要等多久，不参与任何判决。
        'predictedSeconds': predicted,
        'complexes': int(ngs),
    }


@contextlib.contextmanager
def _count_model_calls(calibrate_module, on_evaluation=None):
    """数「模型被真正算了多少次」。

    三条算法路径（SCE-UA 经 ``UnifiedSpotSetup.simulation``、GA 与 scipy 直接调）
    最终都落在 ``UnifiedCalibrator.simulate`` 上，所以给这个方法套一层即可：
    准确、且不依赖 spotpy 的中间 CSV（GA/scipy 跑完才收集，中间没有文件）。
    评估次数是**与机器无关**的度量——它说明「这个流域+模型有多难」，
    乘上单次耗时才是「这台机器要等多久」。
    """
    original = calibrate_module.UnifiedCalibrator.simulate
    counter = {'n': 0}

    def counted(self, params):
        counter['n'] = counter['n'] + 1
        simulated = original(self, params)
        if on_evaluation is not None:
            on_evaluation(counter['n'])
        return simulated

    calibrate_module.UnifiedCalibrator.simulate = counted
    try:
        yield counter
    finally:
        calibrate_module.UnifiedCalibrator.simulate = original


def _unwrap_model(value):
    """上游把参数包成 ``{model: {...}}``；这里剥掉那层，只留参数字典。"""
    if isinstance(value, dict) and len(value) == 1:
        inner = list(value.values())[0]
        if isinstance(inner, dict) and not any(
            key in inner for key in ('best_params', 'objective_value')
        ):
            return {str(key): inner[key] for key in inner}
    return value or {}


def _drop_sampler_databases(directory):
    """删掉 spotpy 的采样数据库（xaj 一次率定能到几十 MB，属中间品）。"""
    removed = []
    for name in os.listdir(directory):
        lowered = name.lower()
        if lowered.endswith('.csv') and any(
            marker in lowered for marker in ('_sceua', '_ga', '_scipy', '_sceua_')
        ):
            try:
                os.remove(os.path.join(directory, name))
                removed.append(name)
            except OSError:
                pass
    return removed


def _read_calibration_results(output_dir, experiment):
    path = os.path.join(output_dir, experiment, 'calibration_results.json')
    if not os.path.exists(path):
        candidates = []
        for root, _dirs, files in os.walk(output_dir):
            if 'calibration_results.json' in files:
                candidates.append(os.path.join(root, 'calibration_results.json'))
        if not candidates:
            raise HydroError(
                'UPSTREAM_ERROR',
                '率定结束但没有找到 calibration_results.json。',
                {'outputDir': output_dir, 'retryable': False},
            )
        path = candidates[0]
    with open(path, 'r', encoding='utf-8') as handle:
        payload = json.load(handle)
    return path, payload


def _assert_model(model):
    if model not in CALIBRATABLE_MODELS:
        raise HydroError(
            'INVALID_INPUT',
            '不能率定模型 %r（可选：%s）。' % (model, ' / '.join(CALIBRATABLE_MODELS)),
            {'hint': '用 hydro_model {action:"list"} 看全部模型与它们不可率定的原因。'},
        )
    return model


OPTIONAL_ALGORITHM_PACKAGES = {'deap': 'GA 算法'}


def _upstream_error(error):
    """把上游异常翻译成带**可执行动作**的错误。

    实测：选 GA 但环境没装 deap 时，上游只抛
    ``DEAP is required for genetic algorithm. Install with: pip install deap``。
    这句话在这里是有害的——插件的 venv 里没有 pip（瘦身时删掉了），照抄必然失败。
    所以缺可选依赖要报成 ENV_NOT_READY 并给出 uv 命令。
    """
    text = str(error).lower()
    for package, label in OPTIONAL_ALGORITHM_PACKAGES.items():
        if package in text:
            return HydroError(
                'ENV_NOT_READY',
                '%s需要 %s，当前环境没装（可选依赖：不装也能用 SCE_UA / scipy）。'
                '安装命令：%s' % (label, package, _install_command(package)),
                {'package': package,
                 'optional': True,
                 'installCommand': _install_command(package),
                 'hint': '装上之后重新调用即可；或者换 algorithm 为 SCE_UA / scipy。'},
            )
    return HydroError(
        'UPSTREAM_ERROR',
        '率定失败：%s' % text,
        {'retryable': False,
         'hint': '先跑 hydro_model check 确认依赖齐全；SCE-UA 需要 (2×参数数+1)×ngs ≤ rep。'},
    )


def _install_command(package):
    return 'uv pip install --python %s %s' % (sys.executable, package)


def _external_adapter():
    """Resolve only the packaged siblings even with PYTHONSAFEPATH."""
    from pathlib import Path
    script = Path(__file__).resolve()
    sys.path[:0] = [str(script.parent), str(script.parents[4] / 'vendor')]
    import external_model
    return external_model


def _external_call(adapter, operation, *args):
    try:
        return operation(*args)
    except adapter.ContractError as error:
        raise HydroError(error.code, str(error)) from error


def _external_runner(params, inputs, period):
    import numpy as np

    for key, name in [('prcp', '降水'), ('pet', '潜在蒸散')]:
        values = inputs[key]
        if not np.isfinite(values).all() or (values < 0).any():
            raise HydroError('INVALID_INPUT', '%s必须是有限、非负的序列。' % name)

    adapter = _external_adapter()
    model = _external_call(adapter, adapter.ExternalModel, params['externalModel'])
    if model.details['id'] != params['model']:
        raise HydroError('INVALID_INPUT', '执行模型和快照的标识不一致。')
    area = _basin_area_from(params, inputs)

    def simulate(physical, warmup):
        return _external_call(adapter, model.run, inputs['prcp'], inputs['pet'], area, physical, warmup)

    return adapter, model.details, simulate


def _external_bounds(details, overrides):
    bounds = {item['name']: [item['min'], item['max']] for item in details['parameters']}
    for name, value in (overrides or {}).items():
        if name not in bounds:
            raise HydroError('INVALID_INPUT', '模型清单没有参数 %s。' % name)
        low, high = _bounds_pair(value, name)
        minimum, maximum = bounds[name]
        if low < minimum or high > maximum:
            raise HydroError('INVALID_INPUT', '参数 %s 的率定范围必须位于模型清单范围内。' % name)
        bounds[name] = [low, high]
    return bounds


def _fit_external(params, runner, bounds, observed, warmup, output_dir, experiment, config):
    adapter, details, simulate = runner
    objective = _masked_loss(str(params.get('loss') or DEFAULT_LOSS), math.inf, params.get('_minimum', 30))

    def scored_simulation(physical):
        return simulate(physical, warmup)[warmup:warmup + len(observed)]

    planned_params = params['algorithmParams']
    physical, score, evaluations = _external_call(
        adapter, adapter.calibrate_sceua, scored_simulation, bounds, observed, objective, planned_params,
        _evaluation_reporter(params),
    )
    model = details['id']
    normalized = {name: (physical[name] - low) / (high - low) for name, (low, high) in bounds.items()}
    entry = {'best_params': physical, 'best_params_normalized': normalized,
             'best_params_denormalized': physical, 'objective_value': score}
    param_config = {model: {'param_name': list(bounds), 'param_range': bounds}}
    if params.get('modelRef'):
        config['model_cfgs']['modelRef'] = params['modelRef']
    config['training_cfgs']['backend'] = 'spotpy'
    run_dir = os.path.join(output_dir, experiment)
    _write_run_configs(run_dir, config, param_config)
    results_path = os.path.join(run_dir, 'calibration_results.json')
    with open(results_path, 'w', encoding='utf-8') as handle:
        json.dump({str(params['basinId']): entry}, handle, ensure_ascii=False, allow_nan=False)
    return entry, param_config, results_path, evaluations


def _fit_native(params, model, inputs, effective_warmup, output_dir, experiment, plan):
    import numpy as np

    algorithm_name = str(params.get('algorithm') or 'SCE_UA')
    # 参数范围必须在**调上游之前**就绪：上游的 UnifiedCalibrator 从
    # training_cfgs['param_range_file'] 取它，取不到就用 MODEL_PARAM_DICT 默认值
    # （我们曾经传了 paramRangeFile 却没进 config，等于用户改的范围被静默忽略）。
    run_dir = os.path.join(output_dir, experiment)
    param_range_path = _merge_param_range(
        model,
        params.get('paramRangeFile'),
        params.get('paramRanges'),
        run_dir,
    )
    param_config = _model_param_config(model, param_range_path)
    _report_progress(params, 'optimizing', evaluations=0, plannedEvaluations=plan.get('plannedEvaluations'),
                     warmupSteps=effective_warmup, parameterRanges=param_config[model]['param_range'])
    _StaticLoader.payload = {
        'basinIds': [inputs['basin']],
        'basinArea': _basin_area_from(params, inputs),
        'mainRiverLength': inputs.get('mainRiverLength'),
        'pAndE': np.stack([inputs['prcp'], inputs['pet']], axis=1)[:, None, :],
        'qobs': inputs['flow'][:, None, None],
    }
    import hydromodel.trainers.unified_calibrate as calibrate_module

    config = _calibration_config(params, inputs, effective_warmup, output_dir, experiment, param_range_path)
    original_loader = calibrate_module.UnifiedDataLoader
    calibrate_module.UnifiedDataLoader = _StaticLoader
    counter = {'n': 0}
    try:
        from hydromodel import calibrate as upstream_calibrate

        with _count_model_calls(calibrate_module, _evaluation_reporter(params)) as calls:
            upstream_calibrate(config)
        counter = calls
    except HydroError:
        raise
    except Exception as error:  # noqa: BLE001 - 上游率定异常类型不可控
        raise _upstream_error(error)
    finally:
        calibrate_module.UnifiedDataLoader = original_loader
        _StaticLoader.payload = None

    evaluations = int(counter.get('n') or 0)
    planned = plan.get('plannedEvaluations')
    if planned in (None, 0):
        converged = None
    elif algorithm_name == 'SCE_UA':
        # 评估次数明显少于预算 → 是 kstop/peps 判据把它停住的（算法精度到了），
        # 而不是预算用光。实测 rep 4800→9600 墙钟不变就是这种情况。
        converged = evaluations < planned * 0.98
    elif algorithm_name == 'scipy':
        converged = None  # 由返回体的 convergence 字段决定，下面补
    else:
        converged = None  # GA 是固定代数，没有收敛判据

    results_path, payload = _read_calibration_results(output_dir, experiment)
    # 上游把结果**直接按流域名平铺**在顶层（实测 0.4.0：{"01052500": {...}}），
    # 不套 "results" 键；两种形状都接住。
    results = payload.get('results') if isinstance(payload, dict) else None
    if not isinstance(results, dict):
        results = {key: value for key, value in payload.items()
                   if isinstance(value, dict) and 'best_params' in value}
    if not results:
        raise HydroError(
            'UPSTREAM_ERROR',
            '率定结果文件里没有 results。',
            {'retryable': False, 'file': results_path},
        )
    entry = results.get(inputs['basin']) or list(results.values())[0]
    if algorithm_name == 'scipy':
        # scipy 的收敛由容差决定，返回体里如实写着；SCE-UA/GA 没有这个字段。
        converged = bool(str(entry.get('convergence') or '') == 'success')
    # 配置文件放在参数范围就绪之后写（上游 save_config 关掉了：我们的目标函数是 callable，
    # YAML 序列化不了）。产物里仍然要有 calibration_config.yaml / param_range.yaml，
    # 用户复现时靠它们。
    _write_run_configs(os.path.join(output_dir, experiment), config, param_config)
    return entry, param_config, results_path, evaluations, converged


def _model_window(params, period):
    adapter = _external_adapter()
    import model_clock as clock
    try:
        target = clock.frequency(params, adapter)
        default = (adapter.describe(params['externalModel']['manifest'])['warmupSteps']
                   if params.get('externalModel') is not None else
                   {'1H': 24 * 365, '1D': DEFAULT_WARMUP, '1M': 12, '1Y': 1}[target])
        warm = params.get('warmupLength', default)
        dates = clock.window(period, target, warm)
        if 'trainPeriod' in params:
            clock.window(_period(params, 'testPeriod'), target, 0)
        return dict(params, _target=target, period=dates, _warm=warm), clock
    except (ValueError, OverflowError, adapter.ContractError) as error:
        raise HydroError('INVALID_INPUT', str(error)) from error


def op_calibrate(params):
    external = params.get('externalModel') is not None
    model = _require(params, 'model')
    if not external:
        _assert_model(model)
    train_period = _period(params, 'trainPeriod')
    test_period = _period(params, 'testPeriod')
    import numpy as np
    params, clock = _model_window(params, train_period)
    warmup_requested = params['_warm']
    target = params['_target']
    local_fit = external or target != '1D'
    inputs = load_inputs(params)
    warnings = list(inputs['warnings'])

    warmup_steps = _index_of(inputs['times'], train_period[0])
    train_begin, train_end = _window(inputs, train_period[0], train_period[1])
    minimum = clock.MINIMUM[target]
    if train_end - train_begin < minimum:
        raise HydroError('INVALID_INPUT', f'训练期需要至少 {minimum} 个 {target} 时间步。')
    if warmup_steps != warmup_requested:
        raise HydroError('INVALID_INPUT', '训练前缺少完整的预热数据。')
    effective_warmup, shortened = warmup_steps, False

    # 档位 → 本算法的具体参数。预算按秒换算成评估次数，所以要先用这套数据量一次
    # 单次模拟的耗时；这一步同时把"机器快慢"和"序列长短"都吸收进公式。
    preset = str(params.get('preset') or DEFAULT_PRESET)
    algorithm_name = str(params.get('algorithm') or 'SCE_UA')
    if preset != 'custom' and preset not in PRESETS:
        raise HydroError(
            'INVALID_INPUT',
            'preset 只能是 %s 或 custom，收到 %r。' % ('/'.join(sorted(PRESETS)), preset),
        )
    if preset == 'custom' and not params.get('algorithmParams'):
        raise HydroError(
            'INVALID_INPUT',
            'preset=custom 需要同时给 algorithmParams（否则没有可用的算法设置）。',
            {'hint': '要么去掉 preset（默认走 fast），要么把 rep/ngs 等参数显式写进 algorithmParams。'},
        )
    if local_fit:
        if algorithm_name != 'SCE_UA' or params.get('paramRangeFile') is not None:
            raise HydroError('INVALID_INPUT', '接入模型和非日步长率定使用 SCE-UA，参数范围请通过 paramRanges 调整。')
        if external:
            runner = _external_runner(params, inputs, train_period)
        else:
            spec = _model_param_config(model, None)[model]
            details = dict(id=model, parameters=[dict(name=k, min=v[0], max=v[1])
                                                 for k,v in spec['param_range'].items()])
            def run_native(physical, warm):
                return _simulate_model(model, inputs, physical, warm, inputs['stepHours'])
            runner = _external_adapter(), details, run_native
        bounds = _external_bounds(runner[1], params.get('paramRanges'))
        n_params = len(bounds)
        started = time.perf_counter()
        runner[2]({key: low + (high - low) / 2 for key, (low, high) in bounds.items()}, effective_warmup)
        eval_seconds = time.perf_counter() - started
    else:
        default_config = _model_param_config(model, None)
        n_params = len(_parameter_names(model, default_config[model]))
        eval_seconds = _measure_eval_seconds(model, inputs, effective_warmup, inputs['stepHours'])
    planned_params, plan = _plan_algorithm(
        preset, algorithm_name, n_params, eval_seconds, params.get('algorithmParams')
    )
    params['algorithmParams'] = planned_params
    if preset == 'custom' and algorithm_name == 'SCE_UA' and 'rep' in planned_params:
        plan['plannedEvaluations'] = int(planned_params['rep'])

    flow = inputs['flow'][warmup_steps:train_end]
    finite = _finite(flow)
    params['_minimum'] = min(30, minimum)
    if finite.size < params['_minimum']:
        raise HydroError('INVALID_INPUT', '训练期有效观测不足 %d 步。' % params['_minimum'])
    if finite.size and float(np.nanstd(finite)) == 0.0:
        raise HydroError(
            'INVALID_INPUT',
            '训练期观测流量是常数，率定无意义。',
            {'hint': '换一个时段或流域；也可以先用 hydro_qc check 看数据。'},
        )

    output_dir = _staging_dir(params)
    experiment = 'run'
    if local_fit:
        _report_progress(params, 'optimizing', evaluations=0, plannedEvaluations=plan.get('plannedEvaluations'),
                         warmupSteps=effective_warmup, parameterRanges=bounds)
        config = _calibration_config(params, inputs, effective_warmup, output_dir, experiment)
        entry, param_config, results_path, evaluations = _fit_external(
            params, runner, bounds, flow, effective_warmup, output_dir, experiment, config,
        )
        converged = None
    else:
        entry, param_config, results_path, evaluations, converged = _fit_native(
            params, model, inputs, effective_warmup, output_dir, experiment, plan,
        )
    _report_progress(params, 'writing', evaluations=evaluations)
    normalized = _unwrap_model(entry.get('best_params_normalized') or entry.get('best_params'))
    physical = _unwrap_model(entry.get('best_params_denormalized') or normalized)
    raw_params = _unwrap_model(entry.get('best_params'))
    objective = entry.get('objective_value')
    physical = {str(key): float(value) for key, value in physical.items()}
    simulated = (runner[2](physical, effective_warmup) if local_fit else
                 _simulate_model(model, inputs, physical, effective_warmup, inputs['stepHours']))
    observed_train = inputs['flow'][warmup_steps:train_end]
    simulated_train = simulated[warmup_steps:train_end]
    metric_names = ['NSE', 'KGE', 'RMSE', 'Bias', 'ubRMSE', 'Corr', 'R2', 'FHV', 'FLV']
    metrics = _metrics(observed_train, simulated_train, metric_names)
    warnings.extend(_low_score_hint(metrics))
    warnings.extend(_bound_hint(model, physical, param_config))

    series = _write_series(
        os.path.join(output_dir, 'simulated_series.csv'),
        inputs['times'][warmup_steps:train_end],
        observed_train,
        simulated_train,
        clock.RATES[target],
    )

    run_dir = os.path.join(output_dir, experiment)
    sampler_removed = _drop_sampler_databases(run_dir)
    if sampler_removed:
        warnings.append('已删除 %d 个采样中间库（%s）。' % (len(sampler_removed), '、'.join(sampler_removed[:3])))

    try:
        objective_value = float(objective) if objective is not None else None
    except (TypeError, ValueError):
        objective_value = None
    diverged = objective_value is None or not math.isfinite(objective_value)

    contract = {
        'schemaVersion': 1,
        'model': model,
        **({'modelRef': params['modelRef']} if external else {}),
        'algorithm': algorithm_name,
        'preset': preset,
        'basinId': inputs['basin'],
        'dataset': params.get('dataset'),
        'trainPeriod': [train_period[0], train_period[1]],
        'testPeriod': [test_period[0], test_period[1]],
        'warmupWindow': {
            'requested': warmup_requested,
            'effective': effective_warmup,
            'shortened': bool(shortened),
        },
        'bestParams': physical,
        'bestParamsNormalized': normalized,
        'objectiveValue': objective_value,
        'metrics': metrics,
        'nValid': int(np.isfinite(observed_train).sum()),
        # 训练期观测均值：evaluate 时用它判断"验证期是不是另一个气候态"。
        # 02202600 实测训练期均值 5.02 m³/s、验证期 2.46 m³/s，模型按训练期
        # 标定后系统性高估，NSE 从 0.539 掉到 0.115 —— 不记这个数就无法解释。
        'trainObsMean': float(np.nanmean(observed_train)),
        'timeUnit': inputs['timeUnit'],
        **({'requestedTimeUnit': params['timeUnit']} if params.get('timeUnit') else {}),
        'stepHours': inputs['stepHours'],
        'parameterNames': _parameter_names(model, param_config),
        # 档位、单次耗时、真实评估次数：评估次数与机器无关，说明"这个流域有多难"；
        # 乘上 evalSeconds 才是"这台机器要等多久"。下次同一个流域可以直接据此预估。
        'evaluationBudget': dict(plan, evaluations=evaluations, converged=converged,
                                 algorithmParams=dict(planned_params)),
    }
    if params.get('basinArea') is not None:
        contract['basinArea'] = params['basinArea']
    if not external and model == 'dhf':
        contract['mainRiverLength'] = inputs['mainRiverLength']
    contract_path = os.path.join(output_dir, 'calibration.json')
    with open(contract_path + '.partial', 'w', encoding='utf-8') as handle:
        json.dump(contract, handle, ensure_ascii=False, indent=2, default=str)
    os.replace(contract_path + '.partial', contract_path)

    payload_files = _flatten_artifacts(params, [
        contract_path,
        series,
        results_path,
        os.path.join(output_dir, experiment, 'calibration_config.yaml'),
        os.path.join(output_dir, experiment, 'param_range.yaml'),
    ])
    # 上游把中间结果写进 <artifactDir>/run/；副本已经搬到根目录，删掉子目录让产物扁平。
    shutil.rmtree(run_dir, ignore_errors=True)

    return {
        'data': {
            'op': 'calibrate',
            'model': model,
            'algorithm': algorithm_name,
            'preset': preset,
            'basinId': inputs['basin'],
            'bestParams': physical,
            'bestParamsNormalized': normalized,
            'bestParamsRaw': raw_params,
            'objectiveValue': objective_value,
            'diverged': bool(diverged),
            'metrics': metrics,
            'warmupWindow': {
                'requested': warmup_requested,
                'effective': effective_warmup,
                'shortened': bool(shortened),
            },
            'evalWindow': {'start': train_period[0], 'end': train_period[1]},
            'testPeriod': test_period,
            'nValid': int(np.isfinite(observed_train).sum()),
        # 训练期观测均值：evaluate 时用它判断"验证期是不是另一个气候态"。
        # 02202600 实测训练期均值 5.02 m³/s、验证期 2.46 m³/s，模型按训练期
        # 标定后系统性高估，NSE 从 0.539 掉到 0.115 —— 不记这个数就无法解释。
        'trainObsMean': float(np.nanmean(observed_train)),
            'timeUnit': inputs['timeUnit'],
            'stepHours': inputs['stepHours'],
            'parameterNames': _parameter_names(model, param_config),
            'evaluationBudget': dict(plan, evaluations=evaluations, converged=converged,
                                     algorithmParams=dict(planned_params)),
            'files': payload_files,
        },
        'warnings': warnings,
    }


def _basin_attribute(params, name):
    """读一个流域属性（如 frac_snow）。只用于提示，任何失败都返回 None。"""
    try:
        ops = _dataset_ops()
        result = ops.catalog_attributes({
            'reader': params.get('reader'),
            'uri': params.get('uri'),
            'variables': [name],
            'gageIds': [params.get('basinId')],
        })
        rows = (result.get('data') or {}).get('rows') or []
        if not rows:
            return None
        value = (rows[0].get('attrs') or {}).get(name)
        return None if value is None else float(value)
    except Exception:  # noqa: BLE001 - 提示信息，绝不因为读不到属性就失败
        return None


def _flatten_artifacts(params, entries):
    """把产物文件复制到 artifactDir 根目录，返回 `[{'path': ..., ...}]`。

    为什么必须搬：产物库按**根目录下的文件名**声明载荷（顶层 readdir + 名字核对），
    而上游 `calibrate()` 会把结果写进 `<artifactDir>/run/` 子目录，直接报原路径会让
    提交阶段报"声明的载荷不在 staging 目录"。

    入参既接受路径字符串，也接受 `_write_series()` 那种带元数据的字典（要保留
    `rows` / `unit` / `kind`，否则前端拿不到行数）。返回一律是字典——JS 侧按
    `file.path` 取名，纯字符串会被过滤掉（真机踩过：报"率定没有产出任何文件"）。
    """
    staging = _staging_dir(params)
    flattened = []
    seen = set()
    for entry in entries:
        if isinstance(entry, dict):
            meta = dict(entry)
            candidate = meta.get('path')
        else:
            meta = {}
            candidate = entry
        if not candidate or not os.path.exists(str(candidate)):
            continue
        target = os.path.join(staging, os.path.basename(str(candidate)))
        if os.path.abspath(str(candidate)) != os.path.abspath(target):
            shutil.copyfile(str(candidate), target)
        if target in seen:
            continue
        seen.add(target)
        meta['path'] = target
        flattened.append(meta)
    return flattened


def _basin_area_from(params, inputs):
    """流域面积：显式参数优先，其次用 load_inputs 已经从数据集读到的那个。

    实测事故：simulate 传 unit='m^3/s' 但没给 basinArea 时直接报「需要流域面积」，
    而同一份数据率定时明明已经读到了 1294 km²——面积在 load_inputs 里就算过，
    只是没有传下来。
    """
    area = params.get('basinArea')
    if area is None:
        area = (inputs or {}).get('basinArea')
    if area is None:
        return None
    return float(area)


# ----------------------------------------------------------------------
# simulate / evaluate
# ----------------------------------------------------------------------


def _load_for_period(params, period):
    scoped = dict(params)
    scoped['period'] = period
    return load_inputs(scoped)


def _physical_params(params, inputs):
    explicit = params.get('parameters')
    if isinstance(explicit, dict) and explicit:
        if params.get('externalModel') is not None:
            return explicit
        return {str(key): float(value) for key, value in explicit.items()}
    calibration = params.get('fromCalibration')
    if not calibration or not os.path.exists(str(calibration)):
        raise HydroError(
            'INVALID_INPUT',
            'parameters 与 fromCalibration 必须给一个。',
            {'hint': 'fromCalibration 要指向 hydro_calibrate 产出的 calibration.json。'},
        )
    with open(str(calibration), 'r', encoding='utf-8') as handle:
        payload = json.load(handle)
    if payload.get('modelRef') != params.get('modelRef'):
        raise HydroError('INVALID_INPUT', '率定产物中的模型版本与当前快照不一致。')
    best = payload.get('bestParams') or payload.get('best_params_denormalized') or {}
    if not best and isinstance(payload, dict):
        # 上游 calibration_results.json 按流域平铺：{"01052500": {best_params_denormalized: {model: {...}}}}
        for value in payload.values():
            if isinstance(value, dict) and ('best_params_denormalized' in value or 'best_params' in value):
                best = _unwrap_model(value.get('best_params_denormalized') or value.get('best_params'))
                break
    best = _unwrap_model(best)
    if not best:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '率定结果里没有物理参数（bestParams）。',
            {'file': str(calibration)},
        )
    return {str(key): float(value) for key, value in best.items()}


def op_simulate(params):
    external = params.get('externalModel') is not None
    model = _require(params, 'model')
    if not external:
        _assert_model(model)
    # period 可省略：用率定结果的测试期兜底（evaluate 的默认行为）。
    if params.get('period'):
        period = _period(params, 'period')
    else:
        period = _period_from_calibration(params, 'period')
    import numpy as np
    scoped, clock = _model_window(params, period)
    warmup_requested = scoped['_warm']
    inputs = load_inputs(scoped)
    warnings = list(inputs['warnings'])
    warmup_steps = _index_of(inputs['times'], period[0])
    if warmup_steps != warmup_requested:
        raise HydroError('INVALID_INPUT', '模拟开始日前缺少所请求的预热数据。')
    physical = _physical_params(params, inputs)
    if external:
        simulated = _external_runner(params, inputs, period)[2](physical, warmup_steps)
    else:
        simulated = _simulate_model(model, inputs, physical, warmup_steps, inputs['stepHours'])
    begin, end = _window(inputs, period[0], period[1])
    times = inputs['times'][begin:end]
    simulated_window = simulated[begin:end]
    observed_window = inputs['flow'][begin:end]
    unit = str(params.get('unit') or 'mm/d')
    if unit not in ('m^3/s', 'm3/s'):
        unit = clock.RATES[inputs['timeUnit']]
    area = _basin_area_from(params, inputs)
    if unit in ('m^3/s', 'm3/s'):
        if not area:
            raise HydroError(
                'INVALID_INPUT',
                '要输出 m^3/s 需要流域面积：数据集属性里读不到，也没有给 basinArea。',
                {'hint': '传 basinArea（km²）；自制数据集请确认 attributes.csv 有 area 列。'},
            )
        hours = inputs['durations'][begin:end]
        def as_rate(series):
            return [None if not math.isfinite(float(item)) else float(item * area / (3.6 * duration))
                    for item, duration in zip(series, hours)]
        values, observed_values = as_rate(simulated_window), as_rate(observed_window)
    else:
        values = [None if not math.isfinite(float(item)) else float(item) for item in simulated_window]
        observed_values = [None if not math.isfinite(float(item)) else float(item) for item in observed_window]

    staging = _staging_dir(params)
    series = _write_series(os.path.join(staging, 'simulated_series.csv'), times,
                           observed_values, values, unit)
    metric_names = params.get('metrics') or ['NSE', 'KGE', 'RMSE']
    metrics = _metrics(observed_values, values, [str(item) for item in metric_names])
    warnings.extend(_low_score_hint(metrics))
    echo = None
    if len(values) <= 200:
        echo = [{'time': str(times[index])[:19 if inputs['timeUnit'] == '1H' else 10], 'simulated': values[index]}
                for index in range(len(values))]
    elif len(values) > 200:
        warnings.append('序列 %d 点超过 200 的内联回显上限，逐点值请读产物 CSV。' % len(values))

    return {
        'data': {
            'op': 'simulate',
            'model': model,
            'basinId': inputs['basin'],
            'period': {'start': period[0], 'end': period[1]},
            'unit': unit,
            'rows': len(values),
            'warmupSteps': warmup_steps,
            'parameters': physical,
            'metrics': metrics,
            'qsim': echo,
            # 只给 evaluate 用（JS 不读、也不在输出 schema 里）：判断验证期是否换了气候态。
            'obsMean': _mean_of(observed_values),
            'files': [series],
        },
        'warnings': warnings,
    }


def _period_from_calibration(params, key):
    """从率定产物里恢复时段——省得用户为了评估再去查一遍测试期。"""
    calibration = params.get('fromCalibration')
    if not calibration or not os.path.exists(str(calibration)):
        raise HydroError(
            'INVALID_INPUT',
            '缺少参数 %s，且没有可用的率定结果可恢复（fromCalibration 不存在）。' % key,
            {'hint': '给出 period（["起","止"]），或把 fromCalibration 指向 hydro_calibrate 的 calibration.json。'},
        )
    with open(str(calibration), 'r', encoding='utf-8') as handle:
        payload = json.load(handle)
    test = payload.get('testPeriod') or payload.get('test_period')
    if not test:
        raise HydroError(
            'INVALID_INPUT',
            '率定结果里没有测试期，请用 period 参数给出时段。',
        )
    return [str(test[0]), str(test[1])]


def _mean_of(values):
    """有限值的均值；没有有限值返回 None。"""
    finite = [float(item) for item in values
              if item is not None and math.isfinite(float(item))]
    return (sum(finite) / len(finite)) if finite else None


def _regime_warning(params, calibration, obs_mean):
    """验证期观测均值与训练期差太多时提示「这不是同一个气候态」。"""
    try:
        train_mean = calibration.get('trainObsMean')
        test_mean = obs_mean
        if test_mean is None or train_mean is None or float(train_mean) <= 0:
            return []
        ratio = test_mean / float(train_mean)
        if 0.7 <= ratio <= 1.3:
            return []
        return [
            '验证期观测均值是训练期的 %.0f%%（%.3f vs %.3f mm/步长）。两个时期不是同一个'
            '气候态，按训练期标定的参数在验证期会系统性%s——指标偏低反映的是数据本身的'
            '非平稳性，换一组同时期切分的训练/验证可能才是公平比较。'
            % (ratio * 100.0, test_mean, float(train_mean), '高估' if ratio < 1 else '低估')
        ]
    except Exception:  # noqa: BLE001
        return []


def op_evaluate(params):
    calibration = _require(params, 'fromCalibration')
    if not os.path.exists(str(calibration)):
        raise HydroError(
            'INVALID_INPUT',
            '找不到率定结果文件：%s' % calibration,
            {'hint': 'fromCalibration 要指向 hydro_calibrate 产物里的 calibration.json。'},
        )
    with open(str(calibration), 'r', encoding='utf-8') as handle:
        payload = json.load(handle)
    model = str(params.get('model') or payload.get('model') or '')
    if not model:
        raise HydroError('INVALID_INPUT', '率定结果里没有模型名，请用 model 参数指定。')
    period = params.get('period')
    if not period:
        test = payload.get('testPeriod') or payload.get('test_period')
        if not test:
            raise HydroError(
                'INVALID_INPUT',
                '率定结果里没有测试期，请用 period 参数给出评估时段。',
            )
        period = [str(test[0]), str(test[1])]
    period = _period({'period': period}, 'period')

    metrics_requested = [str(item) for item in (params.get('metrics') or ['NSE', 'KGE', 'RMSE'])]
    scoped = dict(params)
    scoped['model'] = model
    scoped['period'] = period
    scoped['fromCalibration'] = calibration
    scoped['metrics'] = metrics_requested
    result = op_simulate(scoped)
    data = result['data']
    data['op'] = 'evaluate'
    data['calibration'] = str(calibration)
    data['requestedMetrics'] = metrics_requested
    warnings = list(result.get('warnings') or [])
    warnings.extend(_regime_warning(params, payload, data.get('obsMean')))
    return {'data': data, 'warnings': warnings}


# ----------------------------------------------------------------------
# 入口
# ----------------------------------------------------------------------


def _read_request(argv):
    if not argv or len(argv) < 2:
        raise HydroError('INVALID_INPUT', '缺少请求文件参数：用法 model_run.py <request.json>。')
    path = argv[1]
    if not os.path.exists(path):
        raise HydroError('INVALID_INPUT', '找不到请求文件：%s' % path)
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            payload = json.load(handle)
    except ValueError as error:
        raise HydroError('INVALID_INPUT', '无法读取请求文件 %s：%s' % (path, error))
    if not isinstance(payload, dict):
        raise HydroError('INVALID_INPUT', '请求文件必须是对象。')
    params = payload.get('params')
    if not isinstance(params, dict):
        raise HydroError('INVALID_INPUT', 'params 必须是对象。')
    merged = dict(params)
    if 'artifactDir' not in merged and payload.get('artifactDir'):
        merged['artifactDir'] = payload['artifactDir']
    return merged


def _execute(params):
    operation = str(params.get('op') or '')
    if operation == 'calibrate':
        return op_calibrate(params)
    if operation == 'simulate':
        return op_simulate(params)
    if operation == 'evaluate':
        return op_evaluate(params)
    if operation == 'modelGraph':
        adapter = _external_adapter()
        if sys.version_info < (3, 11):
            raise HydroError('INVALID_INPUT', '公式转换需要 Python 3.11 或更新版本。')
        from model_graph_bridge import dispatch
        try:
            return {'data': dispatch(params, _simulate_model)}
        except ModuleNotFoundError as error:
            raise HydroError('ENV_NOT_READY', f'缺少模型解析依赖 {error.name}，请先准备插件 Python 环境。') from error
        except (ValueError, SyntaxError, TypeError, KeyError, IndexError, AttributeError,
                ArithmeticError, RecursionError, adapter.ContractError) as error:
            raise HydroError('INVALID_INPUT', str(error)) from error
    if operation in ('prepareExternalModel', 'probeExternalModel'):
        adapter = _external_adapter()
        if operation == 'prepareExternalModel':
            return {'data': _external_call(adapter, adapter.prepare, params['files'])}
        return {'data': _external_call(adapter, adapter.probe, params['externalModel'])}
    raise HydroError(
        'INVALID_INPUT',
        '未知 op：%r（只支持 %s）。' % (operation, ' / '.join(OPS)),
    )


def _reconfigure_stdio():
    """把 stdout/stderr 固定成 UTF-8。

    Windows 上子进程 stdout 默认走 locale 编码（cp1252/cp936），信封里的中文
    会直接 UnicodeEncodeError；桥接层虽然设了 PYTHONIOENCODING，用户手工跑脚本
    时没有这个保护，所以在入口自己兜一层。
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, 'reconfigure', None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding='utf-8')
        except (ValueError, OSError):  # 已被替换成不支持 reconfigure 的流
            pass


def main(argv=None):
    _reconfigure_stdio()
    argv = list(sys.argv if argv is None else argv)
    try:
        with _stdout_to_stderr():
            params = _read_request(argv)
            result = _execute(params)
        # Large model payloads may cross pipe boundaries mid-UTF8 sequence.
        _emit(result.get('data'), result.get('warnings'),
              ascii_only=params.get('op') in ('modelGraph', 'prepareExternalModel'))
        return 0
    except HydroError as error:
        _diag('失败（%s）：%s' % (error.code, error.message))
        _emit_failure(error)
        return error.exit_code
    except Exception as error:  # noqa: BLE001 - 兜底：绝不让栈打到 stdout
        import traceback

        traceback.print_exc(file=sys.stderr)
        wrapped = HydroError('INTERNAL', '未预期的错误：%s' % error, {'retryable': False})
        _emit_failure(wrapped)
        return 1


if __name__ == '__main__':
    sys.exit(main())
