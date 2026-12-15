"""Adapted from HydroSystem plugins/conversion.py (Apache-2.0).
In-memory 1.1 bundles, no CLI, store or execution dependencies.
"""
import ast
import builtins
import json
from keyword import iskeyword
import re

from .conversion import GENERATED_HELPERS, MATH_FUNCTIONS, _output_metadata
from .equation_functions import STEP_FUNCTION, read_equation_functions, write_equation_functions
from .formula import index_offset
from .semantic import ConversionError, numeric, read_graph, write_graph
from external_model import entry_function, describe, FREQUENCIES

MANIFEST_VERSION = '1.1'
EQUATION_BUNDLE_SCHEMA = 'hydrosystem.daily-equation-bundle/v1'
FORCING_FIELDS = ('precipitation', 'potential_evapotranspiration')


_RUNTIME_NAMES = set(dir(builtins)) | MATH_FUNCTIONS | GENERATED_HELPERS | {
    "math", "simulate", STEP_FUNCTION, "HYDROSYSTEM_MODEL", "__builtins__", "__name__",
}


def _entrypoint(config):
    if "entrypoint" in config:
        name = entry_function(config["entrypoint"])
        if name in _RUNTIME_NAMES:
            raise ConversionError(f"entrypoint {name!r} conflicts with a built-in name or the bundle runtime")
        return name
    if not isinstance(config["model_id"], str):
        raise ConversionError("model_id must be a string")
    name = re.sub(r"[^A-Za-z0-9_]", "_", config["model_id"])
    if not name.isidentifier() or iskeyword(name) or name in _RUNTIME_NAMES:
        name = f"run_{name}"
    return name


def _map(mapping, field, variables, ports):
    if not isinstance(mapping, dict):
        raise ConversionError(f"{field} must map model input names to target fields")
    for name, target in mapping.items():
        if not isinstance(target, str) or target not in ports or variables.get(name, {}).get("role") != "input":
            raise ConversionError(f"invalid {field} mapping for {name!r}")
        if variables[name].get("unit") != ports[target]:
            raise ConversionError(f"{name!r} mapped to {target!r} needs unit {ports[target]!r}")
    return mapping


def _validate_references(program, forcing, scalars):
    axis = program.metadata["time"]
    for equation in program.bindings.values():
        subscript_bases = set()
        for node in ast.walk(equation.value):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "len"
                    and isinstance(node.args[0], ast.Name) and node.args[0].id in forcing):
                subscript_bases.add(node.args[0])
            if not isinstance(node, ast.Subscript) or not isinstance(node.value, ast.Name):
                continue
            name = node.value.id
            if name in forcing and index_offset(node.slice, axis) != 0:
                raise ConversionError(f"{equation.name}: {name!r} must use the current forcing index {axis!r}")
            if name in scalars:
                raise ConversionError(f"{equation.name}: {name!r} is a scalar in the step runtime interface")
            subscript_bases.add(node.value)
        if any(isinstance(node, ast.Name) and node.id in forcing and node not in subscript_bases
               for node in ast.walk(equation.value)):
            raise ConversionError(f"{equation.name}: forcing inputs must be indexed at {axis!r}")


