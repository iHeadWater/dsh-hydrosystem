"""可变产流面积日径流示例，可作为单个 Python 文件导入 DSH 水文工作台。"""

HYDROSYSTEM_MODEL = {
    "schema_version": "1.1",
    "model": {
        "id": "variable-area-daily",
        "name": "可变产流面积日径流",
        "version": "1.0.0",
        "type": "conceptual",
        "description": "土壤越湿，降雨直接转成径流的比例越大。产生的径流经过一个线性水库汇流。",
    },
    "execution": {
        "entrypoint": "model:variable_area_daily",
        "runtime": "python",
        "frequency": "1D",
        "deterministic": True,
    },
    "inputs": {
        "precipitation": {"unit": "mm/day", "required": True},
        "potential_evapotranspiration": {"unit": "mm/day", "required": True},
    },
    "basin_attributes": {},
    "parameters": {
        "soil_capacity": {"unit": "mm", "bounds": [30.0, 300.0], "description": "流域平均土壤蓄水容量"},
        "runoff_exponent": {"unit": "dimensionless", "bounds": [0.5, 4.0], "description": "土壤湿度与产流面积关系的指数"},
        "routing_fraction": {"unit": "dimensionless", "bounds": [0.08, 0.85], "description": "汇流水库每天流出的水量比例"},
    },
    "parameter_order": ["soil_capacity", "runoff_exponent", "routing_fraction"],
    "outputs": {"streamflow": {"unit": "mm/day", "dimensions": ["time"]}},
    "warmup": {"recommended_steps": 120, "output_includes_warmup": True},
}


def variable_area_daily(forcing, parameters, basin_attributes):
    """从空库开始，返回包括预热段在内的完整日径流序列。"""
    soil_capacity = parameters["soil_capacity"]
    runoff_exponent = parameters["runoff_exponent"]
    routing_fraction = parameters["routing_fraction"]
    soil_water = 0.0
    routing_water = 0.0
    streamflow = []

    for rain, pet in zip(forcing["precipitation"], forcing["potential_evapotranspiration"], strict=True):
        runoff = rain * (soil_water / soil_capacity) ** runoff_exponent
        soil_water += rain - runoff
        spill = max(0.0, soil_water - soil_capacity)
        soil_water -= spill
        soil_water -= min(soil_water, pet * soil_water / soil_capacity)

        routing_water += runoff + spill
        discharge = routing_water * routing_fraction
        routing_water -= discharge
        streamflow.append(discharge)

    return {"streamflow": streamflow}
