"""Contract for locally reviewed, deterministic step-based conceptual models."""

import ast
import math
import keyword
import unicodedata
import re
import sys
from pathlib import PurePath
from types import ModuleType


IDENTIFIER = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,63}')
FREQUENCIES = {'1H': 'mm/hour', '1D': 'mm/day', '1M': 'mm/month', '1Y': 'mm/year'}
FORCING = ('precipitation', 'potential_evapotranspiration')
MAX_PYTHON = 1024 * 1024
MAX_MANIFEST = 64 * 1024


class ContractError(Exception):
    def __init__(self, message, code='INVALID_INPUT'):
        super().__init__(message)
        self.code = code


def _fields(value, required, optional=()):
    return isinstance(value, dict) and set(required) <= value.keys() <= set(required) | set(optional)


def _text(value, maximum):
    return isinstance(value, str) and value.strip() and len(value) <= maximum and value.isprintable()


def _finite_number(value):
    try:
        return type(value) in (int, float) and math.isfinite(value)
    except OverflowError:
        return False


def _manifest_yaml(text):
    import yaml

    if len(text.encode('utf8')) > MAX_MANIFEST:
        raise ContractError('model.yaml 不能超过 64 KiB。')

    class Loader(yaml.SafeLoader):
        def construct_mapping(self, node, deep=False):
            result = {}
            for key_node, value_node in node.value:
                key = self.construct_object(key_node, deep=deep)
                if not isinstance(key, str) or key == '<<' or key in result:
                    raise ContractError('model.yaml 的键必须是唯一的文本，且不能使用合并键。')
                result[key] = self.construct_object(value_node, deep=deep)
            return result

    try:
        depth = 0
        for index, event in enumerate(yaml.parse(text, Loader=Loader)):
            if isinstance(event, (yaml.events.MappingStartEvent, yaml.events.SequenceStartEvent)):
                depth += 1
            elif isinstance(event, (yaml.events.MappingEndEvent, yaml.events.SequenceEndEvent)):
                depth -= 1
            if index >= 4096 or depth > 16 or getattr(event, 'anchor', None) is not None:
                raise ContractError('model.yaml 过于复杂，或使用了锚点及别名。')
        return yaml.load(text, Loader=Loader)
    except (yaml.YAMLError, ValueError, RecursionError) as error:
        raise ContractError('无法读取 model.yaml：%s' % error) from error


