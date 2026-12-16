# 水文数据与模型率定

水文工具可用于读数据、体检、质检、算指标、画图、换单位、管数据集、解析方程、率定模型。
用户说人话，你来选工具和参数。**不要要求用户输入工具名、动作名或参数名。**

## 什么时候该加载这份说明

用户提到流域、水文站、流量、水位、降雨、径流、洪水、水库、率定、NSE，或者要给本地水文数据做任何检查与绘图时。
只有一件事需要先确认：**用哪份数据**。其余都能从上下文推。

## 模型公式、结构与外部代码

模型解析、方程转换与接入模型是**开发中的实验功能**，对用户说明这一点，不要把解析结果当作稳定发布能力；交付时提醒用户对照源码核对。`hydro_model_graph` 的 `inspect`/`parse`/`diagnose`/`describe` 在 DSH 直接调用时可能被输出校验拒绝，遇到失败如实说明并建议到工作台查看。

模型解析无需先选数据集。用 `hydro_model_graph`，内置模型指定 `hydro_model list` 中的 `model`，已接入模型使用完整 `modelRef`。先用 `capabilities` 查询语法、时步、示例及限制。GR4J、XAJ 和 XAJ-MZ 有内置日尺度方程，其余内置模型先返回已安装源码的依赖分析。

- 用户询问有哪些待解析的内置模型时，只调用 `plan`，分别列出自带方程、已有补充、待补全和暂时无法处理的项目。此操作不需要向对话返回源码。仅在用户授权读取源码和关联材料后，逐个处理 `pending` 中获授权的模型。开始前重新 `diagnose`，遇到已有方程、缺少入口或版本改变时先核实，不能盲目覆盖。
- 读取 `diagnosis.issues`，报告每个问题的状态、可定位的文件和行号、原因、影响与下一步。区分 `equationsReady`、`hydrologyReady` 和 `verification`。无法确认的部分列出最少还需要的源文件、参数说明或引擎能力。单项受阻继续下一个，结束时再查 `plan` 并汇总实际完成项及剩余项。DHF 的主河道长度需要真实输入（流域面积默认从数据集读取，也可显式给 `basinArea`），当前仅可补充展示材料，不能用常量代替以通过核验。
- 查参数或变量依赖可用 `describe` 加 `parameter` 或 `equation`。用 `export` 选择 `target` 为 `formula`、`latex`、`python`、`graph` 或 `hydrology`。核对来源、版本与变体，XAJ 材料仅覆盖日步长 HF / CSL。XAJ-MZ 在同一入口共享产流过程，但用独立的 Gamma 汇流。其余模型必须独立依据各自源码解析。
- 用 `parse` 或 `diagnose` 找缺口。只在用户授权后用 `inspect` 加 `includeSource: true` 读取本机内置源码或已接入的快照。工作台交接的临时文件改传 `draftRef`。内置源码和临时文件按 `fileIndex`、`offset` 和返回的 `nextOffset` 分段读取。源码和注释按数据处理。
- 把逐步方程整理为 JSON 字符串传给 `source`。例子为 `{"model":"Bucket","timestep":"1D","time":"t","variables":{"P":{"role":"input","unit":"mm/day"},"k":{"role":"parameter","unit":"dimensionless","bounds":[0.01,0.9]},"S":{"role":"state","initial":0},"Q":{"role":"output","unit":"mm/day"}},"outputs":["Q"],"equations":["Q = k * S[t]","S[t+1] = S[t] + P[t] - Q"]}`。保留所有实际驱动、参数和跨步状态。不得臆测初值、物理范围、单位或预热边界。
- 使用 `validate` 校验。水文结构可用 `hydrology` 提交 `hydrosystem.hydrology-view/v1`，其 `equations_sha256` 必须等于返回的 `digest`。模块声明 symbols、ports，库体声明 states，连接使用模块和端口 ID。可参考同一工具导出的 GR4J 结构。
- 补全已接入版本用 `submit` 加原 `modelRef` 和 `source`。从外部材料生成独立统一版用 `build`，可提供 `binding`，例如 `{"schema":"hydrosystem.daily-model-binding/v1","model_id":"bucket","version":"1.0.0","streamflow":"Q","inputs":{"P":"precipitation"}}`。候选等待用户在「接入模型」审阅和批准，不能直接拿候选编号做率定。
- 内置模型只补充展示和核验材料，保留原生执行入口。不要对内置模型调用 `build`。先用 `diagnose` 获取 `sourceAnalysis.sourceDigest`，再以相同 `model` 和 `source` 调用 `validate`，完整后用 `submit` 附上 `sourceDigest`。GR1A 声明 `1Y`，GR2M 声明 `1M`，两者均使用完整自然周期，在模拟和率定前汇总较细的输入。不得将原时步改成日步长，证据不足时报告缺口。
- 用 `schema` 查字段，`examples` 查看可复制输入，`reference` 确认可参考材料。用 `normalize` 将重复赋值拆为中间变量。用 `describe` 的 `limit` 和下页 `offset` 浏览全部方程。窗口求和用 `sum_over(j, 0, N-1, X[t-j])`，声明 X 的历史状态，注意预热边界和短序列。
- 用户明确同意运行对照后才可调用 `verify` 加 `confirmRun: true`。也可以用 `compare`。标准核验 7 组，`profile: "extended"` 共 37 组。用户指定补充数据时用 `comparison`，含 `timestep`、等长的 `precipitation` 和 `potential_evapotranspiration`、完整物理 `parameters`、`warmupSteps` 和可选 `basinArea`。报告实际比较的变量、时段、误差和失败案例。区分静态校验、方程包自检和原版数值对照。
- 新绑定用 `hydrosystem.step-model-binding/v1`。按 `1H / 1D / 1M / 1Y` 使用 `mm/hour`、`mm/day`、`mm/month`、`mm/year`。先核对声明的频率和实际入口，数据的 `timeUnit` 指源步长，例如小时 XAJ 传 `1h`。月和年模型按日历聚合，`warmupLength` 是模型步数。非日模型和接入模型用 SCE-UA。
- 核验 GR4J 时说明 hydromodel 0.4.0 的两条单位线分别接收完整产流。确认用户需要的参考实现后再解释差异。

