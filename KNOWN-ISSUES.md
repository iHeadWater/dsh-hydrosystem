# 已知问题与功能缺口（临时讨论稿）

> 状态：2026-12-15 起草并修订（第 2 版，按独立审阅意见核对）。**临时工作文档**，不进 npm 包（`package.json` 的 `files` 白名单不含本文件），也不代表对外承诺。
> 用途：把目前代码里已确认的问题、缺口、体验债集中记下来，逐条和用户讨论、定优先级、再决定何时修。
> 编号沿用 2026-12-15 盘点的 B / G / T / U / Q 分类；每条都带「位置」「证据」「影响」「建议」「状态」「待讨论」。
> 重要前提：`test/model-graph-review/REPORT.zh-CN.md` 是 2026-12-14（基准 `756a7fe`）的审阅快照；本表第 2 版已按当前 HEAD 的代码逐条复核状态。当时报告里的 P0/P1 多数已在后续提交中修掉，但**复现脚本尚未同步**，且本轮没有重跑完整的数值矩阵与服务回归（见 B16、Q1、§9）。

## 0. 优先级与状态约定

- **P0**：静默算错 / 产出不可信结果，且没有明显报错。
- **P1**：会卡住正常流程，或结果不可用但用户能看到报错。
- **P2**：边界缺陷、可绕过的体验问题、潜在风险。
- **P3**：文案、注释、一致性、环境适配等小问题。
- 状态：`已修` / `已修（待复跑验收）` / `部分已修` / `待讨论` / `待定` / `已核实-非问题`。

**第一批（本轮已修）**：B14、B15、U4；T5 经核实不成立，撤销。详见 §1。

---

## 1. 第一批（本轮已修）

### B14 已修 — 工具数量文案仍写「13 个」

- 位置：`src/skills/index.js:16,126`、`src/index.js:128`、`src/packages/hydromodel/tools/run.logic.js:1224`、`test/unit/skill-provider.test.mjs:9`、`src/skills/hydrosystem/SKILL.md:57`（「十三个工具的分工」）。
- 证据：插件现注册 14 个 `hydro_*` 工具；README/CHANGELOG 已写第 14 个，代码注释、告警与 SKILL 标题还是 13。
- 修复：全部 13→14（含 `SKILL.md:57` 改「十四个工具的分工」）；同步 `hydro_workspace guide` 的工具清单补上 `hydro_model_graph`（含 actions、启动提示）；`hydro_model_graph` 描述补 `DECISION_GUIDE`；`workspace.schema` / `tool-guidance` / `skill-provider` 三个测试文件更新并全部通过（21 pass）。
- 保留未改：`CHANGELOG.md:10` 的 v0.0.1 历史条目「13 个水文工具」按当时事实保留；`specs/16-skill.md`、`specs/17-ui.md` 历史 spec 不改。
- 状态：已修。

### B15 已修 — 系统 python3 缺依赖时 Python 测试抛 ImportError 而不是跳过

- 位置：`test/python/test_dataset_ops.py`、`test/python/test_model_run.py`、`test/python/test_qc.py`。
- 证据：系统 `python3`（3.9，无 numpy/pandas/xarray）下：
  - `test_dataset_ops.py` → 7 errors（30 skip）
  - `test_model_run.py` → 6 errors（7 skip）
  - `test_qc.py` → 2 failures（18 skip）
  - 其余 7 个文件本来就能正常 OK/skip。
- 修复（只动测试）：`test_dataset_ops.py` 给 `ReaderInteractionTest`、`SentinelMaskTest` 加类级 `@unittest.skipUnless(HAVE_DATA_LIBS, ...)`；`test_model_run.py` 新增 `SKIP_SCIENTIFIC` 装饰 6 个依赖科学栈的用例；`test_qc.py` 给 `WhiteNoiseWarningTest` 加 `@SKIP_SCIENTIFIC`。
- 复跑（2026-12-15）：
  - 系统 python3 3.9.6：三个文件合计 `Ran 154 tests ... OK (skipped=70)`（61/50/43，skip 37/13/20）。
  - 插件 venv `~/.dsh/data/hydrosystem/venv/bin/python`：10 个 `test_*.py` 全 OK，共 417 tests、skipped=2（inspect 1、model_info 1）。
- 状态：已修。

### U4 已修（本轮范围见下）— 可见 UI 文案硬编码中文

