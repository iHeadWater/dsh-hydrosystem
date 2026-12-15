"""DSH authoring conveniences. Exported graphs only contain canonical HydroSystem operators."""
import ast
from collections import Counter

from .formula import target
from .semantic import ConversionError


def single_assignment(equations, declarations):
    """Rename overwritten definitions, never merge different time indices."""
    axis = declarations['time']
    remaining = Counter(item.name for item in equations)
    repeated = {k for k,n in remaining.items() if n > 1}
    if not repeated:
        return
    used = set(remaining) | set(declarations['variables']) | {axis}
    used.update(node.id for item in equations for node in ast.walk(item.value) if isinstance(node, ast.Name))
    aliases = {}
    for name in repeated:
        if len({eq.offset for eq in equations if eq.name == name}) != 1:
            raise ConversionError(f'{name} 同时写入多个时间位置，请拆成显式状态更新')
        if declarations['variables'].get(name, {}).get('role') in ('parameter', 'input', 'constant'):
            raise ConversionError(f'{name} 是只读输入，修正值应另取名称')

    class Version(ast.NodeTransformer):
        def visit_Subscript(self, node):
            key = target(node, axis)
            if key in aliases:
                return ast.Name(id=aliases[key], ctx=ast.Load())
            node.slice = self.visit(node.slice)
            return node

        def visit_Name(self, node):
            return ast.Name(id=aliases.get((node.id, None), node.id), ctx=ast.Load())

    for index, item in enumerate(equations):
        item.value = Version().visit(item.value)
        name = item.name
        remaining[name] -= 1
        if remaining[name]:
            temp = f'{name}_v{index+1}'
            while temp in used:
                temp += '_'
            used.add(temp)
            aliases[name, item.offset] = temp
            item.name, item.offset = temp, None
        else:
            aliases.pop((name, item.offset), None)


class Convolutions(ast.NodeTransformer):
    """Finite causal FIR and normalized Gamma kernels. Age is relative to reset."""
    def __init__(self, axis, variables):
        self.axis, self.variables = axis, variables

    def visit_Call(self, node):
        node = self.generic_visit(node)
        if not isinstance(node.func, ast.Name) or node.func.id not in ('conv', 'gamma_uh'):
            return node
        args = node.args
        if not args or not isinstance(args[0], ast.Name) or node.keywords:
            raise ConversionError('卷积首项必须是显式声明的时间序列名称，参数按顺序传入')
        x = args[0].id
        info = self.variables.get(x, {})
        if info.get('role') != 'state':
            raise ConversionError(f'{x} 必须声明为带历史初值的状态序列，并逐步写入 {x}[{self.axis}]')
        if node.func.id == 'conv':
            if len(args) not in (2,3) or not isinstance(args[1], (ast.List,ast.Tuple)) or not 1 <= len(args[1].elts) <= 128:
                raise ConversionError('使用 conv(X, [w0, w1, ...], Age)，权重长度为 1 到 128')
            # No implicit normalization or padding: caller chooses prehistory or reset.
            terms = []
            for k, w in enumerate(args[1].elts):
                term = f'({ast.unparse(w)}) * {x}[{self.axis}-{k}]'
                if len(args) == 3:
                    term = f'({term} if ({ast.unparse(args[2])}) >= {k} else 0)'
                terms.append(term)
            text = ' + '.join(terms)
        else:
            if len(args) != 5:
                raise ConversionError('使用 gamma_uh(X, Alpha, Scale, KernelSize, Age)，参数为已变换的正值')
            alpha, scale, size, age = (ast.unparse(v) for v in args[1:])
            if isinstance(args[3], ast.Constant) and (type(args[3].value) is not int or not 1 <= args[3].value <= 4096):
                raise ConversionError('Gamma 核长必须为正整数且不超过 4096')
            idx = 'lagIndex'
            taken = {v.id for v in ast.walk(node) if isinstance(v, ast.Name)} | set(self.variables) | {self.axis}
            while idx in taken:
                idx += '_'
            w = f'({idx}+0.5)**(({alpha})-1)*exp(-({idx}+0.5)/({scale}))'
            text = (f'sum_over({idx},0,min(({size})-1,({age})),({w})*{x}[{self.axis}-{idx}])'
                    f'/sum_over({idx},0,({size})-1,{w})')
        return ast.parse(text, mode='eval').body
