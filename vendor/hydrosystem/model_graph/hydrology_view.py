"""Validate physical annotations against a model and project them into a wiring diagram."""

import ast
from graphlib import CycleError, TopologicalSorter
from hashlib import sha256
import json

from .semantic import ConversionError, write_graph

SCHEMA = "hydrosystem.hydrology-view/v1"
KINDS = {"input", "outlet", "store", "process", "unit_hydrograph", "linear_reservoir",
         "split", "merge", "routing", "exchange", "delay"}
ROLES = {"water", "control", "history", "exchange"}


def physical_numbers(value):
    """Canonicalize real-valued declarations that pass through JSON number encoders."""
    if isinstance(value, list):
        return [physical_numbers(v) for v in value]
    if type(value) is float and value.is_integer() and abs(value) < 2**53:
        return int(value)
    return value


def semantic_content(program):
    # Keep integer-only indexes, type declarations and Boolean values distinct.
    from copy import deepcopy
    class PhysicalLiterals(ast.NodeTransformer):
        def visit_Subscript(self, node):
            return node

        def visit_Call(self, node):
            if isinstance(node.func, ast.Name) and node.func.id == 'sum_over':
                node.args[-1] = self.visit(node.args[-1])
                return node
            return self.generic_visit(node)

        def visit_Constant(self, node):
            node.value = physical_numbers(node.value)
            return node

    program = deepcopy(program)
    for equation in program.bindings.values():
        equation.value = PhysicalLiterals().visit(equation.value)
    graph = write_graph(program)
    for info in graph['variables'].values():
        if info.get('type') != 'integer':
            for field in ('value', 'initial', 'bounds'):
                if field in info:
                    info[field] = physical_numbers(info[field])
    return graph


def equation_digest(program, *, legacy=False):
    """V2 normalizes physical literals. V1 stays readable for published materials."""
    content = json.dumps(write_graph(program) if legacy else semantic_content(program),
                         sort_keys=True, ensure_ascii=True, separators=(",", ":"), allow_nan=False)
    return sha256(content.encode("ascii")).hexdigest()


def _record(value, required, optional=()):
    if not isinstance(value, dict) or not required <= value.keys() or value.keys() - required - set(optional):
        raise ConversionError(f"水文声明字段应包含 {', '.join(sorted(required))}")
    return value


def _text(value):
    if not isinstance(value, str) or not value.strip():
        raise ConversionError("水文声明需要非空文本")
    return value


def _records(value):
    if not isinstance(value, list):
        raise ConversionError("水文声明需要数组")
    return value


def _symbols(values, known):
    values = [_text(value) for value in _records(values)]
    if not values or len(set(values)) != len(values) or set(values) - known:
        raise ConversionError(f"水文声明中的符号为空、重复或未定义：{values}")
    return values


def _input_role(info):
    unit = info.get("unit")
    if info.get("hydrology") == "control" or isinstance(unit, str) and unit in {
        "step", "day", "s", "dimensionless", "degC", "°C", "K", "%",
    }:
        return "control"
    return None


