"""Render the validated equation AST for reading, without rewriting its operations."""

import ast
from dataclasses import dataclass
from functools import partial
from graphlib import CycleError, TopologicalSorter
from html import escape
import re

from .semantic import OP_NAMES


_ATOM = 9
_INFIX = {
    "or": (1, "or", r"\mathbin{\mathrm{or}}"), "and": (2, "and", r"\mathbin{\mathrm{and}}"),
    "eq": (4, "=", "="), "ne": (4, "≠", r"\ne"), "lt": (4, "<", "<"),
    "le": (4, "≤", r"\le"), "gt": (4, ">", ">"), "ge": (4, "≥", r"\ge"),
    "add": (5, "+", "+"), "sub": (5, "−", "-"),
    "mul": (6, "·", r"\cdot"), "mod": (6, "mod", r"\bmod"),
}


@dataclass(frozen=True)
class Math:
    latex: str
    markup: str
    precedence: int = _ATOM

    def at(self, minimum):
        return fence(self) if self.precedence < minimum else self


def token(tag, text, latex=None):
    return Math(text if latex is None else latex, f"<{tag}>{escape(text)}</{tag}>")


def row(*parts, precedence=_ATOM):
    return Math(" ".join(part.latex for part in parts),
                "<mrow>" + "".join(part.markup for part in parts) + "</mrow>", precedence)


def fence(body, left="(", right=")"):
    delimiters = {"⌊": r"\lfloor", "⌋": r"\rfloor"}
    return row(token("mo", left, r"\left" + delimiters.get(left, left)), body,
               token("mo", right, r"\right" + delimiters.get(right, right)))


def joined(parts, separator):
    interleaved = []
    for part in parts:
        if interleaved:
            interleaved.append(separator)
        interleaved.append(part)
    return row(*interleaved)


def script(base, index, *, power=False):
    tag, marker = ("msup", "^") if power else ("msub", "_")
    base = base.at(_ATOM)
    return Math(f"{base.latex}{marker}{{{index.latex}}}",
                f"<{tag}>{base.markup}{index.markup}</{tag}>", 8)


def identifier(name):
    if match := re.fullmatch(r"([A-Za-z]+)([0-9]+)", name):
        return script(identifier(match[1]), token("mn", match[2]))
    text = name.replace("_", r"\_")
    latex = text if len(name) == 1 and name != "_" else r"\mathit{" + text + "}"
    return token("mi", name, latex)


def fraction(left, right):
    return Math(r"\frac{" + left.latex + "}{" + right.latex + "}",
                f"<mfrac>{left.markup}{right.markup}</mfrac>", 8)


def cases(node, render, *, display=False):
    branches = []
    while isinstance(node, ast.IfExp):
        branches.append((render(node.body), row(token("mtext", "if ", r"\text{if }"), render(node.test))))
        node = node.orelse
    branches.append((render(node), token("mtext", "otherwise", r"\text{otherwise}")))
    latex = r" \\ ".join(f"{value.latex} & {condition.latex}" for value, condition in branches)
    markup = "".join(f"<mtr><mtd>{value.markup}</mtd><mtd>{condition.markup}</mtd></mtr>"
                     for value, condition in branches)
    environment = "dcases" if display else "cases"
    return Math(r"\begin{" + environment + "}" + latex + r"\end{" + environment + "}", "<mrow><mo>{</mo>"
                f'<mtable columnalign="left left">{markup}</mtable></mrow>', 0)


