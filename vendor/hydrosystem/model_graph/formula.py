"""Lower explicit equations and residual constraints without evaluating input."""

from __future__ import annotations

import ast
from collections import defaultdict
import re
import textwrap

from .graph import Graph
from .latex import CASES_END, CASES_START, FUNCTIONS as _FUNCTIONS, FormulaError, latex_rows, translate

_EQUAL = re.compile(r"(?<![<>=!])=(?!=)")
_BLOCK = re.compile(
    r"```(?P<fence>latex|tex|math|formula|equations)?[ \t]*\n(?P<code>.*?)^```[ \t]*$"
    r"|\$\$(?P<display>.*?)\$\$|\\\[(?P<bracket>.*?)\\\]", re.S | re.M
)


def document_equations(text, notation):
    if notation == "markdown":
        for block in _BLOCK.finditer(text):
            section = block["code"] or block["display"] or block["bracket"] or ""
            syntax = "plain" if block["fence"] in {"formula", "equations"} else "latex"
            first_line = text.count("\n", 0, block.start()) + (2 if block["code"] else 1)
            yield from equation_rows(section, syntax, first_line)
    else:
        yield from equation_rows(text, notation, 1)


def equation_rows(text, notation, first_line):
    text = textwrap.dedent(text)
    if notation == "latex":
        text = re.sub(r"\\(?:begin|end)\{(?:aligned|align\*?|gather\*?)\}", "", text)
        text = text.replace("$$", "").replace(r"\[", "").replace(r"\]", "")
    current = []
    start = first_line
    cases_depth = 0
    for line_no, line in enumerate(text.splitlines(), first_line):
        line = line.strip().removesuffix("$").removeprefix("$").strip()
        if not line or line.startswith(("#", "%")):
            continue
        if not current:
            start = line_no
        cases_depth += line.count(CASES_START) - line.count(CASES_END)
        current.append(line)
        if cases_depth > 0:
            continue
        row = " ".join(current)
        current.clear()
        for equation in latex_rows(row) if notation == "latex" else (row,):
            if equation.strip():
                yield equation.strip(), notation, start
    if current:
        raise FormulaError(f"line {start}: unterminated cases block")


def normalize_equation(text, notation, *, axis, symbols=()):
    if notation == "latex":
        return translate(text, axis=axis, symbols=symbols)
    return text.replace("^", "**")


def index_offset(index, axis):
    if isinstance(index, ast.Name) and index.id == axis:
        return 0
    if (isinstance(index, ast.BinOp) and isinstance(index.op, (ast.Add, ast.Sub))
            and isinstance(index.left, ast.Name) and index.left.id == axis
            and isinstance(index.right, ast.Constant) and type(index.right.value) is int):
        return index.right.value if isinstance(index.op, ast.Add) else -index.right.value
    return None


def target(node, axis):
    if isinstance(node, ast.Name):
        return node.id, None
    if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name):
        offset = index_offset(node.slice, axis)
        if offset is not None:
            return node.value.id, offset
    return None