- 位置：`client.js`（本轮由子智能体 `u4-i18n` 修改；文件现 12524 行，含中文行 1547——其中多数为注释/字典/DEMO）。
- 做法：在 `STRINGS` 追加第三组 `Object.assign(STRINGS.zh/en, {...})`（`client.js:1358–1847`），新增 **243 个 key，zh/en 各 243 条**（总 645→888 条/语言）；中文字典键值逐字保持原样，en 值无中文；未删除、未重命名现有 key。
  - `graph*` 172 个：模型解析/图谱/接入页的阶段名、操作名、按钮、状态、报错、确认框、aria、options、**Agent prompt 模板**（英文模式生成英文 prompt，保留 `hydro_model_graph`、`includeSource=true`、`draftRef` 等协议字样）。
  - `diag*` 57 个：示意图/方程图 SVG 与 HTML 的 aria-label 和可见文字（原约 7185–8831 行，现约 7675–9340）。
  - `wizardCal*` 7 个：自然月/自然年校验与提示（原约 10378–10529）。
  - `ui*` 8 个：`仅查看`、`发送失败`、`' · 例如 '`/`'、'` 分隔符、`' · 统一版'`、`'月尺度'`/`'年尺度'`，以及 `'（N）'` 计数与 Agent 交接失败的全角冒号。
  - 模型解析/接入页（原约 8918–9704，现约 9400–10195）逐层传 `t`；`modelDisplayName` / `modelTimeLabel` 新增可选 `t`，不传时保持原中文（兼容单参旧测试与导出）。
- 测试：`test/ui-client.test.mjs` 新增 1 个「模型解析页在英文模式下使用英文界面文案」用例，76/76 通过；断言 en 界面关键标签为英文、zh/en 键集合一致、en 值无 CJK、关键 zh 原文未变。
- 不在本轮（明确保留）：
  - 模型机理示意图的**技术内容字典**（`client.js:5800–6560` 一带的 `label` / `note` / `formula` 长文本与模块说明）；英文模式下这些内容仍为中文。
  - `DEMO_*` 演示数据（现约 1880–2501 行）、`console.*` 日志、代码注释、正则（如流域编号正则）、输入解析里的全角标点。
  - 后端（JS/Python）报错文本本身是中文；英文 UI 里这些后端消息仍显示中文，属更大的 i18n 工程。
  - 子智能体报告的边角：`artifactBasinsText` 的 `'、'` join、App 产物分栏 `'（N）'` 仍硬编码中文，可归入下一轮。
- 状态：已修（英文 Agent prompt 的真实端到端调用未验证）。

### T5 — 已核实-非问题（撤销）

- 原判断：`hydro_model list` 没告诉模型是否可率定。
- 复核：`src/packages/hydromodel/tools/model.logic.js:66-67,99-100,113` + `src/packages/hydromodel/models.js` 已经返回 `calibratable` / `excludedReason`，`list` 的提示文案也写了「10 个内置模型可直接率定；另有 4 个列出不可率定原因」。不需要改。

---

## 2. 实验区：模型解析 / 接入（B1–B10、B16）

> 背景：随仓审阅报告 `test/model-graph-review/REPORT.zh-CN.md`（2026-12-14，基准 756a7fe）建议暂缓「模型转换」UI 的正式验收。界面已标「开发中」。
> **状态说明**：下表 B1、B3–B8、B10 在审阅后已由后续提交修复并经独立审阅员在当前 HEAD 上代码核对/部分实测；但复现脚本未同步，且完整数值矩阵与服务回归**尚未重跑**，因此统一标「已修（待复跑验收）」。B2 待决策，B9 部分已修，B11–B13 待处理。

### B1 已修（待复跑验收）— 通用日循环丢跨步状态，产出偏大

- 位置：`src/packages/hydromodel/python/daily_loop.py:46-47,63-66,82-111`；`test/model-graph-review/conversion.py:129-137`。
- 原问题（修复前）：单库日模型的 `【fraction】 *= 0.5` 没被登记为跨步状态，前两日径流 11.6 / 3.08 被算成 11.6 / 6.16；30 天最大误差 15.50 mm/day、RMSE 11.69、累积多 326.95 mm。
- 现状：`daily_loop.py:82` 起已识别别名跨步读写，生成 `state = key + '_state'`、`variables[state] = dict(role='state', initial=parameter)`、`env[key] = state + '[t]'`；`conversion.py:129-137` 已断言 `pass_strict` 与 `parameter_seeded_states={'fraction_state':'fraction'}`。
- 影响：由方程自动生成的日循环模型，跨步状态类写法曾会静默算错。
- 待讨论：无（「修复前禁止未声明跨步状态」的旧提议可关闭）。

