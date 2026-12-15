"""Static HydroSystem model exchange. Only explicit verification runs an approved model."""

import ast
import hashlib
import importlib.metadata
import json
from pathlib import Path
import re

import external_model as external
from model_comparison import compare
from daily_loop import lower, two_store_view
from hydrosystem.model_graph import daily
from hydrosystem.model_graph.conversion import convert_model
from hydrosystem.model_graph.hydrology_view import equation_digest, hydrology_view, semantic_content
from hydrosystem.model_graph.math_display import display_order, equation_math, identifier
from hydrosystem.model_graph.python_source import analyze_python_source
from hydrosystem.model_graph.semantic import read_graph, SCHEMA
from hydrosystem.model_graph.view_data import equation_network
from native_model_source import inspect_native_model

MATERIALS = Path(daily.__file__).resolve().parents[1] / 'materials'
CATALOG_MODELS = ('gr4j', 'xaj', 'xaj_mz')


def _material(model, suffix=''):
    if model not in CATALOG_MODELS:
        raise ValueError('此版本尚无内置转换材料。')
    return json.loads((MATERIALS / (model + suffix + '.json')).read_text('utf8'))


def _identity(model):
    provenance = _material(model)['provenance']
    try:
        dist = importlib.metadata.distribution('hydromodel')
        data = Path(dist.locate_file(provenance['source'])).read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        matched = dist.version == provenance['package_version'] and digest == provenance['sha256']
        for relative, expected in provenance.get('dependencies', {}).items():
            matched = matched and hashlib.sha256(Path(dist.locate_file(relative)).read_bytes()).hexdigest() == expected
        return dict(model=model, matched=matched, version=dist.version, sha256=digest, variant=provenance['variant'],
                    materialVersion=provenance['package_version'])
    except (OSError, importlib.metadata.PackageNotFoundError):
        return dict(model=model, matched=False, variant=provenance['variant'])


def _compile(text, kind, metadata=None):
    if isinstance(text, str) and text.lstrip().startswith('{') and kind != 'python':
        text = json.loads(text)
    if isinstance(text, dict) and text.get('schema') == SCHEMA:
        kind = 'graph'
    return convert_model(text, source_format=kind, target_format='graph', metadata=metadata)


def _binding(graph, doc=None, inputs=None):
    variables = graph['variables']
    fields = {k for k, v in variables.items() if v['role'] == 'input'}
    if inputs is None:
        names = {'P': 'precipitation', 'E': 'potential_evapotranspiration',
                 **{k: k for k in external.FORCING}}
        inputs = {k: v for k, v in names.items() if k in fields}
    model = doc['model'] if doc else {}
    key = re.sub('[^a-zA-Z0-9_-]', '_', graph['model']).strip('_-')[:48] or 'daily'
    binding = dict(schema=('hydrosystem.daily-model-binding/v1' if graph.get('timestep') == '1D' else 'hydrosystem.step-model-binding/v1'),
                   model_id=model.get('id', key) + '-eq' if len(model.get('id', key)) <= 61 else key,
                   version=model.get('version', '1.0.0'), inputs=inputs,
                   warmup_steps=(doc or {}).get('warmup', {}).get('recommended_steps', 0),
                   streamflow='Q' if 'Q' in graph['outputs'] else graph['outputs'][0])
    if doc and 'basin_area' in doc['basin_attributes']:
        binding['basin_area_required'] = doc['basin_attributes']['basin_area']['required']
    if doc:
        binding['parameter_order'] = doc['parameter_order']
    if 'WARM' in fields:
        binding['warmup_index'] = 'WARM'
    if 'basin_area' in fields:
        binding['basin_attributes'] = {'basin_area': 'basin_area'}
    return binding


# Exact named adapters from HydroSystem examples/hydromodel/external-demo.
WRAPPERS = {
    '02e856445cd59274a199007937379744ccca6a16501d08e7bdbb8f3e948c5024': 'gr4j',
    '35ad7b9654636061995ebc910e2983ba0e38d07163d0943bebf83c810c91bb16': 'xaj',
}


