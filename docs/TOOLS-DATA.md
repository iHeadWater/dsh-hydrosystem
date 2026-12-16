# 水文工具指南

工具注册在 DSH 的对话能力里。可按自然语言描述目标，也可通过 `hydro_workspace { action: "guide" }` 查看动作和读取器能力。

| 工具 | 用途 |
| --- | --- |
| `hydro_workspace` | 查看和准备 Python 环境，浏览已登记数据和产物，预览或执行保留期清理。 |
| `hydro_dataset` | 登记、下载、创建模板、查询或移除登记。也提供目录大小、流域地图、完整性和全流域可用性核查。 |
| `hydro_catalog` | 按读取器查看流域或站点 ID、属性、流域面积与年均降水。 |
| `hydro_series` | 按对象、变量和时间范围提取序列，返回文件产物。支持的读取方式随读取器而异。 |
| `hydro_inspect` | 检查时序结构、步长、缺测、重复日期、极值等。 |
| `hydro_qc` | 用 `check` 查询时序质量问题，或用 `clean` 生成修复后的副本和报告。 |
| `hydro_diagnose` | 对齐观测和模拟时序，计算 NSE、KGE、RMSE、Bias 等指标。 |
| `hydro_plot` | 绘制时序、降雨与径流、散点、箱线、经验分布、热图、流量历时曲线及地图。图种与依赖要求由工具参数提供。 |
| `hydro_convert` | 换算流量、径流深和体积等水文量，跨量纲换算按需提供流域面积和步长。 |
| `hydro_model` | 查看内置与已接入模型、参数范围、算法、目标函数和率定依赖。 |
| `hydro_model_graph` | [解析模型](MODEL-ONBOARDING.md)、查询方程与参数依赖、导出和转换材料、生成并核对待接入模型、核对径流。 |
| `hydro_calibrate` | 用训练期数据估计参数，记录拟合指标、评估次数与参数，并保存率定产物。支持先用 `check` 核查所选流域的时段覆盖，再 `run` 同步率定或 `submit` 后台批量率定；`status` / `cancel` 查询或取消任务。 |
| `hydro_simulate` | 用显式参数或既有率定产物生成模拟结果。 |
| `hydro_evaluate` | 用既有率定参数在验证期计算指标，验证期可从率定产物中读取。 |

## 注册、核查和读取

```text
hydro_dataset { action: "register_local", id: "camels_us", path: "/absolute/path/to/camels-us" }
hydro_dataset { action: "status", id: "camels_us" }
hydro_dataset { action: "size", dataset: "camels_us" }
hydro_dataset { action: "basin_map", dataset: "camels_us" }
hydro_dataset { action: "check_integrity", dataset: "camels_us" }
hydro_dataset { action: "check_usability", dataset: "camels_us", timeRange: ["2000-01-01", "2010-12-31"] }
hydro_series { action: "read_ts", dataset: "camels_us", gageIds: ["01013500"], variables: ["streamflow"], timeRange: ["2000-01-01", "2001-12-31"] }
```

- `register_local` 登记时主动推导时间覆盖与可读变量并落库；`status` 在缺失时补推导并写回。时间覆盖是**逐流域**的：登记表存 `timeRange`（整份数据的包络，最早开始~最晚结束，仅展示）与 `basinCoverage`（每个流域自己的 `{start, end, source, usableYears}`，率定用）。来源按统一优先级取——**官方逐流域属性 > 实际文件扫描**：CAMELS-CH 读官方 `sign_start_date/sign_end_date/sign_number_of_years`（一个属性表拿全所有流域，`NaN` 标「无可用观测期」并排除出包络）；CAMELS-US 与自制目录无官方逐流域日期，**全量**扫描每个流域文件的首末**有效**日（缺测哨兵与缺测标记不算有效）。坏流域（日期解析不了或值全缺）记 `coverage:null` 并告警，不污染整体。**任何数据集都不写死时间范围。**
- `variables` 是真实可读的变量名→单位：CAMELS-CH 读观测文件表头（如 `discharge_vol(m3/s)`、`precipitation(mm/d)`，**没有潜在蒸散发就如实不列**）；CAMELS-US 取上游读取器声明的 forcing+径流+PET/ET 列；自制目录读 `timeseries/<unit>_units_info.json`。数据页在路径下方如实展示这些变量。**数据侧只呈现真实数据情况，不据此判定能否率定**——有的模型不需要潜在蒸散发，率定可行性由模型侧决定。
- `size` 返回登记目录中的文件大小统计。
- `basin_map` 从真实边界或点位生成 GeoJSON。需要的空间资料无法识别时，返回不可用状态。
- `check_integrity` 核对 CAMELS-US 发行文件、CAMELS-CH 观测版发行的核心属性和时序文件及流域边界，以及自制目录的结构。缺少可比对清单的公开数据集会显示「未验证」。
- `remove` 默认只移除登记。用户明确确认删除插件管理范围内的源文件时，可传 `deleteManagedFiles: true` 和 `confirm: true`。外部和共享目录只允许移除登记。
- `check_usability` 按流域清单逐个检查降水、潜在蒸散和径流。省略 `timeRange` 时使用已知的数据集时间覆盖，覆盖未知才使用各流域三项序列的共同覆盖段。报告按变量列出缺测、超出记录时段的步数和负值，也会列出具体的时间戳问题。对话工具返回报告摘要与逐流域报告的产物路径。

体检、绘图和诊断等工具接受文件或数据集引用，适合小数据的工具也可接受内联数组。数据集引用使用 `dataset`、`basinId`、`variable` 与可选的 `timeRange`。工作区内的相对文件路径按会话工作目录解析。

## 率定和验证

```text
hydro_model { action: "describe", model: "gr4j" }
hydro_calibrate { model: "gr4j", dataset: "camels_us", basinId: "01013500", trainPeriod: ["1990-01-01", "2000-12-31"], testPeriod: ["2001-01-01", "2010-12-31"], preset: "fast" }
hydro_evaluate { fromCalibration: "/absolute/path/to/calibration.json" }
```

训练期用于拟合，验证期用于独立评估。内置模型支持多流域率定。接入的 Python 概念模型（支持 1H/1D/1M/1Y）通过 `modelRef` 指定，使用 SCE-UA，每次率定一个流域。 [接入说明](MODEL-ONBOARDING.md)

- 开始率定前插件会先核查所选流域在本次预热、训练和验证日期下的覆盖：有流域输入不足时默认拒绝并说明原因；用户同意先排除它们时，可传 `excludeIneligible: true`，剩余流域仍用同一组日期。
- 想先看结果，用 `action: "check"`；默认优先使用已保存的核查结果，传 `refresh: true` 重新读取。它会逐流域列出原因并给出可重查的候选日期（`periodSuggestions`）。加 `suggestSubset: true` 时，还会比较候选日期与实际复核结果，返回保留流域最多的日期建议（`dateSuggestion`）及需要移除的流域。
- 多流域同步 `run` 最多 32 个流域；大批量用 `action: "submit"`，传 `basins`、`allBasins: true` 或 `basinFilter`，提交后用 `jobId` 配 `action: "status"` 分页查看进度与结果，或 `action: "cancel"` 停止剩余流域。多流域默认 `parallel: "auto"`，按 CPU 负载与空闲内存调整后续启动数量；传 `parallel: 1` 或 `"off"` 始终串行。