### B2 待讨论 — GR4J 0.4.0 两条单位线都取用完整产流

- 位置：上游 `gr4j.py:147-183`；材料 `vendor/hydrosystem/materials/gr4j.json:264-268`、`gr4j.hydrology.json:393-399`。
- 证据：Q9/Q1 两式都用 `Pr[t-j]`；水量余额 −43.31641 mm（约 −43.32）。
- 审阅结论：上游 0.4.0 两条单位线都读完整 `Pr`，插件转换是**忠实移植**；它不是转换器算错。
- 建议：**不要**擅自改成经典 90%/10% 分流（会破坏与上游的等价对照）；继续区分版本，在展示/导出中标明收支异常，等上游确认修正规则后再跟改。
- 待讨论：是否在 UI/材料里显著提示「该版本水量不守恒」。

### B3 已修（待复跑验收）— Agent 调用 inspect / parse / diagnose / describe 成功结果被 DSH 输出预检拒绝

- 位置：`src/packages/hydromodel/tools/model-graph.logic.js:182,184-187,199-202`。
- 现状：出参已省略缺失字段（`report.verified` 仅在 prior 存在时赋值；`model`/`modelRef` 条件展开）。独立审阅员用真实 DSH schema 复跑 inspect/parse/diagnose/describe/convert/export，均 `undefinedKeys: []`、`acceptedOutput: true`。
- 注意：`test/model-graph-review/host.mjs` 仍按旧快照断言（例如对内置模型执行 `build` 现于 `model-graph.logic.js:299` 被拒；`parse` 现返 `parsed` 而非 `partial`），脚本已过期。

### B4 已修（待复跑验收）— 重提相同错式会清掉失败核验

- 位置：`src/packages/hydromodel/tools/model-graph.logic.js:142,151-152,175-177`。
- 现状：保留失败证据、阻止失败版本 build、要求通过核验覆盖 prior 失败样例；`workflow.mjs` 中「unchanged resubmission must preserve a failed comparison」通过。

### B5 已修（待复跑验收）— `validate` 能确认一个其实不能运行的绑定

- 位置：`src/packages/hydromodel/python/model_graph_bridge.py:258-271,301-311`。
- 现状：独立 `validate` 空 `inputs` 现在抛 `ConversionError: binding must map every model input exactly once...`；命中内置 gr4j 源码再传坏 binding 同样抛错，不再返回 `gr4j-equations`。
- 待讨论：是否把「可运行」与「方程合法」分成两级结果（开放设计项，仍可讨论）。

### B6 已修（待复跑验收）— 整数型参数试跑取值 2.5 报错

- 位置：`vendor/hydrosystem/model_graph/daily.py:105-106`、`external_model.py:336-341`、`test/model-graph-review/conversion.py:177-179`。
- 现状：build 阶段**明确拒绝整数参数**（报错「当前连续域率定器不支持整数参数……」），不再允许生成后卡在试跑；`external_model.py` 的 2.5 探测对 integer 参数已不可达。
- 注意：`conversion.py:177-179` 仍假设接受整数，复现脚本需更新。
- 待讨论：是否要正式支持整数参数（若支持，需声明取整/候选规则）。

### B7 已修（待复跑验收）— 预热边界掩盖驱动缺失

- 位置：`src/packages/hydromodel/python/model_run.py:363-392`（`_fill_forcing`）、`:719`、`:1670`、`:1992`；`test/model-graph-review/workflow.mjs:183-189`。
- 现状：边界缺测直接 `INVALID_INPUT`；训练（1670）与模拟（1992）校验预热步数；workflow 已加 `warmupLength: -1/1.5/31` 断言。
- 注意：workflow 因 B16 在 157 行提前失败，183–189 的预热断言当前被执行流程跳过，待 B16 解决后复跑。

### B8 已修（待复跑验收）— 验证写回覆盖已有失败记录 / 重复写回

- 位置：`src/packages/hydromodel/tools/model-graph.logic.js:56-67`（`withLock`）、`:77-78`；`test/model-graph-review/cache.mjs:69`。
- 现状：并发写回改为**拒绝**：publish 时校验 revision，报「其他窗口已更新解析记录，请刷新后再操作。」旧写回不会覆盖新提交。
- 注意：`cache.mjs` 仍按旧预期断言，需同步更新。

