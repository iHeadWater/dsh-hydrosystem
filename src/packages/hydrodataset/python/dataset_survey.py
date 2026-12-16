"""Offline geometry and basin-by-basin data checks for the data workbench."""

import csv
import json
import math
import os
import sys
import time
from itertools import dropwhile
from pathlib import Path

VARS = ('precipitation', 'potential_evapotranspiration', 'streamflow')
CSV_READERS = ('selfmade', 'longterm')
ID_KEYS = ('basin_id', 'gauge_id', 'gage_id', 'station_id', 'hru_id', 'catchment_id', 'station', 'gauge', 'staid',
           'stationid', 'gaugeid', 'gageid', 'catch_id', 'basin', 'id')
CAMELS_PREFIX = 'basin_timeseries_v1p2_metForcing_obsFlow/basin_dataset_public_v1p2'
CAMELS_SHAPE = 'basin_set_full_res/HCDN_nhru_final_671.shp'
CAMELS_PRODUCTS = ('daymet', 'maurer', 'nldas')


def _file(path):
    return path.is_file() and path.stat().st_size > 0


def _camels_root(root):
    nested = root / 'CAMELS_US'
    return nested if (nested / 'camels_name.txt').is_file() or (nested / CAMELS_PREFIX).is_dir() else root


def _csv_rows(path, delimiter=',', comments=False):
    if not _file(path):
        return
    with path.open(encoding='utf-8-sig', newline='') as handle:
        lines = dropwhile(lambda line: not line.strip() or line.lstrip().startswith('#'), handle) if comments else handle
        yield from csv.DictReader(lines, delimiter=delimiter, skipinitialspace=delimiter == ' ')


def _id(row, camels=False):
    value = next((row[key] for key in ID_KEYS if row.get(key) not in (None, '')), None)
    value = str(value).strip() if value is not None else ''
    return value.zfill(8) if camels and value.isdigit() else value


def _number(value):
    try:
        value = float(value)
        return value if math.isfinite(value) else None
    except (ValueError, TypeError):
        return None


def _xy(lon, lat):
    lon, lat = _number(lon), _number(lat)
    if lon is not None and lat is not None and -180 <= lon <= 180 and -90 <= lat <= 90:
        return [round(lon, 5), round(lat, 5)]
    return None


def _value(row, keys):
    return next((row[key] for key in keys if row.get(key) not in (None, '')), None)


# 每个发行包选用一个原生水文分区字段。
_AUS_TABLE = 'CAMELS_AUS_Attributes&Indices_MasterTable.csv'
_BR_LOCATION = '01_CAMELS_BR_attributes/camels_br_location.txt'
_IND_NAMES = 'attributes_csv/camels_ind_name.csv'
_LAMAH_GAUGES = 'D_gauges/1_attributes/Gauge_attributes.csv'
_ESTREAMS_GAUGES = 'streamflow_gauges/estreams_gauging_stations.csv'
_BASIN_REGION_TABLES = {
    'camels_us': (('camels_name.txt',), ';', 'huc_02', 'huc_02'),
    'camels_aus': (('CAMELS_AUS/' + _AUS_TABLE, _AUS_TABLE, 'CAMELS_AUS/04_attributes/' + _AUS_TABLE),
                   ',', 'drainage_division', 'drainage_division'),
    # CAMELS-BR 1.2 移除了 gauge_region，只显示旧版确实提供的分区。
    'camels_br': (('CAMELS_BR/1.1/' + _BR_LOCATION, 'CAMELS_BR/' + _BR_LOCATION, _BR_LOCATION,
                   'CAMELS_BR/01_CAMELS_BR_attributes/' + _BR_LOCATION), ' ', 'river_region', 'gauge_region'),
    'camels_ind': (('CAMELS_IND/' + _IND_NAMES, 'CAMELS_IND/*/' + _IND_NAMES, _IND_NAMES),
                   ',', 'river_basin', 'river_basin'),
    'lamah_ce': (('LamaHCE/' + _LAMAH_GAUGES, 'LamaHCE/2_LamaH-CE_daily/' + _LAMAH_GAUGES,
                  'LamaHCE/1_LamaH-CE_daily_hourly/' + _LAMAH_GAUGES, _LAMAH_GAUGES), ';', 'river_region', 'region'),
    'estreams': (('EStreams/' + _ESTREAMS_GAUGES, 'EStreams/EStreams/' + _ESTREAMS_GAUGES,
                  'EStreams/EStreams/EStreams/' + _ESTREAMS_GAUGES, _ESTREAMS_GAUGES),
                  ',', 'watershed_group', 'watershed_group'),
}
_HUC2_NAMES = dict(zip((f'{index:02d}' for index in range(1, 19)), (
    'New England', 'Mid-Atlantic', 'South Atlantic-Gulf', 'Great Lakes', 'Ohio', 'Tennessee',
    'Upper Mississippi', 'Lower Mississippi', 'Souris-Red-Rainy', 'Missouri', 'Arkansas-White-Red',
    'Texas-Gulf', 'Rio Grande', 'Upper Colorado', 'Lower Colorado', 'Great Basin', 'Pacific Northwest', 'California',
)))


