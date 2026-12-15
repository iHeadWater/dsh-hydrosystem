"""Canonical expression graph for the static, discrete model conversion interface."""

from __future__ import annotations

import ast
from copy import deepcopy
from dataclasses import dataclass
from graphlib import CycleError, TopologicalSorter
import keyword
import math

from .formula import _FUNCTIONS, index_offset, target

SCHEMA = "hydrosystem.semantic-graph/v1"
BINARY = {
    "add": ast.Add, "sub": ast.Sub, "mul": ast.Mult, "div": ast.Div,
    "floor_div": ast.FloorDiv, "mod": ast.Mod, "pow": ast.Pow,
}
UNARY = {"neg": ast.USub, "pos": ast.UAdd, "not": ast.Not}
BOOLEAN = {"and": ast.And, "or": ast.Or}
COMPARE = {"eq": ast.Eq, "ne": ast.NotEq, "lt": ast.Lt, "le": ast.LtE,
           "gt": ast.Gt, "ge": ast.GtE}
OPERATORS = BINARY | UNARY | BOOLEAN | COMPARE
OP_NAMES = {value: name for name, value in OPERATORS.items()}
FUNCTIONS = _FUNCTIONS | {"sum_over"}
RESERVED = FUNCTIONS | {"sum", "range", "math", "checked_lag", "__builtins__", "__name__", "MODEL_METADATA"}


class ConversionError(ValueError):
    """A conversion request cannot be represented by this format version."""


def identifier(name):
    if (not isinstance(name, str) or not name.isidentifier() or keyword.iskeyword(name)
            or name in RESERVED or ast.parse(name, mode="eval").body.id != name):
        raise ConversionError(f"invalid or reserved identifier {name!r}")
    return name


def numeric(value):
    if type(value) not in (int, bool, float) or isinstance(value, float) and not math.isfinite(value):
        raise ConversionError(f"expected a finite numeric or Boolean literal, got {value!r}")
    return value


def integer_literal(expr):
    if isinstance(expr, ast.Constant) and type(expr.value) is int:
        return expr.value
    if (isinstance(expr, ast.UnaryOp) and isinstance(expr.op, (ast.USub, ast.UAdd))
            and isinstance(expr.operand, ast.Constant) and type(expr.operand.value) is int):
        return -expr.operand.value if isinstance(expr.op, ast.USub) else expr.operand.value
    return None


def lag_variable(index, axis):
    if (isinstance(index, ast.BinOp) and isinstance(index.op, ast.Sub)
            and isinstance(index.left, ast.Name) and index.left.id == axis
            and isinstance(index.right, ast.Name)):
        return index.right.id
    return None


def history_size(initial):
    return len(initial) if isinstance(initial, list) else 1


@dataclass
class Equation:
    name: str
    offset: int | None
    value: ast.expr
    module: str | None = None
    line: int | None = None

    def lhs(self, axis):
        name = ast.Name(id=self.name, ctx=ast.Load())
        if self.offset is None:
            return name
        index = ast.Name(id=axis, ctx=ast.Load())
        if self.offset:
            index = ast.BinOp(left=index, op=ast.Add(), right=ast.Constant(self.offset))
        return ast.Subscript(value=name, slice=index, ctx=ast.Load())


def equation(assignment, axis, *, module=None, line=None):
    claim = None
    if isinstance(assignment, ast.Assign) and len(assignment.targets) == 1:
        claim = target(assignment.targets[0], axis)
    if claim is None:
        raise ConversionError("expected one explicit assignment to a name or time-indexed name")
    name, offset = claim
    return Equation(name, offset, assignment.value, module, line)


