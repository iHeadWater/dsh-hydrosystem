"""Lower a normalized forcing loop to single-assignment equations, without execution."""

import ast
from copy import deepcopy

from hydrosystem.model_graph.conversion import convert_model
from hydrosystem.model_graph.hydrology_view import equation_digest
from hydrosystem.model_graph.semantic import read_graph


def _require(ok, node, reason):
    if not ok:
        raise ValueError(f"model.py:{getattr(node, 'lineno', 1)}: {reason}")


def _lookup(node, table):
    if (isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name) and node.value.id == table
            and isinstance(node.slice, ast.Constant) and isinstance(node.slice.value, str)):
        return node.slice.value


def lower(source, doc, name):
    from python_lowering import normalized_entry
    fn, vector = normalized_entry(source, name, doc['parameters'])
    body = fn.body
    _require(len(body) >= 2 and isinstance(body[-2], ast.For) and isinstance(body[-1], ast.Return),
             fn, '需要一个逐步循环和明确的径流返回值')
    loop, result = body[-2], body[-1].value
    _require(isinstance(result, ast.Dict) and len(result.keys) == 1 and isinstance(result.keys[0], ast.Constant)
             and result.keys[0].value == 'streamflow' and isinstance(result.values[0], ast.Name),
             body[-1], '需要明确 streamflow 的累积列表')
    out = result.values[0].id
    variables = {key: dict(value, role='parameter') for key, value in doc['parameters'].items()}
    _require(not variables.keys() & {'P', 'E', 'Q', 't'}, fn, '参数与驱动、径流或时间符号重名，请显式指定方程绑定')
    frequency = doc['execution']['frequency']
    unit = doc['outputs']['streamflow']['unit']
    variables['Q'] = dict(role='output', unit=unit, description='出口径流')
    env, state_names, aliases, rows, locations = {}, {}, {}, [], {}
    if doc.get('warmup', {}).get('accepts_steps'):
        _require('WARM' not in variables, fn, '预热符号与参数重名')
        variables['WARM'] = dict(role='input', unit='step')
        env['warmup_steps'] = 'WARM'
    if hasattr(fn, 'step_index'):
        env[fn.step_index] = 't'
    empty = False
    writes = {n.id for stmt in loop.body for n in ast.walk(stmt)
              if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)}
    for stmt in body[:-2]:
        _require(isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name),
                 stmt, '需要显式参数或初始状态')
        key, value = stmt.targets[0].id, stmt.value
        _require(key not in env and key not in ('forcing', 'parameters', 'basin_attributes'), stmt, '重复初始化')
        param = _lookup(value, 'parameters')
        if param in doc['parameters']:
            aliases[key] = param
            env[key] = param
        elif key == out and isinstance(value, ast.List) and not value.elts and not empty:
            empty = True
        else:
            _require(key not in variables and key not in ('P', 'E', 't') and isinstance(value, ast.Constant)
                     and type(value.value) in (int, float),
                     stmt, '状态初值需为数值常量')
            if key in writes:
                state_names[key] = key
                variables[key] = dict(role='state', initial=value.value)
                env[key] = key + '[t]'
            else:
                env[key] = repr(value.value)
    seq = loop.iter
    _require(empty and not loop.orelse and isinstance(loop.target, ast.Tuple) and isinstance(seq, ast.Call)
             and isinstance(seq.func, ast.Name) and seq.func.id == 'zip' and len(loop.target.elts) == len(seq.args)
             and all(k.arg == 'strict' and isinstance(k.value, ast.Constant) and type(k.value.value) is bool
                     for k in seq.keywords), loop, '需要 zip 驱动的逐步循环')
    inputs = {}
    for target, value in zip(loop.target.elts, seq.args):
        field = _lookup(value, 'forcing')
        _require(isinstance(target, ast.Name) and target.id not in env and field in doc['inputs'], loop, '驱动量不明确')
        symbol = 'P' if field == 'precipitation' else 'E'
        inputs[symbol] = field
        variables[symbol] = dict(role='input', unit=unit, description='降水' if symbol == 'P' else '潜在蒸散')
        env[target.id] = symbol + '[t]'
    steps, written, read_before_write = [], set(), set()
    for stmt in loop.body[:-1]:
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
            target, value = stmt.targets[0], stmt.value
        elif isinstance(stmt, ast.AugAssign) and isinstance(stmt.target, ast.Name):
            target = stmt.target
            read = ast.copy_location(ast.Name(id=target.id, ctx=ast.Load()), target)
            value = ast.BinOp(read, stmt.op, stmt.value)
        else:
            raise ValueError(f'model.py:{stmt.lineno}: 需要补充分支、循环或调用的语义')
        _require(isinstance(target, ast.Name) and target.id not in (out, 'parameters', 'forcing', 'basin_attributes'), stmt, '需要标量赋值')
        read_before_write.update(node.id for node in ast.walk(value)
                                 if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)
                                 and node.id in aliases and node.id not in written)
        written.add(target.id)
        steps.append((stmt, target.id, value))

    occupied = variables.keys() | env.keys() | written
    # An alias read before its first assignment uses yesterday's final value.
    # Its seed is the manifest parameter and must remain distinct from that parameter.
    for key, parameter in aliases.items():
        if key not in written or key not in read_before_write:
            continue
        state = key + '_state'
        while state in occupied:
            state += '_'
        occupied.add(state)
        state_names[key] = state
        variables[state] = dict(role='state', initial=parameter)
        env[key] = state + '[t]'

    class Resolve(ast.NodeTransformer):
        def visit_Subscript(self, node):
            param = _lookup(node, 'parameters')
            if param in doc['parameters']:
                return ast.Name(id=param, ctx=ast.Load())
            if _lookup(node, 'basin_attributes') == 'basin_area' and doc['basin_attributes'].get('basin_area', {}).get('required'):
                _require('basin_area' not in doc['parameters'], node, '面积与参数名冲突')
                variables['basin_area'] = dict(role='input', unit='km2')
                return ast.Name(id='basin_area', ctx=ast.Load())
            raise ValueError(f'model.py:{node.lineno}: 未支持的数组索引或属性')

        def visit_Attribute(self, node):
            raise ValueError(f'model.py:{node.lineno}: 需核对属性访问')
        def visit_Name(self, node):
            _require(node.id in env, node, '未解析的变量 ' + node.id)
            return ast.parse(env[node.id], mode='eval').body

        def visit_Call(self, node):
            from hydrosystem.model_graph.conversion import MATH_FUNCTIONS
            _require(isinstance(node.func, ast.Name) and node.func.id in MATH_FUNCTIONS | {'min','max','abs','where','clip'}
                     and node.func.id not in env and not node.keywords, node, '需核对函数调用')
            node.args = [self.visit(arg) for arg in node.args]
            return node

    def add(target, value, stmt, module):
        rows.append(dict(expression=f'{target} = {value}', module=module))
        locations[target.split('[')[0]] = dict(file='model.py', line=stmt.lineno, end_line=stmt.end_lineno)

    counts = {}
    stage = 'production'
    for stmt, key, value in steps:
        if key == 'groundwater':
            stage = 'routing'
        counts[key] = counts.get(key, 0) + 1
        bound = key if key not in variables and counts[key] == 1 else f'{key}_{counts[key]}'
        _require(bound not in locations and bound not in variables and bound not in ('t', 'Q'), stmt, '变量名冲突')
        add(bound, ast.unparse(Resolve().visit(deepcopy(value))), stmt, stage)
        env[key] = bound
    if not vector:
        for key in written:
            locations[env[key]]['local'] = key
    last = loop.body[-1]
    call = getattr(last, 'value', None)
    _require(isinstance(last, ast.Expr) and isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
             and isinstance(call.func.value, ast.Name) and call.func.value.id == out and call.func.attr == 'append'
             and len(call.args) == 1 and not call.keywords, last, '每步末尾应追加一个径流值')
    for key, state in state_names.items():
        _require(key in counts, loop, '请明确跨步状态更新或常量 ' + key)
        add(state + '[t+1]', env[key], loop, 'routing' if key == 'groundwater' else 'production')
    add('Q', ast.unparse(Resolve().visit(deepcopy(call.args[0]))), last, 'routing')
    spec = dict(model=doc['model']['name'], time='t', timestep=frequency, variables=variables,
                outputs=['Q'], equations=rows)
    graph = convert_model(spec, source_format='formula', target_format='graph')
    if vector:
        program = read_graph(graph)
        seen = set()
        def uses_input(symbol):
            if symbol in seen:
                return False
            seen.add(symbol)
            return any(v in inputs or (v in program.bindings and uses_input(v))
                       for v in program.dependencies[symbol] + program.external_dependencies[symbol])
        _require(uses_input('Q'), last, '向量返回值无法确认与驱动序列等长')
        locations['Q']['vector'] = True
    return graph, inputs, locations