def basin_groups(params):
    reader = params['reader']
    table = _BASIN_REGION_TABLES.get(reader)
    if table is None:
        return {'groups': []}, []
    patterns, delimiter, field, column = table
    root = Path(params['uri'])
    camels_us = reader == 'camels_us'
    if camels_us:
        root = _camels_root(root)
    ids = set(params['basinIds'])
    membership = {}
    files = dict.fromkeys(path for pattern in patterns for path in sorted(root.glob(pattern)))
    for path in files:
        try:
            for row in _csv_rows(path, delimiter, comments=True):
                row = {key.strip().lower(): value for key, value in row.items() if key}
                # EStreams 的 basin_id 对应它自己的时序编号，gauge_id 是原站号。
                basin = _id(row, camels_us)
                if basin not in ids:
                    continue
                value = (row.get(column) or '').strip()
                if not value or value.lower() in ('na', 'nan', 'n/a', 'null', 'none', '-', '-999'):
                    continue
                membership.setdefault(basin, value.zfill(2) if camels_us and value.isdigit() else value)
        except (OSError, UnicodeError, csv.Error):
            continue
    options = {}
    for basin, value in membership.items():
        options.setdefault(value, []).append(basin)
    values = []
    for value, members in sorted(options.items()):
        name = _HUC2_NAMES.get(value) if camels_us else None
        values.append({'value': value, 'label': f'{value} · {name}' if name else value, 'ids': sorted(members)})
    return {'groups': [{'field': field, 'options': values}] if values else []}, []


def _attributes(row, local_area=False):
    name = _value(row, ('gauge_name', 'station_name', 'basin_name', 'name'))
    area = _number(_value(row, ('area_gages2', 'area_km2', 'area_geospa_fabric', 'catchment_area')))
    if area is None and local_area:
        area = _number(row.get('area'))
    lon = _value(row, ('gauge_lon', 'gauge_longitude', 'gage_lon', 'station_lon', 'longitude', 'lon', 'lon_cen', 'gauge_long'))
    lat = _value(row, ('gauge_lat', 'gauge_latitude', 'gage_lat', 'station_lat', 'latitude', 'lat', 'lat_cen'))
    return {key: value for key, value in {
        'name': str(name)[:200] if name is not None else None, 'area': area if area and area > 0 else None,
        'point': _xy(lon, lat),
    }.items() if value is not None}


def _geodata_files(root):
    for directory, dirs, files in os.walk(root):
        dirs[:] = sorted(name for name in dirs if not name.startswith('.') and name.lower() not in {
            '__macosx', 'timeseries', 'time_series', 'usgs_streamflow', 'basin_mean_forcing',
        } and not name.lower().startswith(('basin_timeseries', 'model_output')))
        if len(Path(directory).relative_to(root).parts) >= 4:
            dirs.clear()
        for name in sorted(files):
            path = Path(directory) / name
            if path.suffix.lower() in ('.shp', '.geojson') and _file(path) and path.is_relative_to(root):
                yield path


def _source_geometry(path):
    import shapefile
    from pyproj import CRS, Transformer, network
    from shapely.geometry import shape
    from shapely.ops import transform

    if path.suffix.lower() == '.geojson':
        if path.stat().st_size > 64 * 1024 * 1024:
            return
        document = json.loads(path.read_text(encoding='utf-8-sig'))
        if document.get('type') != 'FeatureCollection' or document.get('crs'):
            return
        for feature in document['features']:
            if feature.get('geometry'):
                yield {'id': feature.get('id'), **(feature.get('properties') or {})}, shape(feature['geometry'])
        return

    projection = path.with_suffix('.prj')
    if not _file(projection):
        return
    network.set_network_enabled(False)
    transformer = Transformer.from_crs(CRS.from_wkt(projection.read_text(encoding='utf-8-sig')),
                                      'EPSG:4326', always_xy=True)
    with shapefile.Reader(str(path)) as reader:
        for item in reader.iterShapeRecords():
            row = item.record.as_dict()
            raw = item.shape
            if raw.shapeType == shapefile.NULL:
                continue
            geometry = shape(raw.__geo_interface__)
            yield row, transform(transformer.transform, geometry)


