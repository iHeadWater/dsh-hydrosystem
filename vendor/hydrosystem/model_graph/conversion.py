"""Static readers and generators for independent formula, code and semantic graph inputs."""

from __future__ import annotations

import ast
import json
from pprint import pformat
import re
from textwrap import indent

from .lowering import Convolutions, single_assignment
from .formula import document_equations, normalize_equation, target
from .semantic import (ConversionError, ExpressionGraph, Program, call, equation, history_size,
                       integer_literal, lag_variable, normalize_metadata, read_graph, write_graph)

MATH_FUNCTIONS = {"sqrt", "exp", "log", "tanh", "sin", "cos", "tan", "floor", "ceil"}
HELPERS = {"clip", "where"}
GENERATED_HELPERS = HELPERS | {"checked_lag"}
METADATA = re.compile(r"^```model-metadata[ \t]*\n(.*?)^```[ \t]*$", re.S | re.M)
LATEX_METADATA = re.compile(r"^% model-metadata/v1[ \t]*\n((?:^% [^\n]*\n)+?)^% end-model-metadata[ \t]*$", re.M)
FORMATS = {"formula", "python", "graph"}


def _merge_metadata(declared, supplied):
    if not isinstance(declared, dict) or supplied is not None and not isinstance(supplied, dict):
        raise ConversionError("model metadata must be an object")
    supplied = supplied or {}
    for name in declared.keys() & supplied.keys():
        if declared[name] != supplied[name]:
            raise ConversionError(f"conflicting declaration of {name!r}")
    return declared | supplied


def _as_assignment(text):
    statements = ast.parse(text).body
    if len(statements) != 1:
        raise ConversionError("expected one equation per row")
    return statements[0]


class _NormalizeExpressions(ast.NodeTransformer):
    def __init__(self, *, python=False, math_alias=False, imports=(), axis="t", variables=None, offsets=None):
        self.python = python
        self.math_alias = math_alias
        self.imports = imports
        self.axis = axis
        self.variables = variables or {}
        self.offsets = offsets or {}

    def visit_Subscript(self, node):
        node = self.generic_visit(node)
        if not self.python or "checked_lag" not in self.imports or not isinstance(node.value, ast.Name):
            return node
        name = node.value.id
        index = node.slice
        if (not isinstance(index, ast.BinOp) or not isinstance(index.op, ast.Sub)
                or not isinstance(index.left, ast.Name) or index.left.id != self.axis
                or not isinstance(index.right, ast.Call) or not isinstance(index.right.func, ast.Name)
                or index.right.func.id != "checked_lag"):
            return node
        guard = index.right
        offset = self.offsets.get(name)
        info = self.variables.get(name, {})
        if (offset is None or info.get("role") != "state" or len(guard.args) != 3 or guard.keywords
                or not isinstance(guard.args[0], ast.Name)
                or tuple(map(integer_literal, guard.args[1:])) != (-offset, history_size(info["initial"]) - offset)):
            raise ConversionError(f"invalid history guard for {name!r}")
        index.right = guard.args[0]
        return node

    def visit_Call(self, node):
        node = self.generic_visit(node)
        func = node.func
        if (self.python and self.math_alias and isinstance(func, ast.Attribute)
                and isinstance(func.value, ast.Name) and func.value.id == "math"
                and func.attr in MATH_FUNCTIONS):
            return call(func.attr, node.args) if not node.keywords else node
        if not isinstance(func, ast.Name) or node.keywords:
            return node
        if not self.python:
            if func.id == "ln" and len(node.args) == 1:
                return call("log", node.args)
            return node
        if func.id in MATH_FUNCTIONS | HELPERS and func.id not in self.imports:
            raise ConversionError(f"{func.id!r} needs its documented import")
        if func.id in {"ln", "sum_over"}:
            raise ConversionError(f"use the Python spelling of {func.id!r}")
        if func.id != "sum" or len(node.args) != 1 or not isinstance(node.args[0], ast.GeneratorExp):
            return node
        generator = node.args[0]
        if len(generator.generators) != 1:
            return node
        loop = generator.generators[0]
        span = loop.iter
        if (loop.ifs or loop.is_async or not isinstance(loop.target, ast.Name) or not isinstance(span, ast.Call)
                or not isinstance(span.func, ast.Name) or span.func.id != "range"
                or span.keywords or len(span.args) not in (1, 2)):
            return node
        lower, exclusive = span.args if len(span.args) == 2 else (ast.Constant(0), span.args[0])
        if isinstance(exclusive, ast.BinOp) and isinstance(exclusive.op, ast.Add) and _one(exclusive.right):
            inclusive = exclusive.left
        elif isinstance(exclusive, ast.Constant) and type(exclusive.value) is int:
            inclusive = ast.Constant(exclusive.value - 1)
        else:
            inclusive = ast.BinOp(left=exclusive, op=ast.Sub(), right=ast.Constant(1))
        return call("sum_over", [ast.Name(id=loop.target.id, ctx=ast.Load()), lower, inclusive, generator.elt])