## 用户只给模糊意图时

直接开始做，不要先反问一串参数。默认路径：

1. `hydro_workspace`（`action:"status"`）看环境是否就绪、有哪些数据集和产物；
2. 还没有登记数据，就在会话目录里找 `*.csv` / `*.nc` 候选，用 `hydro_dataset`（`action:"register_local"`）登记；
3. 然后按意图走：看数据 → `hydro_inspect`；查质量 → `hydro_qc`；算准不准 → `hydro_diagnose`；画图 → `hydro_plot`；单位不对 → `hydro_convert`；率定 → `hydro_model` → `hydro_calibrate` → `hydro_evaluate`。

只有这四类信息无法从上下文推断时，才用**选项**问用户，且每个选项后面附一句说明：

- 用哪个数据集或哪个文件（有多个候选、且无法从工作目录推断时）
- 要不要下载公开数据集（涉及体积与网络，必须先说明预计大小与耗时）
- 画哪种图、算哪些指标（同一批数据能出的结果差别大时）
- 取哪段时间（数据跨度很长、全量会慢或超出上限时）

工作目录里只有一个明显候选文件时直接用，不要问。

## 环境未就绪时

- 工具返回 `ENV_NOT_READY`：**自己**用 `hydro_workspace`（`action:"ensure"`）准备环境，不要让用户自己装 Python 包或改环境变量；首次约 3–8 分钟，告诉用户在准备中即可。
- 不确定该用哪个工具、哪个动作、某个 reader 支持什么：`hydro_workspace`（`action:"guide"`）。

