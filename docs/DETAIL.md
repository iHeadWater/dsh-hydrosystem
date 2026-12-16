# Hydrology Workbench

**DeepSeek Harness plugin · v0.0.2 preview**

Use local hydrology data to explore catchments, check data quality, calibrate models, and evaluate them on a separate period. Open **Hydrology Workbench** in DSH or ask the agent to use the hydrology tools in a chat.

The walkthrough includes a sample CSV and a prompt you can copy to make your first hydrograph. [User guide (Chinese)](USER-GUIDE.md)

| Workbench page | What you can do |
| --- | --- |
| **Data** | Register local dataset folders, download supported public datasets, and see folder sizes. Zoom, drag and select catchment boundaries or gauge points from local data. You can also load WGS84 GeoJSON. |
| **Models** | Browse models and parameter bounds, import a trusted Python conceptual model (hourly, daily, monthly, or yearly), and submit calibration with a training and validation period. |
| **Artifacts** | Track background calibration and inspect its settings and evaluation count. Successful runs are saved automatically and can be used for validation-period evaluation. |

The **completeness check** compares files against a known release inventory or the local dataset layout. The **basin usability check** inspects precipitation, potential evapotranspiration, and streamflow for every basin in the dataset and reports progress and per-basin findings. Both checks run as deterministic programs.

In a chat, you can ask to check all CAMELS-US basins, plot a flow-duration curve for gauge `01013500`, or compute validation-period NSE and KGE from a calibration. The tools can save map GeoJSON, quality reports, and analysis outputs as reusable artifacts.

## Requirements

- DSH `>=0.2.2-rc.1 <0.3.1-0` (tested on 0.2.2 and 0.3.0; 0.3.1+ untested) and Node.js `>=22`.
- Python `>=3.10`. Python 3.12 is recommended. Initial setup downloads the Python dependencies.
- Follow the Models page to prepare calibration dependencies. Imported models are saved as versioned local snapshots after confirmation and a synthetic-data trial run.

[Tool guide (Chinese)](TOOLS-DATA.md) · [Local datasets (Chinese)](SELF-MADE-DATASET.md) · [Model import (Chinese)](MODEL-ONBOARDING.md) · [中文版](DETAIL.zh.md)
