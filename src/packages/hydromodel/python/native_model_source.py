"""Read the installed model registry and follow Python source without importing it."""

import ast
from hashlib import sha256
from importlib.metadata import PackageNotFoundError, distribution
from pathlib import Path

from hydrosystem.model_graph.python_source import analyze_python, read_module


def _registered_entry(package: Path, model: str):
    registry_path = (package / 'models/model_dict.py').resolve()
    if not registry_path.is_relative_to(package):
        raise ValueError('内置模型登记表不在 hydromodel 源码目录内。')
    registry = read_module(registry_path)
    entries = registry.constants.get('MODEL_DICT')
    if not isinstance(entries, ast.Dict) or registry.names.get('MODEL_DICT') != 'value':
        raise ValueError('hydromodel 登记表无法静态解析。')
    for key, entry in zip(entries.keys, entries.values):
        if (isinstance(key, ast.Constant) and key.value == model and isinstance(entry, ast.Name)
                and registry.names.get(entry.id) == 'import'):
            imported = registry.imports.get(entry.id)
            if imported and imported[0] == 0 and imported[1].startswith('hydromodel.') and imported[2]:
                return imported[1], imported[2]
    raise ValueError(f'无法从 hydromodel 登记表定位 {model} 的 Python 入口。')


def _call_dependencies(graph, entry):
    groups = {group['id']: group for group in graph['groups']}
    calls = {}
    for node in graph['nodes']:
        if node['kind'] != 'call':
            continue
        parent = groups[node['group']]
        while parent['kind'] == 'loop':
            parent = groups[parent['parent']]
        caller, callee = parent['label'], node['label']
        target = node['definition']
        key = caller, callee, target['file'], target['line']
        calls[key] = dict(caller=caller, callee=callee, file=target['file'], line=target['line'])
    return sorted(calls.values(), key=lambda call: call['caller'] != entry)[:20]


def inspect_native_model(model, *, include_source=False, file_index=0, offset=0):
    if (type(file_index) is not int or file_index < 0 or type(offset) is not int or offset < 0):
        raise ValueError('源码文件序号和起始位置必须是非负整数。')
    try:
        installed = distribution('hydromodel')
    except PackageNotFoundError as error:
        raise ValueError('当前解释器未安装 hydromodel，请先准备率定环境。') from error
    package = Path(installed.locate_file('hydromodel')).resolve()
    root = package.parent
    module, function = _registered_entry(package, model)
    path = root.joinpath(*module.split('.')).with_suffix('.py')
    entrypoint = f'{module}:{function}'
    sources = {}

    def read_source(relative):
        candidate = (root / relative).resolve()
        if not candidate.is_relative_to(package) or candidate.suffix != '.py':
            raise ValueError('源码依赖不在 hydromodel 的 Python 源码目录内。')
        if relative not in sources:
            sources[relative] = candidate.read_bytes()
        return sources[relative]

    relative = path.relative_to(root).as_posix()
    # Even when the dependency walker stops at an unsupported construct,
    # retain the original entry file and its digest for authorized inspection.
    try:
        entry_tree = ast.parse(read_source(relative), filename=relative)
    except (OSError, SyntaxError) as error:
        raise ValueError(f'无法读取模型入口 {relative}，请补齐对应版本的源码。{error}') from error
    entries = [node for node in entry_tree.body if isinstance(node, ast.FunctionDef) and node.name == function]
    entry_located = len(entries) == 1
    diagnostics = []
    try:
        graph = analyze_python(path, function, source_root=root, source_scope=package, source_reader=read_source)
    except (OSError, ValueError, SyntaxError, RecursionError) as error:
        graph = None
        diagnostics.append(f'源码分析未完成（{type(error).__name__}）：{error}')

    files = list(sources)
    if include_source:
        if file_index >= len(files):
            raise ValueError('找不到该序号的模型源码文件。')
        name = files[file_index]
        source = sources[name].decode('utf-8')
        end = offset + 12000
        return dict(model=model, entrypoint=entrypoint, version=installed.version,
                    files=files, name=name, fileIndex=file_index, offset=offset, text=source[offset:end],
                    nextOffset=end if end < len(source) else None, sha256=sha256(sources[name]).hexdigest())

    # Bind supplements to the selected entry *and* all source dependencies seen by the reader.
    fingerprint = sha256(f'{installed.version}\0{model}\0{entrypoint}'.encode())
    for name in sorted(files):
        fingerprint.update(b'\0' + name.encode() + b'\0' + sha256(sources[name]).digest())
    analysis = dict(version=installed.version, files=files, sourceDigest=fingerprint.hexdigest(),
                    entryLocated=entry_located, entryFile=relative, entryLine=entries[0].lineno if entry_located else None)
    if graph is not None:
        diagnostics.append('已静态检查本机源码，仍需补全方程和状态。原生入口保持不变。')
        diagnostics.extend(f"{item['source']['file']}:{item['source']['line']} · {item['message']}"
                           if item['source'] else item['message'] for item in graph['diagnostics'][:8])
        analysis.update(issues=graph['diagnostics'][:8], inputs=list(graph['inputs']), nodes=len(graph['nodes']), edges=len(graph['edges']),
                        calls=_call_dependencies(graph, function),
                        diagnosticCount=len(graph['diagnostics']))
    return dict(status='partial', model=model, entrypoint=entrypoint, origin='native-source',
                diagnostics=diagnostics, sourceAnalysis=analysis)
