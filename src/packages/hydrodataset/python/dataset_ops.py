#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hydrodataset / catalog + series —— 读取已登记数据集的元数据与时序（specs/12）。

信封协议（specs/01-envelope §3.2，唯一锁死的 JS ↔ Python 契约）
================================================================
请求：``argv[1]`` 是一个 JSON 文件路径，内容形如::

    {"schemaVersion": 1,
     "operation": "dataset_ops",
     "params": {"op": "catalog_object_ids",
                "reader": "selfmade",
                "uri": "/abs/dataset/my-basin-set",
                "timeUnits": ["1D"]},
     "artifactDir": "/abs/staging"}

响应：stdout **只输出一行 JSON**::

    成功 {"ok": true, "schemaVersion": 1, "data": {...}, "artifacts": [], "warnings": []}
    失败 {"ok": false, "error": {"code": "...", "message": "...", "retryable": false,
                                "details": {...}}}

退出码：``0`` 成功 / ``2`` 输入或参数错误 / ``1`` 执行失败。

为什么读数据要走"直接构造 reader"
==============================
``hydrodataset`` 的 ``open_dataset`` 只是"查注册表拿 (module, class) 再
``cls(uri=...)``"（``configs/data_resolver.py:641-723``）。而注册表里 27 条公开
数据集有 25 条 ``path`` 是 ``"."``（``:242-276``），``_resolve_local`` 恒等于
``storage.local.root / relative_path``（``:505-548``）——用它会把
``<datasetsDir>`` 本身当成数据目录，与"一个数据集一个子目录"的布局冲突。
因此插件自己解析登记表里的绝对路径，再按 ``READER_ALIASES[reader]`` 构造实例，
与 ``open_dataset`` 内部逐字等价。

上游形状差异（0.3.0 wheel 实测，specs/12 §1.1）
============================================
- ``hydrodatasource`` 的 reader 返回 ``dict[time_unit, Dataset]``；
  ``hydrodataset`` 的公开 reader 返回**单个 Dataset**。本脚本用
  ``_as_unit_map()`` 统一成 dict。
- 流域/站点维名不统一：``basin`` / ``station`` / ``STCD``。用
  ``_object_dim()`` 探测。
- ``read_rsvr_inflow()`` 没有任何参数，内部取全表并用全局最早日期出全时段
  （早于 1980 就整体截到 1980-01-01），所以时间过滤是**事后**做的。