def expression(node, *, exchange=False, display_parameters=None):
    render = partial(expression, exchange=exchange, display_parameters=display_parameters)
    if isinstance(node, ast.Name):
        if exchange:
            return token("mi", node.id, r"\mathit{" + node.id.replace("_", r"\_") + "}")
        symbol = identifier(node.id)
        if display_parameters is not None and node.id in display_parameters:
            return Math(r"\htmlClass{hyd-param}{" + symbol.latex + "}", symbol.markup, symbol.precedence)
        return symbol
    if isinstance(node, ast.Constant):
        if isinstance(node.value, bool):
            return token("mi", str(node.value), r"\mathrm{" + str(node.value) + "}")
        value = repr(node.value)
        if "e" in value and not exchange:
            mantissa, exponent = value.split("e")
            times = token("mo", "×", r"\times")
            return row(token("mn", mantissa), times, script(token("mn", "10"), token("mn", str(int(exponent))), power=True),
                       precedence=6)
        return Math(value, token("mn", value.replace("-", "−")).markup, 7 if value.startswith("-") else _ATOM)
    if isinstance(node, ast.Subscript):
        return script(render(node.value), render(node.slice))
    if isinstance(node, ast.Tuple):
        comma = token("mo", ",")
        values = list(map(render, node.elts))
        return fence(row(values[0], comma) if len(values) == 1 else joined(values, comma))
    if isinstance(node, ast.IfExp):
        return cases(node, render, display=display_parameters is not None)
    if isinstance(node, ast.Call):
        name = node.func.id
        arguments = list(map(render, node.args))
        if name == "sum_over":
            index, lower, upper, term = arguments
            limit = row(index, token("mo", "="), lower)
            sum_sign = Math(r"\sum_{" + limit.latex + "}^{" + upper.latex + "}",
                            f"<munderover><mo>∑</mo>{limit.markup}{upper.markup}</munderover>")
            if exchange:
                return row(sum_sign, Math("{" + term.latex + "}", term.markup))
            return row(sum_sign, term.at(7), precedence=6)
        if name == "sqrt":
            argument = arguments[0]
            return Math(r"\sqrt{" + argument.latex + "}", f"<msqrt>{argument.markup}</msqrt>")
        function = token("mi", name, r"\operatorname{" + name + "}")
        return row(function, fence(joined(arguments, token("mo", ","))))
    if isinstance(node, ast.BinOp):
        left, right = render(node.left), render(node.right)
        op = OP_NAMES[type(node.op)]
        if op == "pow":
            return script(left, right, power=True)
        if op == "div":
            return fraction(left, right)
        if op == "floor_div":
            if exchange:
                return row(left.at(6), token("mo", "//", r"\mathbin{//}"), right.at(7), precedence=6)
            return fence(fraction(left, right), "⌊", "⌋")
        precedence, symbol, latex = _INFIX[op]
        return row(left.at(precedence), token("mo", symbol, latex), right.at(precedence + 1),
                   precedence=precedence)
    if isinstance(node, ast.UnaryOp):
        op = OP_NAMES[type(node.op)]
        precedence, symbol, latex = {"not": (3, "¬", r"\neg"), "neg": (7, "−", "-"), "pos": (7, "+", "+")}[op]
        return row(token("mo", symbol, latex), render(node.operand).at(precedence + 1), precedence=precedence)
    if isinstance(node, ast.BoolOp):
        precedence, symbol, latex = _INFIX[OP_NAMES[type(node.op)]]
        result = joined((render(value).at(precedence + 1) for value in node.values), token("mo", symbol, latex))
        return Math(result.latex, result.markup, precedence)
    if isinstance(node, ast.Compare):
        parts = [render(node.left).at(5)]
        for op, operand in zip(node.ops, node.comparators):
            _, symbol, latex = _INFIX[OP_NAMES[type(op)]]
            if exchange and isinstance(op, ast.Eq):
                latex = r"\mathrel{==}"
            parts.extend((token("mo", symbol, latex), render(operand).at(5)))
        return row(*parts, precedence=4)
    raise TypeError(f"unsupported math display node {type(node).__name__}")


def equation_math(equation, axis, *, exchange=False, display_parameters=None):
    render = partial(expression, exchange=exchange, display_parameters=display_parameters)
    return row(render(equation.lhs(axis)), token("mo", "="), render(equation.value))


def display_order(program):
    """Keep modules contiguous when their quotient preserves every current dependency."""
    module = {name: program.bindings[name].module for name in program.order}
    dependencies = {group: set() for group in module.values()}
    depths = {}
    for name in program.order:
        parents = program.dependencies[name]
        depths[name] = 1 + max((depths[parent] for parent in parents), default=0)
        dependencies[module[name]].update(module[parent] for parent in parents if module[parent] != module[name])
    try:
        # Dictionary order breaks ties deterministically even when two modules
        # become ready together.
        quotient = {group: [parent for parent in dependencies if parent in parents]
                    for group, parents in dependencies.items()}
        rank = {group: i for i, group in enumerate(TopologicalSorter(quotient).static_order())}
    except CycleError:
        return program.order
    variables = program.metadata["variables"]
    primary = program.metadata["outputs"][0]
    primary_is_sink = all(primary not in parents for parents in program.dependencies.values())
    return sorted(program.order, key=lambda name: (
        rank[module[name]], primary_is_sink and name == primary, depths[name],
        -sum(variables[parent]["role"] == "input" for parent in program.external_dependencies[name]),
    ))
