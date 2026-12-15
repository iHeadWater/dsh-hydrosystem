"""Calendar-aware model windows. Inputs and outputs are total depths per step."""
from datetime import date, timedelta

RATES = {'1H': 'mm/h', '1D': 'mm/d', '1M': 'mm/month', '1Y': 'mm/year'}
MINIMUM = {'1H': 24 * 365, '1D': 365, '1M': 12, '1Y': 2}
SOURCE = {'1H': 'h', '3H': '3h', '1D': 'D', '1M': 'MS', '1Y': 'YS'}


def frequency(params, adapter):
    if params.get('externalModel') is not None:
        return adapter.describe(params['externalModel']['manifest'])['frequency']
    if params.get('model') in ('xaj', 'xaj_mz') and str(params.get('timeUnit')).upper() == '1H':
        return '1H'
    return {'gr2m': '1M', 'gr1a': '1Y'}.get(params.get('model'), '1D')


def window(period, step, warm):
    start, end = map(date.fromisoformat, period)
    if type(warm) is not int or warm < 0 or start > end:
        raise ValueError('日期范围或预热步数无效。')
    if step in ('1M', '1Y'):
        after = end + timedelta(days=1)
        if start.day != 1 or after.day != 1 or (step == '1Y' and (start.month != 1 or after.month != 1)):
            raise ValueError('请按完整自然月或自然年设置时段，包含首日和末日。')
        year, month = divmod(start.year * 12 + start.month - 1 - warm * (12 if step == '1Y' else 1), 12)
        first = date(year, month + 1, 1)
    else:
        first = start - timedelta(days=(warm + 23) // 24 if step == '1H' else warm)
    return [first.isoformat(), period[1]]


def layout(times, source, target, period, warm, inferred_hours):
    import pandas as pd
    import numpy as np

    unit = str(source).upper()
    if unit in ('UNKNOWN', 'NONE', 'D', 'DAY', 'DAILY', '24H', '1DAY'):
        unit = {1: '1H', 3: '3H', 24: '1D'}.get(inferred_hours)
    if unit not in SOURCE or list(SOURCE).index(unit) > list(SOURCE).index(target):
        raise ValueError(f'无法从 {source} 生成 {target}。请选择同频或更细的连续序列。')
    first = pd.Timestamp(period[0])
    if target == '1H':
        first += pd.Timedelta(hours=(-warm) % 24)
    stop = pd.Timestamp(period[1]) + pd.Timedelta(days=1)
    raw = pd.DatetimeIndex(pd.to_datetime(times))
    if unit in ('1M','1Y'):
        raw = raw.to_period('M' if unit == '1M' else 'Y').start_time
    if not raw.is_monotonic_increasing or not raw.is_unique:
        raise ValueError('时间轴有重复或倒序记录。')
    expected = pd.date_range(first, stop, freq=SOURCE[unit], inclusive='left')
    indices = raw.get_indexer(expected)
    if not len(indices) or (indices < 0).any():
        missing = expected[indices < 0]
        raise ValueError(f'预热或计算时段缺少 {len(missing)} 个 {unit} 时间点，首个缺口为 {missing[0] if len(missing) else first}。')
    if np.count_nonzero((raw >= first) & (raw < stop)) != len(indices):
        raise ValueError('数据时间轴与声明的步长不一致。')
    output = pd.date_range(first, stop, freq=SOURCE[target], inclusive='left')
    starts = expected.get_indexer(output)
    if (starts < 0).any():
        raise ValueError('原始序列与目标时段边界不一致。')
    def hours(index):
        return (index.append(pd.DatetimeIndex([stop]))[1:] - index).total_seconds().to_numpy() / 3600
    return indices, hours(expected), output.strftime('%Y-%m-%d %H:%M:%S').tolist(), starts, hours(output), unit
