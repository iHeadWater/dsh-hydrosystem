# 水文工作台 · dsh-hydrosystem

**v0.0.2 预览版** · 在 DeepSeek Harness（DSH）里把水文数据变成能用的结果——登记与核查流域数据、质检修复、算指标、画图、率定模型。三页工作台（数据 / 模型 / 产物）加上 14 个对话工具，装上即用；不用 MCP，不用另装 CLI，不用手写环境配置。

**能做什么**

- **数据**：登记已有数据集（CAMELS 等公开集，或自己的 CSV），逐流域核查覆盖与可用性，修复短缺口，找出最长连续有效时段。
- **分析**：NSE、KGE、RMSE 等 9 项指标一次算清；8 种水文图（过程线、降雨-径流、散点、箱线、ECDF、热图、FDC、地图）；流量与径流深随时换算。
- **模型**：10 个内置降雨径流模型（GR4J、XAJ、HYMOD 等）的率定与验证期评估，支持多小时、日、月、年步长与多流域并行；也可以接入自己的 Python 模型（开发中）。
- **产物**：图、报告与率定结果按内容自动复用，关掉重开还在；工作区只保留镜像，不污染你的文件。

既可以点工作台，也可以在 DSH 对话中直接用一句话描述要做的事。

[中文使用手册](docs/USER-GUIDE.md) · [插件详情](docs/DETAIL.zh.md) · [English overview](docs/DETAIL.md)

![水文工作台：数据页](assets/screenshots/workbench-data.png)

![水文工作台：产物页](assets/screenshots/workbench-artifacts.png)

## 快速开始

1. **安装并启用。** 在 DSH 插件市场搜索「水文工作台」或 `dsh-hydrosystem`。市场暂时搜不到时，可从 [GitHub Release](https://github.com/iHeadWater/dsh-hydrosystem/releases/tag/v0.0.2) 安装。 [安装步骤](docs/USER-GUIDE.md#1-安装并打开)
2. **确认环境就绪。** 从 DSH 侧栏打开「水文工作台」，等页头「环境」显示「已就绪」。首次准备 Python 依赖需要联网。
3. **画第一张流量图。** 把 [示例 CSV](examples/quickstart/daily_streamflow.csv) 放到 DSH 对话的工作区，然后发送下面这句话。完成后可以在对话里打开图片，也可以到工作台的「产物」页查看。这份 CSV 随插件打包，安装后在插件目录的 `examples/quickstart/` 下；也可以让 Agent 帮你复制到工作区。

> 请用水文工作台工具读取当前工作区的 daily_streamflow.csv。时间列是 time，流量列是 streamflow，单位是 m³/s。检查缺测并画一张流量过程线，最后给我图片路径。

## 想先做什么

| 想做什么 | 从哪里开始 |
| --- | --- |
| 登记已有数据、查看地图和时序 | 「数据」 · [登记数据集](docs/USER-GUIDE.md#3-登记一个数据集) |
| 核查流域的数据覆盖，复查可用时段，批量处理内部短缺口 | 「数据 → 流域数据质量」 · [核查和处理异常](docs/USER-GUIDE.md#4-看地图并核查数据) |
| 用已有数据估模型参数，并在另一段日期上验证 | 「模型」 · [率定和验证](docs/USER-GUIDE.md#5-做一次率定和验证) |
| 接入自己的小时、日、月或年尺度 Python 模型（开发中） | 「模型 → 接入模型」 · [接入说明和示例](docs/MODEL-ONBOARDING.md) |
| 查找已保存的图、报告或率定结果 | 「产物」 · [产物和复用](docs/REUSE.md) |

> **开发中**：模型解析与「接入模型」是实验性功能，行为、界面和结果都可能变化，暂不保证稳定。内置模型的率定、模拟与评估不受影响。

在「流域数据质量」中，可以按流域编号、核查状态或连续有效时长筛选结果。复查通过的日期会记录到流域，配置率定时可以选用。内部短缺口的修复序列和逐点改动清单保存在「产物」，原始数据仍是工作台状态和率定的依据。

工作台关闭时，DSH 对话仍可使用插件的 14 个水文工具（其中 `hydro_model_graph` 随模型解析一起处于开发中）。 [工具指南](docs/TOOLS-DATA.md)

## 使用条件

支持 DSH `>=0.2.2-rc.1 <0.3.1-0`（已适配 0.2.2 与 0.3.0，0.3.1 起未验证）、Node.js `>=22`。计算需要 Python 3.10 或更新版本，公式转换需要 Python 3.11 或更新版本，建议使用 Python 3.12。率定依赖可在「模型」页按提示准备。登记保留原始数据文件，分析结果默认写入 `$DSH_HOME/hydrosystem/` 下的产物库。

[自制数据集格式](docs/SELF-MADE-DATASET.md) · [插件架构](docs/ARCHITECTURE.md) · [版本说明](CHANGELOG.md) · [MIT 许可证](LICENSE) · [HydroSystem 转换组件许可](vendor/hydrosystem/LICENSE)