def _one(value):
    return isinstance(value, ast.Constant) and type(value.value) is int and value.value == 1


def _formula_rows(source, notation):
    if isinstance(source, dict):
        rows = source.get("equations")
        if not isinstance(rows, list):
            raise ConversionError("structured formula needs an equations array")
        for number, row in enumerate(rows, 1):
            if isinstance(row, str):
                yield row, "plain", number, None
            elif isinstance(row, dict) and not (row.keys() - {"expression", "notation", "module", "source"}):
                yield row["expression"], row.get("notation", "plain"), number, row.get("module")
            else:
                raise ConversionError(f"invalid formula row {number}")
        return
    if notation is None:
        notation = ("latex" if LATEX_METADATA.search(source) else
                    "markdown" if any(token in source for token in ("```", "$$", r"\[")) else "plain")
    stripped = METADATA.sub(lambda match: "\n" * match[0].count("\n"), source)
    for text, syntax, line in document_equations(stripped, notation):
        yield text, syntax, line, None


def _normalize_value(item, normalizer):
    item.value = normalizer.visit(item.value)
    try:
        ExpressionGraph().encode(item.value)
    except ConversionError as exc:
        prefix = f"line {item.line}: " if item.line is not None else ""
        raise ConversionError(f"{prefix}{item.name}: {exc}") from exc
    return item


def _read_formula(source, metadata, notation):
    if isinstance(source, dict):
        declared = {key: value for key, value in source.items() if key != "equations"}
    else:
        blocks = METADATA.findall(source) + ["\n".join(line[2:] for line in block.splitlines())
                                             for block in LATEX_METADATA.findall(source)]
        if len(blocks) > 1:
            raise ConversionError("expected one model-metadata block")
        declared = json.loads(blocks[0]) if blocks else {}
    options = _merge_metadata(declared, metadata)
    modules = options.pop("modules", {})
    if not isinstance(modules, dict):
        raise ConversionError("modules must be an object")
    declared_notation = options.pop("notation", None)
    if notation is not None and declared_notation not in (None, notation):
        raise ConversionError("conflicting formula notation")
    notation = notation or declared_notation
    if notation not in (None, "plain", "latex", "markdown"):
        raise ConversionError(f"unknown formula notation {notation!r}")
    declarations = normalize_metadata(options)
    axis = declarations["time"]
    equations = []
    for text, syntax, number, module in _formula_rows(source, notation):
        try:
            if syntax not in ("plain", "latex"):
                raise ConversionError(f"unknown equation notation {syntax!r}")
            statement = _as_assignment(normalize_equation(text, syntax, axis=axis, symbols=declarations["variables"]))
            item = equation(statement, axis, module=module, line=number)
            item.value = Convolutions(axis, declarations["variables"]).visit(item.value)
            if item.name in modules and module not in (None, modules[item.name]):
                raise ConversionError(f"conflicting module declaration for {item.name!r}")
            item.module = modules.get(item.name, item.module)
        except (ValueError, SyntaxError) as exc:
            raise ConversionError(f"equation at line {number}: {exc}") from exc
        equations.append(_normalize_value(item, _NormalizeExpressions()))
    if modules.keys() - {item.name for item in equations}:
        raise ConversionError("module declaration names an undefined equation")
    single_assignment(equations, declarations)
    return Program(options, equations)