class FormulaCompiler:
    def __init__(self, spec, file):
        self.file = file
        self.axis = spec.get("time", "t")
        self.graph = Graph(spec.get("model", "formula"), "formula")
        self.root = self.graph.group(self.graph.name, kind="model")
        self.variables = spec.get("variables", {})
        self.producers = {}
        self.current = None
        self.dependencies = defaultdict(set)
        self.bound = {}
        self.group = self.root
        self.source = None
        for name, info in self.variables.items():
            if not name.isidentifier() or not isinstance(info, dict):
                raise FormulaError(f"invalid variable declaration {name!r}")
            if info.get("role") in {"input", "parameter", "constant"}:
                traits = {key: info[key] for key in ("role", "unit", "description", "value")
                          if key in info}
                self.graph.inputs[name] = self.graph.node("input", name, self.root, **traits)

    def expression(self, node):
        graph = self.graph
        if isinstance(node, ast.Name):
            return self.reference(node.id)
        if isinstance(node, ast.Constant) and type(node.value) in {int, float, bool}:
            return graph.node("constant", repr(node.value), self.group, value=node.value)
        if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name):
            return self.reference(node.value.id, node.slice)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and not node.keywords:
            function = node.func.id
            if function == "sum_over" and len(node.args) == 4:
                index, lower, upper, body = node.args
                if not isinstance(index, ast.Name):
                    raise FormulaError("sum_over expects a bound index as its first argument")
                lower_value, upper_value = self.expression(lower), self.expression(upper)
                old = self.bound.copy()
                self.bound[index.id] = graph.node("index", index.id, self.group)
                body_value = self.expression(body)
                index_node = self.bound[index.id]
                self.bound = old
                return graph.operation("reduction", "sum", [
                    ("start", lower_value), ("stop_inclusive", upper_value),
                    ("index", index_node), ("body", body_value)], group=self.group)
            result = graph.operation(
                "operation" if function in _FUNCTIONS else "opaque", function,
                [(f"arg{i}", self.expression(arg)) for i, arg in enumerate(node.args)],
                group=self.group, source=self.source,
            )
            if function not in _FUNCTIONS:
                graph.diagnose("unknown_function", f"{function}: no operator definition",
                               node=result, source=self.source)
            return result
        parts = []
        if isinstance(node, ast.BinOp):
            label, parts = type(node.op).__name__, [("left", node.left), ("right", node.right)]
        elif isinstance(node, ast.UnaryOp):
            label, parts = type(node.op).__name__, [("operand", node.operand)]
        elif isinstance(node, ast.BoolOp):
            label, parts = type(node.op).__name__, list(zip(map(str, range(len(node.values))), node.values))
        elif isinstance(node, ast.Compare):
            label = " ".join(type(op).__name__ for op in node.ops)
            parts = list(zip(map(str, range(len(node.ops) + 1)), [node.left, *node.comparators]))
        elif isinstance(node, ast.IfExp):
            label = "select"
            parts = [("test", node.test), ("true", node.body), ("false", node.orelse)]
        else:
            raise FormulaError(f"unsupported expression {ast.unparse(node)!r}")
        result = graph.node("operation", label, self.group, source=self.source)
        for port, child in parts:
            graph.link(self.expression(child), result, port, "condition" if port == "test" else "data")
        return result

    def reference(self, name, index=None):
        graph = self.graph
        if index is None:
            if name in self.bound:
                return self.bound[name]
            if name == self.axis:
                return graph.node("index", name, self.group)
        producer = self.producers.get(name)
        if producer and index is None and producer[1] is None:
            if self.current:
                self.dependencies[self.current].add(name)
            return producer[0]
        if producer is None and name not in graph.inputs:
            role = "unresolved" if name in self.variables else "inferred_input"
            graph.inputs[name] = graph.node("input", name, self.root, role=role)
            graph.diagnose(role, f"{name}: supply its definition or declare it as an input",
                           node=graph.inputs[name], source=self.source,
                           severity="warning" if role == "unresolved" else "info")
        result = graph.node("read", name if index is None else f"{name}[{ast.unparse(index)}]",
                            self.group, source=self.source)
        if index is not None:
            graph.link(self.expression(index), result, "index")
        if producer:
            offset = index_offset(index, self.axis) if index is not None else None
            shift = offset - producer[1] if offset is not None and producer[1] is not None else None
            kind = "state" if shift is not None and shift < 0 else "data"
            if shift is None:
                kind = "indexed"
                if index is None:
                    graph.diagnose("missing_index", f"{name}: a time index is required here",
                                   node=result, source=self.source)
            elif shift > 0:
                graph.diagnose("future_dependency", f"{name}: reads a future step (+{shift})",
                               node=result, source=self.source)
            if self.current and (shift == 0 or producer[1] is None):
                self.dependencies[self.current].add(name)
            graph.link(producer[0], result, "series", kind, offset=shift)
        else:
            graph.link(graph.inputs[name], result, "series" if index is not None else "value")
        return result

    def compile(self, rows, spec):
        graph = self.graph
        relations = []
        modules = {}
        for original, syntax, source, module in rows:
            try:
                normalized = normalize_equation(original, syntax, axis=self.axis, symbols=self.variables)
                pair = _EQUAL.split(normalized, maxsplit=1)
                if len(pair) != 2:
                    raise FormulaError("expected an equation with a single assignment separator")
                lhs, rhs = (ast.parse(part.strip(), mode="eval").body for part in pair)
                claim = target(lhs, self.axis)
                if claim and claim[0] in graph.inputs:
                    claim = None
                if claim and claim[0] in self.producers:
                    raise FormulaError(f"{claim[0]} has more than one definition; use a piecewise equation")
                parent = self.root
                if module:
                    if module not in modules:
                        modules[module] = graph.group(module, kind="process", parent=self.root)
                    parent = modules[module]
                kind = "equation" if claim else "constraint"
                node = graph.node(kind, ast.unparse(lhs) if claim else original, parent,
                                  expression=normalized, original=original, source=source)
                if claim:
                    self.producers[claim[0]] = (node, claim[1])
                body = graph.group(graph.nodes[node]["label"], kind="expression", parent=parent,
                                   owner=node)
                relations.append((node, body, lhs, rhs, claim, source))
            except (SyntaxError, FormulaError) as error:
                graph.diagnose("invalid_equation", str(error), severity="error", source=source)
        if not relations:
            graph.diagnose("no_equations", "no readable equations found", severity="error")
        for node, body, lhs, rhs, claim, self.source in relations:
            self.group = body
            self.current = claim[0] if claim else None
            try:
                graph.link(self.expression(rhs), node, "rhs")
                if not claim:
                    graph.link(self.expression(lhs), node, "lhs")
                    graph.diagnose("constraint", "relation needs a solve direction or solver",
                                   node=node, source=self.source)
            except FormulaError as error:
                graph.diagnose("unsupported_expression", str(error), node=node,
                               severity="error", source=self.source)
        self.check_cycles_and_initial_states()
        for name in spec.get("outputs", list(self.producers)):
            if name in self.producers:
                graph.outputs[name] = self.producers[name][0]
            else:
                graph.diagnose("missing_output", f"no equation defines {name}",
                               severity="error")
        return graph.to_dict()

    def check_cycles_and_initial_states(self):
        graph = self.graph
        remaining = {name: set(self.dependencies[name]) for name in self.producers}
        downstream = defaultdict(list)
        for name, upstream in remaining.items():
            for dependency in upstream:
                downstream[dependency].append(name)
        ready = [name for name, upstream in remaining.items() if not upstream]
        while ready:
            name = ready.pop()
            del remaining[name]
            for dependent in downstream[name]:
                remaining[dependent].discard(name)
                if not remaining[dependent]:
                    ready.append(dependent)
        if remaining:
            graph.diagnose("same_step_cycle", "cycle or depends on cycle: " + ", ".join(remaining))
        by_node = {node: name for name, (node, _) in self.producers.items()}
        states = dict.fromkeys(by_node[edge["source"]["node"]] for edge in graph.edges
                               if edge["kind"] == "state")
        for name in states:
            node = self.producers[name][0]
            info = self.variables.get(name, {})
            graph.nodes[node]["role"] = "state"
            if "initial" in info:
                initial = info["initial"]
                graph.nodes[node]["initial"] = initial
                if isinstance(initial, str) and initial.isidentifier():
                    if initial not in graph.inputs:
                        graph.inputs[initial] = graph.node("input", initial, self.root, role="initial")
                    endpoint = graph.inputs[initial]
                else:
                    endpoint = graph.node("constant", repr(initial), self.root, value=initial)
                graph.link(endpoint, node, "initial", "initial")
            else:
                graph.diagnose("missing_initial", f"{name}: supply an initial state or history",
                               node=node)


def compile_formulas(text: str, *, notation="plain", path="<formulas>", metadata=None) -> dict:
    spec = metadata or {}
    compiler = FormulaCompiler(spec, path)
    try:
        rows = [(equation, syntax, {"file": path, "line": line}, None)
                for equation, syntax, line in document_equations(text, notation)]
    except FormulaError as error:
        compiler.graph.diagnose("invalid_document", str(error), severity="error")
        rows = []
    return compiler.compile(rows, spec)


def compile_spec(spec: dict, *, path="<model>") -> dict:
    rows = []
    for index, item in enumerate(spec["equations"]):
        if isinstance(item, str):
            item = {"expression": item}
        rows.append((item["expression"], item.get("notation", "plain"),
                     {"file": path, "equation": index, **item.get("source", {})}, item.get("module")))
    return FormulaCompiler(spec, path).compile(rows, spec)