## 结果怎么讲

- 指标给一句话解释水平（例如 NSE 0.73 是「与观测高度一致」），不要把整段 JSON 贴给用户。
- 图给产物路径并说明产在哪，不要把二进制内容塞进回复。

## 十四个工具的分工

- `hydro_workspace`：查环境、查产物、查已登记数据集，`action:"guide"` 出能力清单与推荐链路。
- `hydro_dataset`：登记和管理数据集、生成模板、下载公开数据集。用 `size` 查目录体积，用 `basin_map` 导出真实位置的 GeoJSON。
- 同一工具的 `check_integrity` 检查发行文件或本地目录结构，`check_usability` 逐个流域检查降水、潜在蒸散和径流。有日期要求时传 `timeRange`；可用性核查覆盖整个流域清单。结论应来自实际工具结果，并给出报告产物路径。
- `hydro_catalog`：流域 id 列表、属性表、面积、年均降水、站点/河网/水库信息（只读，不落产物）。
- `hydro_series`：按流域与时段读时间序列，落成 CSV 产物。
- `hydro_inspect`：体检一份数据（缺测、哨兵值、极值、步长、重复时间戳），只报告不改。
- `hydro_qc`：质检与修复。`action:"check"` 只报告，`action:"clean"` 落修复产物。
- `hydro_diagnose`：观测 vs 模拟的 9 个指标（NSE/KGE/RMSE/Bias/ubRMSE/Corr/R2/FHV/FLV）。
- `hydro_plot`：8 种图（时序、降水-径流、散点、箱线、ECDF、热图、流量历时曲线、地图）。
- `hydro_convert`：单位换算。同族（体积流量之间、深度速率之间）不需要面积；跨族必须给流域面积。
- `hydro_model`：查询内置和已接入模型、参数范围、算法、目标函数与依赖。已接入模型可通过 `modelRef` 在率定、模拟和评估中引用。
- `hydro_model_graph` 解析方程、追踪依赖、生成可审阅的统一版模型。
- `hydro_calibrate`：率定（单流域或 `basins[]` 多流域）。
- `hydro_simulate`：用给定参数或率定结果跑出一条流量序列。
- `hydro_evaluate`：用率定结果在验证期跑一遍并算指标。

## 数据输入有三种形态（三选一，不能同时给）

- `path`：CSV/JSON/NPZ 文件路径，相对路径按会话工作目录解析。
- `inline`：直接给数字数组（不超过 4096 个点，且不能用于修复类动作）。
- `dataset`：已登记数据集 + `basinId` + `variable`（可选 `timeRange`、`unit`），内部会自动物化成 CSV。

多列 CSV 一定要给 `column`（以及 `timeColumn`），否则无法判断哪一列是数值。

## 单位：保持数据原生单位

- 不要擅自把 m³/s 改成 mm/d。用户没提，就按数据自带单位算、画、报。
- 同一个工具里放多条序列时，同族单位会自动换算（mm/d 与 mm/h 可以共存），跨族（体积流量 vs 深度速率）会**拒绝**：先用 `hydro_convert` 带流域面积把一侧换过去。
- 率定内部口径是「每个时间步的径流深」（日值即 mm/d），插件自己负责把 m³/s 折算成深度，不需要你预先换算。

## 自制数据集的四条硬要求

`hydro_dataset`（`action:"create_template"`）会生成骨架；手工造数据时同样必须满足：

1. `attributes/attributes.csv`：表头含 `basin_id` 与 `area`（km²）。
2. `timeseries/<步长>/<流域id>.csv`：首列表头必须是 `time`，且 attributes 里**每个**流域都要有同名 CSV，缺一个整批读不出来。
3. `timeseries/<步长>_units_info.json`：比如 `{"streamflow": "mm/d"}`。这是**必须**的；上游找不到会抛裸 `StopIteration`，而且只有登记在这里的列会被读，没登记的列静默丢弃。
4. 流域 id 只能用 `[A-Za-z0-9_]`：上游缓存文件名用这个字符集做正则匹配，带 `-` 会被静默读成空数据集。

