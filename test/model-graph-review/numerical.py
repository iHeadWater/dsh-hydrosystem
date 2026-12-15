"""Independent native parity matrix. Run with hydromodel 0.4.0 and vendored code."""
import argparse
import csv
from copy import deepcopy
from dataclasses import asdict, dataclass
import hashlib
from importlib import import_module, metadata
import json
from pathlib import Path
import runpy
import sys
import warnings

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'vendor'), str(ROOT / 'src/packages/hydromodel/python')]
import external_model
from hydrosystem.model_graph import daily
from model_graph_bridge import dispatch, _catalog
from hydrosystem.model_graph.semantic import read_graph

TYPICAL = {
    'gr4j': {'x1': 350, 'x2': -1.5, 'x3': 90, 'x4': 2.7},
    'xaj': dict(zip('K B IM UM LM DM C SM EX KI KG CS L CI CG'.split(),
                    [.9, .25, .07, 15, 70, 75, .15, 20, 1.3, .3, .2, .4, 5.8, .7, .985])),
    'two-store': {'soil_capacity': 100, 'evap_factor': .7,
                  'percolation_fraction': .08, 'baseflow_fraction': .15},
}
SCENARIOS = ('zero', 'drought', 'constant', 'pulse', 'storm', 'extreme',
             'high-pet', 'zero-pet', 'alternating', 'random', 'trace-rain')
RTOL, ATOL = 1e-10, 1e-12