def _python_header(tree):
    declared = None
    math_alias = False
    imports = set()
    entry = None
    for node in tree.body:
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
            continue
        if (isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name)
                and node.targets[0].id == "MODEL_METADATA" and declared is None):
            declared = ast.literal_eval(node.value)
            if not isinstance(declared, dict):
                raise ConversionError(f"MODEL_METADATA must be a dictionary at line {node.lineno}")
        elif (isinstance(node, ast.Import) and len(node.names) == 1 and node.names[0].name == "math"
              and node.names[0].asname is None):
            math_alias = True
        elif (isinstance(node, ast.ImportFrom) and not node.level and node.module in {"math", "hydrosystem.model_graph.operators"}
              and all(alias.asname is None and alias.name in (MATH_FUNCTIONS if node.module == "math" else GENERATED_HELPERS)
                      for alias in node.names)):
            imports.update(alias.name for alias in node.names)
        elif isinstance(node, ast.FunctionDef) and entry is None and not node.decorator_list:
            entry = node
        else:
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                raise ConversionError(f"unsupported Python module statement at line {node.lineno}: "
                                      f"{ast.unparse(node)} is outside the equation-level reader. "
                                      "Supply versioned model equations to convert, or use model-graph python --entry "
                                      "to inspect source dependencies.")
            raise ConversionError(f"unsupported Python module statement at line {node.lineno}")
    if entry is None:
        raise ConversionError("Python module needs a model function")
    return ({} if declared is None else declared), entry, math_alias, imports


def _python_assignment(statement, axis):
    if isinstance(statement, ast.If) and len(statement.body) == len(statement.orelse) == 1:
        yes = _python_assignment(statement.body[0], axis)
        no = _python_assignment(statement.orelse[0], axis)
        if (yes.name, yes.offset) != (no.name, no.offset):
            raise ConversionError("both conditional branches must assign the same target")
        yes.value = ast.IfExp(test=statement.test, body=yes.value, orelse=no.value)
        yes.line = statement.lineno
        return yes
    return equation(statement, axis, line=statement.lineno)


def _accumulator(loop, item):
    update = loop.body[0] if len(loop.body) == 1 else None
    initial = item.value
    if (loop.orelse or item.offset is not None or not isinstance(initial, ast.Constant)
            or type(initial.value) is not int or initial.value != 0 or not isinstance(update, ast.AugAssign)
            or not isinstance(update.op, ast.Add) or not isinstance(update.target, ast.Name)
            or update.target.id != item.name or not isinstance(loop.target, ast.Name)):
        raise ConversionError("supported loop is a zero-initialized scalar accumulator over range")
    iterator = ast.comprehension(target=loop.target, iter=loop.iter, ifs=[], is_async=0)
    item.value = call("sum", [ast.GeneratorExp(elt=update.value, generators=[iterator])])