# Adapted from HydroSystem plugins/prepare.py (Apache-2.0).
def _bindings(tree: ast.AST, name: str):
    """Yield explicit bindings in module scope, including control blocks."""
    if isinstance(tree, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        if tree.name == name:
            yield tree
        return  # definitions' bodies have separate scopes
    if isinstance(tree, (ast.Lambda, ast.ListComp, ast.DictComp, ast.SetComp, ast.GeneratorExp)):
        return
    if isinstance(tree, ast.Name) and tree.id == name and isinstance(tree.ctx, (ast.Store, ast.Del)):
        yield tree
    if isinstance(tree, ast.alias) and (tree.asname or tree.name.split(".")[0]) == name:
        yield tree
    if type(tree).__name__ in ('ExceptHandler', 'MatchAs', 'MatchStar') and tree.name == name:
        yield tree
    if type(tree).__name__ == 'MatchMapping' and tree.rest == name:
        yield tree
    for node in ast.iter_child_nodes(tree):
        yield from _bindings(node, name)


def entry_function(value):
    prefix, _, name = value.partition(':') if isinstance(value, str) else ('', '', '')
    if (prefix != 'model' or len(name) > 128 or not name.isidentifier() or keyword.iskeyword(name)
            or unicodedata.normalize('NFKC', name) != name or name in {'__builtins__', '__name__', 'HYDROSYSTEM_MODEL'}):
        raise ContractError('入口应为 model:函数名，例如 model:two_store_daily。')
    return name


def describe(manifest):
    doc = _manifest_yaml(manifest)
    required = ('schema_version', 'model', 'execution', 'inputs', 'basin_attributes',
                'parameters', 'parameter_order', 'outputs')
    if not _fields(doc, required, ('warmup', 'conversion')) or doc['schema_version'] not in ('1.0', '1.1'):
        raise ContractError('模型清单请使用 schema_version: "1.1"，并提供输入、参数顺序和输出。')
    model = doc['model']
    if (not _fields(model, ('id', 'name', 'version', 'type'), ('description',))
            or not isinstance(model['id'], str) or not IDENTIFIER.fullmatch(model['id'])
            or model['type'] != 'conceptual' or not _text(model['name'], 120)
            or not _text(model['version'], 64)
            or ('description' in model and not _text(model['description'], 1000))):
        raise ContractError('model 必须声明合法的 id、name、version 和 conceptual 类型。')
    execution = doc['execution']
    if (not _fields(execution, ('entrypoint', 'runtime', 'frequency', 'deterministic'))
            or execution['runtime'] != 'python'
            or not isinstance(execution['frequency'], str) or execution['frequency'] not in FREQUENCIES
            or (doc['schema_version'] == '1.0' and execution['frequency'] != '1D') or execution['deterministic'] is not True):
        raise ContractError('execution 必须声明确定性的 Python 入口，1.1 支持 1H、1D、1M、1Y。')
    unit = FREQUENCIES[execution['frequency']]
    name = entry_function(execution['entrypoint'])
    if (doc['schema_version'] == '1.0') != (name == 'simulate'):
        raise ContractError('1.1 请声明具名入口，旧版 1.0 仅支持 model:simulate。')
    if 'conversion' in doc:
        conv = doc['conversion']
        if (doc['schema_version'] != '1.1' or not _fields(conv, ('schema', 'metadata', 'functions', 'binding'))
                or conv['schema'] != ('hydrosystem.daily-equation-bundle/v1' if execution['frequency'] == '1D'
                                      else 'hydrosystem.step-equation-bundle/v1')
                or not all(isinstance(conv[k], dict) for k in ('metadata', 'functions', 'binding'))):
            raise ContractError('模型方程绑定格式不正确。')
    if not _fields(doc['inputs'], FORCING) or any(
            not _fields(item, ('unit', 'required')) or item['unit'] != unit or item['required'] is not True
            for item in doc['inputs'].values()):
        raise ContractError(f'输入必须是单位为 {unit} 的 precipitation 和 potential_evapotranspiration。')
    if doc['outputs'] != {'streamflow': {'unit': unit, 'dimensions': ['time']}}:
        raise ContractError(f'输出必须是单位为 {unit} 的一维 streamflow。')
    attrs = doc['basin_attributes']
    if not _fields(attrs, (), ('basin_area',)):
        raise ContractError('basin_attributes 支持声明 basin_area（km2）。')
    area = attrs.get('basin_area')
    if ('basin_area' in attrs and (not _fields(area, ('unit', 'required'))
                                  or area['unit'] != 'km2' or type(area['required']) is not bool)):
        raise ContractError('basin_area 必须声明 km2 单位以及布尔 required。')

    order, specs = doc['parameter_order'], doc['parameters']
    if (not isinstance(order, list) or not 1 <= len(order) <= 64 or
            not all(isinstance(key, str) and IDENTIFIER.fullmatch(key) for key in order) or
            len(set(order)) != len(order) or not _fields(specs, order)):
        raise ContractError('parameter_order 必须按顺序列出全部参数，每个参数只出现一次。')
    parameters = []
    for name in order:
        spec = specs[name]
        if not _fields(spec, ('unit', 'bounds'), ('description',)) or not _text(spec['unit'], 64):
            raise ContractError('参数 %s 缺少单位或边界。' % name)
        bounds = spec['bounds']
        if (not isinstance(bounds, (list, tuple)) or len(bounds) != 2 or
                not all(_finite_number(value) for value in bounds) or bounds[0] >= bounds[1] or
                not math.isfinite(float(bounds[1]) - float(bounds[0]))):
            raise ContractError('参数 %s 的边界必须是两个递增的有限数值。' % name)
        parameters.append({'name': name, 'unit': spec['unit'], 'min': bounds[0], 'max': bounds[1]})

    warmup = doc.get('warmup', {'recommended_steps': 0, 'output_includes_warmup': True})
    if (not _fields(warmup, ('recommended_steps', 'output_includes_warmup'), ('accepts_steps',))
            or type(warmup['recommended_steps']) is not int or not 0 <= warmup['recommended_steps'] <= 2**32 - 1
            or warmup['output_includes_warmup'] is not True or type(warmup.get('accepts_steps', False)) is not bool):
        raise ContractError('warmup 必须声明非负的预热步数，且输出应包含预热段。')
    return {
        'id': model['id'], 'name': model['name'], 'version': model['version'],
        'frequency': execution['frequency'], 'entrypoint': execution['entrypoint'], 'schemaVersion': doc['schema_version'],
        'isUnified': 'conversion' in doc,
        'summary': model.get('description', '本地概念模型 · ' + execution['frequency']),
        'parameters': parameters, 'warmupSteps': warmup['recommended_steps'],
        'acceptsWarmup': warmup.get('accepts_steps', False),
        'hasBasinArea': area is not None, 'basinAreaRequired': area is not None and area['required'],
    }


def _document_blocks(text):
    blocks = {'python': [], 'yaml': []}
    languages = {'python': 'python', 'py': 'python', 'yaml': 'yaml', 'yml': 'yaml'}
    fence = None
    lines = []
    for line in text.splitlines(keepends=True):
        if fence is None:
            match = re.match(r'^ {0,3}(`{3,}|~{3,})(.*)$', line.rstrip('\r\n'))
            if match:
                fence = match[1]
                language = languages.get(match[2].strip().lower())
                lines = []
        elif re.fullmatch(r' {0,3}' + re.escape(fence[0]) + '{' + str(len(fence)) + r',}\s*', line):
            if language:
                blocks[language].append(''.join(lines))
            fence = None
        else:
            lines.append(line)
    if fence is not None or any(len(items) != 1 for items in blocks.values()):
        raise ContractError('文档必须包含各一个闭合的 Python 和 YAML 代码块。')
    return blocks['python'][0], blocks['yaml'][0]


def _inline_manifest(tree, expected):
    import yaml

    assignments = [node for node in ast.walk(tree)
                   if isinstance(node, ast.Name) and node.id == 'HYDROSYSTEM_MODEL'
                   and isinstance(node.ctx, ast.Store)]
    if not expected:
        if assignments:
            raise ContractError('已有 YAML 清单时，请移除 Python 内的 HYDROSYSTEM_MODEL。')
        return None
    for node in tree.body:
        if (len(assignments) == 1 and isinstance(node, ast.Assign)
                and node.targets == assignments):
            try:
                for part in ast.walk(node.value):
                    if isinstance(part, ast.Dict):
                        keys = [key.value for key in part.keys
                                if isinstance(key, ast.Constant) and isinstance(key.value, str)]
                        if len(keys) != len(part.keys) or len(keys) != len(set(keys)):
                            raise ValueError('expected unique string keys')
                return yaml.safe_dump(ast.literal_eval(node.value), sort_keys=False, allow_unicode=True)
            except (ValueError, TypeError, OverflowError, RecursionError, yaml.YAMLError) as error:
                raise ContractError('HYDROSYSTEM_MODEL 必须是由字面量构成的模型清单。') from error
    raise ContractError('单个 .py 文件必须在顶层声明一次 HYDROSYSTEM_MODEL。')


def prepare(files):
    inline = False
    if len(files) == 2:
        named = {file['name'].lower(): file['text'] for file in files}
        if set(named) != {'model.py', 'model.yaml'}:
            raise ContractError('两个文件必须分别命名为 model.py 和 model.yaml。')
        source, manifest = named['model.py'], named['model.yaml']
    else:
        file = files[0]
        suffix = PurePath(file['name']).suffix.lower()
        if suffix == '.py':
            source, inline = file['text'], True
        elif suffix in ('.md', '.txt'):
            source, manifest = _document_blocks(file['text'])
        else:
            raise ContractError('请选择 .py、.md、.txt，或同时选择 model.py 和 model.yaml。')
    if len(source.encode('utf8')) > MAX_PYTHON:
        raise ContractError('Python 源码不能超过 1 MiB。')
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError, RecursionError) as error:
        raise ContractError('Python 语法检查失败：%s' % error) from error
    declared = _inline_manifest(tree, inline)
    if inline:
        manifest = declared
    details = describe(manifest)
    if any(isinstance(node, ast.ImportFrom) and node.level for node in ast.walk(tree)):
        raise ContractError('模型包只包含一个 Python 模块，请移除相对导入。')
    function = entry_function(details['entrypoint'])
    doc = _manifest_yaml(manifest)
    if 'conversion' in doc:
        if sys.version_info < (3, 11):
            raise ContractError('导入转换模型需要 Python 3.11 或更新版本。')
        from hydrosystem.model_graph.daily import recover
        try:
            recover(source, doc)
        except (ValueError, TypeError, KeyError, AttributeError, SyntaxError) as error:
            raise ContractError('方程回读失败：%s' % error) from error
    entries = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == function]
    if len(entries) != 1 or (details['schemaVersion'] == '1.1' and
                             (list(_bindings(tree, function)) != entries or entries[0].decorator_list)):
        raise ContractError('Python 顶层需声明唯一的 %s 函数。' % function)
    args = entries[0].args
    keyword = ['warmup_steps'] if details['acceptsWarmup'] else []
    if ([arg.arg for arg in args.posonlyargs + args.args] != ['forcing', 'parameters', 'basin_attributes']
            or (details['schemaVersion'] == '1.1' and args.defaults)
            or args.vararg or args.kwarg or [arg.arg for arg in args.kwonlyargs] != keyword):
        raise ContractError('入口参数需要 forcing、parameters、basin_attributes，按清单可接收 warmup_steps。')
    return dict(details, source=source, manifest=manifest)