class References(ast.NodeVisitor):
    def __init__(self, axis, variables, bindings):
        self.axis = axis
        self.variables = variables
        self.bindings = bindings
        self.local = {}
        self.dependencies = set()
        self.history = {}
        self.external = set()
        self.uses_time = False
        self.reads_clock = False

    def visit_Name(self, node):
        name = node.id
        if name in self.local:
            return
        if name == self.axis:
            self.uses_time = True
            self.reads_clock = True
        elif name in self.bindings:
            if self.bindings[name].offset is not None:
                raise ConversionError(f"time-indexed value {name!r} requires an explicit index")
            self.dependencies.add(name)
        elif name not in self.variables:
            raise ConversionError(f"undeclared value {name!r}")
        else:
            self.external.add(name)

    def visit_Subscript(self, node):
        name = node.value.id if isinstance(node.value, ast.Name) else None
        binding = self.bindings.get(name) if name not in self.local else None
        if binding is not None and binding.offset is not None:
            offset = index_offset(node.slice, self.axis)
            if offset is not None:
                self.check_lag(node, name, binding.offset, -offset, -offset)
            elif (index := lag_variable(node.slice, self.axis)) in self.local:
                self.check_lag(node, name, binding.offset, *self.local[index], dynamic=True)
            else:
                raise ConversionError(f"computed history index for {name!r}; use a constant offset or {self.axis} - i inside sum_over")
        else:
            if binding is not None and any(isinstance(part, ast.Name) and part.id == self.axis
                                           for part in ast.walk(node.slice)):
                raise ConversionError(f"scalar {name!r} cannot be read as time-indexed history; declare and write a series")
            self.visit(node.value)
        # Index addressing already has a value dependency, e.g. P[t] or S[t-1].
        # Keep a separate clock read for arithmetic and tests such as t == 0.
        reads_clock = self.reads_clock
        self.visit(node.slice)
        self.reads_clock = reads_clock

    def check_lag(self, node, name, write_offset, lower, upper, *, dynamic=False):
        if lower is not None and upper is not None and lower > upper:
            return
        same_step = -write_offset
        if lower is not None and lower < same_step:
            raise ConversionError(f"future reference to {name!r}")
        if (lower is None or lower <= same_step) and (upper is None or same_step <= upper):
            self.dependencies.add(name)
        if not dynamic and upper == same_step:
            return
        if upper is None or upper > same_step:
            read = ast.unparse(node)
            self.history.setdefault(name, set()).add(read)
        info = self.variables.get(name, {})
        if info.get("role") != "state" or "initial" not in info:
            raise ConversionError(f"{name!r} requires a state declaration with initial history")
        if upper is not None and write_offset + upper > history_size(info["initial"]):
            raise ConversionError(f"{name!r} needs {write_offset + upper} initial history values")

    def visit_Call(self, node):
        if node.func.id != "sum_over":
            for arg in node.args:
                self.visit(arg)
            return
        index, lower, upper, body = node.args
        name = index.id
        if name == self.axis or name in self.local or name in self.bindings or name in self.variables:
            raise ConversionError(f"reduction index {name!r} shadows another model value")
        self.visit(lower)
        self.visit(upper)
        self.local[name] = (integer_literal(lower), integer_literal(upper))
        self.visit(body)
        del self.local[name]


def normalize_metadata(metadata):
    if not isinstance(metadata, dict):
        raise ConversionError("model metadata must be an object")
    extra = metadata.keys() - {"model", "time", "variables", "outputs", "entry", "axes", "timestep", "provenance"}
    if extra:
        raise ConversionError(f"unknown model metadata fields: {sorted(extra)}")
    result = deepcopy(metadata)
    result.setdefault("model", "model")
    if not isinstance(result["model"], str) or not result["model"].strip():
        raise ConversionError("model must be a nonempty name")
    result.setdefault("time", "t")
    identifier(result["time"])
    if "entry" in result:
        identifier(result["entry"])
    variables = result.setdefault("variables", {})
    if not isinstance(variables, dict):
        raise ConversionError("variables must be an object")
    for name, info in variables.items():
        identifier(name)
        if name == result["time"]:
            raise ConversionError(f"{name!r} is reserved for the time index")
        if not isinstance(info, dict) or info.get("role") not in {"input", "parameter", "constant", "state", "output", "local"}:
            raise ConversionError(f"{name!r} needs a supported variable role")
        if info["role"] != "state":
            continue
        if "initial" not in info:
            raise ConversionError(f"state {name!r} requires an initial declaration")
        initial = info["initial"]
        values = initial if isinstance(initial, list) else [initial]
        if not values:
            raise ConversionError(f"state {name!r} has empty initial history")
        for value in values:
            if isinstance(value, str):
                reference = variables.get(value)
                if not isinstance(reference, dict) or reference.get("role") not in {"input", "parameter", "constant"}:
                    raise ConversionError(f"state {name!r} has undeclared initial value {value!r}")
            else:
                numeric(value)
    return result