def _read_python_tree(tree, metadata):
    declared, entry, math_alias, imports = _python_header(tree)
    options = _merge_metadata(declared, metadata)
    modules = options.pop("modules", {})
    if not isinstance(modules, dict):
        raise ConversionError("modules must be an object")
    if options.get("entry", entry.name) != entry.name:
        raise ConversionError(f"declared entry does not match Python function {entry.name!r}")
    if entry.name != "model":
        options["entry"] = entry.name
    declarations = normalize_metadata(options)
    axis = declarations["time"]
    signature = entry.args
    if signature.vararg or signature.kwarg or signature.defaults or signature.kwonlyargs or signature.posonlyargs:
        raise ConversionError("Python entry requires plain named positional arguments")
    body = entry.body
    if ast.get_docstring(entry, clean=False) is not None:
        body = body[1:]
    if not body or not isinstance(body[-1], ast.Return) or not isinstance(body[-1].value, ast.Dict):
        raise ConversionError("Python entry must return a dictionary of declared outputs")
    outputs = body[-1].value
    names = [key.value if isinstance(key, ast.Constant) else None for key in outputs.keys]
    if not all(isinstance(name, str) for name in names):
        raise ConversionError("return keys must be literal output names")
    options = _merge_metadata(options, {"outputs": names})
    equations = []
    for statement in body[:-1]:
        try:
            if isinstance(statement, ast.For) and equations:
                _accumulator(statement, equations[-1])
                equations[-1].line = statement.lineno
            else:
                equations.append(_python_assignment(statement, axis))
        except ConversionError as exc:
            raise ConversionError(f"line {statement.lineno}: {exc}") from exc
    normalizer = _NormalizeExpressions(python=True, math_alias=math_alias, imports=imports, axis=axis,
                                       variables=declarations["variables"],
                                       offsets={item.name: item.offset for item in equations})
    for item in equations:
        item.module = modules.get(item.name)
        _normalize_value(item, normalizer)
    single_assignment(equations, declarations)
    program = Program(options, equations)
    if modules.keys() - program.bindings.keys():
        raise ConversionError("module declaration names an undefined equation")
    if {arg.arg for arg in signature.args} != set(program.arguments()):
        raise ConversionError(f"Python arguments must be the declared inputs and buffers: {program.arguments()}")
    seen = set()
    for item in equations:
        if set(program.dependencies[item.name]) - seen:
            raise ConversionError(f"Python line {item.line}: {item.name!r} reads an output before it is written")
        seen.add(item.name)
    for name, value in zip(names, outputs.values):
        if target(value, axis) != (name, program.bindings[name].offset):
            raise ConversionError(f"return value for {name!r} must reference its assignment target")
    return program


def _output_metadata(program):
    modules = {name: item.module for name, item in program.bindings.items() if item.module is not None}
    return {**program.metadata, **({"modules": modules} if modules else {})}


def _write_formula(program):
    metadata = json.dumps(_output_metadata(program), indent=2, ensure_ascii=False, allow_nan=False)
    axis = program.metadata["time"]
    # Keep the title data inside the JSON block, where Markdown cannot interpret it.
    equations = "\n".join(f"{ast.unparse(item.lhs(axis))} = {ast.unparse(item.value)}"
                          for item in (program.bindings[name] for name in program.order))
    return f"# Model equations\n\n```model-metadata\n{metadata}\n```\n\n```formula\n{equations}\n```\n"


def _write_latex_formula(program):
    from .math_display import equation_math

    metadata = json.dumps(_output_metadata(program), indent=2, ensure_ascii=True, allow_nan=False)
    axis = program.metadata["time"]
    lines = ["% model-metadata/v1", *("% " + line for line in metadata.split("\n")), "% end-model-metadata", ""]
    for name in program.order:
        expression = equation_math(program.bindings[name], axis, exchange=True).latex
        lines.append(r"\[" + expression + r"\]")
    return "\n".join(lines) + "\n"