def _project(program, declaration):
    _record(declaration, {"schema", "equations_sha256", "modules", "connections"})
    if declaration["schema"] != SCHEMA:
        raise ConversionError(f"需要水文声明 {SCHEMA}")
    if declaration["equations_sha256"] not in (equation_digest(program), equation_digest(program, legacy=True)):
        raise ConversionError("计算语义摘要不匹配，请按当前模型修订核对水文声明")
    bindings, variables = program.bindings, program.metadata["variables"]
    known = bindings.keys() | variables.keys()
    nodes, ports = {}, {}
    for module in _records(declaration["modules"]):
        _record(module, {"id", "label", "kind", "symbols", "ports"}, {"states", "description"})
        uid, kind = _text(module["id"]), _text(module["kind"])
        if uid in nodes or "." in uid or kind not in KINDS:
            raise ConversionError(f"模块 {uid!r} 的 ID 重复、包含点或类型未知")
        symbols = _symbols(module["symbols"], known)
        states = _symbols(module["states"], set(symbols)) if "states" in module else []
        if ((kind == "store" and not states) or (kind != "store" and states)
                or any(variables.get(state, {}).get("role") != "state" for state in states)):
            raise ConversionError(f"模块 {uid} 的库体需要真实的跨步状态")
        if kind == "input" and any(variables.get(name, {}).get("role") != "input" for name in symbols):
            raise ConversionError(f"模块 {uid} 的边界输入必须绑定模型输入")
        if kind == "outlet" and not set(symbols) <= set(program.metadata["outputs"]):
            raise ConversionError(f"模块 {uid} 的出口必须绑定模型输出")
        for port in _records(module["ports"]):
            _record(port, {"id", "value", "direction", "role"})
            key = f"{uid}.{_text(port['id'])}"
            value, role, direction = (_text(port[field]) for field in ("value", "role", "direction"))
            if key in ports or "." in port["id"] or value not in known or role not in ROLES or direction not in {"in", "out"}:
                raise ConversionError(f"端口 {key} 的 ID、值、方向或角色无效")
            if (kind == "input" and direction != "out") or (kind == "outlet" and direction != "in"):
                raise ConversionError(f"端口 {key} 的方向与边界类型冲突")
            info = variables.get(value, {})
            if role in {"water", "exchange"} and (info.get("role") in {"parameter", "constant"} or _input_role(info)):
                raise ConversionError(f"端口 {key} 的控制量 {value} 不能作为水量通量")
            if direction == "out":
                valid = value in symbols
            elif role == "history":
                valid = any(value in program.history_dependencies.get(name, ()) for name in symbols)
            else:
                valid = (kind in {"outlet", "split"} and value in symbols) or any(
                    value in program.dependencies.get(name, ()) or value in program.external_dependencies.get(name, ())
                    for name in symbols)
            if not valid:
                raise ConversionError(f"端口 {key} 无对应的方程定义或直接读取：{value}")
            ports[key] = (uid, direction, role, value)
        node = {"id": uid, "kind": kind, "label": _text(module["label"]), "symbols": symbols,
                "states": states}
        if "description" in module:
            node["description"] = _text(module["description"])
        nodes[uid] = node
    if not any(node["kind"] == "outlet" for node in nodes.values()):
        raise ConversionError("水文声明缺少绑定模型输出的边界")
    edges, seen = [], set()
    dependencies = {name: set() for name in nodes}
    for connection in _records(declaration["connections"]):
        _record(connection, {"from", "to"}, {"label"})
        start, end = _text(connection["from"]), _text(connection["to"])
        if start not in ports or end not in ports or (start, end) in seen:
            raise ConversionError(f"连线 {start} → {end} 引用不存在或重复的端口")
        source, direction, role, value = ports[start]
        target, target_dir, target_role, target_value = ports[end]
        if source == target or direction != "out" or target_dir != "in" or (role, value) != (target_role, target_value):
            raise ConversionError(f"连线 {start} → {end} 的端口方向、值或角色不匹配")
        seen.add((start, end))
        edge = {"from": source, "to": target, "value": value, "role": role, "ports": [start, end],
                "label": _text(connection["label"]) if "label" in connection else value}
        edges.append(edge)
        if role != "history":
            dependencies[target].add(source)
    used_ports = {port for edge in edges for port in edge["ports"]}
    if excess := ports.keys() - used_ports:
        raise ConversionError(f"水文端口尚未连接：{', '.join(sorted(excess))}")
    if isolated := nodes.keys() - {endpoint for edge in edges for endpoint in (edge["from"], edge["to"])}:
        raise ConversionError(f"水文模块尚未连接：{', '.join(sorted(isolated))}")
    try:
        order = tuple(TopologicalSorter(dependencies).static_order())
    except CycleError as exc:
        raise ConversionError("水文过程存在同一步环路：" + " → ".join(exc.args[1])) from exc
    attached = {name for node in nodes.values() for name in node["symbols"]}
    return {"nodes": [nodes[name] for name in order], "edges": edges, "source": "declaration",
            "unclassified": [name for name in program.order if name not in attached]}


def _flux_name(value, axis):
    match value:
        case ast.Name(id=name):
            return name
        case ast.Subscript(value=ast.Name(id=name), slice=ast.Name(id=index)) if index == axis:
            return name
    return None


def _identify_balance(program):
    """Recognize only an explicitly typed, dimensionally compatible bucket."""
    axis = program.metadata["time"]
    variables = program.metadata["variables"]
    for item in program.bindings.values():
        name = item.name
        info = variables.get(name, {})
        if item.offset != 1 or info.get("hydrology") != "storage":
            continue
        match item.value:
            case ast.BinOp(
                left=ast.BinOp(
                    left=ast.Subscript(value=ast.Name(id=stored), slice=ast.Name(id=index)),
                    op=ast.Add(), right=added),
                op=ast.Sub(), right=removed,
            ) if stored == name and index == axis:
                inflow, outflow = _flux_name(added, axis), _flux_name(removed, axis)
                incoming, outgoing = variables.get(inflow, {}), variables.get(outflow, {})
                direct = set(program.dependencies[name]) | set(program.external_dependencies[name])
                if (incoming.get("hydrology") != "inflow" or outgoing.get("hydrology") != "outflow"
                        or inflow not in direct or outflow not in direct):
                    continue
                unit = info.get("unit")
                if (not isinstance(unit, str) or unit not in {"mm", "cm", "m", "m³", "m3", "L"}
                        or unit != incoming.get("unit") or unit != outgoing.get("unit")):
                    raise ConversionError(f"{name} 的储量、入流和出流需要相同的每步水量单位，或显式换算")
                if inflow != outflow:
                    yield name, inflow, outflow


def hydrology_view(program, declaration):
    """Return a physical projection or its actionable diagnostic. The math is independent."""
    try:
        if declaration is not None:
            return _project(program, declaration), None
        matches = list(_identify_balance(program))
        if len(matches) == 1:
            name, inflow, outflow = matches[0]
            # An external loss is a prescribed flux, not a calculated model output.
            nodes = [
                {"id": "inflow", "kind": "input", "label": inflow, "symbols": [inflow], "states": []},
                {"id": "storage", "kind": "store", "label": name, "symbols": [name], "states": [name]},
                {"id": "outflow", "kind": "outlet", "label": outflow, "symbols": [outflow], "states": []},
            ]
            edges = [{"from": src, "to": dst, "value": value, "role": "water", "label": value}
                     for src, dst, value in (("inflow", "storage", inflow), ("storage", "outflow", outflow))]
            return {"nodes": nodes, "edges": edges, "source": "storage-balance/v1",
                    "unclassified": [other for other in program.order if other != name]}, None
        return None, "缺少水文过程声明，或缺少能唯一识别储量与通量的方程证据。"
    except ConversionError as exc:
        return None, str(exc)