class Program:
    def __init__(self, metadata, equations):
        self.metadata = normalize_metadata(metadata)
        axis, variables = self.metadata["time"], self.metadata["variables"]
        self.bindings = {}
        for item in equations:
            identifier(item.name)
            if item.name == axis or item.name in self.bindings:
                raise ConversionError(f"duplicate equation or reserved time name {item.name!r}")
            if item.offset not in (None, 0, 1):
                raise ConversionError(f"{item.name!r} must assign a scalar, current value, or next state")
            role = variables.get(item.name, {}).get("role")
            if role in {"input", "parameter", "constant"}:
                raise ConversionError(f"cannot write to {role} {item.name!r}")
            if item.offset == 1 and role != "state":
                raise ConversionError(f"next value {item.name!r} needs a state declaration with initial history")
            if role == "state" and item.offset is None:
                raise ConversionError(f"state {item.name!r} needs a time-indexed update")
            if item.module is not None and (not isinstance(item.module, str) or not item.module):
                raise ConversionError(f"invalid module name for {item.name!r}")
            self.bindings[item.name] = item
        if not self.bindings:
            raise ConversionError("model needs at least one equation")
        for name, info in variables.items():
            if info["role"] in {"local", "output"} and name not in self.bindings:
                raise ConversionError(f"{name!r} has no defining equation")
        outputs = self.metadata.setdefault("outputs", sorted(self.bindings))
        if (not isinstance(outputs, list) or not outputs or any(not isinstance(name, str) for name in outputs)
                or len(set(outputs)) != len(outputs) or any(name not in self.bindings for name in outputs)):
            raise ConversionError("outputs must be a nonempty list of distinct defined names")
        self.dependencies = {}
        self.history_dependencies = {}
        self.history_reads = {}
        self.external_dependencies = {}
        self.clock_dependencies = set()
        self.uses_time = any(item.offset is not None for item in equations)
        for name, item in self.bindings.items():
            visitor = References(axis, variables, self.bindings)
            try:
                visitor.visit(item.value)
            except ConversionError as exc:
                position = f" at line {item.line}" if item.line is not None else ""
                raise ConversionError(f"{name}{position}: {exc}") from exc
            self.dependencies[name] = sorted(visitor.dependencies)
            self.history_dependencies[name] = sorted(visitor.history)
            self.history_reads[name] = {value: sorted(reads) for value, reads in visitor.history.items()}
            self.external_dependencies[name] = sorted(visitor.external)
            self.uses_time |= visitor.uses_time
            if visitor.reads_clock:
                self.clock_dependencies.add(name)
        try:
            self.order = tuple(TopologicalSorter({name: self.dependencies[name]
                                                  for name in sorted(self.bindings)}).static_order())
        except CycleError as exc:
            raise ConversionError("same-step cycle: " + " -> ".join(exc.args[1])) from exc

    def arguments(self):
        names = {name for name in self.metadata["variables"] if name not in self.bindings}
        names.update(name for name, item in self.bindings.items() if item.offset is not None)
        return ([self.metadata["time"]] if self.uses_time else []) + sorted(names)