def basin_map(params):
    root = Path(params['uri'])
    camels = params['reader'] == 'camels_us'
    base = _camels_root(root) if camels else root
    features = {}
    sources = []
    tables = [(base / name, ';') for name in ('camels_name.txt', 'camels_topo.txt')] if camels else [
        (base / 'attributes' / 'attributes.csv', ','), (base / 'attributes.csv', ','),
    ]
    if not camels:
        tables.extend((path, ';' if path.suffix == '.txt' else ',') for path in sorted(base.glob('camels_*'))
                      if path.suffix in ('.txt', '.csv') and any(word in path.stem for word in ('topo', 'name', 'location')))
        if params['reader'] == 'camels_gb':
            tables.extend((path, ',') for path in base.glob('**/CAMELS_GB_location_attributes.csv'))
    for path, delimiter in tables:
        try:
            for row in _csv_rows(path, delimiter):
                row = {key.lower(): value for key, value in row.items() if key}
                basin = _id(row, camels)
                if basin:
                    features.setdefault(basin, {'id': basin}).update(_attributes(row, params['reader'] in CSV_READERS))
            if _file(path):
                sources.append(path.name)
        except (OSError, UnicodeError, csv.Error):
            continue

    missing_geometry = set(features)
    paths = [base / CAMELS_SHAPE] if camels else _geodata_files(base)
    for path in paths:
        if not _file(path):
            continue
        added = False
        try:
            for row, geometry in _source_geometry(path):
                row = {key.lower(): value for key, value in row.items()}
                basin = _id(row, camels)
                if not basin or geometry.is_empty or (missing_geometry and basin not in missing_geometry):
                    continue
                if not missing_geometry and not any(word in path.name.lower() for word in
                                                    ('basin', 'catchment', 'watershed', 'station', 'gauge', 'gage')):
                    continue
                feature = features.setdefault(basin, {'id': basin})
                attributes = _attributes(row)
                for key, value in attributes.items():
                    feature.setdefault(key, value)
                if geometry.geom_type == 'Point' and not feature.get('point'):
                    position = _xy(geometry.x, geometry.y)
                    if position:
                        feature['point'] = position
                        added = True
                if geometry.geom_type not in ('Polygon', 'MultiPolygon') or feature.get('polygons'):
                    continue
                # Generalize below display resolution, keeping each basin's original outline and holes.
                simplified = geometry.simplify(0.002 if camels else 0.001, preserve_topology=True)
                polygons = simplified.geoms if simplified.geom_type == 'MultiPolygon' else [simplified]
                outlines = []
                for polygon in polygons:
                    rings = []
                    for ring in (polygon.exterior, *polygon.interiors):
                        values = [_xy(x, y) for x, y, *_ in ring.coords]
                        if len(values) >= 4 and all(values):
                            rings.append(values)
                    if rings:
                        outlines.append(rings)
                if outlines:
                    feature['polygons'] = outlines
                    if not feature.get('point'):
                        point = simplified.representative_point()
                        feature['point'] = _xy(point.x, point.y)
                    added = True
        except (OSError, ValueError, RuntimeError, ImportError):
            pass
        except Exception as error:
            # A malformed layer does not invalidate trusted points or any other layer.
            ops._diag('流域图层 %s 无法读取：%s' % (path.name, error))
        if added:
            sources.append(path.name)
    return {'sources': sources, 'features': [feature for feature in features.values()
                                             if feature.get('point') or feature.get('polygons')]}, []


def _named_files(directory, suffix):
    paths = sorted(directory.glob('*/*' + suffix))
    result = {}
    for path in paths:
        if _file(path):
            result.setdefault(path.name.removesuffix(suffix), path)
    return result


def _camels_inventory(base):
    folder = base / CAMELS_PREFIX
    products = {
        'streamflow': _named_files(folder / 'usgs_streamflow', '_streamflow_qc.txt'),
    }
    for product in CAMELS_PRODUCTS:
        products['forcing/' + product] = _named_files(folder / 'basin_mean_forcing' / product,
                                                       '_lump_' + ('cida' if product == 'daymet' else product) + '_forcing_leap.txt')
        directory = base / ('basin_timeseries_v1p2_modelOutput_' + product)
        products['model-output/' + product] = _named_files(
            directory / ('model_output_' + product) / 'model_output' / 'flow_timeseries' / product,
            '_05_model_output.txt',
        )
    return products


def _camels_ids(base):
    return sorted({_id({str(key).lower(): value for key, value in row.items()}, True)
                   for row in _csv_rows(base / 'camels_name.txt', ';')} - {''})


def _safe_id(basin):
    return basin not in ('', '.', '..') and not any(char in basin for char in ('/', '\\', '\x00'))


def _local_catalog(root, params):
    ids = sorted({_id({str(key).lower(): value for key, value in row.items()})
                  for row in _csv_rows(root / 'attributes' / 'attributes.csv')} - {''})
    units = params.get('timeUnits') or sorted(path.name for path in (root / 'timeseries').glob('*') if path.is_dir())
    return ids, units


