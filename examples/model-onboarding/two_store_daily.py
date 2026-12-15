"""双水库日径流示例，可作为单个 Python 文件导入 DSH 水文工作台。"""

HYDROSYSTEM_MODEL = {
    "schema_version": "1.1",
    "model": {
        "id": "two-store-daily",
        "name": "双水库日径流",
        "version": "1.0.0",
        "type": "conceptual",
        "description": "降雨补给土壤水库，超出容量的水量形成快流，土壤向地下水库渗漏并形成基流。",
    },
    "execution": {
        "entrypoint": "model:two_store_daily",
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
        "soil_capacity": {"unit": "mm", "bounds": [25.0, 500.0], "description": "土壤蓄水容量"},
        "evap_factor": {"unit": "dimensionless", "bounds": [0.3, 1.3], "description": "潜在蒸散修正系数"},
        "percolation_fraction": {"unit": "dimensionless", "bounds": [0.005, 0.20], "description": "每步土壤渗漏比例"},
        "baseflow_fraction": {"unit": "dimensionless", "bounds": [0.02, 0.40], "description": "每步地下水退水比例"},
    },
    "parameter_order": ["soil_capacity", "evap_factor", "percolation_fraction", "baseflow_fraction"],
    "outputs": {"streamflow": {"unit": "mm/day", "dimensions": ["time"]}},
    "warmup": {"recommended_steps": 180, "output_includes_warmup": True},
}


def two_store_daily(forcing, parameters, basin_attributes):
    """两库从空库开始，返回包含预热段的完整日径流序列。"""
    soil_capacity = parameters["soil_capacity"]
    evap_factor = parameters["evap_factor"]
    percolation_fraction = parameters["percolation_fraction"]
    baseflow_fraction = parameters["baseflow_fraction"]
    soil_water = 0.0
    groundwater = 0.0
    streamflow = []

    for rain, pet in zip(forcing["precipitation"], forcing["potential_evapotranspiration"], strict=True):
        soil_water += rain
        soil_water -= min(soil_water, evap_factor * pet)

        quickflow = max(0.0, soil_water - soil_capacity)
        soil_water -= quickflow
        recharge = percolation_fraction * soil_water
        soil_water -= recharge

        groundwater += recharge
        baseflow = baseflow_fraction * groundwater
        groundwater -= baseflow

        streamflow.append(quickflow + baseflow)

    return {"streamflow": streamflow}
