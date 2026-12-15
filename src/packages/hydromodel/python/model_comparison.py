"""Numerical comparisons. Called only after an explicit confirmRun, never during static inspection."""
import hashlib
import json
import math
import random
import sys
from contextlib import contextmanager

import external_model as external
from hydrosystem.model_graph import daily
from hydrosystem.model_graph.semantic import read_graph

RTOL, ATOL = 1e-10, 1e-12
NATIVE_STATES = {'gr4j': ('S', 'R'), 'xaj': ('WU', 'WL', 'WD', 'S', 'FR', 'QI', 'QG')}
NATIVE_STATES['xaj_mz'] = NATIVE_STATES['xaj']


def _cases(specs, profile, supplied, frequency):
    rng = random.Random(20261214)
    cases = [('dry', 36, 0, .35), ('pulse', 60, 12, .5), ('short', 9, 3, .1),
             ('storm', 120, 30, .85), ('alternating', 180, 0, .7), ('seasonal', 420, 180, .25),
             ('random', 500, 365, None)]
    if profile == 'extended':
        cases += [('random', 3650 if i == 0 else 400, (0, 30, 180, 365)[i % 4], None) for i in range(30)]
    for index, (name, n, warm, fraction) in enumerate(cases):
        physical = {}
        for spec in specs:
            lo, hi = spec['min'], spec['max']
            value = lo + (hi - lo) * (rng.uniform(.025, .975) if fraction is None else fraction)
            physical[spec['name']] = value
        rain = []
        for i in range(n):
            if name == 'dry':
                x = 0
            elif name in ('pulse', 'short'):
                x = 65 if i in (0, warm-1, warm, n-2) else 0
            elif name == 'storm':
                x = 115 if i % 22 < 5 else 1
            elif name == 'alternating':
                x = 25 if i % 2 else 0
            elif name == 'seasonal':
                x = max(0, 18 * math.sin(i / 17))
            else:
                x = 0 if rng.random() < .55 else rng.uniform(0, 50)
            rain.append(float(x))
        pet = [0. if name == 'pulse' else 1. + (i % 6) for i in range(n)]
        yield f'{index+1}-{name}', rain, pet, warm, physical, 100.
    if supplied is not None:
        if not isinstance(supplied, dict) or supplied.get('timestep') != frequency:
            raise ValueError('补充对照序列必须声明与模型一致的 timestep。')
        rain, pet = supplied.get('precipitation'), supplied.get('potential_evapotranspiration')
        warm, area = supplied.get('warmupSteps', 0), supplied.get('basinArea', 100.)
        if (not isinstance(rain, list) or not isinstance(pet, list) or len(rain) != len(pet)
                or not 1 <= len(rain) <= 20000 or type(warm) is not int or not 0 <= warm < len(rain)
                or any(type(v) not in (int, float) or not math.isfinite(v) or v < 0 for v in rain + pet)
                or not external._finite_number(area) or area <= 0):
            raise ValueError('补充对照输入需要等长非负有限序列、合法预热步数和正面积。')
        values = supplied.get('parameters')
        if not isinstance(values, dict) or set(values) != {p['name'] for p in specs} or any(
                not external._finite_number(values[p['name']]) or not p['min'] <= values[p['name']] <= p['max']
                for p in specs):
            raise ValueError('请按模型清单提供全部范围内的物理参数。')
        yield 'user', rain, pet, warm, values, area


@contextmanager
def _capture(original, record):
    # Observe only the approved Python function at its streamflow.append line.
    line = (record.get('sourceMap') or {}).get('Q', {}).get('line')
    values = []
    if record['origin'] != 'daily-loop' or not line or record['sourceMap']['Q'].get('vector') or not hasattr(original.simulate, '__code__'):
        yield values
        return
    code = original.simulate.__code__
    names = {v['local']: k for k,v in record['sourceMap'].items() if 'local' in v}
    def observe(frame, event, arg):
        if frame.f_code is not code:
            return None
        if event == 'line' and frame.f_lineno == line:
            values.append({names[k]: float(v) for k, v in frame.f_locals.items() if k in names and
                           isinstance(v, (float, int))})
        return observe
    previous = sys.gettrace()
    sys.settrace(observe)
    try:
        yield values
    finally:
        sys.settrace(previous)


def _trajectory(record):
    program = read_graph(record['graph'])
    binding = record['binding']
    doc, forcing, attrs, constants = daily._binding(program, binding)
    name = external.entry_function(doc['execution']['entrypoint'])
    program.metadata['outputs'] = list(program.bindings)
    source, _ = daily.write_equation_functions(program, name)
    source += '\n\n' + daily._wrapper(program, binding, forcing, attrs, constants, name, trace=True)
    namespace = {}
    exec(compile(source, '<hydrosystem-equation-trace>', 'exec'), namespace)
    def run(rain, pet, area, params, warm):
        kwargs = {'warmup_steps': warm} if binding.get('warmup_index') else {}
        return namespace[name](dict(zip(external.FORCING, (rain, pet))), params, {'basin_area': area}, **kwargs)
    return run