def _external(bundle):
    source, manifest = bundle['source'], bundle['manifest']
    doc = external._manifest_yaml(manifest)
    function = external.entry_function(doc['execution']['entrypoint'])
    native = WRAPPERS.get(hashlib.sha256(source.encode('utf8')).hexdigest())
    if native and doc['execution']['frequency'] == '1D' and function == 'external_' + native and _identity(native)['matched']:
        return dict(_catalog(native), origin='adapter', native=native)
    if 'conversion' in doc:
        graph = daily.recover(source, doc)
        return dict(graph=graph, binding=doc['conversion']['binding'], origin='bundle')
    try:
        graph, inputs, locations = lower(source, doc, function)
    except (ValueError, SyntaxError, TypeError, KeyError) as error:
        issues = [str(error)]
        try:
            deps = analyze_python_source(source, function)
            issues.extend(str(item.get('message', item)) for item in deps['diagnostics'][:8])
        except (ValueError, SyntaxError, TypeError, KeyError):
            pass
        return dict(status='partial', origin='external-source', timestep=doc['execution']['frequency'], entrypoint=doc['execution']['entrypoint'], diagnostics=issues)
    return dict(graph=graph, binding=_binding(graph, doc, inputs), sourceMap=locations, origin='daily-loop')


def _catalog(model):
    spec = _material(model)
    binding = _material(model, '.binding')
    binding['parameter_order'] = [k for k,v in spec['variables'].items() if v['role'] == 'parameter']
    graph = _compile(spec, 'formula')
    return dict(graph=graph, binding=binding, hydrology=_declaration(graph, equation_digest(read_graph(graph))),
                origin='catalog')


def _record(params):
    if params.get('source') is not None:
        source = params['source']
        kind = params.get('sourceFormat', 'formula')
        if kind == 'python' and 'bundle' not in params and not params.get('metadata'):
            digest = hashlib.sha256(source.encode('utf8')).hexdigest()
            matches = [model for model in CATALOG_MODELS if digest == _material(model)['provenance']['sha256']]
            if len(matches) > 1:
                raise ValueError('xaj.py 同时包含 XAJ 和 XAJ-MZ，请在内置模型中指定变体，或提供明确的入口和运行配置。')
            if matches:
                record = _catalog(matches[0])
                if 'binding' in params:
                    record['binding'] = params['binding']
                return record
            if 'HYDROSYSTEM_MODEL' in source:
                record = _external(external.prepare([dict(name='model.py', text=source)]))
                if 'binding' in params:
                    record['binding'] = params['binding']
                return record
        try:
            graph = _compile(source, kind, params.get('metadata'))
        except (SyntaxError, ValueError) as error:
            if kind != 'python':
                raise
            raise ValueError(f'{error}。请为具名 Python 入口补充 HYDROSYSTEM_MODEL，或用 metadata 声明逐步方程的时步、参数、输入、状态初值与输出。') from error
        doc = external._manifest_yaml(params['bundle']['manifest']) if 'bundle' in params else None
        return dict(graph=graph, binding=params.get('binding', _binding(graph, doc)),
                    hydrology=params.get('hydrology'), origin='submitted')
    if 'material' in params:
        saved = json.loads(params['material'])
        if saved.get('origin') != 'adapter':
            return saved
        return _external(params['bundle'])
    if 'bundle' in params:
        return _external(params['bundle'])
    return _catalog(params['model'])


def _declaration(graph, digest):
    # Also recover process diagrams for re-imported, generated packages.
    for model in CATALOG_MODELS:
        declaration = _material(model, '.hydrology')
        if declaration['equations_sha256'] == digest:
            return declaration
        spec = _material(model)
        if graph.get('provenance') == spec.get('provenance'):
            original = read_graph(_compile(spec, 'formula'))
            if (equation_digest(original, legacy=True) == declaration['equations_sha256']
                    and equation_digest(original) == digest):
                return dict(declaration, equations_sha256=digest)
    return two_store_view(graph)