### B9 部分已修 — 参数清单顺序被字母重排

- 位置：`vendor/hydrosystem/model_graph/daily.py:103-104,120`、`src/packages/hydromodel/python/model_graph_bridge.py:72,113`、`external_model.py:144,148`。
- 现状：清单已加 `parameter_order` 并保留声明序（实测 XAJ：`['K','B','IM','UM','LM','DM','C','SM','EX','KI','KG','CS','L','CI','CG']`）；但 `parameters` 键仍按字母排序，且 JS/面板尚无 `parameter_order` 消费者（grep 仅 Python 命中）。
- 待讨论：参数面板是否仍按字母序显示；若需要，在面板侧消费 `parameter_order`。

### B10 已修（待复跑验收）— 摘要对数值拼法敏感

- 位置：`vendor/hydrosystem/model_graph/hydrology_view.py:16,25,54`。
- 现状：`physical_numbers` / `semantic_content` / `equation_digest` 已做物理数值归一化；实测同一模型 `1.0` 与 `1` 两种拼法 validate 摘要相同（均为 `961856fcc2dd`）。

### B11 待讨论 — CAMELS-CH 观测版没有 PET 时序，面板却可能要求 PET

- 位置：`src/panel/calibration-readiness.js:10`、`src/packages/hydrodataset/python/dataset_survey.py:499-533`、`src/panel/service.js:589-590`。
- 证据：观测版 CSV 只有 precipitation / streamflow，`sim_based` 才有 `pet_sim`；survey 已尝试读取 `simulation_based` 的 `pet_sim` 并在缺失时按 optional 处理，但 `service.js:589-590` 仍直接短路，面板行为未变。
- 建议：区分「数据本身有 PET」与「模型是否要求 PET」；对不需要 PET 的模型放行（当前 `calibrationRequiresPetDataset(reader)` 对 camels_ch 返回 true）。
- 待讨论：CAMELS-CH 是否可从别的文件（如 `pet_obs`/`pet`）取 PET，还是直接按模型需求判断。

### B12 待讨论 — `prepublishOnly: npm test` 门禁曾红

- 位置：`package.json`（`test` / `prepublishOnly`）。
- 证据：审阅报告快照（756a7fe）的基线是 JS 1285 项 / 1262 通过 / 7 失败 / 16 跳过、Python 417 项 / 1 失败 / 2 跳过，合计 8 项失败（此前口头说的「10 红」不成立，已更正）。当前工作区在修红后已全量跑绿（见 §9）。
- 建议：保留门禁；失败信息可以直接指向失败文件（见 Q4）。
- 待讨论：是否把「已知不稳定的实验区测试」与稳定测试分开跑。

### B13 待讨论 — 大文件：300 万行 CSV 的 inspect / qc 内存与耗时

- 位置：`src/bridge/node-io.js:26`（`MAX_CAPTURE_BYTES = 64 * 1024 * 1024`，即 64 MiB）。
- 证据：历史实测（来自审阅报告，未独立复测）：300 万行数据 inspect 12.4s / 2.70GB、qc 15.9s / 1.22GB；超过 64 MiB 的中间产物会抛错。
- 影响：超大文件可能失败或吃内存。
- 建议：评估流式/分块读取或提高上限并给出明确提示；至少在错误里说明上限与建议。
- 待讨论：目标支持多大文件（百万行 / 千万行）。

### B16 待定（新，P1）— 面板生成的统一版候选不出现在候选列表，workflow 端到端 1 项失败

- 位置：`src/packages/hydromodel/tools/model-graph.logic.js:165-167`（`const inline = panel && !!modelRef`；写入候选时 `inline` 为 true）、`:271-273`（`candidates` 只收 `!data.inline`）；`test/model-graph-review/workflow.mjs:155-157`。
- 证据：独立审阅员在当前 HEAD 跑 `workflow.mjs`：3 tests / 2 pass / 1 fail；对 `original.modelRef` 调 `panel.modelGraph({action:'build'})` 后，断言 `candidates` 包含该候选失败。`build` 返回 `status:'pending_approval'`，但候选被标 `inline` 且在 `candidates` 列表中被过滤。
- 影响：要么 `candidates` 过滤条件错（面板预览里看不到刚生成的候选），要么 workflow 预期已过期；在该断言之后（如 183–189 预热断言）的用例被跳过。
- 建议：先确认产品语义（inline 候选是否应出现在候选列表），再改实现或脚本；之后复跑 workflow 完整套件。
- 待讨论：候选列表的过滤规则。