语法兼容 **Python 3.9**：不用 ``X | Y`` 注解、不用 ``match``；第三方包全部惰性
import（本文件因此在没有安装上游包的机器上仍可做语法与参数校验测试）。
"""

import json
import glob
import os
import sys
import tempfile
from pathlib import Path

ENVELOPE_SCHEMA_VERSION = 1

_INPUT_ERROR_CODES = ('INVALID_INPUT',)

# reader 别名 → (模块, 类名)。只列插件对外暴露的 11 个自制/站点类；
# 公开数据集别名（27 条）在运行时从 hydrodataset 的 READER_ALIASES 取，
# 避免在此手抄一份会漂移的表。
SELFMADE_READER_CLASSES = {
    'selfmade': ('hydrodatasource.reader.data_source', 'SelfMadeHydroDataset', True),
    'longterm': ('hydrodatasource.reader.data_source', 'LongTermDataset', True),
    'forecast': ('hydrodatasource.reader.data_source', 'SelfMadeForecastDataset', True),
    'station': ('hydrodatasource.reader.data_source', 'StationHydroDataset', True),
    'tghydro': ('hydrodatasource.reader.data_source', 'TgHydroDatasource', True),
    'floodevent': ('hydrodatasource.reader.floodevent', 'FloodEventDatasource', True),
    'grdc': ('hydrodatasource.reader.grdc', 'Grdc', False),
    'crd': ('hydrodatasource.reader.reservoir_datasets', 'Crd', False),
    'rsvrinflow': ('hydrodatasource.reader.rsvr_inflow_reader', 'RsvrInflowReader', False),
    'gages': ('hydrodatasource.reader.gages', 'Gages', False),
    'rainfall': ('hydrodatasource.reader.rainfall_reader', 'RainfallReader', False),
}

# 对象维候选名（顺序即优先级）。
_OBJECT_DIM_CANDIDATES = ('basin', 'station', 'STCD', 'gage_id', 'basin_id')

# 时间维候选名。
_TIME_DIM_CANDIDATES = ('time', 'datetime', 'date')


class HydroError(Exception):
    """脚本内部的分类错误；``main`` 会把它转成失败信封与对应退出码。"""

    def __init__(self, code, message, details=None, retryable=False, exit_code=None):
        super(HydroError, self).__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}
        self.retryable = bool(retryable)
        if exit_code is None:
            exit_code = 2 if code in _INPUT_ERROR_CODES else 1
        self.exit_code = int(exit_code)


# ----------------------------------------------------------------------
# 信封输出
# ----------------------------------------------------------------------

def _emit(payload, stream=None):
    """把成功信封写到 stdout（单行 JSON）。"""
    handle = stream if stream is not None else sys.stdout
    handle.write(json.dumps(payload, ensure_ascii=False, default=_json_default))
    handle.write('\n')
    handle.flush()


def _json_default(value):
    """把 numpy / pandas / xarray 的标量降级成 JSON 可序列化值。"""
    item = getattr(value, 'item', None)
    if callable(item):
        try:
            return item()
        except Exception:  # pragma: no cover - 极少数不可 item 的对象
            pass
    tolist = getattr(value, 'tolist', None)
    if callable(tolist):
        try:
            return tolist()
        except Exception:  # pragma: no cover
            pass
    return str(value)


def _emit_failure(error, stream=None):
    """把 HydroError / 未预期异常写成失败信封。"""
    if isinstance(error, HydroError):
        code, message = error.code, error.message
        details, retryable, exit_code = error.details, error.retryable, error.exit_code
    else:
        code, message = 'INTERNAL', '%s: %s' % (type(error).__name__, error)
        details, retryable, exit_code = {}, False, 1
    payload = {
        'ok': False,
        'schemaVersion': ENVELOPE_SCHEMA_VERSION,
        'error': {
            'code': code,
            'message': message,
            'retryable': bool(retryable),
            'details': details or {},
        },
    }
    _emit(payload, stream)
    return exit_code


def _diag(message):
    """诊断信息一律写 stderr，保持 stdout 干净。"""
    sys.stderr.write(str(message) + '\n')


# ----------------------------------------------------------------------
# 请求解析
# ----------------------------------------------------------------------

def _read_request(argv):
    if not argv or len(argv) < 2:
        raise HydroError('INVALID_INPUT', '缺少请求文件参数（argv[1]）。')
    path = argv[1]
    if not os.path.isfile(path):
        raise HydroError('INVALID_INPUT', '请求文件不存在：%s' % path)
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            return json.load(handle)
    except ValueError as error:
        raise HydroError('INVALID_INPUT', '请求文件不是合法 JSON：%s' % error)


def _require(params, key, kind='string'):
    """取必填参数并做类型/非空校验。"""
    if key not in params or params[key] is None:
        raise HydroError('INVALID_INPUT', '缺少参数 %s。' % key)
    value = params[key]
    if kind == 'string':
        if not isinstance(value, str) or value.strip() == '':
            raise HydroError('INVALID_INPUT', '参数 %s 必须是非空字符串。' % key)
        return value
    if kind == 'list':
        if not isinstance(value, list) or len(value) == 0:
            raise HydroError('INVALID_INPUT', '参数 %s 必须是非空数组。' % key)
        return value
    return value


def _optional_list(params, key):
    value = params.get(key)
    if value is None:
        return None
    if not isinstance(value, list):
        raise HydroError('INVALID_INPUT', '参数 %s 必须是数组。' % key)
    return value


# ----------------------------------------------------------------------
# reader 构造
# ----------------------------------------------------------------------

def _reader_entry(reader):
    """返回 (module, class, needs_time_unit)。公开别名运行时查上游表。"""
    entry = SELFMADE_READER_CLASSES.get(reader)
    if entry is not None:
        return entry
    try:
        from hydrodataset.configs.data_resolver import READER_ALIASES
    except Exception as error:  # pragma: no cover - 环境未就绪时由 JS 侧先拦
        raise HydroError(
            'ENV_NOT_READY',
            '无法加载 hydrodataset 的 reader 注册表：%s' % error,
            {'hint': '运行环境可能只装了旧版依赖；请让插件重建环境。'},
        )
    spec = READER_ALIASES.get(reader)
    if spec is None:
        raise HydroError(
            'INVALID_INPUT',
            '未知的 reader "%s"。' % reader,
            {'hint': '可用 reader 见 hydro_dataset list 的 reader 字段。'},
        )
    module, cls = spec['module'], spec['class']
    needs_time_unit = module.startswith('hydrodatasource.')
    return module, cls, needs_time_unit


#: 走 `<uri>/attributes` + `<uri>/timeseries/<unit>/` 这套目录布局的 reader。
#: 只有它们需要"目录就绪"预检——公开数据集与站点类数据的布局由上游包自己决定。
_LAYOUT_READERS = ('selfmade', 'longterm')

# 自带下载器的 reader：构造它们时上游会**直接开始下载**（Caravan 是 11.7 GiB）。
# 这里必须拦住——用户点一下"看看有没有流域"不该触发 11.7 GiB 流量。
# 显式下载走 hydro_dataset {action:"download", dataset:"caravan", confirm:true}。
_AUTO_DOWNLOAD_READERS = ('caravan',)


def _assert_no_surprise_download(reader, uri):
    """拒绝"构造函数顺手下 GB 级数据"这种副作用。"""
    if reader == 'camels_ch' and isinstance(uri, str) and not uri.startswith('s3://'):
        root = Path(uri) / 'CAMELS_CH' / 'camels_ch' / 'camels_ch'
        glacier = root / 'static_attributes' / 'CAMELS_CH_glacier_attributes.csv'
        series = root / 'timeseries' / 'observation_based'
        if not glacier.is_file() or not any(series.glob('CAMELS_CH_obs_based_*.csv')):
            raise HydroError('INVALID_INPUT', 'CAMELS-CH 缺少已解压的属性文件或观测时序。',
                             {'hint': '请继续下载或核查完整性，再读取流域。'})
    if reader not in _AUTO_DOWNLOAD_READERS:
        return
    if isinstance(uri, str) and os.path.isdir(uri):
        try:
            ready = bool(os.listdir(uri))
        except OSError:
            ready = False
        if ready:
            return
    raise HydroError(
        'INVALID_INPUT',
        '数据集 %s 还没下载：构造它的 reader 会立刻开始下载约 11.7 GB，'
        '所以这里先停下。' % reader,
        {'dataset': reader,
         'hint': '用 hydro_dataset {action:"download", dataset:"%s", confirm:true} 显式下载'
                 '（会先告诉你体积与预计耗时）；已经下载过就直接 register_local 登记目录。' % reader},
    )


def _assert_layout_ready(reader, uri, time_units):
    """在构造 reader 之前检查自制目录布局，把上游的裸异常换成能看懂的说明。

    真机事故（2026-12-03）：登记了缺 `timeseries/1D_units_info.json` 的数据集后，
    `hydro_series read_ts` 直接返回 `Error: StopIteration:`——上游在
    `set_data_source_describe()` 里用 `next(...)` 找 units info，找不到就抛裸
    StopIteration，用户完全不知道哪里缺东西。这里提前检查并给出缺件清单。
    """
    if reader not in _LAYOUT_READERS:
        return
    if not isinstance(uri, str) or not os.path.isdir(uri):
        return
    timeseries_dir = os.path.join(uri, 'timeseries')
    units = [str(item) for item in (time_units or []) if str(item)]
    if not units and os.path.isdir(timeseries_dir):
        units = sorted(
            name for name in os.listdir(timeseries_dir)
            if os.path.isdir(os.path.join(timeseries_dir, name))
        )
    missing = []
    for unit in units:
        info_path = os.path.join(timeseries_dir, '%s_units_info.json' % unit)
        # 缺件一次报全：先报 units info 再报缺 CSV，不让用户"修一处又冒一处"。
        if not os.path.isfile(info_path):
            missing.append('timeseries/%s_units_info.json' % unit)
        else:
            try:
                with open(info_path, 'r', encoding='utf-8') as handle:
                    declared = json.load(handle)
            except Exception:
                missing.append('timeseries/%s_units_info.json（JSON 解析失败）' % unit)
            else:
                if not isinstance(declared, dict) or not declared:
                    missing.append('timeseries/%s_units_info.json（内容不是非空对象）' % unit)
        basin_ids = _basin_ids(os.path.join(uri, 'attributes', 'attributes.csv'))
        for basin_id in basin_ids:
            csv_path = os.path.join(timeseries_dir, unit, '%s.csv' % basin_id)
            if not os.path.isfile(csv_path):
                missing.append('timeseries/%s/%s.csv' % (unit, basin_id))
    if missing:
        shown = '、'.join(missing[:5])
        if len(missing) > 5:
            shown += '（共 %d 项）' % len(missing)
        raise HydroError(
            'INVALID_INPUT',
            '数据集目录还没就绪：缺少 %s。' % shown,
            {
                'missing': missing,
                'hint': (
                    '自制数据集必须是 <目录>/attributes/attributes.csv + '
                    '<目录>/timeseries/<步长>/<流域id>.csv，并在 '
                    'timeseries/ 下放 <步长>_units_info.json（如 {"flow": "mm/d"}）。'
                    '可用 hydro_dataset {action:"create_template"} 生成骨架，'
                    '或用 {action:"status"} 看完整缺件清单。'
                ),
            },
        )


def _basin_ids(attributes_path):
    """读 attributes.csv 的 basin_id 列（缺失即返回空列表，不抛错）。"""
    try:
        with open(attributes_path, 'r', encoding='utf-8') as handle:
            header = handle.readline().strip().split(',')
            if 'basin_id' not in header:
                return []
            index = header.index('basin_id')
            ids = []
            for line in handle:
                parts = line.strip().split(',')
                if len(parts) > index and parts[index]:
                    ids.append(parts[index])
            return ids
    except Exception:
        return []


def _construct_reader(params):
    """按登记信息构造上游 reader 实例。"""
    import importlib

    reader = _require(params, 'reader')
    uri = _require(params, 'uri')
    module_name, class_name, needs_time_unit = _reader_entry(reader)
    _assert_layout_ready(reader, uri, _optional_list(params, 'timeUnits'))
    _assert_no_surprise_download(reader, uri)
    try:
        module = importlib.import_module(module_name)
    except Exception as error:
        raise HydroError(
            'ENV_NOT_READY',
            '导入 %s 失败：%s' % (module_name, error),
            {'hint': '请确认运行环境已按锁文件安装完整依赖。'},
        )
    cls = getattr(module, class_name, None)
    if cls is None:
        raise HydroError(
            'UPSTREAM_ERROR',
            '%s 里没有类 %s（上游接口可能已变动）。' % (module_name, class_name),
            {'retryable': False},
        )

    kwargs = {}
    if needs_time_unit:
        time_units = _optional_list(params, 'timeUnits')
        if time_units:
            kwargs['time_unit'] = [str(unit) for unit in time_units]
    try:
        return cls(uri=uri, **kwargs)
    except TypeError:
        # 少数 reader 的构造签名是位置参数 ``(uri)``。
        try:
            return cls(uri)
        except Exception as error:
            raise _upstream_error(reader, error)
    except HydroError:
        raise
    except Exception as error:
        raise _upstream_error(reader, error)


#: 瘦身环境里**故意没有装**的依赖 → 该 reader 在本插件里不可用，但要说清原因与出路。
#: 目前只有地理矢量栈：``crd``（水库）用 geopandas 读 shp，底层要 pyogrio 或 fiona，
#: 两者合计约 120 MB；为了把运行时 venv 控制在 ~450 MB，锁文件里剔除了它们。
_OPTIONAL_HEAVY_DEPS = {
    'pyogrio': '读取矢量文件需要 pyogrio（约 75 MB）',
    'fiona': '读取矢量文件需要 fiona（约 47 MB）',
}


def _upstream_error(reader, error):
    first_line = str(error).splitlines()[0] if str(error) else type(error).__name__
    details = {'reader': reader, 'retryable': True}
    lowered = first_line.lower()
    for module, reason in _OPTIONAL_HEAVY_DEPS.items():
        if module in lowered:
            # 真机实测（2026-12-03）：reader=crd 构造时报
            # "The 'read_file' function requires the 'pyogrio' or 'fiona' package…"
            # 用户看到这句只会以为环境坏了，其实是插件为瘦身刻意没装。
            details['hint'] = (
                '%s，本插件为控制体积（运行时 venv ≈450 MB）未捆绑它。'
                '要继续用 %s，请在插件 venv 里手动安装 pyogrio 或 fiona；'
                '否则改用不需要矢量文件的 reader（例如 selfmade / camels_us）。'
                % (reason, reader)
            )
            details['optionalDependency'] = module
            details['retryable'] = False
            break
    return HydroError(
        'UPSTREAM_ERROR',
        '构造 reader "%s" 失败：%s' % (reader, first_line),
        details,
    )


# ----------------------------------------------------------------------
# 形状归一
# ----------------------------------------------------------------------

def _as_unit_map(result, time_unit_hint):
    """把上游返回值统一成 ``dict[unit, Dataset]``。"""
    try:
        import xarray as xr
    except Exception as error:  # pragma: no cover
        raise HydroError('ENV_NOT_READY', '导入 xarray 失败：%s' % error)

    if result is None:
        return {}
    if isinstance(result, dict):
        out = {}
        for key, value in result.items():
            if hasattr(value, 'data_vars'):
                out[str(key)] = value
        return out
    if isinstance(result, xr.Dataset):
        unit = str(time_unit_hint) if time_unit_hint else _infer_time_unit(result)
        return {unit: result}
    return {}


def _infer_time_unit(dataset):
    """从时间轴间隔反推时间步长（公开数据集类没有 units info，不能凭空写 1D）。

    CAMELS 这类 hydrodataset reader 返回单个 Dataset、不带步长信息；原先一律记
    ``unknown``，产物 meta 里也是 ``timeUnit: "unknown"``，用户看不出这是日值。
    这里**实测**相邻时间点的中位间隔再映射到插件认的名字；测不出来才回 'unknown'。
    """
    time_dim = None
    for name in ('time', 'datetime', 'date'):
        if name in getattr(dataset, 'dims', {}):
            time_dim = name
            break
    if time_dim is None:
        return 'unknown'
    try:
        import numpy as np
        import pandas as pd

        values = pd.to_datetime(np.asarray(dataset[time_dim].values))
        if len(values) < 2:
            return 'unknown'
        seconds = np.median(np.diff(values.values).astype('timedelta64[s]').astype('float64'))
        if not np.isfinite(seconds) or seconds <= 0:
            return 'unknown'
        hours = seconds / 3600.0
        if hours <= 1.5:
            return '1h'
        if hours <= 4.5:
            return '3h'
        if hours <= 36:
            return '1D'
        if hours <= 24 * 12:
            return '8D'
        return '1M'
    except Exception as error:  # pragma: no cover
        _diag('时间步长推断失败：%s' % error)
        return 'unknown'


def _object_dim(dataset):
    """探测对象维名（basin / station / STCD / ...）。"""
    for name in _OBJECT_DIM_CANDIDATES:
        if name in dataset.dims or name in dataset.coords:
            return name
    for name in dataset.dims:
        if name not in _TIME_DIM_CANDIDATES:
            return str(name)
    return None


def _time_dim(dataset):
    for name in _TIME_DIM_CANDIDATES:
        if name in dataset.dims or name in dataset.coords:
            return name
    return None


def _flatten_frame(dataset, obj_dim, time_dim):
    """把 Dataset 摊平成宽表：``[obj_dim, time, var...]``。

    带额外维（forecast 的 ``lead_step``）时，把该维并进列名：``<var>_leadN``。
    """
    import pandas as pd  # noqa: F401  (to_dataframe 需要 pandas)

    frame = dataset.to_dataframe().reset_index()
    known = set(dataset.data_vars)
    spare = [
        name
        for name in frame.columns
        if name not in (obj_dim, time_dim) and name not in known
    ]
    if not spare:
        return frame
    # 有额外维：逐个变量展开成多行再透视，最后按 (obj, time) 合并。
    frames = []
    for var in dataset.data_vars:
        part = frame[[obj_dim, time_dim] + spare + [var]].copy()
        if len(spare) == 1:
            # 单维（最常见的 lead_step）：列名 <var>_<dim><value>，例如 flow_lead0。
            labels = str(spare[0]) + part[spare[0]].astype(str)
        else:
            labels = part[spare].astype(str).agg('_'.join, axis=1)
        part['__col'] = var + '_' + labels
        pivoted = part.pivot_table(
            index=[obj_dim, time_dim], columns='__col', values=var, aggfunc='first'
        ).reset_index()
        frames.append(pivoted)
    merged = frames[0]
    for other in frames[1:]:
        merged = merged.merge(other, on=[obj_dim, time_dim], how='outer')
    return merged


def frame_column(frame, name):
    """按变量名找到真正参与统计的列（可能是 `flow_lead_step0` 这类展开列）。"""
    if name in frame.columns:
        return name
    prefixed = [column for column in frame.columns if str(column).startswith('%s_lead' % name)]
    return prefixed[0] if prefixed else None


def _frame_stats(frame, obj_dim, time_dim, dataset):
    """从摊平后的表算 summary：对象数、步数、区间、每个变量的统计。"""
    variables = []
    for var in dataset.data_vars:
        columns = [name for name in frame.columns if name == var or str(name).startswith('%s_lead' % var)]
        unit = None
        attrs = getattr(dataset[var], 'attrs', None) or {}
        if 'units' in attrs:
            unit = str(attrs['units'])
        if not columns:
            variables.append({'name': str(var), 'unit': unit, 'min': None, 'max': None, 'missingPct': None})
            continue
        # 注意不能对全 NaN 的列用 DataFrame.stack()：它默认丢 NaN，会把
        # "整段缺测"变成"没有数据"，missingPct 就成了 null 而不是 100。
        numeric = frame[columns].apply(lambda column: column.astype('float64'))
        total = int(numeric.shape[0] * numeric.shape[1])
        missing = int(numeric.isna().to_numpy().sum())
        finite = numeric.to_numpy(dtype='float64', na_value=float('nan')).ravel()
        finite = finite[~__import__('numpy').isnan(finite)]
        variables.append({
            'name': str(var),
            'unit': unit,
            'min': None if finite.size == 0 else float(finite.min()),
            'max': None if finite.size == 0 else float(finite.max()),
            'missingPct': None if total == 0 else round(missing * 100.0 / total, 4),
        })

    times = frame[time_dim] if time_dim in frame.columns else None
    if times is not None and len(times) > 0:
        formatted = _format_times(times)
        time_range = [formatted[0], formatted[-1]]
    else:
        time_range = None

    objects = frame[obj_dim].dropna().unique().tolist() if obj_dim in frame.columns else []
    steps = int(times.nunique()) if times is not None else 0
    return {
        'objects': len(objects),
        'timeSteps': steps,
        'timeRange': time_range,
        'variables': variables,
    }


def _format_times(times):
    """时间列 → 去重排序后的 ISO 字符串列表。"""
    import pandas as pd

    values = pd.to_datetime(pd.Series(times)).drop_duplicates().sort_values()
    out = []
    for value in values:
        if value.hour == 0 and value.minute == 0 and value.second == 0:
            out.append(value.strftime('%Y-%m-%d'))
        else:
            out.append(value.strftime('%Y-%m-%d %H:%M:%S'))
    return out


def _write_csv(frame, obj_dim, time_dim, target):
    """把摊平表写成 CSV（列顺序：对象 id, time, 变量…）。"""
    ordered = []
    if obj_dim in frame.columns:
        ordered.append(obj_dim)
    if time_dim in frame.columns:
        ordered.append(time_dim)
    ordered.extend([name for name in frame.columns if name not in ordered])
    out = frame[ordered].copy()
    if time_dim in out.columns:
        out[time_dim] = _format_times_series(out[time_dim])
    out.to_csv(target, index=False)
    return os.path.getsize(target), int(len(out))


def _format_times_series(times):
    import pandas as pd

    # 统一成 DatetimeIndex：入参可能是 Series（有 `.dt` 无 `.hour`）也可能是 Index
    # （有 `.hour` 无 `.dt`），先归一再用一套接口，避免两处漏改。
    parsed = pd.DatetimeIndex(pd.to_datetime(times))
    fmt = '%Y-%m-%d'
    if not ((parsed.hour == 0) & (parsed.minute == 0) & (parsed.second == 0)).all():
        fmt = '%Y-%m-%d %H:%M:%S'
    # 必须返回 list：`DatetimeIndex.strftime` 返回的是 Index，`if times:` 这类判空会炸
    # 「The truth value of a Index is ambiguous」（真机踩过）。
    return list(parsed.strftime(fmt))


def _time_bounds(series, variable):
    """取「真的有数值」的时间起点与终点（`None` = 没有有效数据）。

    **不能**用时间坐标的 min/max：上游会把整条缓存批次的时间轴（例如 1960–2024）
    原样搬过来，只在有数据的那几天赋值，其余是 NaN。按坐标边界判断会把
    「2023-12-29 没有数据」当成「在范围内、只是缺测」，于是物化出一堆空行。
    这里按"第一个/最后一个非 NaN"取真实数据范围。
    """
    import pandas as pd

    try:
        frame = series.to_dataframe()
    except Exception:
        return None
    column = variable if variable in frame.columns else None
    if column is None:
        return None
    finite = frame[column].notna()
    if not bool(finite.any()):
        return None
    stamps = pd.DatetimeIndex(pd.to_datetime(frame.index.get_level_values(-1)))
    first = stamps[finite.to_numpy()].min()
    last = stamps[finite.to_numpy()].max()
    return (first.strftime('%Y-%m-%d'), last.strftime('%Y-%m-%d'))


# ----------------------------------------------------------------------
# catalog
# ----------------------------------------------------------------------

# `read_object_ids` / `read_attr_xrdataset` / `read_area` 都是 `SelfMadeHydroDataset`
# 家族（data_source.py）的方法；`Grdc` / `Crd` / `RsvrInflowReader` 只继承 `HydroData`
# 基类（只有 __init__ / read_data），直接调会 AttributeError → INTERNAL。
# 这里显式列出「有对象 id 表的 reader」，其余给可读的 INVALID_INPUT 并指出替代入口。
READERS_WITH_OBJECT_IDS = (
    'selfmade',
    'longterm',
    'forecast',
    'station',
    'tghydro',
    'gages',
    'floodevent',
    'rainfall',
)


def _require_object_ids_support(obj, reader, action):
    """拦住没有 `read_object_ids` 的 reader，给出可行动的说明。"""
    if hasattr(obj, 'read_object_ids'):
        return
    hint = (
        'station 类数据请用 {action:"station_info"} 看站点清单；'
        '水库数据请用 {action:"crd_info"}（Crd）或 read_rsvr_inflow（rsvrinflow）；'
        'GRDC 请用 hydro_series {action:"read_grdc"}（其站号来自站点清单缓存）。'
    )
    raise HydroError(
        'INVALID_INPUT',
        '该数据集（reader=%s）不支持 %s：上游 %s 没有对象 id 表。'
        % (reader, action, type(obj).__name__),
        {'hint': hint},
    )


def _all_object_ids(obj):
    """取全部对象 id。

    上游 ``read_area(None)`` / ``read_mean_prcp(None)`` 会把 None 直接交给
    ``.sel(basin=None)``，抛 ``KeyError: not all values found in index 'basin'``。
    所以"省略 gage_ids"必须由插件**显式物化**成 id 列表（specs/12 R14 的同一条精神）。
    """
    ids = obj.read_object_ids()
    return [str(item) for item in list(ids)]


def _id_kind_for(reader):
    if reader in ('grdc', 'gages', 'station'):
        return 'station'
    if reader == 'rsvrinflow':
        return 'reservoir'
    return 'basin'


def catalog_object_ids(params):
    reader = _require(params, 'reader')
    obj = _construct_reader(params)
    _require_object_ids_support(obj, reader, 'object_ids')
    ids = obj.read_object_ids()
    values = [str(item) for item in list(ids)]
    catalog = {
        'ids': values,
        'total': len(values),
        'idKind': _id_kind_for(reader),
    }
    if params.get('includeBasinGroups') is True and catalog['idKind'] == 'basin':
        groups, _ = dataset_survey('dataset_basin_groups', {**params, 'basinIds': values})
        catalog.update(groups)
    return catalog, []


#: 面积的两个常用写法。用户/文档会写 `area`，CAMELS 的属性表里叫 `area_gages2`，
#: 而上游标准名是 `area_km2`（`read_area` 的内部列名）。真机盲测（2026-12-03）发现：
#: 文档示例 `attributes{["area"]}` 直接报"属性表里没有这些列"，只能靠 area 动作兜回来。
#: 这里统一收口：`area` / `area_km2` 都走 `read_area`，与 `{action:"area"}` 同源。
AREA_ALIASES = ('area', 'area_km2')


def catalog_attributes(params):
    variables = _require(params, 'variables', 'list')
    reader = _require(params, 'reader')
    obj = _construct_reader(params)
    _require_object_ids_support(obj, reader, 'attributes')

    requested = [str(name) for name in variables]
    want_area = [name for name in requested if name in AREA_ALIASES]
    table_names = [name for name in requested if name not in AREA_ALIASES]

    # 列名先校验：未知列会让上游抛 KeyError → INTERNAL（应为 INVALID_INPUT）
    columns = _attribute_columns(obj)
    if columns and table_names:
        unknown = [name for name in table_names if name not in columns]
        if unknown:
            raise HydroError(
                'INVALID_INPUT',
                '属性表里没有这些列：%s。' % ', '.join(unknown),
                {
                    'hint': '可用属性列：%s。面积请用 "area"（或直接调 {action:"area"}），'
                            '年均降水请调 {action:"mean_prcp"}。' % ', '.join(columns),
                    'availableColumns': columns,
                },
            )

    gage_ids = _optional_list(params, 'gageIds') or _all_object_ids(obj)
    ids = [str(item) for item in gage_ids]
    rows = []
    units = {}
    emitted = []

    dataset = None
    if table_names:
        dataset = obj.read_attr_xrdataset(ids, table_names)
        if dataset is None:
            raise HydroError(
                'INVALID_INPUT',
                '读取属性失败：上游返回 None（通常是变量名未被 units info 登记）。',
                {'hint': '先确认 hydro_dataset status 返回的 variables 里有哪些属性列。'},
            )
        obj_dim = _object_dim(dataset) or 'basin'
        frame = _flatten_frame(dataset, obj_dim, _time_dim(dataset) or 'time')
        for var in dataset.data_vars:
            attrs = getattr(dataset[var], 'attrs', None) or {}
            if 'units' in attrs:
                units[str(var)] = str(attrs['units'])
        row_ids = [str(item) for item in frame[obj_dim].tolist()] if obj_dim in frame.columns else []
        for position, basin_id in enumerate(row_ids):
            attrs_row = {}
            for var in dataset.data_vars:
                column = frame[var] if var in frame.columns else None
                if column is None:
                    continue
                value = column.iloc[position]
                if hasattr(value, 'item'):
                    try:
                        value = value.item()
                    except Exception:  # pragma: no cover
                        value = str(value)
                if isinstance(value, float) and value != value:  # NaN
                    value = None
                attrs_row[str(var)] = value
            rows.append({'basinId': basin_id, 'attrs': attrs_row})
        emitted.extend(str(var) for var in dataset.data_vars)
        ids = row_ids

    if want_area:
        area_dataset = obj.read_area(ids)
        if area_dataset is None:
            raise HydroError(
                'INVALID_INPUT',
                '该数据集的属性表没有 area 列，无法读取面积。',
                {'hint': '用 hydro_catalog {action:"attributes"} 看可用属性列。'},
            )
        area_dim = _object_dim(area_dataset) or 'basin'
        area_ids = [str(item) for item in area_dataset[area_dim].values.tolist()]
        areas = area_dataset['area'].values.tolist()
        by_id = {}
        for basin_id, value in zip(area_ids, areas):
            number = float(value)
            by_id[basin_id] = None if number != number else number
        if not rows:
            rows = [{'basinId': basin_id, 'attrs': {}} for basin_id in area_ids]
            ids = area_ids
        for row in rows:
            value = by_id.get(str(row['basinId']))
            for name in want_area:
                row['attrs'][name] = value
        units['area'] = 'km^2'
        emitted.extend(want_area)

    return {
        'gageIds': ids,
        'variables': list(dict.fromkeys(emitted)),
        'data': rows,
        'units': units,
    }, []


def catalog_area(params):
    reader = _require(params, 'reader')
    obj = _construct_reader(params)
    _require_object_ids_support(obj, reader, 'area')
    gage_ids = _optional_list(params, 'gageIds') or _all_object_ids(obj)
    dataset = obj.read_area([str(item) for item in gage_ids])
    if dataset is None:
        raise HydroError(
            'INVALID_INPUT',
            '该数据集的属性表没有 area 列，无法读取面积。',
            {'hint': '用 hydro_catalog {action:"attributes"} 看可用属性列。'},
        )
    obj_dim = _object_dim(dataset) or 'basin'
    ids = [str(item) for item in dataset[obj_dim].values.tolist()]
    areas = dataset['area'].values.tolist()
    data = []
    for basin_id, area in zip(ids, areas):
        value = float(area)
        if value != value:  # NaN
            value = None
        data.append({'basinId': basin_id, 'area_km2': value})
    return {'data': data}, []


MEAN_PRCP_UNITS = ('mm/d', 'mm/h', 'mm/3h', 'mm/8d', 'mm/M')


def catalog_mean_prcp(params):
    unit = params.get('unit') or 'mm/d'
    # Python 侧也要校验枚举：否则 mm/M 之类非法值会由上游抛 ValueError，
    # 变成 INTERNAL（用户看到的是"插件坏了"而不是"参数写错了"）。
    if unit not in MEAN_PRCP_UNITS:
        raise HydroError(
            'INVALID_INPUT',
            '不支持的 unit "%s"。' % unit,
            {'hint': '可用：%s' % ' / '.join(MEAN_PRCP_UNITS)},
        )
    reader = _require(params, 'reader')
    obj = _construct_reader(params)
    _require_object_ids_support(obj, reader, 'mean_prcp')
    gage_ids = _optional_list(params, 'gageIds') or _all_object_ids(obj)
    columns = _attribute_columns(obj)
    usable = [name for name in ('pre_mm_syr', 'p_mean') if name in columns]
    if not usable:
        raise HydroError(
            'INVALID_INPUT',
            '该数据集的属性表既没有 pre_mm_syr 也没有 p_mean（年均降水）列，无法计算 mean_prcp。',
            {'hint': '可用属性列：%s' % (', '.join(columns) if columns else '(未知)')},
        )
    try:
        dataset = obj.read_mean_prcp([str(item) for item in gage_ids], unit)
    except ValueError as error:
        # hydrodataset 家族只认 mm/d、mm/h、mm/3h、mm/8d（mm/M 会 ValueError）。
        # 上游原话："unit must be one of [...]"——直接抛出去用户看不懂该改什么。
        raise HydroError(
            'UNIT_MISMATCH',
            '这个数据集的上游实现不支持 %s 这个单位：%s' % (unit, error),
            {
                'details': {
                    'supportedUnits': ['mm/d', 'mm/h', 'mm/3h', 'mm/8d'],
                    'hint': '换一个单位重试；需要其他单位时先用 mean_prcp 取 mm/d 再用 hydro_convert 换算。',
                },
            },
        )
    if dataset is None:
        raise HydroError(
            'INVALID_INPUT',
            '读取 mean_prcp 失败：上游返回 None。',
            {'hint': '确认 unit 取值（mm/d, mm/h, mm/3h, mm/8d, mm/M）与属性表列名。'},
        )
    obj_dim = _object_dim(dataset) or 'basin'
    ids = [str(item) for item in dataset[obj_dim].values.tolist()]
    values = dataset['pre_mm_syr'].values.tolist() if 'pre_mm_syr' in dataset.data_vars else []
    if not values:
        var_name = list(dataset.data_vars)[0]
        values = dataset[var_name].values.tolist()
    data = []
    for basin_id, value in zip(ids, values):
        number = float(value)
        if number != number:
            number = None
        data.append({'basinId': basin_id, 'mean_prcp': number})
    # `converted` 必须如实反映"上游到底换没换算"，否则用户会把已换算的值当原值。
    # 判据优先级：
    #   1. 上游把结果单位写进 attrs（hds 的 SelfMade 家族）→ 一定换算过；
    #   2. 请求 mm/d → 无需换算，值是原值；
    #   3. caravan 家族（caravan.py:1305-1310）**完全忽略 unit**，零换算；
    #   4. 其余（hd 基类 hydro_dataset.py:803 会按 /24、/8… 换算）→ 换算过。
    attrs = getattr(dataset[list(dataset.data_vars)[0]], 'attrs', None) or {}
    converted = _mean_prcp_converted(obj, unit, attrs)
    return {'unit': unit, 'data': data, 'converted': converted}, []


def _mean_prcp_converted(obj, unit, attrs):
    """判断上游 `read_mean_prcp` 是否真的按 `unit` 换算过。

    早先只按类名白名单（6 个 SelfMade 类）判断，于是 CAMELS 请求 `mm/h` 时
    上游明明做了 `/24`，这里却报 `converted:false`，还附带"上游零换算"的提示
    ——把已换算的值当原值，属实质性误导（审阅抓到的 P1）。
    """
    class_name = type(obj).__name__
    if 'Caravan' in class_name:
        # caravan 族忽略 unit 参数，原样返回（真机核对过 caravan.py:1305-1310）
        return False
    if callable(getattr(obj, '_load_attr_dataset', None)):
        # hydrodataset 家族（CAMELS/LamaH/HYSETS…）：上游 `read_mean_prcp` 在
        # `mm/d` 分支直接 `return data_ds`（hydro_dataset.py:822-824，"No conversion needed"），
        # 只有 mm/h、mm/3h、mm/8d 才做数学变换。原先按"属性带 units 就算换算过"
        # 判断，于是请求 mm/d 也报 converted:true，属实质性误导。
        return unit not in ('mm/d', 'mm/day')
    # hydrodatasource 的 SelfMade 家族：`pre_mm_syr` 是年累计，**每个单位都做除法**
    # （mm/d ÷365、mm/h ÷8760 …），所以只要走到这里就一定换算过。
    return True


def _attribute_columns(obj):
    """取属性列名。

    ``get_attributes_cols()`` 会按 units info 过滤（未登记的属性列被丢掉），
    所以它可能返回空数组——那种情况下退回直接读 attributes 表的列名，
    否则 hint 里的"可用属性列"会是"(未知)"，对用户毫无帮助。
    """
    getter = getattr(obj, 'get_attributes_cols', None)
    if callable(getter):
        try:
            columns = [str(item) for item in list(getter())]
            if columns:
                return columns
        except Exception as error:  # pragma: no cover
            _diag('get_attributes_cols 失败：%s' % error)
    reader = getattr(obj, 'read_attributes', None)
    if callable(reader):
        try:
            frame = reader()
            if frame is not None and hasattr(frame, 'columns'):
                return [str(item) for item in list(frame.columns)]
        except Exception as error:  # pragma: no cover
            _diag('read_attributes 失败：%s' % error)
    # hydrodataset 家族（CAMELS / Caravan / LamaH…）两者都没有：属性是 xarray/zarr，
    # 列名只能从 `_load_attr_dataset()` 的 data_vars 拿。真机撞过——CAMELS 的
    # `p_mean` 明明读得出来，mean_prcp 却报"既没有 pre_mm_syr 也没有 p_mean"。
    loader = getattr(obj, '_load_attr_dataset', None)
    if callable(loader):
        try:
            dataset = loader()
            if dataset is not None and hasattr(dataset, 'data_vars'):
                return [str(item) for item in list(dataset.data_vars)]
        except Exception as error:  # pragma: no cover
            _diag('_load_attr_dataset 失败：%s' % error)
    return []


def catalog_station_info(params):
    obj = _construct_reader(params)
    reader = _require(params, 'reader')
    if reader != 'station':
        raise HydroError(
            'INVALID_INPUT',
            '该数据集（reader=%s）不支持 station_info。' % reader,
            {'hint': 'station_info 只用于 reader=station 的数据集。'},
        )
    result = obj.read_station_info()
    mapping, summary = result
    stations = []
    if mapping is not None and hasattr(mapping, 'to_dict'):
        records = mapping.to_dict('records')
        summary_map = {}
        if summary is not None and hasattr(summary, 'to_dict'):
            for row in summary.to_dict('records'):
                summary_map[str(row.get('basin_id'))] = row
        for row in records:
            basin_id = str(row.get('basin_id'))
            extra = summary_map.get(basin_id, {})
            stations.append({
                'id': str(row.get('station_id')),
                'basinId': basin_id,
                'lat': _as_float(extra.get('lat')),
                'lon': _as_float(extra.get('lon')),
                'name': None if extra.get('name') is None else str(extra.get('name')),
            })
    return {'stations': stations, 'total': len(stations)}, []


def _as_float(value):
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number:  # NaN
        return None
    return number


def catalog_tg_info(params):
    obj = _construct_reader(params)
    reader = _require(params, 'reader')
    if reader != 'tghydro':
        raise HydroError(
            'INVALID_INPUT',
            '该数据集（reader=%s）不支持 tg_info。' % reader,
            {'hint': 'tg_info 只用于 reader=tghydro 的数据集。'},
        )
    graph = obj.read_graph_data(as_numpy=True)
    edges = graph.get('edge_index')
    edge_count = int(edges.shape[1]) if edges is not None and hasattr(edges, 'shape') else 0
    node_ids = [str(item) for item in graph.get('node_ids') or []]
    mask = list(graph.get('node_mask') or [])
    # `flag is True` 对 numpy.bool_(True) 恒为 False（不是同一个单例），
    # 于是所有节点都被算成 source、outlet 恒 0（审阅抓到的 P1）。用 bool() 归一。
    outlet = sum(1 for flag in mask if bool(flag) is True)
    types = {'outlet': outlet, 'source': len(mask) - outlet}
    return {
        'nodes': {'total': len(node_ids), 'types': types, 'sample': node_ids[:5]},
        'edges': {'total': edge_count},
    }, []


def catalog_crd_info(params):
    obj = _construct_reader(params)
    reader = _require(params, 'reader')
    if reader != 'crd':
        raise HydroError(
            'INVALID_INPUT',
            '该数据集（reader=%s）不支持 crd_info。' % reader,
            {'hint': 'crd_info 只用于 reader=crd 的数据集。'},
        )
    info = obj.read_reservoir_info()
    reservoirs = []
    if info is not None and hasattr(info, 'to_dict'):
        for row in info.to_dict('records'):
            capacity = None
            for key in ('capacity', 'Capacity', 'CAP', 'capacity_m3'):
                if key in row:
                    capacity = _as_float(row.get(key))
                    break
            reservoirs.append({
                'id': str(row.get('res_id') or row.get('reservoir_id') or row.get('GRAND_ID') or ''),
                'name': None if row.get('res_name') is None else str(row.get('res_name')),
                'capacity_m3': capacity,
            })
    return {'reservoirs': reservoirs, 'total': len(reservoirs)}, []


# ----------------------------------------------------------------------
# series
# ----------------------------------------------------------------------

EMPTY_VARS_MESSAGE = 'must all be in Data variables'


def _dataset_name(params):
    """上游的 `dataset_name` 就是数据目录的 basename（`HydroData.__init__` 里取的）。"""
    uri = params.get('uri')
    if not isinstance(uri, str) or uri == '':
        return ''
    return os.path.basename(os.path.normpath(uri))


def _cache_dir():
    """上游缓存目录（`hydrodatasource.configs.config.CACHE_DIR`）；取不到返回 None。

    上游把它建在 `~/hydro_setting.yml` 的 `storage.cache` 下，插件不接管那个文件，
    所以这里只是**读**它来定位可能要清理的过期批次文件。
    """
    try:
        from hydrodatasource.configs import config as conf
        cache = getattr(conf, 'CACHE_DIR', None)
        if isinstance(cache, str) and cache:
            return cache
    except Exception:  # pragma: no cover - 上游结构变动时不该让主流程失败
        return None
    return None


def _clear_stale_batches(dataset_name):
    """删掉某个数据集的批次缓存（`<dataset>_*.nc`），返回删掉的文件数。

    为什么需要：上游按 `dataset_name` 前缀缓存批处理结果，**不校验源 CSV 是否变过**。
    用户把列名从 `flow(mm/d)` 改成 `flow`（units info 未登记带单位的列名）之后，
    旧的空批次仍会被命中，于是永远报 `var_lst must all be in Data variables: *empty*`，
    看起来像是数据没写好。删掉这批派生缓存即可自愈——它们随时能重新生成。
    """
    cache = _cache_dir()
    if cache is None or not dataset_name:
        return 0
    pattern = os.path.join(cache, dataset_name + '_*.nc')
    removed = 0
    for path in glob.glob(pattern):
        try:
            os.remove(path)
            removed += 1
        except OSError:
            continue
    return removed


def _series_read_one(params, action, reader, obj):
    """调对应的上游读取方法，返回原始结果。"""
    gage_ids = _optional_list(params, 'gageIds')
    station_ids = _optional_list(params, 'stationIds')
    time_range = _require(params, 'timeRange', 'list')
    variables = _optional_list(params, 'variables')
    time_unit = params.get('timeUnit')

    if action == 'read_forecast':
        return obj.read_forecast_xrdataset(
            [str(item) for item in gage_ids],
            [str(item) for item in time_range],
            [str(item) for item in variables],
        )
    if action == 'read_station_ts':
        return obj.read_station_ts_xrdataset(
            [str(item) for item in station_ids],
            [str(item) for item in time_range],
            [str(item) for item in variables],
        )
    if action == 'read_grdc':
        # 上游签名是 (station_id_lst=None, time_range=None, **kwargs)：**只有两个位置参数**。
        # 曾按 read_ts 的形状多传了变量列表 → TypeError（审阅抓到的 P0）。
        # GRDC 只有流量一个变量，variables 参数在这里没有对应位置，忽略即可。
        return obj.read_streamflow_xrdataset(
            [str(item) for item in station_ids],
            [str(item) for item in time_range],
        )
    if reader == 'floodevent' and hasattr(obj, 'read_ts_xrdataset_augmented'):
        kwargs = {}
        if time_unit:
            kwargs['time_unit'] = str(time_unit)
        return obj.read_ts_xrdataset_augmented(
            [str(item) for item in gage_ids],
            [str(item) for item in time_range],
            [str(item) for item in variables],
            **kwargs
        )
    return obj.read_ts_xrdataset(
        [str(item) for item in gage_ids],
        [str(item) for item in time_range],
        [str(item) for item in variables],
    )



#: 上游对"要了不存在的对象"的处理是静默过滤（`valid_gage_ids` 过一遍就没了），
#: 对"区间越界"的处理是返回空 Dataset —— 两者都不会报错。
#: 于是"读到 0 行"和"数据不存在"在返回值上完全一样，agent 会拿空 CSV 去画图/诊断。
#: 下面两个函数把这两种"合法但空"换成能行动的说明（真机盲测 2026-12-03 抓到）。
def _requested_objects(params, action):
    """本次请求里用户点名要的对象 id 列表（gage 或 station）。"""
    if action == 'read_station_ts' or action == 'read_grdc':
        items = _optional_list(params, 'stationIds')
    else:
        items = _optional_list(params, 'gageIds')
    return [str(item) for item in items]


def _available_objects(obj):
    """上游声明的对象 id 全集；拿不到就返回 None（不把"不支持"当成"全都不存在"）。"""
    getter = getattr(obj, 'read_object_ids', None)
    if not callable(getter):
        return None
    try:
        ids = getter()
    except Exception:
        return None
    if ids is None:
        return None
    try:
        return [str(item) for item in ids]
    except TypeError:
        return None


def _dataset_coverage(obj):
    """数据集的声明时间范围（上游 `default_t_range`），拿不到返回 None。"""
    for name in ('default_t_range',):
        value = getattr(obj, name, None)
        if isinstance(value, (list, tuple)) and len(value) == 2:
            return [str(value[0]), str(value[1])]
    return None


def _assert_not_silently_empty(params, action, obj, summary, warnings):
    """读到空结果时给出可行动的错误；对象部分被跳过时给出 warning。"""
    # summary 的键名有两套：`_write_unit` 写 `basins`，catalog 系写 `objects`。
    # 这里两个都认，否则"有数据也判空"（写完立刻被自己的断言打回，测试抓到的）。
    object_count = summary.get('objects', summary.get('basins', 0)) or 0
    requested = _requested_objects(params, action)
    available = _available_objects(obj)
    unknown = []
    if available is not None and requested:
        known = set(available)
        unknown = [item for item in requested if item not in known]

    empty = object_count == 0 or (summary.get('timeSteps', 0) or 0) == 0
    unknown_note = ''
    if unknown:
        sample = ', '.join(unknown[:5]) + ('（共 %d 个）' % len(unknown) if len(unknown) > 5 else '')
        unknown_note = '其中 %s 不在该数据集里（共 %d 个对象）' % (sample, len(available))

    if not empty:
        # 有数据但部分对象被上游静默过滤 → warning，不要吞掉
        if unknown:
            warnings.append('%s，已跳过。可用 hydro_catalog {action:"object_ids"} 查看真实 id。'
                            % unknown_note)
        return

    coverage = _dataset_coverage(obj)
    time_range = params.get('timeRange') or ['?', '?']
    parts = []
    if unknown_note:
        parts.append(unknown_note)
    # 区间越界单独成句：只有"已知对象 + 空区间"时它是唯一原因，不能让用户以为 id 错了
    parts.append('区间 %s ~ %s 内没有数据' % (time_range[0], time_range[-1]))
    detail = '；'.join(parts) + '。'
    if coverage:
        detail += '该数据集实际覆盖 %s ~ %s。' % (coverage[0], coverage[1])
    raise HydroError(
        'INVALID_INPUT',
        detail,
        {
            'hint': '把 timeRange 缩到数据覆盖范围内；先用 hydro_dataset status 或 '
                    'hydro_catalog object_ids 确认时间与对象。',
            'requestedTimeRange': time_range,
            'coverage': coverage,
            'unknown': unknown[:20],
        },
    )


#: 水文文件里通用的缺测标记。上游 reader 读进来之后会先按单位换算，
#: 于是 CAMELS 的 -999 cfs 会变成 -28.2885 m³/s —— 在下游看起来就是"负流量"。
#: 真机验收时这个值把 02235200 的训练期均值拉到 -1.0，KGE 目标函数直接变成 NaN。
#: 结论：缺测必须在**读入层**就摘掉，不能留给下游用启发式去猜。
_SENTINEL_VALUES = (-999.0, -9999.0, -32768.0, 9999.0, 32768.0, 99999.0)
_SENTINEL_TOLERANCE = 1e-3

#: 常见换算系数，只用来把"换算后的缺测"反推回原始标记（写提示文案用）。
_SENTINEL_SCALES = (
    (1.0, '原值'),
    (0.028316846592, 'cfs→m³/s'),
    (0.001, 'l/s→m³/s'),
    (0.003785411784, 'gal/s→m³/s'),
)


def _sentinel_origin(value):
    """把 -28.2885 反推成「原始 -999 按 cfs→m³/s 换算」，推不出返回 None。"""
    for sentinel in _SENTINEL_VALUES:
        for scale, label in _SENTINEL_SCALES:
            candidate = sentinel * scale
            if abs(value - candidate) <= max(_SENTINEL_TOLERANCE, abs(candidate) * 1e-5):
                if label == '原值':
                    return '原始缺测标记 %g' % sentinel
                return '原始缺测标记 %g 按 %s 换算后的结果' % (sentinel, label)
    return None


def mask_sentinels(values, *, repeated_negative=True):
    """把缺测标记从一条数值序列里摘掉，返回 (masked, notes)。

    两条判据：
    1. 直接命中缺测标记（-999 / -9999 / 9999 / …）；
    2. 一个**反复出现的负常数**（次数 ≥ max(5, 0.5%)，量级 ≤ -10）——换算后的缺测，
       例如 CAMELS 的 -28.2885。量级条件不能省：连续几天 -0.2 是真实负流量。
    """
    import numpy as np

    array = np.asarray(values, dtype=float)
    masked = array.copy()
    notes = []
    finite = masked[np.isfinite(masked)]
    if finite.size == 0:
        return masked, notes

    for sentinel in _SENTINEL_VALUES:
        hit = np.isfinite(masked) & (np.abs(masked - sentinel) <= _SENTINEL_TOLERANCE)
        count = int(hit.sum())
        if count:
            masked[hit] = np.nan
            notes.append('发现 %d 个 %g 缺测标记，已按缺测处理。' % (count, sentinel))

    negatives = masked[np.isfinite(masked) & (masked < 0)]
    if repeated_negative and negatives.size:
        unique, counts = np.unique(np.round(negatives, 6), return_counts=True)
        index = int(np.argmax(counts))
        value = float(unique[index])
        count = int(counts[index])
        threshold = max(5, int(round(finite.size * 0.005)))
        if count >= threshold and value <= -10.0:
            hit = np.isfinite(masked) & (np.abs(masked - value) <= 1e-6)
            masked[hit] = np.nan
            origin = _sentinel_origin(value)
            reason = ('%s，不是真实负流量' % origin) if origin else '看起来是缺测填充值，不是真实负流量'
            notes.append('发现 %d 个完全相同的负值 %.4f（%s），已按缺测处理。' % (count, value, reason))

    return masked, notes


def _mask_dataset_sentinels(dataset):
    """把 Dataset 里每个数值变量的缺测标记摘掉，返回提示文案列表。"""
    import numpy as np

    notes = []
    for name in list(dataset.data_vars):
        data = dataset[name]
        try:
            values = np.asarray(data.values, dtype=float)
        except (TypeError, ValueError):
            continue
        if values.size == 0:
            continue
        masked, variable_notes = mask_sentinels(values)
        if not variable_notes:
            continue
        dataset[name] = data.copy(data=masked.reshape(values.shape))
        notes.extend('%s（%s）' % (name, note) for note in variable_notes)
    return notes


def _series_result(params, action, artifact_dir):
    """执行一次 series 读取，返回 (data, warnings)。"""
    reader = _require(params, 'reader')
    obj = _construct_reader(params)
    warnings = []

    try:
        raw = _series_read_one(params, action, reader, obj)
    except ValueError as error:
        # 上游按数据集名缓存批次、不校验源文件是否变过：改过 CSV 列名后旧批次仍会被命中，
        # 表现为 "var_lst must all be in Data variables: *empty*"。清一次派生缓存再试。
        if EMPTY_VARS_MESSAGE not in str(error):
            raise
        dataset_name = _dataset_name(params)
        removed = _clear_stale_batches(dataset_name)
        if removed == 0:
            raise
        warnings.append(
            '上游批次缓存与当前数据不一致（通常是改过 CSV 列名），已清理 %d 个过期缓存文件并重试。'
            % removed
        )
        raw = _series_read_one(params, action, reader, obj)
    unit_map = _as_unit_map(raw, params.get('timeUnit'))
    if not unit_map:
        raise HydroError(
            'UPSTREAM_ERROR',
            '上游读取没有返回可用数据集（reader=%s，action=%s）。' % (reader, action),
            {'retryable': True, 'hint': '确认数据集目录结构完整（timeseries/<unit>/ 与 units info 文件）。'},
        )
    time_unit = params.get('timeUnit')
    if time_unit:
        requested = str(time_unit)
        if requested not in unit_map:
            # 不能静默改用别的时间步长：调用方与产物会记着 requested，
            # 实际写出的却是另一个步长的数据（真机边界测试抓到的 P1）。
            raise HydroError(
                'INVALID_INPUT',
                '数据集没有时间步长 %s 的数据（可用：%s）。' % (requested, ', '.join(sorted(unit_map))),
                {'hint': '把 timeUnit 改成可用的那个，或去掉 timeUnit 让插件按登记表推断。'},
            )
        unit_map = {requested: unit_map[requested]}
    if len(unit_map) > 1:
        raise HydroError(
            'INVALID_INPUT',
            '该数据集有多个时间步长：%s。请指定 timeUnit。' % ', '.join(sorted(unit_map)),
            {'hint': '用 hydro_dataset status 查看 timeUnits。'},
        )

    for unit_name, dataset in unit_map.items():
        for note in _mask_dataset_sentinels(dataset):
            if note not in warnings:
                warnings.append(note)

    files = []
    summary = None
    for unit_name, dataset in unit_map.items():
        data, part_summary = _write_unit(dataset, unit_name, artifact_dir, len(unit_map) > 1)
        files.append(data)
        summary = part_summary
    # 空结果不是成功：这里必须能区分"没有数据"和"数据不存在"。
    _assert_not_silently_empty(params, action, obj, summary or {}, warnings)
    return {
        'action': action,
        'summary': summary,
        'files': files,
    }, warnings


def _write_unit(dataset, unit_name, artifact_dir, multi):
    """把一个时间步长的 Dataset 落成 CSV，返回 (文件信息, summary)。"""
    obj_dim = _object_dim(dataset)
    time_dim = _time_dim(dataset)
    if obj_dim is None or time_dim is None:
        raise HydroError(
            'UPSTREAM_ERROR',
            '上游返回的 Dataset 缺少对象维或时间维（dims=%s）。' % (list(dataset.dims),),
            {'retryable': False},
        )
    frame = _flatten_frame(dataset, obj_dim, time_dim)
    stats = _frame_stats(frame, obj_dim, time_dim, dataset)
    name = 'data-%s.csv' % unit_name if multi else 'data.csv'
    target = os.path.join(artifact_dir, name)
    if not os.path.isdir(artifact_dir):
        os.makedirs(artifact_dir)
    size, rows = _write_csv(frame, obj_dim, time_dim, target)
    variables = {}
    for var in dataset.data_vars:
        attrs = getattr(dataset[var], 'attrs', None) or {}
        variables[str(var)] = str(attrs['units']) if 'units' in attrs else None

    summary = {
        'basins': stats['objects'],
        'timeSteps': stats['timeSteps'],
        'timeRange': stats['timeRange'],
        'dim': obj_dim,
        'variables': stats['variables'],
    }
    file_info = {
        'name': name,
        'timeUnit': unit_name,
        'rows': rows,
        'bytes': size,
        'dim': obj_dim,
        'variables': variables,
        'upstreamReturnShape': 'dict',
    }
    return file_info, summary


def series_read(params, artifact_dir):
    action = params.get('action') or 'read_ts'
    if action == 'read_rsvr_inflow':
        return _series_read_rsvr(params, artifact_dir)
    return _series_result(params, action, artifact_dir)


def _series_read_rsvr(params, artifact_dir):
    reader = _require(params, 'reader')
    obj = _construct_reader(params)
    if not hasattr(obj, 'read_rsvr_inflow'):
        raise HydroError(
            'INVALID_INPUT',
            '该数据集（reader=%s）不支持 read_rsvr_inflow。' % reader,
            {'hint': 'read_rsvr_inflow 只用于 reader=rsvrinflow 的数据集。'},
        )
    warnings = [
        '上游 read_rsvr_inflow() 不接受任何参数：读全部水库、用全局最早日期出全时段'
        '（早于 1980 会整体截到 1980-01-01）。时间过滤与水库筛选都是事后做的。'
    ]
    raw = obj.read_rsvr_inflow()
    obj_dim = _object_dim(raw)
    time_dim = _time_dim(raw)
    if obj_dim is None or time_dim is None or not list(raw.data_vars):
        raise HydroError(
            'UPSTREAM_ERROR',
            '上游 read_rsvr_inflow() 没有返回可用数据。',
            {'retryable': True},
        )
    reservoirs = _optional_list(params, 'basins')
    frame = _flatten_frame(raw, obj_dim, time_dim)
    if reservoirs:
        wanted = [str(item) for item in reservoirs]
        frame = frame[frame[obj_dim].astype(str).isin(wanted)]
        if frame.empty:
            raise HydroError(
                'INVALID_INPUT',
                '指定的水库 id 在数据里都不存在：%s。' % ', '.join(wanted[:5]),
                {'hint': '用 hydro_catalog {action:"crd_info"} 或直接看 rsvr_info.csv 确认 id。'},
            )
    stats = _frame_stats(frame, obj_dim, time_dim, raw)
    target = os.path.join(artifact_dir, 'data.csv')
    if not os.path.isdir(artifact_dir):
        os.makedirs(artifact_dir)
    size, rows = _write_csv(frame, obj_dim, time_dim, target)
    start = stats['timeRange'][0] if stats['timeRange'] else None
    truncated = bool(start == '1980-01-01')
    variables = {}
    for var in raw.data_vars:
        attrs = getattr(raw[var], 'attrs', None) or {}
        variables[str(var)] = str(attrs['units']) if 'units' in attrs else None
    return {
        'action': 'read_rsvr_inflow',
        'summary': {
            'basins': stats['objects'],
            'timeSteps': stats['timeSteps'],
            'timeRange': stats['timeRange'],
            'dim': obj_dim,
            'variables': stats['variables'],
            'truncatedBefore1980': truncated,
        },
        'files': [{
            'name': 'data.csv',
            'timeUnit': None,
            'rows': rows,
            'bytes': size,
            'dim': obj_dim,
            'variables': variables,
            'upstreamReturnShape': 'dataset',
        }],
    }, warnings


def series_read_multi(params, artifact_dir):
    """跨数据集读取：逐个读再按对象维拼起来（不用坏掉的 MultiDatasetReader）。"""
    datasets = params.get('datasets')
    if not isinstance(datasets, list) or len(datasets) == 0:
        raise HydroError('INVALID_INPUT', '缺少参数 datasets（已登记数据集 id 数组）。')
    variables = _optional_list(params, 'variables')
    warnings = []
    frames = []
    by_dataset = {}
    units = {}
    unit_name = None
    obj_dim_used = None
    time_dim_used = None

    for entry in datasets:
        if not isinstance(entry, dict):
            raise HydroError('INVALID_INPUT', 'datasets 里每一项必须是 {id, reader, uri}。')
        one = dict(params)
        one.pop('datasets', None)
        one['reader'] = entry.get('reader')
        one['uri'] = entry.get('uri')
        one['timeUnits'] = entry.get('timeUnits') or params.get('timeUnits')
        dataset_id = str(entry.get('id'))
        raw = _series_read_one(one, 'read_ts', one['reader'], _construct_reader(one))
        unit_map = _as_unit_map(raw, params.get('timeUnit'))
        if not unit_map:
            warnings.append('数据集 %s 没有返回数据，已跳过。' % dataset_id)
            continue
        if unit_name is None:
            unit_name = sorted(unit_map)[0]
        if unit_name not in unit_map:
            warnings.append('数据集 %s 没有时间步长 %s，已跳过。' % (dataset_id, unit_name))
            continue
        dataset = unit_map[unit_name]
        obj_dim = _object_dim(dataset)
        time_dim = _time_dim(dataset)
        obj_dim_used = obj_dim_used or obj_dim
        time_dim_used = time_dim_used or time_dim
        frame = _flatten_frame(dataset, obj_dim, time_dim)
        for var in dataset.data_vars:
            attrs = getattr(dataset[var], 'attrs', None) or {}
            if 'units' in attrs and str(var) not in units:
                units[str(var)] = str(attrs['units'])
        # 对象 id 加数据集后缀，避免跨数据集撞名
        frame[obj_dim] = frame[obj_dim].astype(str) + '@' + dataset_id
        frames.append(frame)
        by_dataset[dataset_id] = {
            'basins': int(frame[obj_dim].nunique()),
            'timeSteps': int(frame[time_dim].nunique()),
        }

    if not frames:
        raise HydroError(
            'UPSTREAM_ERROR',
            '所有数据集都没有返回数据。',
            {'retryable': True, 'hint': '逐个用 hydro_series read_ts 确认哪个数据集有问题。'},
        )

    import pandas as pd

    merged = pd.concat(frames, ignore_index=True, sort=False)
    obj_dim = obj_dim_used or 'basin'
    time_dim = time_dim_used or 'time'
    target = os.path.join(artifact_dir, 'data.csv')
    if not os.path.isdir(artifact_dir):
        os.makedirs(target and artifact_dir)
    size, rows = _write_csv(merged, obj_dim, time_dim, target)
    times = merged[time_dim]
    formatted = _format_times(times)
    # 逐变量统计：早先这里是四个 `None` 的占位（`unit/min/max/missingPct` 全 null），
    # 汇总表看着"有变量"却没有任何数字——真机读 3 个流域 15 年时才发现。
    dims = {obj_dim, time_dim, 'time', 'basin', 'station', 'STCD'}
    wanted = [str(name) for name in (variables or [])] or [
        str(column) for column in merged.columns if column not in dims and not str(column).endswith('_id')
    ]
    stats = []
    for name in wanted:
        column = frame_column(merged, name)
        if column is None:
            stats.append({'name': name, 'unit': units.get(name), 'min': None, 'max': None, 'missingPct': None})
            continue
        numeric = merged[column].apply(lambda value: value).astype('float64')
        total = int(numeric.shape[0])
        missing = int(numeric.isna().sum())
        finite = numeric.to_numpy(dtype='float64', na_value=float('nan'))
        finite = finite[~__import__('numpy').isnan(finite)]
        stats.append({
            'name': name,
            'unit': units.get(name),
            'min': None if finite.size == 0 else float(finite.min()),
            'max': None if finite.size == 0 else float(finite.max()),
            'missingPct': None if total == 0 else round(missing * 100.0 / total, 4),
        })
    return {
        'action': 'read_multi',
        'summary': {
            'basins': int(merged[obj_dim].nunique()),
            'timeSteps': int(len(formatted)),
            'timeRange': [formatted[0], formatted[-1]] if formatted else None,
            'dim': obj_dim,
            'variables': stats,
        },
        # 逐数据集的规模统计放在**顶层**：JS 侧 `series.logic.js` 的 shapeResult 读的是
        # `data.byDataset`，放进 summary 会被静默丢掉（真机踩过：返回 {} 而不是空）。
        'byDataset': by_dataset,
        'files': [{
            'name': 'data.csv',
            'timeUnit': unit_name,
            'rows': rows,
            'bytes': size,
            'dim': obj_dim,
            'variables': {item['name']: item['unit'] for item in stats if item.get('unit')},
            'upstreamReturnShape': 'concat',
        }],
    }, warnings


# ----------------------------------------------------------------------
# 入口
# ----------------------------------------------------------------------

def materialize_vector(params, artifact_dir):
    """把「一个流域（或站点）+ 一个变量」的时序落成两列 CSV（time,value）。

    这是 DataSpec 第三形态（`{dataset, basinId, variable, timeRange?}`）的唯一实现：
    下游四个工具（inspect/diagnose/plot/convert）只认 CSV/JSON/NPZ 文件，
    这里把数据集物化成一份标准 CSV，那四个工具就完全不用改。

    只取单变量单对象：多列宽表交给 `hydro_series`（那是给人看的产物），
    物化文件是给工具当输入用的，保持两列最不容易出错。
    """
    reader = _require(params, 'reader')
    basin_id = _require(params, 'basinId')
    variable = _require(params, 'variable')
    time_range = _require(params, 'timeRange', 'list')
    out_path = _require(params, 'outPath')

    probe = dict(params)
    probe['gageIds'] = [basin_id]
    probe['stationIds'] = [basin_id]
    probe['variables'] = [variable]

    obj = _construct_reader(params)
    try:
        raw = _series_read_one(probe, 'read_ts', reader, obj)
    except ValueError as error:
        # 上游对"变量不存在"抛的是 `var_lst must all be in Data variables` 加一整段
        # Dataset repr。这是**用户参数问题**，不能漏成 INTERNAL（用户会以为插件坏了）。
        if EMPTY_VARS_MESSAGE in str(error):
            raise HydroError(
                'INVALID_INPUT',
                '数据集 %s 没有变量 "%s"。' % (params.get('datasetId') or '', variable),
                {
                    'hint': '先用 hydro_series {action:"read_ts"} 读一小段看有哪些变量，'
                            '或 hydro_dataset {action:"status"} 看登记的变量单位。',
                },
            )
        raise
    unit_map = _as_unit_map(raw, params.get('timeUnit'))
    if not unit_map:
        raise HydroError(
            'UPSTREAM_ERROR',
            '上游没有返回任何数据（数据集 %s 在 %s 区间内可能没有记录）。' % (
                params.get('datasetId') or '',
                time_range,
            ),
            {'hint': '用 hydro_dataset {action:"status"} 看该数据集的近似时间范围。'},
        )

    time_unit = params.get('timeUnit')
    if not isinstance(time_unit, str) or time_unit == '':
        time_unit = sorted(unit_map)[0]
    dataset = unit_map.get(time_unit)
    if dataset is None:
        raise HydroError(
            'INVALID_INPUT',
            '数据集没有时间步长 %s 的数据。' % time_unit,
            {'hint': '可用步长：%s' % ', '.join(sorted(unit_map))},
        )

    warnings = []
    # 缺测标记（-999 家族，含被换算成 -28.2885 的那种）必须在物化前摘掉：
    # 这条通路是 DataSpec 第三形态的唯一实现，inspect/diagnose/plot/convert/qc
    # 都靠它取数，漏在这里等于所有下游工具都会拿到"负流量"。
    for note in _mask_dataset_sentinels(dataset):
        warnings.append(note)

    obj_dim = _object_dim(dataset)
    time_dim = _time_dim(dataset)
    if obj_dim is None or time_dim is None:
        raise HydroError(
            'UPSTREAM_ERROR',
            '上游返回的 Dataset 缺少对象维或时间维（dims=%s）。' % (list(dataset.dims),),
        )

    # 顺序很要紧：id 不存在时上游常返回**空** Dataset（data_vars 为空），
    # 先查变量会报"数据集没有变量 flow / 可用变量：（空）"——把用户指向完全错误的方向。
    obj_ids = [str(item) for item in dataset[obj_dim].values]
    if basin_id not in obj_ids:
        raise HydroError(
            'INVALID_INPUT',
            '数据集里没有 id "%s"。' % basin_id,
            {'hint': '可用 id（最多列 20 个）：%s' % ', '.join(obj_ids[:20])},
        )

    if variable not in dataset.data_vars:
        raise HydroError(
            'INVALID_INPUT',
            '数据集没有变量 "%s"。' % variable,
            {'hint': '可用变量：%s' % ', '.join(str(name) for name in dataset.data_vars)},
        )

    # 额外维（forecast 的 lead_step）没法用两列 CSV 表达：`reset_index` 会产出
    # 重复时间戳，下游会报"时间列存在重复时间戳"。这里提前拒绝并指路。
    extra_dims = [name for name in dataset[variable].dims if name not in (obj_dim, time_dim)]
    if extra_dims:
        raise HydroError(
            'INVALID_INPUT',
            '变量 "%s" 还有额外维度 %s，无法物化成两列时序。' % (variable, ', '.join(extra_dims)),
            {
                'hint': '预报类数据请用 hydro_series {action:"read_forecast"} 读；'
                        '或者用 path 形态自己把某个 lead 步裁出来。',
            },
        )
    series = dataset[variable].sel({obj_dim: basin_id})

    # 上游对"区间没有交集"不抛错，而是返回带 NaN 的整段（甚至把范围外的日期也带进来）。
    # 直接落 CSV 会让下游把"没有数据"算成"数据全缺测"，所以在这里裁到真实交集，
    # 并明确区分"一点都不重叠"（报错）与"部分重叠"（裁剪 + warning）。
    available = _time_bounds(series, variable)
    requested = (str(time_range[0]), str(time_range[1]))
    if available is not None:
        start = max(requested[0][:10], available[0][:10])
        end = min(requested[1][:10], available[1][:10])
        if start > end:
            raise HydroError(
                'INVALID_INPUT',
                '请求区间 %s ~ %s 与数据集 %s 的范围 %s ~ %s 没有交集。'
                % (requested[0], requested[1], params.get('datasetId') or '',
                   available[0], available[1]),
                {
                    'hint': '把 input.timeRange 改到数据集覆盖的时段内；'
                            'hydro_dataset {action:"status"} 能看到近似范围。',
                },
            )
        if start != requested[0][:10] or end != requested[1][:10]:
            trimmed = series.sel({time_dim: slice(start, end)})
            warnings.append(
                '请求区间 %s ~ %s 超出了数据集 %s 的范围 %s ~ %s，已裁剪到 %s ~ %s。'
                % (requested[0], requested[1], params.get('datasetId') or '',
                   available[0], available[1], start, end)
            )
            series = trimmed

    frame = series.to_dataframe().reset_index()
    times = _format_times_series(list(frame[time_dim]))
    values = frame[variable].to_numpy(dtype='float64', na_value=float('nan'))

    finite_mask = [value == value and value not in (float('inf'), float('-inf')) for value in values]
    if not times or not any(finite_mask):
        raise HydroError(
            'INVALID_INPUT',
            '物化结果没有任何有效数值（%d 行，全部缺测）。' % len(times),
            {
                'hint': '检查数据集的 %s 列是否真的写了数值；'
                        '也可用 hydro_inspect 直接看那份 CSV。' % variable,
            },
        )

    directory = os.path.dirname(out_path)
    if directory:
        # 并发物化同一 key 时两个进程会同时进来：exist_ok 是必须的，
        # 否则第二个直接 FileExistsError（真机 20 并发里踩到过）。
        os.makedirs(directory, exist_ok=True)
    # 临时文件名必须唯一：用同一个 `<out>.partial` 时后写者会把先写者的文件
    # 换走，先写者再 os.replace 就是 FileNotFoundError。
    handle_fd, tmp_path = tempfile.mkstemp(prefix='.materialize-', suffix='.partial', dir=directory or '.')
    try:
        with os.fdopen(handle_fd, 'w', encoding='utf-8', newline='') as handle:
            handle.write('time,value\n')
            for stamp, value in zip(times, values):
                if value != value or value in (float('inf'), float('-inf')):
                    handle.write('%s,\n' % stamp)
                else:
                    handle.write('%s,%s\n' % (stamp, repr(float(value))))
        os.replace(tmp_path, out_path)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise

    attrs = getattr(dataset[variable], 'attrs', None) or {}
    unit = str(attrs['units']) if 'units' in attrs else None
    expected_unit = params.get('expectedUnit')
    if isinstance(expected_unit, str) and expected_unit.strip() != '':
        # 用户声明的单位必须与上游实测一致：不一致还照做，convert 会静默按错单位
        # 换算（真机边界测试抓到的 P0——相差 14 倍且没有任何 warning）。
        declared = expected_unit.strip()
        if unit is not None and declared != unit:
            raise HydroError(
                'UNIT_MISMATCH',
                '声明的单位 %s 与该数据的实际单位 %s 不一致。' % (declared, unit),
                {
                    'hint': '去掉 input.unit 让插件用实测单位，或把 unit 改成 %s。' % unit,
                    'declared': declared,
                    'actual': unit,
                },
            )
        unit = declared
    finite = [float(item) for item in values if item == item and item not in (float('inf'), float('-inf'))]
    size = os.path.getsize(out_path)
    return {
        'path': out_path,
        'rows': len(times),
        'bytes': size,
        'timeUnit': time_unit,
        'unit': unit,
        'timeRange': [times[0], times[-1]] if times else None,
        'min': min(finite) if finite else None,
        'max': max(finite) if finite else None,
        'missingPct': round(100.0 * (len(times) - len(finite)) / len(times), 6) if times else None,
    }, warnings


CATALOG_OPS = {
    'catalog_object_ids': catalog_object_ids,
    'catalog_attributes': catalog_attributes,
    'catalog_area': catalog_area,
    'catalog_mean_prcp': catalog_mean_prcp,
    'catalog_station_info': catalog_station_info,
    'catalog_tg_info': catalog_tg_info,
    'catalog_crd_info': catalog_crd_info,
}

SERIES_OPS = {
    'series_read': series_read,
    'series_read_multi': series_read_multi,
    'materialize_vector': materialize_vector,
}

def dataset_survey(op, params):
    import importlib.util
    from pathlib import Path
    from types import SimpleNamespace

    spec = importlib.util.spec_from_file_location('_hydro_dataset_survey', Path(__file__).with_name('dataset_survey.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.ops = SimpleNamespace(
        HydroError=HydroError, mask_sentinels=mask_sentinels, _diag=_diag, _construct_reader=_construct_reader,
        _all_object_ids=_all_object_ids, _dataset_coverage=_dataset_coverage,
        _series_read_one=_series_read_one, _time_dim=_time_dim, _as_unit_map=_as_unit_map,
    )
    checks = {'dataset_basin_map': module.basin_map, 'dataset_basin_groups': module.basin_groups, 'dataset_integrity': module.integrity,
              'dataset_usability': module.usability}
    return checks[op](params)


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
    # 关键：上游会往 stdout `print()`（例如
    # "Successfully read from data cache: ..."）。信封协议要求 stdout 只有一行
    # JSON，所以执行期间把 sys.stdout 指向 stderr，真正的 stdout 留在信封上用。
    envelope_stream = sys.stdout
    sys.stdout = sys.stderr
    try:
        request = _read_request(argv)
        params = request.get('params') or {}
        if not isinstance(params, dict):
            raise HydroError('INVALID_INPUT', 'params 必须是对象。')
        op = params.get('op')
        if not isinstance(op, str) or op == '':
            raise HydroError('INVALID_INPUT', '缺少 params.op。')
        artifact_dir = request.get('artifactDir') or params.get('artifactDir')

        warnings = []
        if op in CATALOG_OPS:
            data, warnings = CATALOG_OPS[op](params)
        elif op in ('dataset_basin_map', 'dataset_integrity', 'dataset_usability'):
            if op == 'dataset_usability' and 'repairBasins' in params:
                if not isinstance(artifact_dir, str) or not artifact_dir:
                    raise HydroError('INVALID_INPUT', '缺少修复产物目录。')
                params['repairOutput'] = artifact_dir
            data, warnings = dataset_survey(op, params)
        elif op in SERIES_OPS:
            if not isinstance(artifact_dir, str) or artifact_dir == '':
                raise HydroError('INVALID_INPUT', '缺少 artifactDir（时序产物目录）。')
            data, warnings = SERIES_OPS[op](params, artifact_dir)
        else:
            raise HydroError(
                'INVALID_INPUT',
                '未知的 op "%s"。' % op,
                {'hint': '可用 op：%s' % ', '.join(sorted(list(CATALOG_OPS) + list(SERIES_OPS)))},
            )

        payload = {
            'ok': True,
            'schemaVersion': ENVELOPE_SCHEMA_VERSION,
            'data': data,
            'artifacts': [],
            'warnings': warnings,
        }
    except HydroError as error:
        sys.stdout = envelope_stream
        return _emit_failure(error, envelope_stream)
    except Exception as error:  # noqa: BLE001 - 兜底：任何异常都要输出失败信封
        sys.stdout = envelope_stream
        return _emit_failure(error, envelope_stream)
    sys.stdout = envelope_stream
    _emit(payload, envelope_stream)
    return 0


if __name__ == '__main__':
    sys.exit(main())
