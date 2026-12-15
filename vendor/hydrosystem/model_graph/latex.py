"""Translate a restricted, explicit LaTeX notation into equation syntax."""

import re


class FormulaError(ValueError):
    pass


FUNCTIONS = {"min", "max", "abs", "sqrt", "exp", "log", "ln", "tanh", "sin", "cos",
             "tan", "clip", "floor", "ceil", "where", "len"}
_CONVENTIONAL_AXES = {"t", "i", "j", "k", "time"}
_INDEX = re.compile(r"([A-Za-z_]\w*)(?:\s*[+-]\s*\w+)?")
_COMMANDS = {
    "cdot": " * ", "times": " * ", "div": " / ", "ge": " >= ", "geq": " >= ",
    "le": " <= ", "leq": " <= ", "ne": " != ", "neq": " != ", "land": " and ",
    "lor": " or ", "neg": " not ", "bmod": " % ", "left": "", "right": "", "quad": " ", "qquad": " ",
    "leqslant": " <= ", "geqslant": " >= ", "lambda": "lambda_",
    **{name: name for name in (
        "exp", "log", "ln", "min", "max", "abs", "tanh", "sin", "cos", "tan",
        "alpha", "beta", "gamma", "delta", "epsilon", "theta", "mu", "rho",
        "sigma", "tau", "phi", "omega", "Delta",
    )},
}
_TOKEN = re.compile(r"\s+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|(?:[^\W\d]|_)\w*|\*\*|[()[\],+*/%<>=!\-.:]")
CASES_START, CASES_END = r"\begin{cases}", r"\end{cases}"
_ROWS = re.compile(r"(\\(?:begin|end)\{cases\}|\\\\|&)")


def latex_rows(text, *, cases=False):
    """Split rows at the current nesting level, preserving inner cases."""
    depth = 0
    row = []
    for part in _ROWS.split(text):
        if part == r"\\" and depth == 0:
            yield "".join(row)
            row.clear()
        elif part != "&" or depth or cases:
            row.append(part)
        depth += (part == CASES_START) - (part == CASES_END)
    yield "".join(row)


def _group(text, start):
    if start >= len(text) or text[start] != "{":
        raise FormulaError("expected a braced LaTeX argument")
    depth = 1
    for end in range(start + 1, len(text)):
        if text[end] == "{":
            depth += 1
        elif text[end] == "}":
            depth -= 1
            if depth == 0:
                return text[start + 1:end], end + 1
    raise FormulaError("unclosed LaTeX group")


def _atom(text, start):
    while start < len(text) and text[start].isspace():
        start += 1
    if start == len(text):
        raise FormulaError("missing LaTeX argument")
    if text[start] == "{":
        return _group(text, start)
    return text[start], start + 1


def _case_expression(text, start, axes):
    depth = 1
    for match in _ROWS.finditer(text, start):
        depth += (match[0] == CASES_START) - (match[0] == CASES_END)
        if depth == 0:
            break
    else:
        raise FormulaError("unterminated cases block")
    branches = []
    for row in latex_rows(text[start:match.start()], cases=True):
        if not row.strip():
            continue
        depth = 0
        for separator in _ROWS.finditer(row):
            if separator[0] == "&" and depth == 0:
                break
            depth += (separator[0] == CASES_START) - (separator[0] == CASES_END)
        else:
            raise FormulaError("each cases row needs an expression and a condition")
        value = _rewrite(row[:separator.start()], axes).strip()
        condition = re.sub(r"\\text\{\s*if\s*\}", "", row[separator.end():]).strip()
        default = re.fullmatch(r"(?:\\text\{\s*)?otherwise\s*\}?", condition)
        branches.append((value, None if default else _rewrite(condition, axes)))
    if not branches or branches[-1][1] is not None or any(c is None for _, c in branches[:-1]):
        raise FormulaError("cases requires a final otherwise branch")
    result = branches[-1][0]
    for value, condition in reversed(branches[:-1]):
        comparison = re.sub(r"(?<![<>=!])=(?!=)", "==", condition)
        result = f"({value} if {comparison} else {result})"
    return f"({result})", match.end()


