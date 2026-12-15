"""Static-only preprocessing for named, single-basin Python models."""
import ast
from copy import deepcopy

from hydrosystem.model_graph.conversion import MATH_FUNCTIONS

UFUNCS = dict(minimum='min', maximum='max', absolute='abs', abs='abs', clip='clip', where='where')
FIELDS = ('precipitation', 'potential_evapotranspiration')


def fail(node, why):
    raise ValueError(f"model.py:{getattr(node, 'lineno', 1)}: {why}")


def name(item):
    return item.id if isinstance(item, ast.Name) else None


def ref(key):
    return ast.Name(key, ast.Load())


def lookup(node, table):
    if (isinstance(node, ast.Subscript) and name(node.value) == table
            and isinstance(node.slice, ast.Constant) and isinstance(node.slice.value, str)):
        return node.slice.value


def assign(key, value, stmt):
    return ast.copy_location(ast.Assign([ast.Name(key, ast.Store())], value), stmt)


def statements(fn):
    return fn.body[1:] if ast.get_docstring(fn) is not None else fn.body


class Replace(ast.NodeTransformer):
    def __init__(self, scope):
        self.scope = scope

    def visit_Name(self, node):
        return self.scope.get(node.id, node)


def substitute(node, scope):
    result = Replace(scope).visit(deepcopy(node))
    # Bound both depth and expansion of repeated substitutions before unparse.
    if any(i >= 5000 for i, _ in enumerate(ast.walk(result))):
        fail(node, '分支或函数展开过大，请拆分成独立方程')
    return result


def expressions(body, scope, returning=False):
    """Symbolically evaluate a side-effect-free branch with simultaneous merge."""
    values = dict(scope)
    for index, stmt in enumerate(body):
        if isinstance(stmt, ast.Return) and returning and stmt.value is not None:
            return substitute(stmt.value, values)
        if isinstance(stmt, ast.If):
            cond = substitute(stmt.test, values)
            if returning and any(isinstance(n, ast.Return) for n in ast.walk(stmt)):
                tail = body[index+1:]
                return ast.IfExp(cond, expressions(stmt.body + tail, values, True),
                                 expressions(stmt.orelse + tail, values, True))
            yes, no = expressions(stmt.body, values), expressions(stmt.orelse, values)
            merged = {}
            for key in sorted(yes.keys() | no.keys()):
                if key not in yes or key not in no:
                    fail(stmt, f'{key} 仅在单侧分支赋值，需明确另一分支的值')
                merged[key] = yes[key] if yes[key] is no[key] else ast.IfExp(cond, yes[key], no[key])
            values = merged
        elif isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and name(stmt.targets[0]):
            values[name(stmt.targets[0])] = substitute(stmt.value, values)
        elif isinstance(stmt, ast.AugAssign) and name(stmt.target) in values:
            key = name(stmt.target)
            values[key] = ast.BinOp(values[key], stmt.op, substitute(stmt.value, values))
        else:
            fail(stmt, '只支持无副作用的标量赋值、条件和返回')
    if returning:
        fail(body[-1] if body else None, '辅助函数存在没有返回值的路径')
    return values


class Calls(ast.NodeTransformer):
    def __init__(self, imports, helpers):
        self.imports, self.helpers, self.stack = imports, helpers, []
        self.count = 0

    def visit_Call(self, node):
        self.count += 1
        if self.count > 1024:
            fail(node, '函数展开超过限制')
        node = self.generic_visit(node)
        key = name(node.func)
        if key in self.helpers:
            fn = self.helpers[key]
            args = fn.args
            names = [a.arg for a in args.posonlyargs + args.args]
            if (fn.decorator_list or args.defaults or args.kwonlyargs or args.kwarg or args.vararg or
                    node.keywords or len(node.args) != len(names) or key in self.stack or len(self.stack) >= 10):
                fail(node, '只支持非递归、定长位置参数的纯函数')
            self.stack.append(key)
            body = [self.visit(deepcopy(s)) for s in statements(fn)]
            expression = expressions(body, {k: ref(k) for k in names}, True)
            called = {n.func for n in ast.walk(expression) if isinstance(n, ast.Call)}
            if any(isinstance(n, ast.Name) and n not in called and n.id not in names for n in ast.walk(expression)):
                fail(fn, '辅助函数含未绑定的全局变量')
            self.stack.pop()
            return substitute(expression, dict(zip(names, node.args)))
        if isinstance(node.func, ast.Attribute) and name(node.func.value) in self.imports:
            module, method = self.imports[name(node.func.value)], node.func.attr
            if (module == 'numpy' and method in ('zeros_like', 'empty_like') and not node.keywords
                    and len(node.args) == 1):
                # Recognized only as the accumulator of a full indexed output loop below.
                return node
            if (module == 'numpy' and method in ('asarray','array') and len(node.keywords) == 1
                    and node.keywords[0].arg == 'dtype' and name(node.keywords[0].value) == 'float'):
                node.keywords = []
            if node.keywords:
                fail(node, '数值函数的关键字参数需单独核对')
            if module == 'numpy' and method in ('array', 'asarray') and len(node.args) == 1:
                return node.args[0]
            if method in MATH_FUNCTIONS or (module == 'numpy' and method in UFUNCS):
                node.func = ref(UFUNCS.get(method, method))
            else:
                fail(node, '不支持此数值操作 ' + method)
        return node