def _view(graph, program, declaration, *, presentation=False):
    axis = program.metadata['time']
    structure, diagnostic = hydrology_view(program, declaration)
    equations = []
    for name in display_order(program):
        eq = program.bindings[name]
        lhs = ast.unparse(eq.lhs(axis))
        math_text = equation_math(eq, axis)
        markup = math_text.markup
        external_refs = program.external_dependencies[name]
        parameters = [ref for ref in external_refs if graph['variables'][ref]['role'] == 'parameter']
        for ref in parameters:
            symbol = identifier(ref).markup
            markup = markup.replace(symbol, '<mstyle class="hyd-eq-param">' + symbol + '</mstyle>')
        item = dict(name=name, lhs=lhs, formula=lhs + ' = ' + ast.unparse(eq.value),
                    math='<math display="block">' + markup + '</math>', latex=math_text.latex,
                    role=graph['variables'].get(name, {}).get('role', 'local'),
                    is_output=name in graph['outputs'], module=eq.module, current=program.dependencies[name],
                    history=program.history_dependencies[name], external=external_refs,
                    root=graph['bindings'][name]['node'])
        if presentation:
            item['displayLatex'] = equation_math(eq, axis, display_parameters=set(parameters)).latex
        equations.append(item)
    return dict(network=equation_network(program), hydrology=structure, diagnostic=diagnostic,
                equations=equations, outputs=graph['outputs'], variables=graph['variables'],
                nodes=graph['nodes'], edges=graph['edges'], time=axis, model=graph['model'])


def _check_key(graph, binding, identity):
    # Descriptions, diagram edits and labels must not reset evidence for identical calculations.
    canonical = semantic_content(read_graph(graph))
    variables = {name: {k: v for k, v in info.items() if k not in ('description', 'label')}
                 for name, info in canonical['variables'].items()}
    equations = ({k: (v.get('offset'), v['node']) for k, v in canonical['bindings'].items()},
                 canonical['nodes'], canonical['edges'])
    if not isinstance(binding, dict):
        raise ValueError('binding 必须是对象。')
    runtime = {k: v for k, v in binding.items() if k not in ('version', 'model_id', 'entrypoint')}
    data = (variables, equations, graph.get('timestep'), runtime, (identity or {}).get('sha256'))
    return hashlib.sha256(json.dumps(data, sort_keys=True, allow_nan=False).encode()).hexdigest()