def _rewrite(text, axes):
    text = (text.replace(r"\left", "").replace(r"\right", "")
            .replace(r"\,", " ").replace(r"\!", "").replace(r"\;", " "))
    result = []
    pos = 0
    while pos < len(text):
        char = text[pos]
        pos += 1
        if char in "_^":
            inner, pos = _atom(text, pos)
            if char == "^":
                result.append(f"**({_rewrite(inner, axes)})")
            elif (index := _INDEX.fullmatch(inner.strip())) and index[1] in axes:
                result.append(f"[{''.join(inner.split())}]")
            elif re.fullmatch(r"[\w]+", inner):
                result.append("_" + inner)
            else:
                raise FormulaError(f"unsupported subscript {inner!r}")
        elif char == "\\":
            match = re.match(r"[A-Za-z]+", text[pos:])
            if match is None:
                raise FormulaError("unsupported LaTeX escape")
            name = match[0]
            pos += len(name)
            if name == "begin" and text.startswith("{cases}", pos):
                value, pos = _case_expression(text, pos + len("{cases}"), axes)
                result.append(value)
            elif name == "sum":
                marker = re.match(r"\s*_\s*", text[pos:])
                if marker is None:
                    raise FormulaError(r"sum expects bounds in the form \sum_{k=0}^{n}{expression}")
                limit, pos = _group(text, pos + marker.end())
                index, sep, lower = _rewrite(limit, axes).partition("=")
                index = index.strip()
                marker = re.match(r"\s*\^", text[pos:])
                if not sep or not index.isidentifier() or not lower.strip() or marker is None:
                    raise FormulaError(r"sum expects bounds in the form \sum_{k=0}^{n}{expression}")
                upper, pos = _atom(text, pos + marker.end())
                while pos < len(text) and text[pos].isspace():
                    pos += 1
                body, pos = _group(text, pos)
                result.append(f" sum_over({index}, {lower}, {_rewrite(upper, axes)}, "
                              f"{_rewrite(body, axes | {index})}) ")
            elif name in {"frac", "dfrac", "tfrac"}:
                numerator, pos = _atom(text, pos)
                denominator, pos = _atom(text, pos)
                result.append(f"(({_rewrite(numerator, axes)})/({_rewrite(denominator, axes)}))")
            elif name in {"sqrt", "operatorname", "mathrm", "mathit", "text", "mathbin", "mathrel"}:
                inner, pos = _atom(text, pos)
                inner = inner.strip().replace(r"\_", "_")
                if name == "sqrt":
                    result.append(f"sqrt({_rewrite(inner, axes)})")
                elif (name, inner) in {("mathbin", "//"), ("mathrel", "==")}:
                    result.append(inner)
                elif name == "mathbin" and inner in {r"\mathrm{and}", r"\mathrm{or}"}:
                    result.append(f" {_rewrite(inner, axes)} ")
                elif name in {"operatorname", "mathrm", "mathit", "text"} and inner.isidentifier():
                    result.append(inner)
                    if name == "mathit" and text.startswith("_", pos):
                        index, pos = _atom(text, pos + 1)
                        result.append(f"[{_rewrite(index, axes)}]")
                else:
                    raise FormulaError(f"expected a single identifier in \\{name}")
            elif name in _COMMANDS:
                value = _COMMANDS[name]
                result.append(f" {value} " if value.isidentifier() else value)
            else:
                raise FormulaError(f"unsupported LaTeX command \\{name}")
        elif char == "{":
            inner, pos = _group(text, pos - 1)
            result.append(f"({_rewrite(inner, axes)})")
        else:
            result.append(char)
    return "".join(result)


def _multiplication(text, symbols, calls):
    tokens = []
    end = 0
    for match in _TOKEN.finditer(text):
        if match.start() != end:
            raise FormulaError(f"unsupported character {text[end]!r}")
        end = match.end()
        if not match[0].isspace():
            tokens.append(match)
    if end != len(text):
        raise FormulaError(f"unsupported character {text[end]!r}")
    if not tokens:
        return ""
    operators = {"and", "or", "if", "else", "not"}
    result = [tokens[0][0]]
    for first, second in zip(tokens, tokens[1:]):
        left, right = first[0], second[0]
        number = left[0].isdigit() or left.startswith(".") and len(left) > 1
        left_value = left not in operators and (number or left.isidentifier() or left in {")", "]"})
        right_value = right not in operators and (right[0].isdigit() or right.isidentifier())
        # Explicit and standard function spellings keep call syntax. A
        # declared quantity or a spaced unknown identifier denotes a product.
        parenthesized_factor = right == "(" and left not in calls and (
            not left.isidentifier() or left in symbols or first.end() < second.start())
        if left_value and (right_value or parenthesized_factor):
            result.append("*")
        if left in operators or right in operators:
            result.append(" ")
        result.append(right)
    return "".join(result)


def translate(text: str, *, axis="t", symbols=()) -> str:
    axes = _CONVENTIONAL_AXES | {axis}
    calls = FUNCTIONS | {"sum_over"} | set(re.findall(r"\\operatorname\{([A-Za-z_]\w*)\}", text))

    return _multiplication(_rewrite(text, axes), symbols, calls)