def integrity(params):
    root = Path(params['uri'])
    missing = []
    if params['reader'] == 'camels_us':
        base = _camels_root(root)
        ids = _camels_ids(base)
        expected = 671  # NCAR CAMELS US, 671 published watershed boundaries and attribute records.
        present = len(ids)
        inventory = _camels_inventory(base)
        for name in ('name', 'topo', 'clim', 'hydro', 'soil', 'geol', 'vege'):
            relative = 'camels_%s.txt' % name
            attribute_ids = {_id(row, True) for row in _csv_rows(base / relative, ';')}
            if not _file(base / relative):
                missing.append(relative)
            elif ids:
                missing.extend('%s · %s' % (relative, basin) for basin in ids if basin not in attribute_ids)
        for extension in ('.shp', '.shx', '.dbf', '.prj'):
            path = Path(CAMELS_SHAPE).with_suffix(extension)
            if not _file(base / path):
                missing.append(path.as_posix())
        for group, available in inventory.items():
            if not available:
                missing.append(group)
            else:
                missing.extend('%s · %s' % (group, basin) for basin in ids if basin not in available)
        scope = 'camels-us'
    elif params['reader'] in CSV_READERS:
        ids, units = _local_catalog(root, params)
        expected = len(ids) if ids else None
        present = 0
        if not ids:
            missing.append('attributes/attributes.csv · basin_id')
        if not units:
            missing.append('timeseries/<timeUnit>')
        for unit in units:
            path = root / 'timeseries' / (unit + '_units_info.json')
            try:
                units_info = json.loads(path.read_text(encoding='utf-8-sig'))
                if not isinstance(units_info, dict) or not units_info:
                    missing.append('timeseries/' + path.name)
            except (OSError, ValueError):
                missing.append('timeseries/' + path.name)
        for basin in ids:
            absent = [unit for unit in units if not _safe_id(basin) or
                      not _file(root / 'timeseries' / unit / (basin + '.csv'))]
            missing.extend('timeseries/%s/%s.csv' % (unit, basin) for unit in absent)
            present += int(bool(units) and not absent)
        scope = 'local'
    else:
        return {'status': 'unverified', 'scope': 'release-unknown', 'expected': None,
                'present': None, 'missing': [], 'missingCount': 0}, []
    status = 'incomplete' if missing or expected != present else 'complete'
    return {'status': status, 'scope': scope, 'expected': expected, 'present': present,
            'missing': missing, 'missingCount': len(missing)}, []


def _date_index(frame, columns):
    import pandas as pd
    frame.index = pd.DatetimeIndex(pd.to_datetime(
        dict(zip(('year', 'month', 'day'), (frame[column] for column in columns))), errors='coerce'))
    return frame


def _read_named_series(path, columns, dates, **kwargs):
    import pandas as pd

    wanted = {column.lower() for column in (*columns.values(), *dates)}
    frame = pd.read_csv(path, usecols=lambda name: name.lower() in wanted, **kwargs)
    frame.columns = frame.columns.str.lower()
    frame = _date_index(frame, [column.lower() for column in dates])
    return {name: frame[column.lower()] for name, column in columns.items() if column.lower() in frame}


def _read_camels_series(basin, inventory, variables=VARS):
    import pandas as pd

    data = {}
    forcing = {'precipitation': 'prcp(mm/day)', 'day_length': 'dayl(s)', 'solar_radiation': 'srad(w/m2)',
               'snow_water_equivalent': 'swe(mm)', 'temperature_max': 'tmax(c)',
               'temperature_min': 'tmin(c)', 'vapor_pressure': 'vp(pa)'}
    modeled = {'potential_evapotranspiration': 'PET', 'evapotranspiration': 'ET'}
    for location, columns, dates, skiprows in (
        ('forcing/daymet', forcing, ['Year', 'Mnth', 'Day'], 3),
        ('model-output/daymet', modeled, ['YR', 'MNTH', 'DY'], 0),
    ):
        chosen = {name: columns[name] for name in variables if name in columns}
        path = inventory[location].get(basin)
        if chosen and path:
            data.update(_read_named_series(path, chosen, dates, sep=r'\s+', skiprows=skiprows))
    if 'streamflow' in variables:
        path = inventory['streamflow'].get(basin)
        if path:
            flow = pd.read_csv(path, sep=r'\s+', header=None, usecols=[1, 2, 3, 4])
            data['streamflow'] = _date_index(flow, [1, 2, 3])[4]
    return _select_series(data, variables)


def _select_series(data, variables):
    missing = [name for name in variables if name not in data]
    return (None, missing) if missing else ([data[name] for name in variables], [])


def _model_step_count(usable, index, freq, model_step):
    """Count target-step windows whose every source step is usable.

    当模型步长比数据步长粗时，率定端按完整目标段累加（见 model_run.load_inputs）：
    段内任一源步缺测，整段结果就是 NaN。判断「够不够最少步数」因此要按目标步数算，
    不能拿源步数去比模型步的最小值。
    """
    import pandas as pd

    target = {'1H': 'h', '1D': 'D', '1M': 'MS', '1Y': 'YS'}.get(str(model_step or '').upper())
    if target is None or target == freq or len(index) == 0:
        return int(usable.sum())
    good = pd.Series(usable.astype(bool), index=index)
    present = pd.Series(1, index=index, dtype=int)
    full = pd.date_range(index[0], index[-1], freq=freq)
    expected = pd.Series(1, index=full, dtype=int).resample(target).sum()
    grouped = good.resample(target).min().reindex(expected.index, fill_value=False).astype(bool)
    counts = present.resample(target).sum().reindex(expected.index, fill_value=0)
    return int((grouped & (counts == expected)).sum())