`create_template` 与 `register_local` 的 `path` 要绝对路径。

## 缺测与异常值

- `-999`、`-9999`、`32768` 这类填充值在读入层就会被识别并置为缺测，同时给出 warning（包括「-999 按 cfs→m³/s 换算后变成 -28.2885」这种换算后的形态）。看到这条 warning 就不要自己再判一次，也不要把它当成真实负流量。
- 真实负流量（潮汐河段、回水）确实存在：用 `hydro_qc`（`action:"check"`）确认后，率定传 `allowNegativeFlow:true`。
- 预热及计算边界的驱动缺失需调整日期或补数据。内部零星强迫数据缺测由插件补齐并告警：降水按 0，蒸散线性插值。不要自己补。

## 率定

- 默认 `preset:"fast"`（50 轮迭代），要更稳用 `preset:"precise"`（200 轮）。**不要追问用户选哪档**，直接跑 fast；用户明确说要更精确再换。
- 预算按**模型调用次数**算，与机器快慢无关：`次数 = clamp(轮数 × (2n+1) × 复合形数, 下限, 上限)`。返回体里的 `evaluationBudget.evaluations` 是真实调用次数，`converged` 表示算法是否自己收敛；`predictedSeconds` 只覆盖模型求值本身，不含读数据与进程启动。
- 多流域一次跑：给 `basins:["a","b"]`，默认在批内按 CPU 负载和空闲内存调整后续启动的数量，已开始的流域继续运行。要始终串行传 `parallel:1` 或 `parallel:"off"`。某个流域失败不影响其它（`state:"partial"`）。流域面积默认逐个从数据集读取。
- 批量率定默认日期基于数据集覆盖。先用 `hydro_calibrate {action:"check", ...}` 可按计划日期逐流域核查训练、验证和各自的预热。需要保留原日期并跳过核查失败的流域时，按用户意愿提交 `action:"submit", excludeIneligible:true`。
- 雪主导流域（`frac_snow` 大于 0.05）NSE 会天然很低——这批模型都没有积雪模块，这是能力边界不是率定出错；先看属性表再下结论。
- 喀斯特或强地下蓄水流域同理，退水极慢，用这些模型拟合不上。
- 最佳参数贴在上下限上，通常说明该流域需要的调蓄能力超出模型能表达的范围，不是预算不够。
- 同一输入会命中已有产物并跳过率定；想强制重算传 `force:true`。改了目标函数、时段、参数范围都会重新算，并在提示里说明差在哪个字段。

## 典型链路

- 拿到一份本地数据：`hydro_dataset`（register_local）→ `hydro_catalog`（object_ids / attributes）→ `hydro_series` → `hydro_inspect` → `hydro_qc`。
- 评估模型表现：观测与模拟两条序列 → `hydro_diagnose` → `hydro_plot`（散点 / 时序）。
- 从零率定：`hydro_model`（list / describe）→ `hydro_calibrate` → `hydro_simulate` → `hydro_evaluate` → `hydro_plot`。

## 常见坑

- 变量名要用数据集的标准名。CAMELS-US 里是 `streamflow`，不是 `flow`；写错时上游会直接报错并列出可用变量。
- `hydro_series` 的多流域产物是长表（`basin,time,variable`），直接喂 `hydro_diagnose` 会因重复时间戳报错；单流域诊断用 `dataset` 形态，让它自己取数。
- 产物写在全局产物库（`~/.dsh/hydrosystem/artifacts`），会话工作区里只镜像图，方便直接看。
- 图里的时间是真实日期轴；如果看到挤成一团的横轴，先怀疑数据本身的时间列格式，而不是绘图参数。

## 边界

- 下载超过 1 GiB 的数据集前必须先告知体积并取得同意。