class _PythonExpressions(ast.NodeTransformer):
    def __init__(self, program):
        self.math = False
        self.helpers = set()
        self.axis = program.metadata["time"]
        self.variables = program.metadata["variables"]
        self.bindings = program.bindings

    def generic_visit(self, node):
        # Graph expressions may share subtrees. Rebuild each occurrence.
        fields = {}
        for name, value in ast.iter_fields(node):
            if isinstance(value, ast.AST):
                value = self.visit(value)
            elif isinstance(value, list):
                value = [self.visit(item) if isinstance(item, ast.AST) else item for item in value]
            fields[name] = value
        return type(node)(**fields)

    def visit_Subscript(self, node):
        result = self.generic_visit(node)
        if isinstance(node.value, ast.Name) and (lag := lag_variable(node.slice, self.axis)) is not None:
            name = node.value.id
            binding = self.bindings.get(name)
            info = self.variables.get(name, {})
            if binding is not None and binding.offset is not None and info.get("role") == "state":
                self.helpers.add("checked_lag")
                limits = [-binding.offset, history_size(info["initial"]) - binding.offset]
                result.slice.right = call("checked_lag", [ast.Name(id=lag, ctx=ast.Load()),
                                                          *(ast.Constant(value) for value in limits)])
        return result

    def visit_Call(self, node):
        node = self.generic_visit(node)
        name = node.func.id
        if name in MATH_FUNCTIONS:
            self.math = True
            node.func = ast.Attribute(value=ast.Name(id="math", ctx=ast.Load()), attr=name, ctx=ast.Load())
        elif name in HELPERS:
            self.helpers.add(name)
        elif name == "sum_over":
            index, lower, upper, body = node.args
            stop = ast.BinOp(left=upper, op=ast.Add(), right=ast.Constant(1))
            iterable = call("range", [lower, stop])
            loop = ast.comprehension(target=ast.Name(id=index.id, ctx=ast.Store()), iter=iterable, ifs=[], is_async=0)
            return call("sum", [ast.GeneratorExp(elt=body, generators=[loop])])
        return node


def _write_python(program):
    axis = program.metadata["time"]
    formatter = _PythonExpressions(program)
    body = []
    for name in program.order:
        item = program.bindings[name]
        value = formatter.visit(item.value)
        body.append(f"{ast.unparse(item.lhs(axis))} = {ast.unparse(value)}")
    outputs = [f"{name!r}: {ast.unparse(program.bindings[name].lhs(axis))}" for name in program.metadata["outputs"]]
    body.append("return {" + ", ".join(outputs) + "}")
    lines = ['"""Model converted by HydroSystem."""', *_python_imports(formatter)]
    lines.append("\nMODEL_METADATA = " + pformat(_output_metadata(program), sort_dicts=True, width=88))
    lines.append(f"\n\ndef {program.metadata.get('entry', 'model')}({', '.join(program.arguments())}):")
    lines.append(indent("\n".join(body), "    "))
    return "\n".join(lines) + "\n"


def _python_imports(formatter):
    if formatter.math:
        yield "import math"
    if formatter.helpers:
        yield "from hydrosystem.model_graph.operators import " + ", ".join(sorted(formatter.helpers))


def convert_model(source, *, source_format, target_format, metadata=None, notation=None, filename="<model>"):
    """Convert an explicit source to a canonical graph, equation source or Python source."""
    try:
        if source_format not in FORMATS or target_format not in FORMATS | {"latex"}:
            raise ConversionError("source formats are formula, python and graph; latex is also a target format")
        if notation is not None and source_format != "formula":
            raise ConversionError("notation only applies to a formula source")
        if source_format == "formula":
            program = _read_formula(source, metadata, notation)
        elif source_format == "python":
            program = _read_python_tree(ast.parse(source), metadata)
        else:
            if metadata is not None:
                raise ConversionError("graph declarations must be in the graph")
            program = read_graph(json.loads(source) if isinstance(source, str) else source)
        # Guarantee portable JSON metadata for every output representation.
        json.dumps(program.metadata, allow_nan=False)
        if target_format == "graph":
            return write_graph(program)
        return {"formula": _write_formula, "latex": _write_latex_formula, "python": _write_python}[target_format](program)
    except (AttributeError, KeyError, RecursionError, SyntaxError, TypeError, ValueError) as exc:
        if isinstance(exc, SyntaxError) and exc.lineno is not None:
            raise ConversionError(f"{filename}:{exc.lineno}: {exc.msg}") from exc
        raise ConversionError(f"{filename}: {exc}") from exc
