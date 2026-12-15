"""A bounded AST data-flow pass for model implementations."""

from __future__ import annotations

import ast
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
import tokenize

from .graph import Graph, location


@dataclass
class Module:
    file: Path
    functions: dict
    imports: dict
    constants: dict
    names: dict


def read_module(file):
    if file.stat().st_size > 1_000_000:
        raise ValueError(f"source file exceeds 1 MB: {file}")
    with tokenize.open(file) as stream:
        return parse_module(file, stream.read())


def parse_module(file: Path, source: str | bytes) -> Module:
    tree = ast.parse(source, filename=str(file))
    functions, imports, constants, names = {}, {}, {}, {}
    for node in tree.body:
        if isinstance(node, ast.FunctionDef):
            functions[node.name] = node
            names[node.name] = "function"
        elif isinstance(node, ast.ImportFrom):
            for item in node.names:
                name = item.asname or item.name
                imports[name] = (node.level, node.module or "", item.name)
                names[name] = "import"
        elif isinstance(node, ast.Import):
            for item in node.names:
                name = item.asname or item.name.split(".")[0]
                imports[name] = (0, item.name if item.asname else name, None)
                names[name] = "import"
        elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                if isinstance(target, ast.Name):
                    constants[target.id] = node.value
                    names[target.id] = "value"
    return Module(file, functions, imports, constants, names)


class WrittenNames(ast.NodeVisitor):
    """Find names carried around a loop, including common container updates."""

    def __init__(self):
        self.names = set()

    def visit_Name(self, node):
        if isinstance(node.ctx, (ast.Store, ast.Del)):
            self.names.add(node.id)

    def visit_Subscript(self, node):
        if isinstance(node.ctx, (ast.Store, ast.Del)) and isinstance(node.value, ast.Name):
            self.names.add(node.value.id)
        self.generic_visit(node)

    def visit_Call(self, node):
        if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name):
            if node.func.attr in _MUTATIONS:
                self.names.add(node.func.value.id)
        self.generic_visit(node)

    def visit_FunctionDef(self, node):
        pass

    visit_AsyncFunctionDef = visit_FunctionDef


_MUTATIONS = {"append", "extend", "fill", "update"}
_PURE_BUILTINS = {"range", "len", "min", "max", "abs", "int", "float", "bool", "enumerate", "zip",
                  "round", "list", "tuple", "dict", "sum", "any", "all", "isinstance", "sorted"}
_ARRAY_FUNCTIONS = {"asarray", "array", "ascontiguousarray", "empty", "zeros", "ones", "full",
                    "zeros_like", "ones_like", "full_like", "where", "expand_dims", "repeat",
                    "reshape", "isnan", "maximum", "minimum", "clip", "sum", "any", "all",
                    "shape", "float64", "int64", "power", "sqrt", "exp", "log", "tanh", "ceil",
                    "floor", "concatenate", "convolve", "arange", "cumsum", "stack"}
_READ_METHODS = {"any", "all", "astype", "copy", "get", "items", "keys", "values", "repeat",
                 "reshape", "sum", "tolist"}


