"""Versioned, JSON-serializable graph shared by the input frontends."""

from __future__ import annotations

import ast
from collections import defaultdict


def location(path: str, node: ast.AST) -> dict:
    return {
        "file": path,
        "line": node.lineno,
        "end_line": node.end_lineno,
        "column": node.col_offset,
        "end_column": node.end_col_offset,
    }


class Graph:
    def __init__(self, name: str, source_kind: str):
        self.name = name
        self.source_kind = source_kind
        self.nodes: dict[str, dict] = {}
        self.edges: list[dict] = []
        self.groups: dict[str, dict] = {}
        self.inputs: dict[str, str] = {}
        self.outputs: dict[str, str] = {}
        self.diagnostics: list[dict] = []
        self._edge_keys: set[tuple] = set()
        self._ports: dict[str, set[str]] = defaultdict(set)

    def group(self, label: str, *, kind: str, parent: str | None = None, **details) -> str:
        key = f"g{len(self.groups)}"
        self.groups[key] = dict(id=key, label=label, kind=kind, parent=parent, **details)
        return key

    def node(self, kind: str, label: str, group: str | None = None, **details) -> str:
        key = f"n{len(self.nodes)}"
        self.nodes[key] = dict(id=key, kind=kind, label=label, group=group, inputs=[], **details)
        return key

    def link(self, source: str, target: str, port: str, kind: str = "data", **details):
        key = source, target, port, kind
        if key in self._edge_keys:
            return
        self._edge_keys.add(key)
        self._ports[target].add(port)
        self.edges.append(dict(
            source=dict(node=source, port="value"), target=dict(node=target, port=port),
            kind=kind, **details
        ))

    def operation(self, kind: str, label: str, operands=(), *, group=None, **details) -> str:
        key = self.node(kind, label, group, **details)
        for port, source in operands:
            self.link(source, key, port)
        return key

    def diagnose(self, code: str, message: str, *, node=None, source=None, severity="warning"):
        self.diagnostics.append(dict(code=code, message=message, node=node, source=source,
                                     severity=severity))

    def to_dict(self) -> dict:
        boundaries = {key: {"inputs": [], "outputs": []} for key in self.groups}
        owners = {}
        for key, node in self.nodes.items():
            ancestors = set()
            group = node["group"]
            while group is not None:
                ancestors.add(group)
                group = self.groups[group]["parent"]
            owners[key] = ancestors
        for edge in self.edges:
            source = edge["source"]["node"]
            target = edge["target"]["node"]
            for group in sorted(owners[source] - owners[target]):
                boundaries[group]["outputs"].append(edge)
            for group in sorted(owners[target] - owners[source]):
                boundaries[group]["inputs"].append(edge)
        return dict(
            schema_version=1, model=self.name, source_kind=self.source_kind,
            status="partial" if any(item["severity"] != "info" for item in self.diagnostics)
            else "resolved",
            inputs=self.inputs, outputs=self.outputs,
            groups=[{**group, **boundaries[key]} for key, group in self.groups.items()],
            nodes=[{**node, "inputs": sorted(self._ports[key]), "outputs": ["value"]}
                   for key, node in self.nodes.items()],
            edges=self.edges, diagnostics=self.diagnostics,
        )
