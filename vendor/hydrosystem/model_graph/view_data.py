"""Project checked bindings into the equation-dependency view."""

import ast
from graphlib import CycleError, TopologicalSorter

from .math_display import display_order


def equation_network(program):
    variables = program.metadata["variables"]
    axis = program.metadata["time"]
    nodes, edges = {}, []
    for name in display_order(program):
        item = program.bindings[name]
        nodes[name] = {"id": name, "kind": "equation", "binding": name, "module": item.module,
                       "label": ast.unparse(item.lhs(axis))}
        for value in program.dependencies[name]:
            edges.append({"from": value, "to": name, "kind": "current", "value": value})
        for value in program.history_dependencies[name]:
            leaf = f"history:{value}"
            reads = program.history_reads[name][value]
            nodes[leaf] = {"id": leaf, "kind": "history", "label": f"{value} · 历史", "binding": value}
            edges.append({"from": leaf, "to": name, "kind": "history", "value": value, "reads": reads})
        if name in program.clock_dependencies:
            leaf = f"clock:{axis}"
            nodes[leaf] = {"id": leaf, "kind": "time", "label": axis, "binding": axis}
            edges.append({"from": leaf, "to": name, "kind": "time", "value": axis})
        for value in program.external_dependencies[name]:
            leaf = f"external:{value}"
            nodes[leaf] = {"id": leaf, "kind": variables[value]["role"], "label": value, "binding": value}
            edges.append({"from": leaf, "to": name, "kind": "external", "value": value})
    return {"nodes": list(nodes.values()), "edges": edges, "stages": _stage_order(program)}


def _stage_order(program):
    # Some models revisit a named module. In that case the binding DAG still has
    # a valid order, but drawing that module as one stage would hide dependencies.
    graph = {}
    for name in display_order(program):
        module = program.bindings[name].module
        if module is None:
            return []
        graph.setdefault(module, set())
        for parent in program.dependencies[name]:
            source = program.bindings[parent].module
            if source != module:
                graph[module].add(source)
    try:
        return list(TopologicalSorter({name: sorted(parents) for name, parents in graph.items()}).static_order())
    except CycleError:
        return []
