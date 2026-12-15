"""Compile the validated equation program and its full daily loop together."""

import ast
from textwrap import indent

from . import operators
from .conversion import _PythonExpressions


class _LoopExpressions(_PythonExpressions):
    def __init__(self, program):
        super().__init__(program)
        self.definitions = []
        self.names = set(program.arguments()) | program.bindings.keys() | {self.axis}
        self.names.update(node.id for item in program.bindings.values() for node in ast.walk(item.value)
                          if isinstance(node, ast.Name))

    def unused(self, prefix):
        name = prefix
        while name in self.names:
            name += "_"
        self.names.add(name)
        return name

    def visit_Call(self, node):
        if node.func.id != "sum_over":
            return super().visit_Call(node)

        index, lower, upper, term = node.args
        lower, upper = self.visit(lower), self.visit(upper)
        enclosing = self.definitions
        self.definitions = []
        value = self.visit(term)
        nested, self.definitions = self.definitions, enclosing
        helper = self.unused("_sum_terms")
        total = self.unused("_total")
        start, stop = self.unused("_start"), self.unused("_stop")
        limit = ast.BinOp(left=upper, op=ast.Add(), right=ast.Constant(1))
        lines = [f"def {helper}({start}, {stop}):", f"    {total} = 0",
                 f"    for {index.id} in range({start}, {stop}):",
                 *(indent(definition, "        ") for definition in nested),
                 f"        {total} += {ast.unparse(value)}", f"    return {total}"]
        self.definitions.append("\n".join(lines))
        # Call at the expression site to preserve lazy conditional evaluation.
        return ast.Call(func=ast.Name(id=helper, ctx=ast.Load()), args=[lower, limit], keywords=[])


def compile_daily_loop(program, streamflow):
    import math
    import numpy as np
    from numba import njit

    expressions = _LoopExpressions(program)
    args = [name for name in program.arguments() if name != expressions.axis]
    count = expressions.unused("_count")
    result = expressions.unused("_streamflow")
    entry = expressions.unused("_kernel")
    step = []
    for name in program.order:
        item = program.bindings[name]
        value = ast.unparse(expressions.visit(item.value))
        step.extend(expressions.definitions)
        expressions.definitions.clear()
        step.append(f"{ast.unparse(item.lhs(expressions.axis))} = {value}")
    flow = ast.unparse(program.bindings[streamflow].lhs(expressions.axis))
    step.append(f"{result}.append({flow})")
    source = "\n".join([f"def {entry}({', '.join([count, *args])}):",
                        f"    {result} = []",
                        f"    for {expressions.axis} in range({count}):",
                        indent("\n".join(step), "        "), f"    return {result}"])
    namespace = {"math": math}
    namespace.update({name: njit(getattr(operators, name)) for name in expressions.helpers})
    exec(compile(source, "<hydrosystem-numba-loop>", "exec"), namespace)
    compiled = njit(boundscheck=True, fastmath=False)(namespace[entry])
    buffers = [name in program.bindings and program.bindings[name].offset is not None for name in args]

    def run(count, *values):
        # State uses the same initial values and history slots as the Python wrapper.
        return compiled(count, *(np.asarray(value, dtype=np.float64) if is_buffer else value
                                 for value, is_buffer in zip(values, buffers, strict=True)))

    return run
