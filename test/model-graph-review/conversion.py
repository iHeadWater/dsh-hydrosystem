"""Static conversion, ordinary models and benign edge cases. Prints JSON evidence."""
from copy import deepcopy
import json
from pathlib import Path
import runpy
import sys

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'vendor'), str(ROOT / 'src/packages/hydromodel/python')]
import external_model as external
from hydrosystem.model_graph import daily
from hydrosystem.model_graph.conversion import convert_model
from model_graph_bridge import dispatch, _catalog, _identity, _material
from numerical import TYPICAL, forcing, metrics, native_model, trace

LINEAR = '''def north_store(forcing, parameters, basin_attributes):
    fraction = parameters["fraction"]
    volume = 3.0
    result = []
    for rain, demand in zip(forcing["precipitation"], forcing["potential_evapotranspiration"], strict=True):
        volume += rain
        volume -= min(volume, demand)
        release = volume * fraction
        volume -= release
        result.append(release)
    return {"streamflow": result}
'''
TWO_NEW = '''def hillside(forcing, parameters, basin_attributes):
    fraction = parameters["fraction"]
    shallow = 2.0
    deep = 7.0
    result = []
    for liquid, demand in zip(forcing["precipitation"], forcing["potential_evapotranspiration"]):
        shallow += liquid
        shallow -= min(shallow, demand)
        overland = max(shallow - 22.0, 0.0)
        shallow -= overland
        seep = min(shallow * 0.08, 2.0)
        shallow -= seep
        deep += seep
        spring = deep * fraction
        deep -= spring
        result.append(overland + spring)
    return {"streamflow": result}
'''


def bundle_for(source, name, **changes):
    original = runpy.run_path(str(ROOT / 'examples/model-onboarding/two_store_daily.py'))['HYDROSYSTEM_MODEL']
    doc = deepcopy(original)
    doc['model'] = dict(id='audit-' + name.replace('_', '-'), name='测试·湿地 ' + name + ' <Ω>', type='conceptual', version='1.0')
    doc['execution']['entrypoint'] = 'model:' + name
    doc['parameters'] = {'fraction': {'unit': 'dimensionless', 'bounds': [0.1, 0.9]}}
    doc['parameter_order'] = ['fraction']
    doc['warmup']['recommended_steps'] = 0
    doc.update(changes)
    content = [{'name': 'model.py', 'text': source}, {'name': 'model.yaml', 'text': json.dumps(doc)}]
    return external.prepare(content)


def bridge(action, **kwargs):
    return dispatch({'action': action, **kwargs}, None)


def measure(source, label, expected_supported=True, **manifest):
    pair = bundle_for(source, label, **manifest)
    parsed = bridge('parse', bundle=pair)
    if not expected_supported:
        return {'status': parsed['status'], 'diagnostics': parsed.get('diagnostics')}
    content = bridge('build', bundle=pair)['files']
    generated = external.prepare(content)
    qin = forcing('alternating', 30)
    values = {'fraction': .4}
    flow = lambda model: external.ExternalModel(model).run(*qin.values(), 100, values, 0)
    expected, actual = flow(pair), flow(generated)
    return {'status': parsed['status'], 'equations': len(parsed['view']['equations']),
            'structure': parsed['view']['diagnostic'], 'first_4_ref': list(expected[:4]),
            'first_4_generated': list(actual[:4]), 'comparison': vars(metrics(expected, actual, 0)),
            'parameter_seeded_states': {name: info['initial'] for name, info in parsed['view']['variables'].items()
                                        if info['role'] == 'state' and isinstance(info['initial'], str)}}


def attempt(fn):
    try:
        return fn()
    except (ValueError, SyntaxError, TypeError, KeyError, external.ContractError) as exc:
        return {'error': str(exc)}


def roundtrips(graph):
    result = {}
    for target in ('python', 'formula', 'latex', 'graph'):
        payload = convert_model(graph, source_format='graph', target_format=target)
        source_format = 'formula' if target == 'latex' else target
        value = attempt(lambda: convert_model(payload, source_format=source_format, target_format='graph'))
        result[target] = {'equal': value == graph, **({'error': value['error']} if 'error' in value else {})}
    return result