class ExpressionGraph:
    def __init__(self):
        self.nodes = {}
        self.edges = []
        self.shared = {}

    def node(self, op, children=(), **attrs):
        children = tuple(children)
        # Literal keys distinguish True, 1 and 1.0 even though Python equates them.
        key = op, repr(attrs), children
        if key in self.shared:
            return self.shared[key]
        identifier = f"n{len(self.nodes)}"
        self.nodes[identifier] = {"op": op, **attrs}
        self.edges.extend({"source": source, "target": identifier, "port": port}
                          for port, source in enumerate(children))
        self.shared[key] = identifier
        return identifier

    def encode(self, expr):
        if isinstance(expr, ast.Constant):
            return self.node("literal", value=numeric(expr.value))
        if isinstance(expr, ast.Name):
            return self.node("ref", name=identifier(expr.id))
        if isinstance(expr, ast.Subscript):
            return self.node("index", map(self.encode, (expr.value, expr.slice)))
        if isinstance(expr, ast.Tuple) and expr.elts:
            return self.node("tuple", map(self.encode, expr.elts))
        if isinstance(expr, ast.BinOp) and type(expr.op) in OP_NAMES:
            return self.node(OP_NAMES[type(expr.op)], map(self.encode, (expr.left, expr.right)))
        if isinstance(expr, ast.UnaryOp) and type(expr.op) in OP_NAMES:
            if (isinstance(expr.op, (ast.UAdd, ast.USub)) and isinstance(expr.operand, ast.Constant)
                    and type(expr.operand.value) in (int, float)):
                value = numeric(expr.operand.value)
                return self.node("literal", value=-value if isinstance(expr.op, ast.USub) else value)
            return self.node(OP_NAMES[type(expr.op)], (self.encode(expr.operand),))
        if isinstance(expr, ast.BoolOp):
            return self.node(OP_NAMES[type(expr.op)], map(self.encode, expr.values))
        if isinstance(expr, ast.Compare) and all(type(op) in OP_NAMES for op in expr.ops):
            return self.node("compare", map(self.encode, [expr.left, *expr.comparators]),
                             operators=[OP_NAMES[type(op)] for op in expr.ops])
        if isinstance(expr, ast.IfExp):
            return self.node("select", map(self.encode, (expr.test, expr.body, expr.orelse)))
        if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Name) and not expr.keywords:
            name = expr.func.id
            children = expr.args
            if name == "sum_over" and len(children) == 4 and isinstance(children[0], ast.Name):
                return self.node("sum_over", map(self.encode, children[1:]), index=identifier(children[0].id))
            if name in _FUNCTIONS:
                check_call(name, len(children))
                return self.node("call", map(self.encode, children), name=name)
        raise ConversionError(f"unsupported expression {ast.unparse(expr)!r}")


def check_call(name, count):
    valid = count >= 2 if name in {"min", "max"} else count == 3 if name in {"clip", "where"} else (
        count in (1, 2) if name == "log" else count == 1)
    if not valid:
        raise ConversionError(f"invalid argument count for {name!r}")


def decode_expression(op, attrs, args):
    size = len(args)
    expected_fields = {"ref": {"name"}, "literal": {"value"}, "compare": {"operators"},
                       "call": {"name"}, "sum_over": {"index"}}.get(op, set())
    if attrs.keys() != expected_fields:
        raise ConversionError(f"invalid attributes for {op!r}")
    if op == "ref" and not size:
        return ast.Name(id=identifier(attrs["name"]), ctx=ast.Load())
    if op == "literal" and not size:
        return ast.Constant(numeric(attrs["value"]))
    if op == "index" and size == 2:
        return ast.Subscript(value=args[0], slice=args[1], ctx=ast.Load())
    if op == "tuple" and size:
        return ast.Tuple(elts=args, ctx=ast.Load())
    if op in BINARY and size == 2:
        return ast.BinOp(left=args[0], op=BINARY[op](), right=args[1])
    if op in UNARY and size == 1:
        return ast.UnaryOp(op=UNARY[op](), operand=args[0])
    if op in BOOLEAN and size >= 2:
        return ast.BoolOp(op=BOOLEAN[op](), values=args)
    if op == "compare":
        operators = attrs["operators"]
        if isinstance(operators, list) and size == len(operators) + 1 and size >= 2:
            return ast.Compare(left=args[0], ops=[COMPARE[name]() for name in operators], comparators=args[1:])
    if op == "select" and size == 3:
        return ast.IfExp(test=args[0], body=args[1], orelse=args[2])
    if op == "sum_over" and size == 3:
        return call("sum_over", [ast.Name(id=identifier(attrs["index"]), ctx=ast.Load()), *args])
    if op == "call" and attrs["name"] in _FUNCTIONS:
        check_call(attrs["name"], size)
        return call(attrs["name"], args)
    raise ConversionError(f"unknown operator or wrong number of ports for {op!r}")