def compare(params, record, simulator, identity):
    if identity and not identity['matched']:
        raise ValueError('本机源码与材料版本未匹配，无法核验。')
    files = daily.build(record['graph'], record['binding'])
    target = external.ExternalModel(dict(source=files[0]['text'], manifest=files[1]['text']))
    original = external.ExternalModel(params['bundle']) if 'bundle' in params else None
    if original is None and not identity:
        raise ValueError('需要已接入模型或已匹配的内置模型进行对照。')
    model = params.get('model')
    specs = target.details['parameters']
    bounds = {p['name']: (p['min'], p['max']) for p in specs}
    if original:
        if original.details['frequency'] != target.details['frequency']:
            raise ValueError('不能将不同时步的序列逐点比较。')
        reference = {p['name']: (p['min'], p['max']) for p in original.details['parameters']}
    else:
        from hydromodel.models.model_config import MODEL_PARAM_DICT
        reference = {k: tuple(v) for k, v in MODEL_PARAM_DICT[model]['param_range'].items()}
    if bounds != reference:
        raise ValueError('参数名称或范围与原始模型不一致。')
    profile = params.get('profile', 'standard')
    if profile not in ('standard', 'extended'):
        raise ValueError('profile 应为 standard 或 extended。')
    frequency = record['graph']['timestep']
    summary = dict(profile=profile, timestepUnit=frequency, selfCheck=record['origin'] == 'bundle',
                   passed=True, cases=0, comparedSteps=0, maxError=0., variables={}, scenarios=[],
                   tolerance=dict(relative=RTOL, absolute=ATOL), seed=20261214)
    trajectory = _trajectory(record) if model in NATIVE_STATES or record['origin'] == 'daily-loop' else None
    if params.get('comparison') is not None:
        summary['inputDigest'] = hashlib.sha256(json.dumps(params['comparison'], sort_keys=True).encode()).hexdigest()
    squared = 0.
    for case, rain, pet, warm, physical, area in _cases(specs, profile, params.get('comparison'), frequency):
        if model == 'gr4j' and case in ('1-dry', '2-pulse', '3-short'):
            physical['x4'] = {'1-dry': 2., '2-pulse': math.nextafter(2., 0.), '3-short': math.nextafter(2., 3.)}[case]
        try:
            actual = target.run(rain, pet, area, physical, warm)
            trace = trajectory(rain, pet, area, physical, warm) if trajectory else None
        except (ArithmeticError, ValueError, external.ContractError) as error:
            summary.update(passed=False, scenario=case, variable='streamflow', warmup=warm,
                           failure=str(error), parameters=physical)
            break
        native = {}
        local = []
        if original:
            with _capture(original, record) as local:
                expected = original.run(rain, pet, area, physical, warm)
        else:
            feed = dict(prcp=rain, pet=pet, flow=rain)
            if model in NATIVE_STATES:
                feed['_comparison'] = native
            expected = simulator(model, feed, physical, warm, {'1H':1,'1D':24,'1M':24,'1Y':24}[frequency])
        start = 0 if original else warm
        if len(actual) != len(expected) or len(actual) != len(rain):
            raise ValueError('原版和转换版输出长度不一致。')
        info = dict(name=case, warmup=warm, steps=len(rain)-start, maxError=0.)
        summary['scenarios'].append(info)
        summary['cases'] += 1

        def check(key, step, a, b):
            a, b = float(a), float(b)
            if not math.isfinite(a) or not math.isfinite(b):
                raise ValueError(f'{case} 第 {step+1} 步 {key} 非有限。')
            err = abs(a-b)
            stats = summary['variables'].setdefault(key, dict(count=0, maxError=0., maxRelative=0.))
            stats['count'] += 1
            stats['maxError'] = max(stats['maxError'], err)
            stats['maxRelative'] = max(stats['maxRelative'], err / max(ATOL, abs(a)))
            if not math.isclose(a, b, rel_tol=RTOL, abs_tol=ATOL) and summary['passed']:
                summary.update(passed=False, scenario=case, timestep=step, warmup=warm,
                               variable=key, expected=a, actual=b, parameters=physical)
            return err

        for i in range(start, len(rain)):
            err = check('streamflow', i, expected[i], actual[i])
            squared += err*err
            info['maxError'] = max(info['maxError'], err)
            summary['comparedSteps'] += 1
            if native:
                check('ET', i, native['ET'][i-start], trace[i]['ET'])
            if local and len(local) == len(rain):
                for name, value in local[i].items():
                    check(name, i, value, trace[i][name])
        if native:
            for key, value in zip(NATIVE_STATES[model], native['end'], strict=True):
                check(key, len(rain)-1, value, trace[-1][key])
        summary['maxError'] = max(summary['maxError'], info['maxError'])
    summary['rmse'] = math.sqrt(squared/summary['comparedSteps']) if summary['comparedSteps'] else None
    summary['scope'] = 'streamflow' if len(summary['variables']) <= 1 else 'streamflow+observables'
    summary['observations'] = ('逐步蒸散与每组期末库状态' if model in NATIVE_STATES else
                               '原函数逐步可见的同名标量' if len(summary['variables']) > 1 else '仅径流')
    return summary