def _measure(series, freq, period, optional=(), variables=VARS, save_repair=None, *,
             check_edges=False, allow_negative_flow=False, minimum_steps=1, model_step=None):
    import numpy as np
    import pandas as pd

    if period:
        start, end = map(pd.Timestamp, period)
        if freq in ('h', '3h'):
            end += pd.Timedelta(hours=23)
    cleaned = []
    duplicate = invalid_time = out_of_order = 0
    nonnegative = set(VARS) | {'solar_radiation', 'snow_water_equivalent', 'vapor_pressure', 'day_length'}
    for name, data in zip(variables, series):
        invalid_time += int(data.index.isna().sum())
        data = data.loc[~data.index.isna()]
        timestamps = data
        if period:
            timestamps = data.loc[(data.index >= start) & (data.index <= end)]
        duplicate += int(timestamps.index.duplicated().sum())
        out_of_order += int((timestamps.index[1:] < timestamps.index[:-1]).sum())
        data = data.loc[~data.index.duplicated(keep='first')].sort_index()
        values, _ = ops.mask_sentinels(pd.to_numeric(data, errors='coerce').to_numpy(),
                                       repeated_negative=name in nonnegative)
        cleaned.append(pd.Series(values, index=data.index))
    if not all(len(data) for data in cleaned):
        return {'status': 'blocked', 'reason': 'empty'}
    if not period:
        start = max(data.index.min() for data in cleaned)
        end = min(data.index.max() for data in cleaned)
    if start > end:
        return {'status': 'blocked', 'reason': 'empty'}
    grid_start = start
    if period and freq == '8D':
        interval = pd.Timedelta(days=8)
        anchor = min(data.index.min() for data in cleaned)
        grid_start = start + (anchor - start) % interval
    index = pd.date_range(grid_start, end, freq=freq)
    if not len(index) or len(index) > 2_000_000:
        return {'status': 'blocked', 'reason': 'time-grid'}
    arrays = np.stack([data.reindex(index).to_numpy() for data in cleaned])
    off_grid = sum(len(data.loc[start:end].index.difference(index)) for data in cleaned)
    finite = np.isfinite(arrays)
    bounds = [(data.index.min(), data.index.max()) for data in cleaned]
    outside = [int(((index < first) | (index > last)).sum()) for first, last in bounds]
    coverage = {name: [first.date().isoformat(), last.date().isoformat()]
                for name, (first, last), count in zip(variables, bounds, outside) if count}
    negative = finite & (arrays < 0) & np.array([name in nonnegative for name in variables])[:, None]
    if allow_negative_flow and 'streamflow' in variables:
        negative[variables.index('streamflow')] = False
    valid = finite & ~negative
    # 结构性缺测的可选变量（如 CAMELS-CH 观测版不提供 PET 时序，只有静态属性 pet_mean）：
    # 整列没有任何有效值时不判死整个流域，只按其余变量评估可用性，并降级为 review 说明限制。
    optional_missing = [name for vi, name in enumerate(variables)
                        if name in optional and not np.isfinite(cleaned[vi].to_numpy()).any()]
    required = [vi for vi, name in enumerate(variables) if name not in optional_missing]
    usable = valid[required].all(axis=0) if required else valid.all(axis=0)
    paired = int(usable.sum())
    if check_edges:
        edges = []
        # 每小时 / 3 小时的数据按「整天完整」判断端点：模型按天聚合时，
        # 缺几个小时的当天不能算可用，否则按日期修剪出的窗口仍会在 layout 处失败。
        day_index = index
        day_masks = None
        if freq in ('h', '3h'):
            day_index = pd.DatetimeIndex(sorted(set(index.normalize())))
            day_masks = [pd.Series(mask, index=index).groupby(index.normalize()).all()
                         .reindex(day_index, fill_value=False).to_numpy() for mask in valid]
        for vi, (name, mask) in enumerate(zip(variables, valid)):
            units = day_masks[vi] if day_masks is not None else mask
            positions = np.flatnonzero(units)
            if len(positions) and positions[0] == 0 and positions[-1] == len(day_index) - 1:
                continue
            edges.append({'variable': name,
                          'start': day_index[positions[0]].date().isoformat() if len(positions) else None,
                          'end': day_index[positions[-1]].date().isoformat() if len(positions) else None,
                          'missingStart': not len(positions) or positions[0] > 0,
                          'missingEnd': not len(positions) or positions[-1] < len(day_index) - 1})
        counted = _model_step_count(usable, index, freq, model_step) if model_step else paired
        if not paired or edges:
            return {'status': 'insufficient', 'reason': 'coverage', 'edges': edges, 'steps': len(index), 'usableSteps': paired}
        if counted < minimum_steps:
            return {'status': 'insufficient', 'reason': 'too-few-steps', 'steps': len(index),
                    'usableSteps': counted, 'minimumSteps': minimum_steps}
        if paired < len(index) or duplicate or invalid_time or out_of_order or off_grid:
            return {'status': 'review', 'reason': 'gaps', 'steps': len(index), 'usableSteps': paired}
        return {'status': 'ready', 'steps': len(index), 'usableSteps': paired}
    days = (end - start).days + 1
    short_daily_window = freq == 'D' and days < 365
    status = 'blocked' if paired == 0 else 'review' if (
        not valid.all() or duplicate or invalid_time or out_of_order or off_grid or short_daily_window
        or optional_missing
    ) else 'ready'
    # 仅按日给出可直接重查的范围，时间轴未解决或存在缺列时先处理源数据。
    continuous = {}
    if (freq == 'D' and 0 < paired < len(index) and index[0] == index[0].normalize()
            and not (duplicate or invalid_time or out_of_order or off_grid or optional_missing)):
        edges = np.flatnonzero(np.diff(usable, prepend=False, append=False))
        starts, stops = edges[::2], edges[1::2]
        lengths = stops - starts
        longest = int(lengths.argmax())
        first, last = index[starts[longest]], index[stops[longest] - 1]
        continuous = {'continuousUsableRange': [first.date().isoformat(), last.date().isoformat()],
                      'continuousUsableSteps': int(lengths[longest])}
    # 缺测/负值的具体日期：每个变量最多取前 5 个样例，便于界面直接指出「哪天」出了问题，
    # 又不会让大流域（上万天）的报告膨胀。计数仍由 missing/negative 给出全量。
    missing_sample = {}
    negative_sample = {}
    for vi, name in enumerate(variables):
        miss_dates = index[~finite[vi]]
        neg_dates = index[negative[vi]]
        if len(miss_dates):
            missing_sample[name] = [d.date().isoformat() for d in miss_dates[:5]]
        if len(neg_dates):
            negative_sample[name] = [d.date().isoformat() for d in neg_dates[:5]]
    repair = {}
    if save_repair and not (duplicate or invalid_time or out_of_order or off_grid or optional_missing):
        repair = _repair_short_gaps(index, arrays, valid, variables, save_repair)
    timeline = {}
    if (freq == 'D' and index[0] == index[0].normalize() and
            not (duplicate or invalid_time or out_of_order or off_grid or optional_missing)):
        # Store runs of days by condition. 0 = valid, 1 = missing, 2 = invalid,
        # 3 = both. Off-grid or ambiguous time axes need fixing before plotting.
        quality = (~finite).any(axis=0).astype(np.uint8) + 2 * negative.any(axis=0).astype(np.uint8)
        starts = np.r_[0, np.flatnonzero(quality[1:] != quality[:-1]) + 1]
        if len(starts) <= 256:
            runs = zip(starts, np.r_[starts[1:], len(index)], quality[starts])
        else:
            # Bound report size for frequently alternating daily quality. Shade
            # dense bins as mixed whenever they contain more than one status.
            starts = np.arange(0, len(index), math.ceil(len(index) / 256))
            flags = np.bitwise_or.reduceat(1 << quality, starts)
            status = [{1: 0, 2: 1, 4: 2, 8: 3}.get(int(flag), 4) for flag in flags]
            runs = zip(starts, np.r_[starts[1:], len(index)], status)
        timeline = {'coverageRuns': [[int(start), int(stop), int(code)] for start, stop, code in runs]}
    return {'status': status, 'window': [start.date().isoformat(), end.date().isoformat()], 'steps': len(index),
            'usableSteps': paired, 'missing': dict(zip(variables, map(int, (~finite).sum(axis=1)))),
            'outsideCoverage': dict(zip(variables, outside)), 'coverageByVariable': coverage,
            'shortDailyWindow': short_daily_window, **continuous, **repair, **timeline,
            **({'reason': 'no-usable-steps'} if paired == 0 else {}),
            **({'optionalMissing': optional_missing} if optional_missing else {}),
            'negative': dict(zip(variables, map(int, negative.sum(axis=1)))),
            **({'missingSample': missing_sample} if missing_sample else {}),
            **({'negativeSample': negative_sample} if negative_sample else {}),
            'duplicate': duplicate, 'invalidTime': invalid_time, 'outOfOrder': out_of_order, 'offGrid': off_grid}