class ExternalModel:
    def __init__(self, bundle):
        self.details = describe(bundle['manifest'])
        source = bundle['source']
        try:
            doc = _manifest_yaml(bundle['manifest'])
            if doc.get('conversion', {}).get('binding', {}).get('backend') == 'numba':
                from hydrosystem.model_graph.daily import numba_entry
                self.simulate = numba_entry(source, doc)
                return
            module = ModuleType('_hydrosystem_user_model')
            sys.modules[module.__name__] = module
            exec(compile(source, '<接入的水文模型>', 'exec', dont_inherit=True), module.__dict__)
            self.simulate = getattr(module, entry_function(self.details['entrypoint']))
            if not callable(self.simulate):
                raise TypeError('声明的入口不可调用')
        except (Exception, SystemExit) as error:
            raise ContractError('加载模型失败：%s' % error, 'UPSTREAM_ERROR') from error

    def run(self, prcp, pet, area, physical, warmup):
        import numpy as np

        if type(warmup) is not int or not 0 <= warmup < len(prcp) or len(prcp) != len(pet):
            raise ContractError('预热步数必须是非负整数，且小于两条等长驱动序列的长度。')
        names = {item['name'] for item in self.details['parameters']}
        if set(physical) != names:
            raise ContractError('模型参数名称与清单不一致，应为 %s。' % '、'.join(sorted(names)))
        for item in self.details['parameters']:
            name = item['name']
            value = physical[name]
            if not _finite_number(value) or not item['min'] <= value <= item['max']:
                raise ContractError('参数 %s 超出模型清单声明的范围。' % name)
        attributes = {}
        if self.details['hasBasinArea'] and area is not None:
            if not _finite_number(area) or area <= 0:
                raise ContractError('流域面积必须是大于零的 km² 数值。')
            attributes['basin_area'] = area
        if self.details['basinAreaRequired'] and not attributes:
            raise ContractError('此模型需要流域面积（km²），请在数据集登记或率定设置中提供。')
        forcing = {key: np.array(series, dtype=float, copy=True)
                   for key, series in zip(FORCING, (prcp, pet))}
        for array in forcing.values():
            if array.ndim != 1 or not np.isfinite(array).all() or (array < 0).any():
                raise ContractError('驱动量须为非负、有限的一维时间序列。')
            array.setflags(write=False)
        try:
            kwargs = {'warmup_steps': warmup} if self.details['acceptsWarmup'] else {}
            result = self.simulate(forcing, dict(physical), attributes, **kwargs)
            if not isinstance(result, dict) or set(result) != {'streamflow'}:
                raise ValueError('必须返回包含 streamflow 的字典')
            flow = np.asarray(result['streamflow'])
            if (flow.shape != (len(prcp),) or flow.dtype.kind not in 'fiu'
                    or not np.isfinite(flow).all() or (flow < 0).any()):
                raise ValueError('streamflow 必须与输入等长，为一维、有限、非负的数值序列')
            return flow.astype(float, copy=True)
        except (Exception, SystemExit) as error:
            raise ContractError('模型模拟失败：%s' % error, 'UPSTREAM_ERROR') from error