def call(name, args):
    return ast.Call(func=ast.Name(id=name, ctx=ast.Load()), args=args, keywords=[])


def read_graph(source):
    if source.get("schema") != SCHEMA:
        raise ConversionError(f"expected {SCHEMA}; dependency graphs do not contain the full model semantics")
    nodes, edges, bindings = (source[key] for key in ("nodes", "edges", "bindings"))
    if not isinstance(nodes, dict) or not isinstance(edges, list) or not isinstance(bindings, dict):
        raise ConversionError("graph requires nodes and bindings objects and an edges array")
    ports = {name: {} for name in nodes}
    for edge in edges:
        if not isinstance(edge, dict) or edge.keys() != {"source", "target", "port"}:
            raise ConversionError("graph edges require source, target and port")
        upstream, downstream, port = edge["source"], edge["target"], edge["port"]
        if upstream not in nodes or downstream not in nodes:
            raise ConversionError("edge has a missing node")
        if type(port) is not int or port < 0 or port in ports[downstream]:
            raise ConversionError(f"invalid or duplicate port on node {downstream!r}")
        ports[downstream][port] = upstream
    dependencies = {}
    for name, wires in ports.items():
        if sorted(wires) != list(range(len(wires))):
            raise ConversionError(f"missing port on node {name!r}")
        dependencies[name] = [wires[index] for index in range(len(wires))]
    sorter = TopologicalSorter(dependencies)
    expressions, weights = {}, {}
    try:
        for name in sorter.static_order():
            attrs = nodes[name]
            if not isinstance(attrs, dict) or not isinstance(attrs.get("op"), str):
                raise ConversionError(f"node {name!r} requires an operator")
            weights[name] = 1 + sum(weights[dependency] for dependency in dependencies[name])
            if weights[name] > 100_000:
                raise ConversionError(f"expanded expression at {name!r} is too large")
            try:
                expressions[name] = decode_expression(attrs["op"], {k: v for k, v in attrs.items() if k != "op"},
                                                      [expressions[ref] for ref in dependencies[name]])
            except (ConversionError, KeyError, TypeError) as exc:
                raise ConversionError(f"node {name!r}: {exc}") from exc
    except CycleError as exc:
        raise ConversionError("expression graph has a cycle; use an explicit historical reference") from exc
    equations = []
    for name, binding in bindings.items():
        if (not isinstance(binding, dict) or binding.keys() - {"node", "offset", "module"}
                or binding.get("node") not in expressions):
            raise ConversionError(f"invalid binding for {name!r}")
        offset = binding.get("offset")
        if offset is not None and type(offset) is not int:
            raise ConversionError(f"invalid time offset for {name!r}")
        equations.append(Equation(name, offset, expressions[binding["node"]], binding.get("module")))
    metadata = {name: value for name, value in source.items() if name not in {"schema", "nodes", "edges", "bindings"}}
    return Program(metadata, equations)


def write_graph(program):
    graph = ExpressionGraph()
    bindings = {}
    for name in program.order:
        item = program.bindings[name]
        bindings[name] = {"node": graph.encode(item.value)}
        if item.offset is not None:
            bindings[name]["offset"] = item.offset
        if item.module is not None:
            bindings[name]["module"] = item.module
    return {"schema": SCHEMA, **program.metadata, "bindings": bindings, "nodes": graph.nodes, "edges": graph.edges}