def two_store_view(graph):
    """Only annotate the known flow pattern. Port evidence is rechecked by hydrology_view."""
    program = read_graph(graph)
    if not {'soil_water', 'groundwater', 'quickflow', 'recharge', 'baseflow', 'Q'} <= program.bindings.keys():
        return None
    if not {'P', 'E'} <= graph['variables'].keys() or 'Q' not in graph['outputs']:
        return None
    if (set(program.dependencies['Q']) != {'quickflow', 'baseflow'}
            or 'recharge' not in program.dependencies.get('groundwater_1', [])
            or 'soil_water' not in program.history_dependencies.get('soil_water_1', [])
            or 'groundwater' not in program.history_dependencies.get('groundwater_1', [])):
        return None
    modules = {}
    links = []

    def node(uid, label, kind, symbols, **fields):
        modules[uid] = dict(id=uid, label=label, kind=kind, symbols=symbols, ports=[], **fields)

    def link(src, dest, key, label, role='water'):
        for uid, direction in [(src, 'out'), (dest, 'in')]:
            modules[uid]['ports'].append(dict(id=key, value=key, direction=direction, role=role))
        links.append({'from': src + '.' + key, 'to': dest + '.' + key, 'label': label})

    node('rain', '降水', 'input', ['P'])
    node('pet', '潜在蒸散', 'input', ['E'])
    node('soil', '土壤水库', 'store', [k for k, v in program.bindings.items() if v.module == 'production'],
         states=['soil_water'])
    node('ground', '地下水库', 'store', [k for k, v in program.bindings.items() if v.module == 'routing' and k != 'Q'],
         states=['groundwater'])
    node('merge', '汇流', 'merge', ['Q'])
    node('out', '出口径流', 'outlet', ['Q'])
    link('rain', 'soil', 'P', '降水')
    link('pet', 'soil', 'E', '潜在蒸散', 'control')
    link('soil', 'ground', 'recharge', '渗漏补给')
    link('soil', 'merge', 'quickflow', '快流')
    link('ground', 'merge', 'baseflow', '基流')
    link('merge', 'out', 'Q', '径流')
    return dict(schema='hydrosystem.hydrology-view/v1', equations_sha256=equation_digest(program),
                modules=list(modules.values()), connections=links)