---

## 3. 功能缺口（G1–G6）

| 编号 | 优先级 | 内容 | 位置 / 证据 | 状态 |
| --- | --- | --- | --- | --- |
| G1 | P8 | **P8 数据构建包（managed 数据集 builder）未做** | `PLAN.md:655`；登记表实现实际在 `src/data/registry.js`（301 行；`src/datasets/registry.js` 已不存在） | 待讨论 |
| G2 | P9 | 下载端到端验证：caravan ≈11.7 GiB 断点续传只有框架，没真跑过 | `src/data/`、`python/public_download.py` | 待讨论（需用户同意下载） |
| G3 | P10 | 发布流水线手工：无自动 npm publish / 正式版本记录 | `package.json`、CHANGELOG | 待讨论 |
| G4 | P12 | torchhydro / LSTM 未启动 | PLAN P12 | 暂缓（用户已说先不急） |
| G5 | — | spec 状态与正文不一致：`14-onboarding` 部分取代、`17-ui` 部分实现（正文仍称数据为演示常量）、`18-model-artifacts-ui` implemented、`19-model-visualization` shelved | `specs/14-onboarding.md:3`、`specs/17-ui.md:3`、`specs/18-model-artifacts-ui.md:3`、`specs/19-model-visualization.md` | 待讨论（是否统一改状态/正文） |
| G6 | P2 | 率定依赖需面板手动点「准备率定环境」；未安装时不自动准备，也没有对话内进度 | 面板 / 率定流程 | 待讨论 |

---

## 4. 工具缺口（T1–T7）

| 编号 | 优先级 | 内容 | 证据 | 状态 |
| --- | --- | --- | --- | --- |
| T1 | P3 | `hydro_plot map` 需要 cartopy，缺则图种被剔除；使用经纬度散点+网格+色条，**无下载底图** | `src/packages/hydroutils/python/plot.py` | 待讨论 |
| T2 | P3 | 绘图输出仅 png / svg | plot 工具参数 | 待讨论 |
| T3 | P3 | `hydro_convert` 支持：体积流量 `m^3/s`、`ft^3/s`、`l/s`、`gal/s`；深度速率 `mm/d`、`mm/h`、`in/d`、`in/h`；绝对深度 `mm`、`in`。同族换算免面积；绝对深度 ↔ 速率需要时间列；仅跨族（体积流量 ↔ 深度）必须给面积 | `src/packages/hydroutils/tools/convert.logic.js:100-112` | 待讨论 |
| T4 | P3 | `hydro_qc` 平滑白名单 5 个；黑名单拒绝时已说明原因，但用户不容易先知道哪些不能用 | `qc.logic.js` / `qc.py` | 待讨论 |
| T5 | — | 已核实-非问题（见 §1） | — | 已核实-非问题 |
| T6 | P2 | 多流域同时率定不会按模型自动选算法（接入模型仅 SCE-UA） | `run.logic.js` / 率定配置 | 待讨论 |
| T7 | P3 | 工具侧取消机制不全：`hydro_dataset download`、`hydro_workspace ensure` 无 cancel | 对应 logic | 待讨论 |

---

## 5. 界面问题（U1–U5）

### U1 待讨论 — 演示数据 / 骨架期代码残留

- 位置：`client.js:1880–2501` 的 `DEMO_*` 块；`client.js:12035–12045`（App 的 `datasets` 回退：`snapshot !== null ? ... : hasFetch() ? [] : DEMO_DATASETS`）。
- 现状：真实环境（有 fetch）下路由失败显示空态，**不会**显示假数据；DEMO 只在静态预览（无 fetch）时使用。文件头注释（`client.js:4`）仍写「骨架 UI……演示用常量」，与现在不符。
- 影响：维护成本与误读；线上不会用假数据。
- 建议：更新顶部注释；决定 DEMO 块是保留为静态预览还是整体删除（删除时同步清理 `__test` 导出）。
- 待讨论：保留 / 删除。

### U2 P2 没有独立环境管理页