def probe(bundle):
    import numpy as np

    model = ExternalModel(bundle)
    physical = {item['name']: float(item['min']) + (float(item['max']) - float(item['min'])) / 2
                for item in model.details['parameters']}
    rain = [0, 2, 12, 0, 4, 1, 20, 0, 0, 3, 5, 1]
    pet = [1.5] * len(rain)
    warmup = min(3, model.details['warmupSteps'])
    first = model.run(rain, pet, 100.0, physical, warmup)
    second = model.run(rain, pet, 100.0, physical, warmup)
    if not np.array_equal(first, second):
        raise ContractError('相同试跑输入两次得到不同结果，请检查随机数或跨调用状态。')
    return {'steps': len(rain)}


def calibrate_sceua(simulate, bounds, observed, objective, settings, on_evaluation=None):
    try:
        import spotpy
    except ImportError as error:
        raise ContractError('率定需要 SpotPy，请先准备率定环境。', 'ENV_NOT_READY') from error

    names = list(bounds)
    distributions = [
        spotpy.parameter.Uniform('p%d' % i, low, high, minbound=low, maxbound=high)
        for i, (low, high) in enumerate(bounds.values())
    ]
    rep = int(settings['rep'])
    evaluations = 0
    best_loss = math.inf
    best_parameters = None

    class BudgetUsed(Exception):
        pass

    class Setup:
        def parameters(self):
            return spotpy.parameter.generate(distributions)

        def evaluation(self):
            return observed

        def simulation(self, values):
            nonlocal evaluations
            if evaluations == rep:
                raise BudgetUsed()
            evaluations += 1
            result = simulate(dict(zip(names, map(float, values))))
            if on_evaluation is not None:
                on_evaluation(evaluations)
            return result

        def objectivefunction(self, simulation, evaluation, params=None):
            nonlocal best_loss, best_parameters
            value = objective(evaluation, simulation)
            if value < best_loss:
                best_loss = value
                best_parameters = dict(zip(names, map(float, params[0])))
            return value

    sampler = spotpy.algorithms.sceua(Setup(), dbformat='noData', save_sim=False,
                                      random_state=int(settings.get('seed', 1234)))
    try:
        sampler.sample(rep, ngs=int(settings.get('ngs', 20)), kstop=int(settings.get('kstop', 10)),
                       pcento=float(settings.get('percento', 0.1)), peps=float(settings.get('peps', 0.1)))
    except BudgetUsed:
        pass
    if best_parameters is None:
        raise ContractError('训练期没有得到有限的目标函数值。', 'UPSTREAM_ERROR')
    return best_parameters, best_loss, evaluations