def main():
    results = {}
    for name in ('gr4j', 'xaj'):
        graph = _catalog(name)['graph']
        _, path, _ = native_model(name)
        native_source = Path(path).read_text()
        results[name] = {'roundtrips': roundtrips(graph), 'identity': _identity(name),
            'source_exact': bridge('parse', source=native_source, sourceFormat='python')['origin'],
            'source_with_comment': attempt(lambda: bridge('parse', source=native_source + '\n# review\n',
                                                          sourceFormat='python').get('status'))}
    target = ROOT / 'examples/model-onboarding/two_store_daily.py'
    bundle = external.prepare([{'name': target.name, 'text': target.read_text()}])
    parsed = bridge('parse', bundle=bundle)
    results['two-store'] = roundtrips(json.loads(parsed['material'])['graph'])
    results['linear'] = measure(LINEAR, 'north_store')
    results['changed_two_store'] = measure(TWO_NEW, 'hillside')
    # A mapped alias is itself a mutable loop-carried variable in normal Python.
    carry = LINEAR.replace('        result.append(release)', '        fraction *= 0.5\n        result.append(release)')
    results['loop_carried_parameter_alias'] = measure(carry, 'north_store')
    collision = carry.replace('        release = volume * fraction',
                              '        fraction_state = fraction\n        release = volume * fraction_state')
    results['loop_carried_parameter_alias_collision'] = measure(collision, 'north_store')
    early = LINEAR.replace('    fraction = parameters', '    coefficient = parameters').replace(
        '        release = volume * fraction', '        coefficient *= 0.5\n        release = volume * coefficient')
    results['loop_carried_alias_first_read_in_augmented_assignment'] = measure(early, 'north_store')
    reset = LINEAR.replace('        volume += rain', '        fraction = 0.25\n        volume += rain')
    results['parameter_alias_overwritten_before_read'] = measure(reset, 'north_store')
    for case in ('loop_carried_parameter_alias', 'loop_carried_parameter_alias_collision',
                 'loop_carried_alias_first_read_in_augmented_assignment', 'parameter_alias_overwritten_before_read'):
        assert results[case]['comparison']['pass_strict'], results[case]
    assert results['loop_carried_parameter_alias']['parameter_seeded_states'] == {'fraction_state': 'fraction'}
    assert results['loop_carried_parameter_alias_collision']['parameter_seeded_states'] == {'fraction_state_': 'fraction'}
    assert results['loop_carried_alias_first_read_in_augmented_assignment']['parameter_seeded_states'] == {
        'coefficient_state': 'fraction',
    }
    assert results['parameter_alias_overwritten_before_read']['parameter_seeded_states'] == {}
    # The function uses an explicit split, while lowering treats the argument as unused.
    warm = LINEAR.replace('basin_attributes):', 'basin_attributes, *, warmup_steps=0):')
    results['unused_warmup_interface'] = measure(warm, 'north_store',
        warmup={'recommended_steps': 3, 'output_includes_warmup': True, 'accepts_steps': True})

    difficult = {
        'nested_if': LINEAR.replace('        volume += rain', '        if rain > 0:\n            if rain > 10:\n                volume += rain'),
        'nested_loop': LINEAR.replace('        volume += rain', '        for i in range(3):\n            volume += rain / 3'),
        'helper': 'def offset(x):\n    return x\n\n' + LINEAR.replace('volume += rain', 'volume += offset(rain)'),
        'numpy': 'import numpy as np\n\n' + LINEAR.replace('min(volume, demand)', 'np.minimum(volume, demand)'),
        'history': LINEAR.replace('volume += rain', 'volume += rain + (result[-1] if result else 0)'),
    }
    results['ordinary_code'] = {k: measure(src, 'north_store', expected_supported=False) for k, src in difficult.items()}
    results['missing_manifest'] = attempt(lambda: external.prepare([{'name': 'model.py', 'text': LINEAR}]))
    results['relative_import'] = attempt(lambda: bundle_for('from .driver import coefficient\n\n' + LINEAR, 'north_store'))
    results['missing_unit'] = attempt(lambda: bundle_for(LINEAR, 'north_store', parameters={'fraction': {'bounds': [.1, .9]}}))
    results['ambiguous_state_init'] = measure(LINEAR.replace('volume = 3.0', 'volume = 2.0 + fraction'),
                                              'north_store', expected_supported=False)

    spec = {'model': '审阅🌧 <tag> Ω', 'time': 't', 'timestep': '1D',
            'variables': {'P': {'role': 'input', 'unit': 'mm/day'}, 'Q': {'role': 'output', 'unit': 'mm/day'},
                          'factor': {'role': 'parameter', 'unit': 'dimensionless', 'bounds': [1., 2.]}},
            'outputs': ['Q'], 'equations': ['Q = P[t] * factor + 1.0']}
    payload = json.dumps(spec, ensure_ascii=False)
    simple = bridge('validate', source=payload)
    different_number_spelling = bridge('validate', source=payload.replace('[1.0, 2.0]', '[1, 2]').replace('+ 1.0', '+ 1'))
    results['number_digest'] = [simple['digest'], different_number_spelling['digest']]
    results['unicode_name'] = simple['view']['model']
    results['simple_roundtrips'] = roundtrips(json.loads(simple['material'])['graph'])
    plain_latex = attempt(lambda: bridge('validate', source=r'\[Q = P_{t} \cdot factor\]',
                                        metadata={k: v for k, v in spec.items() if k != 'equations'})['status'])
    results['plain_latex_with_metadata'] = plain_latex
    wrong = {'schema': 'hydrosystem.daily-model-binding/v1', 'model_id': 'binding-audit',
             'version': '1.0', 'streamflow': 'Q', 'inputs': {}}
    results['standalone_validate_bad_binding'] = bridge('validate', source=payload, binding=wrong)['status']
    results['standalone_build_bad_binding'] = attempt(lambda: bridge('build', source=payload, binding=wrong))
    _, native_path, _ = native_model('gr4j')
    results['matched_source_binding_override'] = bridge('validate', source=Path(native_path).read_text(),
        sourceFormat='python', binding=wrong)['binding']['model_id']
    integer = deepcopy(spec)
    integer['variables']['factor'].update(bounds=[1, 4], type='integer')
    integer_bundle = external.prepare(bridge('build', source=json.dumps(integer))['files'])
    results['integer_parameter'] = {
        'static_prepare': 'accepted', 'probe': attempt(lambda: external.probe(integer_bundle)),
        'explicit_integer': external.ExternalModel(integer_bundle).run([1.], [0.], 100, {'factor': 2}, 0).tolist(),
    }

    results['invalid_warmup_runtime'] = {}
    for name in TYPICAL:
        p = TYPICAL[name]
        params = {'bundle': bundle} if name == 'two-store' else {'model': name}
        model = external.ExternalModel(external.prepare(bridge('build', **params)['files']))
        f = forcing('alternating', 4)
        results['invalid_warmup_runtime'][name] = {str(w): attempt(lambda: len(model.run(*f.values(), 1, p, w)))
                                                   for w in (-1, 4, 5, 1.5, True)}

    # Close the water budget without PET, groundwater exchange or a warmup reset.
    material = _material('gr4j')
    material['outputs'].append('Pr')
    for name in ('Q9', 'Q1', 'Rclip'):
        # Formula locals are made explicit outputs solely for the audit trace.
        material['variables'][name]['role'] = 'output'
        material['outputs'].append(name)
    graph = convert_model(material, source_format='formula', target_format='graph')
    built = external.prepare(daily.build(graph, _material('gr4j', '.binding')))
    qin = {'precipitation': np.r_[25., np.zeros(364)], 'potential_evapotranspiration': np.zeros(365)}
    values = {**TYPICAL['gr4j'], 'x2': 0.}
    native, _, _ = native_model('gr4j')
    q, states = native(qin, values, 0)
    timeline = trace(built, json.loads(built['manifest']), graph, qin, values, 0)
    total = {name: float(sum(row[name] for row in timeline)) for name in ('Pr', 'Q9', 'Q1', 'Q')}
    reservoirs_initial = (values['x1'] + values['x3']) / 2
    reservoirs_end = sum(states['final'].values())
    results['gr4j_zero_exchange_water_budget'] = {
        'input': 25, 'initial_stores': reservoirs_initial, 'final_stores': reservoirs_end,
        'native_runoff': float(q.sum()), 'generated_totals': total,
        'routing_ceiling_reached': bool(max(row['Rclip'] for row in timeline) >= values['x3']),
        'water_budget_residual': 25 + reservoirs_initial - reservoirs_end - float(q.sum()),
    }
    results['numba_smoke'] = {}
    for name in ('gr4j', 'xaj'):
        params = TYPICAL[name]
        record = _catalog(name)
        binding = {**record['binding'], 'backend': 'numba'}
        executable = external.ExternalModel(external.prepare(daily.build(record['graph'], binding)))
        drives = forcing('random', 30)
        reference, _, _ = native_model(name)
        expected, _ = reference(drives, params, 12)
        results['numba_smoke'][name] = attempt(lambda: vars(metrics(expected,
            executable.run(*drives.values(), 100, params, 12), 0)))
    print(json.dumps(results, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