def _repair_short_gaps(index, values, valid, variables, save):
    import numpy as np
    import pandas as pd

    # Interpolate whole short runs only. Boundary gaps and long runs stay empty.
    repaired = np.where(valid, values, np.nan)
    changes = []
    remaining = []
    for column, name in enumerate(variables):
        missing = ~valid[column]
        edges = np.flatnonzero(np.diff(missing, prepend=False, append=False))
        for start, end in zip(edges[::2], edges[1::2]):
            boundary = start == 0 or end == len(index)
            if boundary or end - start > 3:
                reason = 'boundary' if boundary else 'long-gap'
                group = next((item for item in remaining if item['variable'] == name and item['reason'] == reason), None)
                if group is None:
                    group = {'variable': name, 'reason': reason, 'steps': 0, 'longest': 0}
                    remaining.append(group)
                group['steps'] += int(end - start)
                if end - start > group['longest']:
                    group['longest'] = int(end - start)
                    group['window'] = [index[start].isoformat(), index[end - 1].isoformat()]
                continue
            left, right = repaired[column, start - 1], repaired[column, end]
            # Use elapsed time, including uneven calendar steps.
            ratios = (index[start:end] - index[start - 1]) / (index[end] - index[start - 1])
            filled = left + (right - left) * ratios
            repaired[column, start:end] = filled
            for offset, value in enumerate(filled, start):
                changes.append((index[offset].isoformat(), name,
                                'invalid-negative' if np.isfinite(values[column, offset]) else 'missing',
                                float(value)))
    if changes:
        frame = pd.DataFrame(repaired.T, columns=variables)
        frame.index = index
        save(frame, changes)
    return {'filledValues': len(changes), 'remainingInvalidValues': int((~np.isfinite(repaired)).sum()),
            'remainingGaps': remaining}