def _binding(program, config):
    required = {"schema", "model_id", "version", "streamflow", "inputs"}
    if (not isinstance(config, dict) or not required <= config.keys()
            or config.keys() - required - {"basin_attributes", "warmup_steps", "warmup_index", "entrypoint", "backend", "parameter_order", "basin_area_required"}):
        raise ConversionError("binding needs schema, model_id, version, streamflow and inputs")
    step = program.metadata.get("timestep")
    if step not in FREQUENCIES:
        raise ConversionError("运行时步需为 1H、1D、1M 或 1Y")
    flow_unit = FREQUENCIES[step]
    if config["schema"] != "hydrosystem.step-model-binding/v1" and not (
            step == "1D" and config["schema"] == "hydrosystem.daily-model-binding/v1"):
        raise ConversionError("请按模型时步指定 hydrosystem.step-model-binding/v1")
    if config.get("backend", "python") not in ("python", "numba"):
        raise ConversionError("equation backend must be python or numba")
    variables = program.metadata["variables"]
    forcing = _map(config["inputs"], "inputs", variables, dict.fromkeys(FORCING_FIELDS, flow_unit))
    attributes = _map(config.get("basin_attributes", {}), "basin_attributes", variables, {"basin_area": "km2"})
    split = config.get("warmup_index")
    if "warmup_index" in config and (not isinstance(split, str) or variables.get(split, {}).get("role") != "input"
                                     or variables[split].get("unit") != "step"):
        raise ConversionError("warmup_index must name a model input in units of step")
    split_input = {split} if split is not None else set()
    names = {name for name, info in variables.items() if info["role"] == "input"}
    if (forcing.keys() & attributes.keys() or split_input & (forcing.keys() | attributes.keys())
            or names != forcing.keys() | attributes.keys() | split_input):
        raise ConversionError("binding must map every model input exactly once to forcing, a basin attribute, or warmup_index")
    flow = config["streamflow"]
    if (not isinstance(flow, str) or flow not in program.metadata["outputs"]
            or variables.get(flow, {}).get("unit") != flow_unit):
        raise ConversionError(f"streamflow must name a declared output with unit {flow_unit!r}")
    for name, info in variables.items():
        if info["role"] == "state" and name not in program.bindings:
            raise ConversionError(f"state {name!r} needs an indexed update in the step target")
    if any(v.get("type") == "integer" and v["role"] == "parameter" for v in variables.values()):
        raise ConversionError("当前连续域率定器不支持整数参数。请保留方程展示或明确提供连续参数的取整规则。")
    parameters = {name: {"unit": info.get("unit"), "bounds": info.get("bounds")}
                  for name, info in sorted(variables.items()) if info["role"] == "parameter"}
    constants = {name: numeric(info.get("value")) for name, info in variables.items() if info["role"] == "constant"}
    _validate_references(program, forcing, parameters.keys() | constants.keys() | attributes.keys() | split_input)
    entrypoint = _entrypoint(config)
    manifest = {
        "schema_version": MANIFEST_VERSION,
        "model": {"id": config["model_id"], "name": program.metadata["model"], "version": config["version"],
                  "type": "conceptual"},
        "execution": {"entrypoint": f"model:{entrypoint}", "runtime": "python", "frequency": step,
                      "deterministic": True},
        "inputs": {name: {"unit": flow_unit, "required": True} for name in FORCING_FIELDS},
        "basin_attributes": {name: {"unit": "km2", "required": True} for name in sorted(set(attributes.values()))},
        "parameters": parameters, "parameter_order": config.get("parameter_order", list(parameters)),
        "outputs": {"streamflow": {"unit": flow_unit, "dimensions": ["time"]}},
        "warmup": {"recommended_steps": config.get("warmup_steps", 0), "output_includes_warmup": True,
                   "accepts_steps": split is not None},
    }
    if "basin_area_required" in config:
        flag = config["basin_area_required"]
        if type(flag) is not bool or (attributes and not flag):
            raise ConversionError("依赖面积时必须声明必填的 basin_area")
        manifest["basin_attributes"]["basin_area"] = {"unit": "km2", "required": flag}
    return manifest, forcing, attributes, constants