class Analyzer:
    def __init__(self, module, entry, root, scope, module_reader=read_module):
        self.root = root
        self.scope = scope
        self.modules = {module.file: module}
        self.module_reader = module_reader
        self.module = module
        if entry not in self.module.functions or self.module.names[entry] != "function":
            raise ValueError(f"top-level function {entry!r} not found in {module.file}")
        self.graph = Graph(entry, "python")
        self.group = None
        self.control = None
        self.stack = []
        self.returns = []
        self.sequence = {}
        self.default_reads = set()
        self.alias_sources = {}
        self.maybe_default = set()
        self.effects = {}

    def path(self):
        return self.module.file.relative_to(self.root).as_posix()

    def make(self, kind, label, node, operands=(), **details):
        if len(self.graph.nodes) >= 25_000:
            raise ValueError("Python analysis exceeded its 25,000-node budget")
        key = self.graph.operation(kind, label, operands, group=self.group,
                                   source=location(self.path(), node), **details)
        if self.control is not None:
            self.graph.link(self.control, key, "guard", "condition")
        return key

    def warn(self, code, message, node, key=None):
        self.graph.diagnose(code, message, node=key, source=location(self.path(), node))

    @contextmanager
    def guarded(self, control):
        previous = self.control
        self.control = control
        try:
            yield
        finally:
            self.control = previous

    def read(self, node, env):
        if node.id in env:
            return env[node.id]
        value = self.module.constants.get(node.id)
        marker = self.module.file, node.id
        if isinstance(value, (ast.Constant, ast.Tuple, ast.UnaryOp)) and marker not in self.default_reads:
            self.default_reads.add(marker)
            try:
                return self.expression(value, {})
            finally:
                self.default_reads.remove(marker)
        if self.module.names.get(node.id) in {"import", "function"} or node.id in _PURE_BUILTINS:
            return self.make("symbol", node.id, node)
        result = self.make("unresolved", node.id, node)
        self.warn("unresolved_name", f"{node.id}: no reachable local or constant definition",
                  node, result)
        return result

    def expression(self, node, env):
        if node is None:
            raise ValueError("unexpected empty expression")
        if isinstance(node, ast.Name):
            return self.read(node, env)
        if isinstance(node, ast.Constant):
            return self.make("constant", repr(node.value), node)
        if isinstance(node, ast.Call):
            return self.call(node, env)
        if isinstance(node, (ast.Tuple, ast.List)) and not any(
            isinstance(item, ast.Starred) for item in node.elts
        ):
            values = [self.expression(item, env) for item in node.elts]
            result = self.make("operation", type(node).__name__, node,
                               list(zip(map(str, range(len(values))), values)))
            self.sequence[result] = values
            return result
        if isinstance(node, ast.IfExp):
            test = self.expression(node.test, env)
            outcomes = []
            branches = ((True, node.body), (False, node.orelse))
            for truth, body in branches:
                guard = self.branch(node, test, truth)
                with self.guarded(guard):
                    outcomes.append(self.expression(body, env.copy()))
            result = self.make("operation", "select", node, zip(("true", "false"), outcomes))
            self.graph.link(test, result, "test", "condition")
            return result
        if isinstance(node, ast.Subscript):
            return self.make("read", ast.unparse(node), node, [
                ("base", self.expression(node.value, env)),
                ("index", self.expression(node.slice, env))], index=ast.unparse(node.slice))
        if isinstance(node, ast.Attribute):
            return self.make("operation", "." + node.attr, node,
                             [("base", self.expression(node.value, env))])
        if isinstance(node, ast.NamedExpr):
            value = self.expression(node.value, env)
            self.assign(node.target, value, env)
            return value

        operators = (ast.BinOp, ast.UnaryOp, ast.BoolOp, ast.Compare, ast.Slice, ast.Dict,
                     ast.Tuple, ast.List, ast.Starred)
        if isinstance(node, operators):
            label = type(node).__name__
            if isinstance(node, (ast.BinOp, ast.UnaryOp, ast.BoolOp)):
                label = type(node.op).__name__
            elif isinstance(node, ast.Compare):
                label = " ".join(type(op).__name__ for op in node.ops)
            parts = [(field, value) for field, value in ast.iter_fields(node)
                     if isinstance(value, ast.expr)]
            for field, values in ast.iter_fields(node):
                if isinstance(values, list):
                    parts.extend((f"{field}{i}", child) for i, child in enumerate(values)
                                 if isinstance(child, ast.expr))
            result = self.make("operation", label, node,
                               [(port, self.expression(child, env)) for port, child in parts])
            if isinstance(node, ast.BoolOp) or isinstance(node, ast.Compare) and len(node.ops) > 1:
                self.graph.nodes[result]["evaluation"] = "short_circuit"
            return result
        return self.opaque(node, env, "unsupported_expression")

    def opaque(self, node, env, code):
        reads = sorted({item.id for item in ast.walk(node)
                        if isinstance(item, ast.Name) and isinstance(item.ctx, ast.Load)
                        and item.id in env})
        result = self.make("opaque", ast.unparse(node), node, [(name, env[name]) for name in reads])
        self.warn(code, f"{type(node).__name__}: exact dependencies may be incomplete", node, result)
        return result

    def resolve(self, function, env):
        """Resolve simple local and project-internal calls without importing modules."""
        base = function if isinstance(function, ast.Name) else getattr(function, "value", None)
        if not isinstance(base, ast.Name) or base.id in env:
            return None, None, None
        local = self.module.functions.get(base.id)
        if isinstance(function, ast.Name) and self.module.names.get(base.id) == "function":
            return self.module, local, base.id
        declaration = self.module.imports.get(base.id)
        if declaration is None or self.module.names.get(base.id) != "import":
            return None, None, None
        level, package, name = declaration
        origin = self.root if level == 0 else self.module.file.parent
        if level:
            for _ in range(level - 1):
                origin = origin.parent
        if isinstance(function, ast.Attribute):
            target_name = function.attr
            package = ".".join(filter(None, (package, name)))
        else:
            target_name = name
        qualified = ".".join(filter(None, (package, target_name)))
        if self.scope is None:
            return None, None, qualified
        stem = origin.joinpath(*package.split(".")) if package else origin
        candidates = (stem.with_suffix(".py"), stem / "__init__.py")
        for candidate in candidates:
            path = candidate.resolve()
            if not path.is_relative_to(self.scope) or not path.is_file():
                continue
            if path not in self.modules:
                self.modules[path] = self.module_reader(path)
            module = self.modules[path]
            if module.names.get(target_name) == "function":
                return module, module.functions[target_name], target_name
        return None, None, qualified

    def call(self, node, env):
        label = ast.unparse(node.func)
        args = []
        spread = []
        for arg in node.args:
            value = self.expression(arg.value if isinstance(arg, ast.Starred) else arg, env)
            if isinstance(arg, ast.Starred) and value in self.sequence:
                args.extend(self.sequence[value])
            else:
                if isinstance(arg, ast.Starred):
                    spread.append((len(args), arg))
                args.append(value)
        expanded_keywords = False
        kwargs = {}
        for i, keyword in enumerate(node.keywords):
            key = keyword.arg
            if key is None:
                key = f"**{i}"
                expanded_keywords = True
            kwargs[key] = self.expression(keyword.value, env)
        module, function, qualified = self.resolve(node.func, env)
        if function is not None and len(spread) == 1 and not expanded_keywords:
            signature = function.args
            positional = signature.posonlyargs + signature.args
            index, arg = spread[0]
            if (index == len(args) - 1 and not signature.vararg
                    and not any(formal.arg in kwargs for formal in signature.args)
                    and index <= len(positional)):
                source = args.pop()
                required = len(positional) - len(signature.defaults)
                for formal_index in range(index, len(positional)):
                    item = formal_index - index
                    projected = self.make("projection", str(item), arg, [("tuple", source)],
                                          index=item, from_call_spread=True)
                    if formal_index >= required:
                        self.maybe_default.add(projected)
                    args.append(projected)
                spread.clear()
        unresolved_arguments = expanded_keywords or bool(spread)
        operands = [(f"arg{i}", value) for i, value in enumerate(args)] + list(kwargs.items())
        method = node.func if isinstance(node.func, ast.Attribute) else None
        if method is not None:
            operands.append(("receiver", self.expression(method.value, env)))
        if function is not None and not unresolved_arguments:
            return self.local_call(node, module, function, label, args, kwargs, operands, env)
        if method is not None and isinstance(method.value, ast.Name) and method.value.id in env:
            if method.attr in _MUTATIONS:
                result = self.make("write", label, node, operands)
                self.record_write(method.value.id, result, node, env)
                return self.make("constant", "None", node)
            if method.attr in _READ_METHODS:
                return self.make("operation", label, node, operands)
        if (qualified and (qualified.startswith("math.") or
                           qualified.removeprefix("numpy.") in _ARRAY_FUNCTIONS and
                           qualified.startswith("numpy."))) or (
            isinstance(node.func, ast.Name) and label in _PURE_BUILTINS and label not in env
            and label not in self.module.names
        ):
            result = self.make("operation", label, node, operands, operator=qualified or label)
            if qualified == "numpy.where" and args:
                self.graph.link(args[0], result, "condition", "condition")
            return result
        if not isinstance(node.func, (ast.Name, ast.Attribute)):
            operands.append(("callee", self.expression(node.func, env)))
        elif isinstance(node.func, ast.Name) and label in env:
            operands.append(("callee", env[label]))
        result = self.make("opaque", label, node, operands)
        reason = "unresolved argument unpacking" if unresolved_arguments else "unresolved call target"
        self.warn("opaque_call", f"{label}: {reason}; side effects are unknown", node, result)
        return result

    def local_call(self, node, module, function, label, args, kwargs, operands, caller_env):
        graph = self.graph
        call = self.make("call", label, node, operands,
                         definition=location(module.file.relative_to(self.root).as_posix(), function))
        marker = module.file, function.name
        if marker in self.stack or len(self.stack) >= 12:
            graph.nodes[call]["kind"] = "opaque"
            self.warn("recursive_call", f"{label}: recursion or maximum call depth", node, call)
            return call
        parent = self.group
        body = graph.group(label, kind="call", parent=parent, owner=call)
        previous = self.module, self.group, self.returns, self.effects
        self.module, self.group, self.returns, self.effects = module, body, [], {}
        self.stack.append(marker)
        try:
            bound = self.bind(function, args, kwargs)
            if bound is None:
                self.warn("argument_binding", f"could not bind arguments for {label}", function, call)
                graph.nodes[call]["kind"] = "opaque"
                return call
            result = self.function_body(function, bound)
            graph.link(result, call, "result")
            if result in self.sequence:
                self.sequence[call] = self.sequence[result]
            effects = self.effects
        finally:
            self.stack.pop()
            self.module, self.group, self.returns, self.effects = previous
        for name, value in list(caller_env.items()):
            root = self.alias_sources.get(value, value)
            if root not in effects:
                continue
            writes = [(f"write{i}", write) for i, write in enumerate(effects[root])]
            updated = self.make("call_effect", name, node, [("before", value), *writes],
                                call=call)
            caller_env[name] = updated
            self.alias_sources[updated] = root
            self.effects.setdefault(root, []).append(updated)
        return call

    def bind(self, function, values, keywords):
        signature = function.args
        positional = signature.posonlyargs + signature.args
        if len(values) > len(positional) and signature.vararg is None:
            return None
        kwargs = dict(keywords)
        # Check the signature before allocating binding nodes.
        if any(arg.arg in kwargs for arg in positional[len(signature.posonlyargs):len(values)]):
            return None
        supplied = dict(zip((p.arg for p in positional), values))
        defaults = dict(zip((p.arg for p in positional[len(positional)-len(signature.defaults):]),
                            signature.defaults))
        defaults.update((p.arg, value) for p, value in zip(signature.kwonlyargs, signature.kw_defaults)
                        if value is not None)
        for arg in signature.args + signature.kwonlyargs:
            if arg.arg in kwargs:
                supplied[arg.arg] = kwargs.pop(arg.arg)
        if (kwargs and not signature.kwarg or any(
            arg.arg not in supplied and arg.arg not in defaults
            for arg in positional + signature.kwonlyargs
        )):
            return None
        env = {}
        for arg in positional + signature.kwonlyargs:
            value = supplied[arg.arg] if arg.arg in supplied else self.expression(defaults[arg.arg], {})
            if value in self.maybe_default:
                default = self.expression(defaults[arg.arg], {})
                value = self.make("argument_or_default", arg.arg, arg,
                                  [("present", value), ("missing", default)])
            env[arg.arg] = self.make("binding", arg.arg, arg, [("value", value)])
            self.alias_sources[env[arg.arg]] = self.alias_sources.get(value, value)
            if value in self.sequence:
                self.sequence[env[arg.arg]] = self.sequence[value]
        if signature.vararg:
            extra = list(values[len(positional):])
            name = signature.vararg.arg
            env[name] = self.make("binding", name, signature.vararg,
                                  zip(map(str, range(len(extra))), extra))
            self.sequence[env[name]] = extra
        if signature.kwarg:
            name = signature.kwarg.arg
            env[name] = self.make("binding", name, signature.kwarg, kwargs.items())
        return env

    def assign(self, target, value, env):
        if isinstance(target, ast.Name):
            name = target.id
            key = self.make("assignment", name, target, [("rhs", value)])
            env[name] = key
            self.alias_sources[key] = self.alias_sources.get(value, value)
            if value in self.sequence:
                self.sequence[key] = self.sequence[value]
        elif isinstance(target, (ast.Tuple, ast.List)):
            elements = self.sequence.get(value)
            spread = next((i for i, item in enumerate(target.elts) if isinstance(item, ast.Starred)), None)
            for i, child in enumerate(target.elts):
                if elements is not None and spread is None and len(elements) == len(target.elts):
                    item = self.make("projection", str(i), child, [("item", elements[i])],
                                     collection=value)
                    if elements[i] in self.sequence:
                        self.sequence[item] = self.sequence[elements[i]]
                else:
                    index = (str(i) if spread is None or i < spread else
                             f"{i}:-{len(target.elts)-i-1}" if i == spread and i < len(target.elts)-1 else
                             f"{i}:" if i == spread else str(i - len(target.elts)))
                    item = self.make("projection", index, child, [("tuple", value)])
                self.assign(child.value if isinstance(child, ast.Starred) else child, item, env)
        elif isinstance(target, ast.Subscript) and isinstance(target.value, ast.Name):
            key = self.make("write", ast.unparse(target), target, [
                ("before", self.read(target.value, env)), ("index", self.expression(target.slice, env)),
                ("value", value)], index=ast.unparse(target.slice))
            self.record_write(target.value.id, key, target, env)
        else:
            key = self.opaque(target, env, "unsupported_assignment")
            self.graph.link(value, key, "rhs")

    def record_write(self, name, result, node, env):
        previous = env.get(name, result)
        root = self.alias_sources.get(previous, previous)
        candidates = [other for other, value in env.items()
                      if other != name and self.alias_sources.get(value, value) == root]
        env[name] = result
        self.alias_sources[result] = root
        self.effects.setdefault(root, []).append(result)
        if candidates:
            self.warn("possible_alias", "write may affect " + ", ".join(sorted(candidates)),
                      node, result)
            for other in candidates:
                env[other] = self.make("possible_write", other, node,
                                       [("before", env[other]), ("write", result)])
                self.alias_sources[env[other]] = root

    def branch(self, node, test, truth):
        result = self.make("branch", str(truth), node, taken=truth)
        self.graph.link(test, result, "test", "condition")
        return result

    def if_statement(self, node, env):
        test = self.expression(node.test, env)
        before = env.copy()
        paths = []
        for truth, statements in ((True, node.body), (False, node.orelse)):
            guard = self.branch(node, test, truth)
            branch_env = before.copy()
            with self.guarded(guard):
                continues, remaining_guard = self.block(statements, branch_env)
            if continues:
                paths.append((guard, remaining_guard, branch_env))
        if not paths:
            return False
        if len(paths) == 1:
            _, self.control, values = paths[0]
            env.update(values)
            return True
        (left_guard, left_remaining, left), (right_guard, right_remaining, right) = paths
        for name in sorted(left.keys() | right.keys()):
            a, b = left.get(name), right.get(name)
            if a == b:
                continue
            a = a or self.make("unbound", name, node)
            b = b or self.make("unbound", name, node)
            key = self.make("merge", name, node, [("true", a), ("false", b)])
            self.graph.link(left_remaining, key, "true_guard", "condition")
            self.graph.link(right_remaining, key, "false_guard", "condition")
            root = self.alias_sources.get(a, a)
            if root == self.alias_sources.get(b, b):
                self.alias_sources[key] = root
            env[name] = key
        if left_remaining != left_guard or right_remaining != right_guard:
            continuation = self.make("branch_union", "continuing paths", node)
            self.graph.link(left_remaining, continuation, "true_path", "condition")
            self.graph.link(right_remaining, continuation, "false_path", "condition")
            self.control = continuation
        return True

    def loop(self, node, env):
        for_loop = isinstance(node, ast.For)
        iterable = self.expression(node.iter, env) if for_loop else None
        loop = self.make("loop", type(node).__name__, node, iteration=ast.unparse(node.iter)
                         if for_loop else ast.unparse(node.test))
        if iterable is not None:
            self.graph.link(iterable, loop, "iterable")
        outer = self.group
        self.group = self.graph.group(type(node).__name__, kind="loop", parent=outer, owner=loop)
        try:
            writes = WrittenNames()
            for item in node.body:
                writes.visit(item)
            if for_loop:
                writes.visit(node.target)
            body = env.copy()
            carried = {}
            for name in sorted(writes.names):
                seed = env.get(name) or self.make("unbound", name, node)
                previous = self.make("loop_state", name, node, [("entry", seed)])
                carried[name] = previous, seed
                self.alias_sources[previous] = self.alias_sources.get(seed, seed)
                body[name] = previous
            if not for_loop:
                self.graph.link(self.expression(node.test, body), loop, "test", "condition")
            with self.guarded(loop):
                if for_loop:
                    self.assign(node.target, self.make("iteration_value", ast.unparse(node.target),
                                                      node, [("iterable", iterable)]), body)
                falls_through, _ = self.block(node.body, body)
            used = {edge["source"]["node"] for edge in self.graph.edges}
            for name, (previous, seed) in carried.items():
                if body[name] != previous and previous in used:
                    self.graph.link(body[name], previous, "previous_iteration", "state",
                                    offset=-1, certainty="conservative")
                joined = [("zero_iterations", seed)]
                if falls_through:
                    joined.append(("last_iteration", body[name]))
                exit_value = self.make("loop_exit", name, node, joined)
                self.graph.link(loop, exit_value, "loop", "condition")
                env[name] = exit_value
                root = self.alias_sources.get(seed, seed)
                if root == self.alias_sources.get(body[name], body[name]):
                    self.alias_sources[exit_value] = root
            if node.orelse or not falls_through:
                self.warn("loop_control", "loop else or early termination needs review", node, loop)
                if node.orelse:
                    else_env = env.copy()
                    self.block(node.orelse, else_env)
                    for name, value in else_env.items():
                        if env.get(name) != value:
                            base = env.get(name) or self.make("unbound", name, node)
                            env[name] = self.make("merge", name, node, [
                                ("before_else", base), ("after_else", value)])
        finally:
            self.group = outer

    def block(self, statements, env):
        with self.guarded(self.control):
            for node in statements:
                if isinstance(node, ast.Assign) or isinstance(node, ast.AnnAssign) and node.value is not None:
                    value = self.expression(node.value, env)
                    for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                        self.assign(target, value, env)
                elif isinstance(node, ast.AugAssign):
                    from_left = self.expression(node.target, env)
                    value = self.make("operation", type(node.op).__name__, node,
                                      [("left", from_left), ("right", self.expression(node.value, env))])
                    self.assign(node.target, value, env)
                elif isinstance(node, ast.If):
                    if not self.if_statement(node, env):
                        return False, self.control
                elif isinstance(node, (ast.For, ast.While)):
                    self.loop(node, env)
                elif isinstance(node, ast.Return):
                    value = (self.expression(node.value, env) if node.value is not None else
                             self.make("constant", "None", node))
                    result = self.make("return", "return", node, [("value", value)])
                    if value in self.sequence:
                        self.sequence[result] = self.sequence[value]
                    self.returns.append(result)
                    return False, self.control
                elif isinstance(node, ast.Raise):
                    self.make("raise", ast.unparse(node), node)
                    return False, self.control
                elif isinstance(node, ast.Expr):
                    if not isinstance(node.value, ast.Constant):
                        self.expression(node.value, env)
                elif isinstance(node, (ast.Break, ast.Continue)):
                    self.opaque(node, env, "loop_jump")
                    return False, self.control
                elif not isinstance(node, (ast.Pass, ast.AnnAssign)):
                    value = self.opaque(node, env, "unsupported_statement")
                    writes = WrittenNames()
                    writes.visit(node)
                    for name in sorted(writes.names):
                        env[name] = value
            return True, self.control

    def function_body(self, function, env):
        continues, guard = self.block(function.body, env)
        if continues:
            with self.guarded(guard):
                self.returns.append(self.make("constant", "None (implicit return)", function))
        if len(self.returns) == 1:
            return self.returns[0]
        return self.make("returns", "return alternatives", function,
                         zip(map(str, range(len(self.returns))), self.returns))

    def analyze(self, entry):
        function = self.module.functions[entry]
        self.group = self.graph.group(entry, kind="implementation",
                                      source=location(self.path(), function))
        env = {}
        args = function.args
        for argument in args.posonlyargs + args.args + args.kwonlyargs + [
            arg for arg in (args.vararg, args.kwarg) if arg is not None
        ]:
            env[argument.arg] = self.make("input", argument.arg, argument)
        defaults = dict(zip((arg.arg for arg in (args.posonlyargs + args.args)[
            len(args.posonlyargs + args.args)-len(args.defaults):]), args.defaults))
        defaults.update((arg.arg, value) for arg, value in zip(args.kwonlyargs, args.kw_defaults)
                        if value is not None)
        for name, value in defaults.items():
            self.graph.nodes[env[name]]["default"] = ast.unparse(value)
        self.graph.inputs.update(env)
        self.stack.append((self.module.file, entry))
        self.graph.outputs["return"] = self.function_body(function, env)
        return self.graph.to_dict()


def analyze_python(
    path: str | Path,
    entry: str,
    *,
    source_root: str | Path | None = None,
    source_scope: str | Path | None = None,
    source_reader=None,
) -> dict:
    """Parse Python under source_scope, resolving absolute imports from source_root."""
    file = Path(path).resolve()
    root = Path(source_root).resolve() if source_root else file.parent
    scope = Path(source_scope).resolve() if source_scope else root
    if not scope.is_relative_to(root) or not file.is_relative_to(scope):
        raise ValueError("the Python file must be inside the source scope and source root")
    def get_module(candidate):
        if source_reader is None:
            return read_module(candidate)
        return parse_module(candidate, source_reader(candidate.relative_to(root).as_posix()))

    return Analyzer(get_module(file), entry, root, scope, get_module).analyze(entry)


def analyze_python_source(source: str | bytes, entry: str, *, filename: str = "model.py") -> dict:
    """Analyze one source snapshot in memory, with imports left external."""
    file = Path(filename)
    return Analyzer(parse_module(file, source), entry, file.parent, None).analyze(entry)