- 证据：环境状态只在顶栏/面板里显示「准备中/已就绪」，无法看 venv 位置、包清单、占用、重建。
- 建议：增加设置区块或环境页（venv 路径、大小、依赖、重建）。
- 待讨论：放在插件设置页，还是工作台内新页签。

### U3 P2 率定结果没有敏感性 / 残差 / 拟合对比可视化

- 证据：率定结果目前以数值+表格/时序展示为主。
- 建议：结果页加模拟-观测对照、残差、目标函数收敛。
- 待讨论：优先级与需要的图种。

### U4 已修（本轮）— 可见 UI 文案硬编码中文（见 §1）

### U5 待定（可能已缓解）— 图谱三视图的降级提示

- 位置：`client.js:9912`（缺 `actions` 或缺 `parse` 时显示 `graphOutdatedNotice + graphReloadHint`）、`client.js:9801`（`GraphTabs` 只依赖 `data`）、`:9940`（`data ? GraphTabs : null`）。
- 现状：缺接口时已有「当前后台缺少新版模型接口」提示，三视图不渲染；不是静默消失。
- 建议：保留该降级；是否升级为更醒目的提示待讨论。
- 待讨论：是否还需要改动。

---

## 6. 质量与测试（Q1–Q5）

| 编号 | 优先级 | 内容 | 证据 | 状态 |
| --- | --- | --- | --- | --- |
| Q1 | P2 | `test/model-graph-review/` 复现脚本（3 个 `.mjs` + 3 个 `.py`，约 1126 行）**针对 756a7fe 快照**，未进 `npm test`，且当前已有多处过期断言：`conversion.py:175-179`（坏 binding 现抛错、整数 build 被拒）、`host.mjs:85,98-99`（内置模型 build 被拒；`partial`→`parsed`）、`cache.mjs:69`（旧写回现被拒） | `test/model-graph-review/REPRODUCE.md` | 待讨论：同步更新脚本并决定是否进 CI |
| Q2 | P2 | Python 测试大量 `skipUnless(HAVE_DATA_LIBS)`：缺依赖时跳过（本轮 B15 已补齐）；若 venv 未装全，CI 可能一片绿而实际没跑 | `test/python/*.py` | 待讨论：CI 里加「skip 数上限」断言 |
| Q3 | P3 | 没有性能回归测试 | — | 待讨论 |
| Q4 | P3 | `prepublishOnly` 失败信息不直观（直接跑 `npm test`，失败输出较长） | `package.json:54,57` | 待讨论 |
| Q5 | P3 | CI 的 Python 只有 3.12，未覆盖 3.10 / 3.11 | `.github/workflows/ci.yml:73-75`、`env-smoke.yml:43` | 待讨论 |

---

## 7. 建议的讨论顺序

1. 第一批是否验收（B14 / B15 / U4；T5 撤销）。
2. B16（候选列表 / workflow 失败）定语义，决定改代码还是改脚本；然后复跑 workflow 与数值矩阵。
3. B2 的决策（是否提示水量不守恒，而非改分流）。
4. B9 的 UI 参数顺序、B11（CAMELS-CH 的 PET）、B12 / B13。
5. G / T / U / Q 里挑投入产出比高的下一批（建议先 Q1 同步复现脚本、G1 数据构建包、U1 DEMO 清理）。

## 8. 本轮验证记录（2026-12-15）

- 系统 python3 3.9.6：B15 三个文件 `Ran 154 tests ... OK (skipped=70)`（见 §1）。
- 插件 venv：10 个 Python 测试文件全部 OK，共 417 tests、skipped=2（inspect 1、model_info 1）。
- JS：`node scripts/run-tests.mjs "test/**/*.test.mjs"` → **1299 tests / 1297 pass / 0 fail / 2 skipped**（120 suites，约 34s；含 U4 新增的 1 个用例）。相关定向测试：workspace.schema / tool-guidance / skill-provider / workspace.logic / onboarding 共 53 pass；ui-client 76/76 pass。
- 未做：未提交（工作区改动）、未推送、未打 tag；未重跑 `test/model-graph-review/` 全量数值矩阵与服务回归（B16 待处理）。
- 变更清单：B14（`src/skills/index.js`、`src/index.js`、`run.logic.js`、`model-graph.js`、`workspace.logic.js`、`SKILL.md`、3 个测试）、B15（3 个 Python 测试）、U4（`client.js`、`test/ui-client.test.mjs`）、本文件。