def _wrapper(program, config, forcing, attributes, constants, entrypoint, *, kernel=None, trace=False):
    axis = program.metadata["time"]
    variables = program.metadata["variables"]
    sources = {name: f"forcing[{field!r}]" for name, field in forcing.items()}
    sources.update({name: f"basin_attributes[{field!r}]" for name, field in attributes.items()})
    sources.update({name: repr(value) for name, value in constants.items()})
    split = config.get("warmup_index")
    if split is not None:
        sources[split] = "warmup_steps"
    integer_parameters = []
    for name, info in variables.items():
        if info["role"] == "parameter":
            sources[name] = f"parameters[{name!r}]"
            if info.get("type") == "integer":
                integer_parameters.append(name)
    signature = "forcing, parameters, basin_attributes" + (", *, warmup_steps=0" if split is not None else "")
    lines = [f"def {entrypoint}({signature}):",
             "    # Return every step, including warmup. HydroSystem selects the scoring period.",
             f"    count = len(forcing[{FORCING_FIELDS[0]!r}])", "    values = {}"]
    lines.extend(f"    values[{name!r}] = {sources[name]}" for name in sorted(sources))
    if split is not None:
        lines.append(f"    # {split} is the first scoring step. The equations define any reset at that boundary.")
    for name in sorted(integer_parameters):
        value = f"values[{name!r}]"
        lines.extend([f"    if {value} != int({value}):",
                      f"        raise ValueError({'parameter ' + name + ' must be an integer'!r})",
                      f"    {value} = int({value})"])
    if any(equation.offset is not None for equation in program.bindings.values()):
        lines.append("    # Start each run with fresh state. The tail stores history before the first step.")
    for name, equation in sorted(program.bindings.items()):
        if equation.offset is None:
            continue
        initial = variables.get(name, {}).get("initial", [])
        history = initial if isinstance(initial, list) else [initial]
        history_values = []
        for value in history:
            if isinstance(value, str):
                if value not in sources or value in forcing:
                    raise ConversionError(f"initial value of {name!r} needs a scalar binding for {value!r}")
                history_values.append(f"values[{value!r}]")
            else:
                history_values.append(repr(value))
        # Before time zero, addresses are negative in the generated Python
        # kernel. History goes at the tail; a t+1 binding reads its last seed at 0.
        head = f"[{history_values.pop()}] + " if equation.offset == 1 else ""
        lines.append(f"    values[{name!r}] = {head}[0.0] * count + [{', '.join(history_values)}]")
    if kernel is not None:
        args = ["count", *(f"values[{name!r}]" for name in program.arguments() if name != axis)]
        lines.append(f"    return {{'streamflow': {kernel}({', '.join(args)})}}")
        return "\n".join(lines) + "\n"
    series = "trajectory" if trace else "streamflow"
    lines.extend([f"    {series} = []", "    for index in range(count):"])
    if program.uses_time:
        lines.append(f"        values[{axis!r}] = index")
    call = f"{STEP_FUNCTION}(**values)"
    if trace:
        lines.extend([f"        trajectory.append({call})", "    return trajectory"])
    else:
        lines.extend([f"        streamflow.append({call}[{config['streamflow']!r}])",
                      "    return {'streamflow': streamflow}"])
    return "\n".join(lines) + "\n"


def build(graph, binding):
    program = read_graph(graph)
    doc, forcing, attrs, constants = _binding(program, binding)
    name = entry_function(doc['execution']['entrypoint'])
    code, functions = write_equation_functions(program, name)
    doc['conversion'] = {'schema': EQUATION_BUNDLE_SCHEMA if doc['execution']['frequency'] == '1D'
                         else 'hydrosystem.step-equation-bundle/v1', 'metadata': _output_metadata(program),
                         'functions': functions, 'binding': binding}
    manifest = json.dumps(doc, ensure_ascii=False, allow_nan=False, indent=2) + '\n'
    describe(manifest)
    source = code + '\n\n' + _wrapper(program, binding, forcing, attrs, constants, name)
    if recover(source, doc) != graph:
        raise ConversionError('生成的模型未能原样还原方程。')
    return [{'name': 'model.py', 'text': source}, {'name': 'model.yaml', 'text': manifest}]


def recover(source, doc):
    conv = doc['conversion']
    name = entry_function(doc['execution']['entrypoint'])
    program, wrapper = read_equation_functions(ast.parse(source), conv['metadata'], conv['functions'], name)
    binding = conv['binding']
    expected, forcing, attrs, constants = _binding(program, binding)
    if {k: v for k, v in doc.items() if k != 'conversion'} != expected:
        raise ConversionError('运行清单与方程绑定不一致。')
    expected_wrapper = ast.parse(_wrapper(program, binding, forcing, attrs, constants, name)).body[0]
    if ast.dump(wrapper) != ast.dump(expected_wrapper):
        raise ConversionError('运行入口与方程调用顺序不一致。')
    return write_graph(program)


def numba_entry(source, doc):
    from .numba_execution import compile_daily_loop
    program = read_graph(recover(source, doc))
    binding = doc['conversion']['binding']
    _, forcing, attrs, constants = _binding(program, binding)
    name = entry_function(doc['execution']['entrypoint'])
    kernel = '_numba_' + name
    namespace = {kernel: compile_daily_loop(program, binding['streamflow'])}
    wrapper = _wrapper(program, binding, forcing, attrs, constants, name, kernel=kernel)
    exec(compile(wrapper, '<hydrosystem-numba-entrypoint>', 'exec'), namespace)
    return namespace[name]