def dispatch(params, simulator):
    action = params['action']
    model = params.get('model')
    include_source = action == 'inspect' and params.get('includeSource') is True
    if include_source and model:
        return inspect_native_model(model, include_source=include_source,
                                    file_index=params.get('fileIndex', 0), offset=params.get('offset', 0))
    analysis = None
    if model and model not in CATALOG_MODELS:
        result = inspect_native_model(model)
        result['timeUnits'] = params.get('timeUnits', [])
        analysis = result['sourceAnalysis']
        if 'source' not in params and 'material' not in params:
            return result
        if not analysis['files'] or not analysis['entryLocated']:
            raise ValueError('未能定位完整的模型入口，无法关联方程。')
        if action == 'submit' and params.get('sourceDigest') != analysis['sourceDigest']:
            raise ValueError('请用 diagnose 获取当前 sourceAnalysis.sourceDigest，核对源码版本后再提交。')
    elif model and 'source' in params:
        raise ValueError('该模型已有版本化方程，不可覆盖。可不带 model 单独校验材料。')
    record = _record(params)
    if 'graph' not in record:
        return record
    graph = record['graph']
    program = read_graph(graph)
    digest = equation_digest(program)
    native = params.get('model') or record.get('native')
    timestep = graph.get('timestep')
    if analysis:
        if 'source' in params:
            record['sourceDigest'] = analysis['sourceDigest']
        if record.get('sourceDigest') != analysis['sourceDigest']:
            result['sourceChanged'] = True
            result['diagnostics'].insert(0, '源码版本已改变，已停用旧的解析材料。')
            return result
        if not timestep or (params.get('timeUnits') and timestep not in params['timeUnits']):
            raise ValueError('请按原模型时步声明 timestep，允许的时步为 ' + str(params.get('timeUnits')))
        identity = dict(model=model, matched=True, version=analysis['version'], materialVersion=analysis['version'],
                        sha256=analysis['sourceDigest'], variant=result['entrypoint'])
    else:
        identity = _identity(native) if native else None
    can_verify = timestep in external.FREQUENCIES and (not analysis or model in ('gr1a','gr2m','gr3j', 'gr5j', 'gr6j', 'hymod'))
    binding_issue = None
    validated = False
    if can_verify or 'binding' in params or (action in ('validate', 'submit') and 'bundle' in params):
        try:
            if action in ('validate', 'submit'):
                daily.build(graph, record['binding'])
                validated = True
            else:
                daily._binding(program, record['binding'])
        except (ValueError, TypeError, KeyError, external.ContractError) as error:
            if action in ('validate', 'submit') and ('binding' in params or 'bundle' in params):
                raise
            binding_issue = str(error)
            can_verify = False
    can_verify = bool(can_verify and (identity or 'bundle' in params))
    check_key = _check_key(graph, record['binding'], identity)
    if action == 'verify':
        if model == 'dhf':
            raise ValueError('DHF 核验需要主河道长度和流域面积，当前核验接口不支持。')
        if not can_verify:
            raise ValueError('当前时步或输入绑定仅支持方程展示，无法核验当前运行绑定。')
        declaration = record.get('hydrology') or _declaration(graph, digest)
        structure, issue = hydrology_view(program, declaration)
        return dict(compare(params, record, simulator, identity), digest=digest, identity=identity, checkKey=check_key,
                    hydrologyReady=bool(structure), diagramIssue=issue)
    if action == 'build':
        declaration = record.get('hydrology') or _declaration(graph, digest)
        if declaration:
            _, issue = hydrology_view(program, declaration)
            if issue:
                raise ValueError(issue)
        return dict(files=daily.build(graph, record['binding']), declaration=declaration, digest=digest, checkKey=check_key)
    if action == 'export':
        target = params.get('target', 'formula')
        if target == 'hydrology':
            declaration = record.get('hydrology') or _declaration(graph, digest)
            if not declaration:
                raise ValueError('没有水文结构声明。')
            return dict(digest=digest, content=declaration)
        content = convert_model(graph, source_format='graph', target_format=target)
        return dict(digest=digest, content=json.dumps(content, ensure_ascii=False, indent=2) if target == 'graph' else content)
    declaration = record.get('hydrology') or params.get('declaration') or _declaration(graph, digest)
    view = _view(graph, program, declaration, presentation=params.get('presentation') is True)
    if view['diagnostic'] and (params.get('hydrology') is not None or params.get('declaration') is not None):
        raise ValueError(view['diagnostic'])
    if action in ('submit', 'validate') and 'source' in params and 'bundle' in params:
        # Require a runnable binding consistent with the imported model.
        files = daily.build(graph, record['binding'])
        current = external.describe(params['bundle']['manifest'])
        candidate = external.describe(files[1]['text'])
        for key in ('frequency', 'hasBasinArea', 'basinAreaRequired', 'acceptsWarmup', 'warmupSteps'):
            if current[key] != candidate[key]:
                raise ValueError('方程绑定与原模型的时步、面积或预热接口不一致。')
        bounds = lambda details: {p['name']: (p['min'], p['max'], p['unit']) for p in details['parameters']}
        if list(bounds(current)) != list(bounds(candidate)) or bounds(current) != bounds(candidate):
            raise ValueError('方程的参数、单位或范围与原模型不同。')
    record['hydrology'] = declaration
    # Preserve numeric spelling across JS (1.0 vs 1 affects the HydroSystem digest).
    entrypoint = external.describe(params['bundle']['manifest'])['entrypoint'] if 'bundle' in params else None
    return dict(status='parsed', bindingValidated=validated, bindingIssue=binding_issue, digestVersion=2, legacyDigest=equation_digest(program, legacy=True), entrypoint=result['entrypoint'] if analysis else entrypoint,
                **({'sourceAnalysis': analysis} if analysis and action == 'diagnose' else {}),
                timestep=timestep, checkKey=check_key, canVerify=can_verify, digest=digest, identity=identity, view=view, origin=record['origin'],
                sourceMap=record.get('sourceMap'), binding=record.get('binding') if timestep in external.FREQUENCIES else None,
                material=json.dumps(record, ensure_ascii=False, allow_nan=False))