class Forcing(ast.NodeTransformer):
    def __init__(self, symbols, aliases, index=None):
        self.symbols, self.aliases, self.index = symbols, aliases, index

    def visit_Subscript(self, node):
        if self.index and name(node.slice) == self.index:
            key = lookup(node.value, 'forcing') or self.aliases.get(name(node.value))
            if key in self.symbols:
                return ref(self.symbols[key])
        if not self.index and lookup(node, 'forcing') in self.symbols:
            return ref(self.symbols[lookup(node, 'forcing')])
        return self.generic_visit(node)


def normalized_entry(source, entry, parameters):
    tree = ast.parse(source)
    imports, functions = {}, {}
    for item in tree.body:
        if isinstance(item, ast.Import):
            for alias in item.names:
                if alias.name not in ('numpy', 'math'):
                    fail(item, '未解析的依赖 ' + alias.name)
                imports[alias.asname or alias.name] = alias.name
        elif isinstance(item, ast.FunctionDef):
            if item.name in functions:
                fail(item, '重复函数 ' + item.name)
            functions[item.name] = item
        elif not ((isinstance(item, ast.Expr) and isinstance(item.value, ast.Constant)) or
                  (isinstance(item, ast.Assign) and len(item.targets) == 1 and name(item.targets[0]) == 'HYDROSYSTEM_MODEL')):
            fail(item, '需要核对顶层语句或外部依赖')
    fn = functions.pop(entry, None)
    if not fn or fn.decorator_list:
        fail(fn, '需要无装饰器的具名入口')
    reserved = imports.keys() | functions.keys() | {'min','max','abs','range','zip','len'}
    if functions.keys() & imports.keys() or entry in imports or entry in ('min','max','abs','range','zip','len'):
        fail(fn, '入口、函数或模块存在重名')
    for node in ast.walk(tree):
        if ((isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store) and node.id in reserved)
                or (isinstance(node, ast.arg) and node.arg in reserved)):
            fail(node, '局部变量遮蔽了导入或函数名')
    occupied = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)} | set(parameters)
    def fresh(key):
        while key in occupied:
            key += '_'
        occupied.add(key)
        return key

    calls = Calls(imports, functions)
    body = [calls.visit(stmt) for stmt in statements(fn)]
    if not body or not isinstance(body[-1], ast.Return):
        fail(fn, '需要明确的径流返回值')
    result = body[-1].value
    if not (isinstance(result, ast.Dict) and len(result.keys) == 1 and isinstance(result.keys[0], ast.Constant)
            and result.keys[0].value == 'streamflow'):
        fail(body[-1], '需要返回仅含 streamflow 的字典')
    symbols = dict(zip(FIELDS, (fresh('stepRain'), fresh('stepPet'))))
    def synthetic_loop(items, stmt):
        node = ast.parse("for a,b in zip(forcing['precipitation'],forcing['potential_evapotranspiration']): pass").body[0]
        for var, key in zip(node.target.elts, symbols.values()):
            var.id = key
        node.body = items
        return ast.copy_location(node, stmt)

    vector = len(body) < 2 or not isinstance(body[-2], ast.For)
    if vector:
        if 'numpy' not in imports.values() and any(isinstance(n, ast.Call) for n in ast.walk(fn)):
            fail(fn, '无法确定调用是否逐元素运算')
        # Elementwise array arithmetic only. No reductions, slicing, broadcasting or time shifts.
        out = fresh('stepSeries')
        last = ast.copy_location(ast.Expr(ast.Call(ast.Attribute(ref(out), 'append', ast.Load()),
                                                [result.values[0]], [])), body[-1])
        items = [Forcing(symbols, {}).visit(stmt) for stmt in body[:-1] + [last]]
        if any(isinstance(n, (ast.For, ast.If, ast.AugAssign, ast.IfExp, ast.BoolOp)) for stmt in items for n in ast.walk(stmt)):
            fail(fn, '向量模式仅支持逐元素表达式')
        result.values[0] = ref(out)
        body = [assign(out, ast.List([], ast.Load()), fn), synthetic_loop(items, fn), body[-1]]
    else:
        loop = body[-2]
        if isinstance(loop.iter, ast.Call) and name(loop.iter.func) == 'range':
            aliases, prefix = {}, []
            for stmt in body[:-2]:
                if (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and name(stmt.targets[0])
                        and lookup(stmt.value, 'forcing') in symbols):
                    aliases[name(stmt.targets[0])] = lookup(stmt.value, 'forcing')
                else:
                    prefix.append(stmt)
            args = loop.iter.args
            if (not name(loop.target) or loop.orelse or len(args) != 1 or loop.iter.keywords or
                    not isinstance(args[0], ast.Call) or name(args[0].func) != 'len' or
                    len(args[0].args) != 1 or args[0].keywords or
                    not (name(args[0].args[0]) in aliases or lookup(args[0].args[0], 'forcing') in symbols)):
                fail(loop, '索引循环需要 range(len(驱动序列))')
            index = name(loop.target)
            fn.step_index = index
            if any(isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store) and n.id in (aliases.keys() | {index})
                   for stmt in loop.body for n in ast.walk(stmt)):
                fail(loop, '循环内重新赋值给索引或输入数组')
            replace = Forcing(symbols, aliases, index)
            out = name(result.values[0])
            last = loop.body[-1]
            if (out and isinstance(last, ast.Assign) and len(last.targets) == 1
                    and isinstance(last.targets[0], ast.Subscript) and name(last.targets[0].value) == out
                    and name(last.targets[0].slice) == index):
                if sum(isinstance(n, ast.Name) and n.id == out for n in ast.walk(loop)) != 1:
                    fail(last, '累积输出被读取或多次写入，需声明为状态')
                for stmt in prefix:
                    if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and name(stmt.targets[0]) == out:
                        call = stmt.value
                        if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                                and imports.get(name(call.func.value)) == 'numpy'
                                and call.func.attr in ('zeros_like','empty_like') and len(call.args) == 1
                                and (lookup(call.args[0], 'forcing') in symbols or name(call.args[0]) in aliases)):
                            fail(stmt, '输出数组需要与输入等长的显式初始化')
                        stmt.value = ast.List([], ast.Load())
                loop.body[-1] = ast.copy_location(ast.Expr(ast.Call(ast.Attribute(ref(out), 'append', ast.Load()),
                                                                   [last.value], [])), last)
            body = prefix + [synthetic_loop([replace.visit(stmt) for stmt in loop.body], loop), body[-1]]

    loop = body[-2]
    known = {n.id for stmt in body[:-2] + [loop.target] for n in ast.walk(stmt)
             if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)}
    flat = []
    for stmt in loop.body:
        if isinstance(stmt, ast.If):
            before = {key: ref(key) for key in known}
            changed = expressions([stmt], before)
            copies = []
            for key, expr in changed.items():
                if before.get(key) is expr:
                    continue
                temporary = fresh('branch' + str(len(flat)))
                flat.append(assign(temporary, expr, stmt))
                copies.append(assign(key, ref(temporary), stmt))
                known.add(key)
            flat.extend(copies)
        else:
            flat.append(stmt)
            if isinstance(stmt, ast.Assign):
                known.update(name(t) for t in stmt.targets if name(t))
    loop.body = flat
    fn.body = body
    return ast.fix_missing_locations(fn), vector