def forcing(pattern, n):
    rain = np.zeros(n)
    pet = np.full(n, 2.)
    if pattern == 'drought':
        rain[:min(4, n)] = 30
    elif pattern == 'constant':
        rain[:] = 12
    elif pattern == 'pulse':
        rain[n // 2] = 120
    elif pattern == 'storm':
        rain[n // 3:n // 3 + 5] = 150
    elif pattern == 'extreme':
        rain[n // 2:n // 2 + 2] = [2500] * min(2, n - n // 2)
    elif pattern == 'high-pet':
        rain[::5], pet[:] = 20, 35
    elif pattern == 'zero-pet':
        rain[::3], pet[:] = 8, 0
    elif pattern == 'alternating':
        rain[::2] = 28
    elif pattern == 'random':
        rng = np.random.default_rng(29181)
        rain = rng.gamma(1.2, 11, n) * (rng.random(n) > .35)
        pet = rng.uniform(0, 13, n)
    elif pattern == 'trace-rain':
        rain[:], pet[:] = 1e-13, 0
    return {'precipitation': rain, 'potential_evapotranspiration': pet}


def unwrap(files):
    bundle = external_model.prepare(files)
    doc = json.loads(bundle['manifest'])
    namespace = {}
    exec(compile(bundle['source'], '<generated model under test>', 'exec'), namespace)
    return bundle, doc, namespace[external_model.entry_function(doc['execution']['entrypoint'])]


def parameter_cases(name, graph):
    bounds = {k: graph['variables'][k]['bounds'] for k in TYPICAL[name]}
    rng = np.random.default_rng(9821)
    cases = [('typical', TYPICAL[name])]
    for label, f in [('min', 0), ('max', 1), ('near-min', 1e-8), ('near-max', 1 - 1e-8)]:
        cases.append((label, {k: lo + (hi - lo) * f for k, (lo, hi) in bounds.items()}))
    for i in range(32):
        values = {k: rng.uniform(*limits) for k, limits in bounds.items()}
        if name == 'xaj' and values['KI'] + values['KG'] >= 1:
            for k in ('KI', 'KG'):
                values[k] *= .7
        cases.append((f'random-{i:02}', values))
    if name == 'gr4j':
        for x4 in (np.nextafter(2., 0), 2., np.nextafter(2., 3)):
            cases.append((f'uh-x4-{x4!r}', {**TYPICAL[name], 'x4': float(x4), 'x2': 1.5}))
    if name == 'xaj':
        for ki, kg, lag in [(.5, .5, 1.8), (.65, .55, 5.8), (0., 0., 9.9)]:
            cases.append((f'xaj-branch-{ki}-{kg}-{lag}', {**TYPICAL[name], 'KI': ki, 'KG': kg, 'L': lag}))
    return cases


def native_model(name):
    if name == 'two-store':
        path = ROOT / 'examples/model-onboarding/two_store_daily.py'
        original = runpy.run_path(str(path))['two_store_daily']
        return (lambda f, p, w: (np.asarray(original(f, p, {})['streamflow']), {})), str(path), None
    module = import_module('hydromodel.models.' + name)
    config = import_module('hydromodel.models.model_config').MODEL_PARAM_DICT[name]
    versions = metadata.version('hydromodel')
    source = Path(module.__file__)
    sha = hashlib.sha256(source.read_bytes()).hexdigest()
    order = list(config['param_range'])
    assert versions == '0.4.0' and order == list(TYPICAL[name]), (versions, order)
    func = getattr(module, name)
    kwargs = {'name': name, 'param_config': {name: config}, 'normalized_params': False, 'return_state': True}
    if name == 'xaj':
        kwargs.update(source_type='sources', source_book='HF', time_interval_hours=24)
    state_names = ('S', 'R') if name == 'gr4j' else ('WU', 'WL', 'WD', 'S', 'FR', 'QI', 'QG')

    def run(f, p, w):
        drive = np.column_stack(list(f.values()))[:, None, :]
        params = np.array([[p[k] for k in order]], dtype=float)
        result = func(drive, params, warmup_length=w, **kwargs)
        prefix = func(drive[:w], params, warmup_length=0, **kwargs) if w else None
        flow, evap = (np.asarray(item).reshape(-1) for item in result[:2])
        if prefix:
            flow = np.r_[prefix[0].reshape(-1), flow]
            evap = np.r_[prefix[1].reshape(-1), evap]
        return flow, {'ET': evap, 'final': {k: float(v[0]) for k, v in zip(state_names, result[2:])},
                      'warmup_final': {k: float(v[0]) for k, v in zip(state_names, prefix[2:])} if prefix else {}}
    return run, str(source), sha


def trace(bundle, doc, graph, inputs, physical, warmup):
    program = read_graph(graph)
    binding = doc['conversion']['binding']
    name = external_model.entry_function(doc['execution']['entrypoint'])
    _, forcings, attrs, constants = daily._binding(program, binding)
    wrapper = daily._wrapper(program, binding, forcings, attrs, constants, name, trace=True)
    namespace = {}
    exec(compile(bundle['source'] + '\n' + wrapper, '<generated trace>', 'exec'), namespace)
    options = {'warmup_steps': warmup} if 'warmup_index' in binding else {}
    return namespace[name](inputs, physical, {}, **options)


def mass_balance(trajectory, f, values):
    # Direct accounting from independent balances and the generated end-of-day states.
    soil, ground = 0., 0.
    residuals, state_diff = [], []
    for row, p, e in zip(trajectory, *f.values(), strict=True):
        actual_et = min(soil + p, values['evap_factor'] * e)
        soil_after_et = soil + p - actual_et
        spill = max(0, soil_after_et - values['soil_capacity'])
        recharge = (soil_after_et - spill) * values['percolation_fraction']
        base = (ground + recharge) * values['baseflow_fraction']
        new_soil = soil_after_et - spill - recharge
        new_ground = ground + recharge - base
        residuals.append(p - actual_et - row['Q'] - (row['soil_water'] + row['groundwater'] - soil - ground))
        state_diff.extend([abs(row['soil_water'] - new_soil), abs(row['groundwater'] - new_ground)])
        soil, ground = new_soil, new_ground
    return {'max_step_residual': max(map(abs, residuals)), 'total_residual': sum(residuals),
            'max_state_error': max(state_diff)}


@dataclass
class Metric:
    expected_n: int
    actual_n: int
    pass_strict: bool
    max_abs: float | None = None
    max_rel: float | None = None
    rmse: float | None = None
    sum_delta: float | None = None
    first_bad_t: int | None = None
    worst_t: int | None = None
    nan_ref: int = 0
    nan_actual: int = 0
    inf_ref: int = 0
    inf_actual: int = 0
    error: str = ''


def metrics(ref, arr, start):
    ref, arr = np.asarray(ref, dtype=float), np.asarray(arr, dtype=float)
    result = Metric(len(ref), len(arr), False,
                    nan_ref=int(np.isnan(ref).sum()), nan_actual=int(np.isnan(arr).sum()),
                    inf_ref=int(np.isinf(ref).sum()), inf_actual=int(np.isinf(arr).sum()))
    if ref.shape != arr.shape or not np.isfinite(ref).all() or not np.isfinite(arr).all():
        return result
    if not len(ref):
        result.pass_strict = True
        return result
    delta = arr - ref
    bad = np.flatnonzero(~np.isclose(arr, ref, rtol=RTOL, atol=ATOL))
    result.pass_strict = not bool(len(bad))
    result.max_abs = float(np.max(abs(delta)))
    # Relative error floor affects reporting only, never the strict comparison.
    result.max_rel = float(np.max(abs(delta) / np.maximum(abs(ref), ATOL)))
    result.rmse = float(np.sqrt(np.mean(delta**2)))
    result.sum_delta = float(np.sum(delta))
    result.first_bad_t = int(bad[0]) + start if len(bad) else None
    result.worst_t = int(np.argmax(abs(delta))) + start
    return result


def run_model(name, writer):
    original, path, sha = native_model(name)
    if name == 'two-store':
        files = [{'name': 'two_store_daily.py', 'text': Path(path).read_text()}]
        original_bundle = external_model.prepare(files)
        params = {'bundle': original_bundle}
        static = dispatch({'action': 'parse', **params}, None)
        graph = json.loads(static['material'])['graph']
    else:
        params = {'model': name}
        static = dispatch({'action': 'parse', **params}, None)
        graph = _catalog(name)['graph']
        assert static['identity']['matched'] and static['identity']['sha256'] == sha, static['identity']
    built = dispatch({'action': 'build', **params}, None)
    bundle, doc, generated = unwrap(built['files'])
    runtime = external_model.ExternalModel(bundle)
    recovered = dispatch({'action': 'parse', 'bundle': bundle}, None)
    rebuilt = dispatch({'action': 'build', 'bundle': bundle}, None)
    _, _, roundtrip = unwrap(rebuilt['files'])
    assert json.loads(recovered['material'])['graph'] == graph
    assert rebuilt['files'] == built['files']
    trace_bundle, trace_doc, trace_graph = bundle, doc, graph
    if name == 'two-store':
        trace_graph = deepcopy(graph)
        trace_graph['outputs'].extend(['soil_water', 'groundwater'])
        trace_bundle, trace_doc, _ = unwrap(daily.build(trace_graph, doc['conversion']['binding']))
    cases = parameter_cases(name, graph)
    matrix = [(s, n, w, 0) for s in SCENARIOS for n, w in
              ((1, 0), (4, 3), (30, 0), (30, 29), (365, 30), (1000, 180), (3650, 365))]
    matrix += [(s, n, w, i) for i in range(1, len(cases))
               for s, n, w in (('random', 365, 30), ('extreme', 30, 0), ('trace-rain', 30, 29))]
    summary = {'source': path, 'sha256': sha, 'identity': static.get('identity'),
               'scenarios': len(SCENARIOS), 'cases': len(matrix), 'parameter_sets': len(cases),
               'routes': {}, 'state': {}, 'warnings': {}, 'examples': [],
               'original_parameter_order': list(TYPICAL[name]),
               'generated_parameter_order': doc['parameter_order'],
               'structure_modules': [n['id'] for n in (static['view']['hydrology'] or {}).get('nodes', [])]}
    for scenario, length, warmup, ci in matrix:
        label, physical = cases[ci]
        f = forcing(scenario, length)
        wk = {'warmup_steps': warmup} if 'warmup_index' in doc['conversion']['binding'] else {}
        identity = dict(model=name, scenario=scenario, length=length, warmup=warmup, parameter_case=label,
                        parameters=json.dumps(physical, separators=(',', ':')))
        variants = {
            'B_generated': lambda: generated(f, physical, {}, **wk)['streamflow'],
            'C_external_model': lambda: runtime.run(*f.values(), 100., physical, warmup),
            'D_recovered_rebuilt': lambda: roundtrip(f, physical, {}, **wk)['streamflow'],
        }
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter('always')
            try:
                reference, states = original(f, physical, warmup)
                reference_error = ''
            except Exception as exc:
                reference, states, reference_error = [], {}, f'{type(exc).__name__}: {exc}'
        for warning in caught:
            key = str(warning.message)
            summary['warnings'][key] = summary['warnings'].get(key, 0) + 1
        for route, calculate in variants.items():
            stat = summary['routes'].setdefault(route, {'pass_cases': 0, 'max_abs': 0, 'max_rel': 0,
                'max_rmse': 0, 'max_sum_delta': 0, 'nan_inf': 0, 'errors': 0, 'segment_failures': {}})
            try:
                arr = np.asarray(calculate())
                err = reference_error
            except Exception as exc:
                arr = np.array([])
                err = f'{reference_error} {type(exc).__name__}: {exc}'.strip()
            complete = metrics(reference, arr, 0)
            actual_result = asdict(complete)
            actual_result['error'] = err
            if err:
                actual_result['pass_strict'] = False
            stat['errors'] += bool(err)
            stat['pass_cases'] += actual_result['pass_strict']
            if route == 'C_external_model' and not actual_result['pass_strict'] and len(summary['examples']) < 8:
                first = complete.first_bad_t
                summary['examples'].append({**identity, **actual_result,
                    'expected_at_first': float(reference[first]) if first is not None else None,
                    'actual_at_first': float(arr[first]) if first is not None else None})
            for segment, begin, end in [('all', 0, length), ('warmup', 0, warmup), ('scored', warmup, length)]:
                if segment != 'all' and end == begin:
                    continue
                row = actual_result if segment == 'all' else asdict(metrics(reference[begin:end], arr[begin:end], begin))
                if err:
                    row.update(pass_strict=False, error=err)
                writer.writerow({**identity, 'route': route, 'segment': segment, **row})
                counts = stat['segment_failures']
                counts[segment] = counts.get(segment, 0) + (not row['pass_strict'])
            for key, value in [('max_abs', complete.max_abs), ('max_rel', complete.max_rel),
                               ('max_rmse', complete.rmse), ('max_sum_delta', abs(complete.sum_delta or 0))]:
                if value is not None:
                    stat[key] = max(stat[key], value)
            if complete.max_abs == stat['max_abs'] and complete.max_abs:
                stat['worst_case'] = {**identity, **actual_result}
            stat['nan_inf'] += complete.nan_ref + complete.nan_actual + complete.inf_ref + complete.inf_actual
        if ci == 0 and scenario in ('random', 'extreme', 'constant', 'trace-rain') and not reference_error:
            trajectory = trace(trace_bundle, trace_doc, trace_graph, f, physical, warmup)
            if name == 'two-store':
                np.testing.assert_array_equal([row['Q'] for row in trajectory], arr)
                errors = mass_balance(trajectory, f, physical)
            else:
                errors = {'ET': float(np.max(abs(np.array([r['ET'] for r in trajectory]) - states['ET'])))}
                for field in ('final', 'warmup_final'):
                    for key, native in states[field].items():
                        i = -1 if field == 'final' else warmup - 1
                        errors[f'{field}.{key}'] = abs(trajectory[i][key] - native)
            for key, value in errors.items():
                summary['state'][key] = max(abs(value), summary['state'].get(key, 0))
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--model', choices=TYPICAL, action='append')
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    columns = ('model', 'scenario', 'length', 'warmup', 'parameter_case', 'parameters', 'route', 'segment')
    with (args.output / 'matrix.csv').open('w', newline='') as handle:
        writer = csv.DictWriter(handle, fieldnames=(*columns, *Metric.__dataclass_fields__))
        writer.writeheader()
        results = {}
        for name in args.model or TYPICAL:
            results[name] = run_model(name, writer)
            print(name, {k: v['pass_cases'] for k, v in results[name]['routes'].items()}, flush=True)
    (args.output / 'summary.json').write_text(json.dumps(results, ensure_ascii=False, indent=2) + '\n')
    if any(route['pass_cases'] != model['cases'] for model in results.values() for route in model['routes'].values()):
        raise SystemExit('Independent numerical comparison failed. See matrix.csv and summary.json.')


if __name__ == '__main__':
    main()