def usability(params):
    output = params.get('repairOutput')
    if output:
        from zipfile import ZIP_DEFLATED, ZipFile

        with ZipFile(Path(output) / 'repaired-series.zip', 'w', compression=ZIP_DEFLATED) as archive:
            return _usability(params, archive)
    return _usability(params)


def _usability(params, archive=None):
    import pandas as pd

    root = Path(params['uri'])
    reader = params['reader']
    period = params.get('timeRange')
    variables = params.get('variables') or VARS
    selected_basin = params.get('basinId')
    selected_unit = params.get('timeUnit') if selected_basin is not None else None
    calibration = params.get('calibration')
    selected_ids = set(calibration['basins']) if calibration else None
    if calibration:
        selected_unit = calibration['timeUnit']
    results = []
    loaders = []
    if reader == 'camels_us':
        base = _camels_root(root)
        inventory = _camels_inventory(base)
        # The reader excludes three stations outside its supported CAMELS-US release.
        ids = sorted(set(_camels_ids(base)) | (set(inventory['streamflow']) -
                                             {'06775500', '06846500', '09535100'}))
        loaders.append(('1D', ids, lambda basin: _read_camels_series(basin, inventory, variables)))
    elif reader == 'camels_ch':
        release = params.get('camelsCh')
        if not release:
            raise ops.HydroError('INVALID_INPUT', '请先检查 CAMELS-CH 已解压的观测文件。')
        directory = Path(release['base']) / 'timeseries' / 'observation_based'
        sim_directory = Path(release['base']) / 'timeseries' / 'simulation_based'
        # CAMELS-CH 观测版 CSV 没有 PET 列（PET 只是静态属性 pet_mean，不是时序）。
        # 若发行版含 simulation_based 的 pet_sim 时序则读真值；否则置全 NaN，并由
        # _measure 的 optional 机制把「结构性缺 PET」降级为 review，而不是判死整个流域。
        obs_cols = {'precipitation': 'precipitation(mm/d)', 'streamflow': 'discharge_vol(m3/s)'}

        def load(basin):
            import numpy as np
            if not basin.isascii() or not basin.isdecimal():
                raise ValueError('Invalid CAMELS-CH basin identifier')
            file = directory / ('CAMELS_CH_obs_based_' + basin + '.csv')
            header = pd.read_csv(file, nrows=0).columns
            available = {column.split('(', 1)[0].strip(): column for column in header if column != 'date'}
            available.update(obs_cols)
            columns = {name: available[name] for name in variables
                       if name in available and available[name] in header}
            frame = pd.read_csv(file, usecols=['date', *set(columns.values())])
            frame.index = pd.DatetimeIndex(pd.to_datetime(frame['date'], errors='coerce'))
            data = {name: frame[column] for name, column in columns.items()}
            if 'potential_evapotranspiration' in variables:
                pet = pd.Series(np.nan, index=frame.index)
                sim_file = sim_directory / ('CAMELS_CH_sim_based_' + basin + '.csv')
                try:
                    sim = pd.read_csv(sim_file, usecols=['date', 'pet_sim(mm/d)'])
                    sim.index = pd.DatetimeIndex(pd.to_datetime(sim['date'], errors='coerce'))
                    pet = sim['pet_sim(mm/d)'].reindex(frame.index)
                except (OSError, ValueError):
                    # Some releases only include the observation files.
                    pass
                data['potential_evapotranspiration'] = pet
            return _select_series(data, variables)

        loaders.append(('1D', release['ids'], load, ('potential_evapotranspiration',)))
    elif reader in CSV_READERS:
        ids, units = _local_catalog(root, params)
        for unit in units:
            def load(basin, unit=unit):
                if not _safe_id(basin):
                    raise ValueError('Invalid basin identifier')
                data = pd.read_csv(root / 'timeseries' / unit / (basin + '.csv'))
                columns = [name for name in variables if name not in data.columns]
                if columns:
                    return None, columns
                data.index = pd.DatetimeIndex(pd.to_datetime(data['time'], errors='coerce', utc=True)).tz_convert(None)
                return [data[name] for name in variables], []
            loaders.append((unit, ids, load))
    else:
        obj = ops._construct_reader(params)
        if not hasattr(obj, 'read_object_ids') or not hasattr(obj, 'read_ts_xrdataset'):
            return {'status': 'unverified', 'reason': 'reader', 'total': 0, 'results': []}, []
        ids = sorted(set(ops._all_object_ids(obj)))
        selection = period or ops._dataset_coverage(obj)
        if not selection:
            return {'status': 'unverified', 'reason': 'time-range', 'total': len(ids), 'results': []}, []
        for unit in params.get('timeUnits') or ['1D']:
            def load(basin, unit=unit):
                read_period = selection
                if calibration and unit in ('1h', '3h'):
                    read_period = [selection[0], (pd.Timestamp(selection[1]) + pd.Timedelta(days=1)).date().isoformat()]
                raw = ops._series_read_one({**params, 'gageIds': [basin], 'variables': list(variables),
                                            'timeRange': read_period, 'timeUnit': unit}, 'read_ts', reader, obj)
                datasets = ops._as_unit_map(raw, unit)
                dataset = datasets.get(unit)
                if dataset is None and len(datasets) == 1:
                    dataset = next(iter(datasets.values()))
                if dataset is None:
                    return None, list(variables)
                missing = [name for name in variables if name not in dataset]
                if missing:
                    return None, missing
                time_key = ops._time_dim(dataset)
                if not time_key:
                    raise ValueError('Missing time coordinate')
                index = pd.DatetimeIndex(dataset[time_key].values)
                return [pd.Series(dataset[name].values.reshape(-1), index=index) for name in variables], []
            loaders.append((unit, ids, load))

    by_basin = {}
    targets = {tuple(item) for item in params.get('repairBasins', [])} if archive else None
    windows = {(basin, unit): window for basin, unit, window in params['auditWindows']} if 'auditWindows' in params else None
    intervals = {'1D': 'D', '1h': 'h', '3h': '3h', '8D': '8D', '1M': 'MS'}
    for loader in loaders:
        unit, ids, load = loader[0], loader[1], loader[2]
        if selected_unit is not None and unit != selected_unit:
            continue
        if selected_basin is not None:
            ids = (selected_basin,) if selected_basin in ids else ()
        optional = loader[3] if len(loader) > 3 else ()
        for basin in ids:
            if selected_ids is not None and basin not in selected_ids:
                continue
            if targets is not None and (basin, unit) not in targets:
                continue
            if windows is not None and (basin, unit) not in windows:
                continue
            by_basin.setdefault(basin, []).append((unit, intervals.get(unit), load, optional))
    total = len(by_basin)
    if selected_basin is not None and not total:
        raise ops.HydroError('INVALID_INPUT', '当前数据集清单中没有该流域与步长的组合。')
    last_report = float('-inf')
    counts = dict.fromkeys(('ready', 'review', 'blocked'), 0)
    for checked, (basin, checks) in enumerate(by_basin.items()):
        clock = time.monotonic()
        if clock - last_report >= 1.5:
            _progress(checked, total)
            last_report = clock
        statuses = []
        for unit, freq, load, optional in checks:
            def save_repair(frame, changes):
                from io import StringIO

                # Use generated filenames, with the basin ID recorded in the manifest.
                prefix = 'basin-%06d' % len(results)
                archive.writestr(prefix + '-series.csv', frame.to_csv(index_label='time'))
                log = StringIO()
                writer = csv.writer(log)
                writer.writerow(['time', 'variable', 'reason', 'replacement'])
                writer.writerows(changes)
                archive.writestr(prefix + '-changes.csv', log.getvalue())

            try:
                series, missing = load(basin)
                if missing:
                    row = {'status': 'blocked', 'reason': 'variables', 'missingVariables': missing}
                elif freq is None:
                    row = {'status': 'blocked', 'reason': 'time-grid'}
                elif calibration:
                    step = calibration['modelStep']
                    minimum = {'train': {'1Y': 2, '1M': 12}.get(step, 30),
                               'validation': 1 if step in ('1M', '1Y') else 30}
                    checks = [{'phase': phase, 'window': window,
                               **_measure(series, freq, window, optional, variables, check_edges=True,
                                          allow_negative_flow=calibration.get('allowNegativeFlow', False),
                                          minimum_steps=minimum.get(phase, 1), model_step=step)}
                              for phase, window in calibration['phases'].items()]
                    rank = {'ready': 0, 'review': 1, 'insufficient': 2, 'blocked': 3}
                    status = max((item['status'] for item in checks), key=rank.get)
                    row = {'status': 'blocked' if status == 'insufficient' else status, 'phaseChecks': checks}
                else:
                    window = windows[(basin, unit)] if windows is not None else period
                    row = _measure(series, freq, window, optional, variables, save_repair if archive else None)
            except Exception as error:
                row = {'status': 'blocked', 'reason': 'read', 'message': str(error)[:240]}
            statuses.append(row['status'])
            if row.get('filledValues'):
                row['repairFile'] = 'basin-%06d-series.csv' % len(results)
            results.append({'id': basin, 'unit': unit, **row})
        status = 'blocked' if 'blocked' in statuses else 'review' if 'review' in statuses else 'ready'
        counts[status] += 1
    _progress(total, total)
    return {'status': 'checked' if total else 'unverified', 'total': total, 'counts': counts,
            'variables': list(variables), 'timeRange': period, 'results': results,
            **({'basinId': selected_basin} if selected_basin is not None else {})}, []


def _progress(done, total):
    print('HYDRO_DATA_AUDIT ' + json.dumps({'done': done, 'total': total}), file=sys.stderr, flush=True)
