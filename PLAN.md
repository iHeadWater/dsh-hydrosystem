# dsh-hydrosystem 开发计划

> 状态：规划定稿（未开始编码）
> 首个集成的上游包：`hydroutils` 0.2.0
> 终态：多水文包 + 水文专家 preset + 专属 UI 的可发布 DSH 插件

---

## 1. 目标与边界

### 1.1 终态

一个 npm 包 `dsh-hydrosystem`，安装后为 DSH agent 提供：

1. **水文工具**（首批来自 `hydroutils`，后续可加 `hydromodel`、`torchhydro` 等）
2. **水文专家 preset**（`hydro-expert`：persona + skill + 工具子集）
3. **专属 UI**（设置页环境状态、产物浏览）

三者都在同一个包内，通过 `dsh.bundle.patch` + `exports` 子路径扩展，**不重构仓库结构**。

### 1.2 核心设计命题

插件不只是"暴露几个函数"，而要解决三件长期问题：

| 命题 | 本计划的答案 |
|---|---|
| 环境从哪来 | 插件自有 venv，基底用 DSH 自带 Python，缺失降级系统 python3 |
| 产物放哪、怎么复用 | **全局产物库**，按 数据集/流域/类型 组织，content-key 去重，跨对话复用 |
| 多水文包怎么共存 | 每包自包含目录 + 统一产物类注册表 + 统一工作区管理工具 |

### 1.3 本阶段边界

- ✅ 做：`hydroutils` 的 5 个工具、插件环境自管、产物库、可安装可卸载
- ❌ 不做：hydromodel / torchhydro / 洪水事件提取 / 洪水预报过程线修正 / preset / UI
- ❌ 不做：复用 `hydrosystem` 项目的任何 MCP / CLI / Study / 配额机制

**术语澄清**：套件名沿用 `hydrosystem`（= 多个水文包的集合），但内部**不依赖、不照搬** `hydrosystem` 项目的架构。第一个成员是 `hydroutils`。

---

## 2. 决策记录（含依据）

| # | 决策 | 依据 |
|---|---|---|
| D1 | npm 包名 `dsh-hydrosystem`（无 scope） | 用户选择；发布后不可改 |
| D2 | 纯 JavaScript + `@ts-check` + JSDoc；CI 跑 `tsc --noEmit` | 零构建、发布链路最短、与 scratch 插件同构；安装态 bundle 只能执行 JS |
| **D3（P2 修订）** | 环境：插件自有 venv；基底解释器**按平台分化**：非 darwin 优先 DSH 自带，darwin 优先独立解释器（uv/pyenv/conda/brew），DSH 自带在 darwin 默认禁用（`allowBundledPythonOnDarwin` 可开） | 真机验收发现 darwin 上 DSH 自带 Python 是 hardened runtime（`flags=0x10000(runtime)`），macOS 强制 library validation → pip wheel 的 `.so` 签名不同被拒（`different Team IDs`），环境会"安装成功但全部 import 失败"；uv 独立版为 `adhoc` 签名，实测可正常 `import numpy` |
| D4 | 工具面 5 个：inspect / diagnose / plot / convert / **workspace** | 用户要求 ≤5、按动词隔离、不重叠；`workspace` 承担环境与产物管理 |
| D5 | 数据输入：文件路径为主 + 内联小数组为辅 | 水文序列常上万点，内联会爆 token |
| D6 | 自管环境，不依赖 `dsh-venv` 等第三方环境插件 | 避免插件间耦合 |
| **D9** | **环境分层：开发期环境可以复杂（装全套文档工具、测试工具、调试依赖）；插件运行环境必须尽可能瘦，禁止携带开发期才需要的东西** | 用户明确要求。运行环境是用户机器上长期驻留的东西，多装的每个包都要用户付磁盘、下载时间与攻击面；开发期环境只影响我们自己 |
| **D7** | **产物采用全局库 + 按 数据集/流域/类型 组织 + content-key 复用；工作区仅作可选镜像** | 用户要求"不同流域绘图后续可复用，不重画"；工作区在不同对话间不固定，放工作区无法跨对话复用 |
| **D8** | **产物管理并入 #5 工具，更名 `hydro_workspace`（status/ensure/list/prune）** | 保持 5 个工具；"插件工作区"= 环境 + 产物，语义完整；避免 `status` 承担四类职责却名不副实 |

### 2.1 环境相关的关键技术事实

**事实 A**：DSH 自带 Python 运行时

```
~/.dsh/dsh-runtimes/<runtime>/dependencies/python/bin/python3   →  Python 3.12.14
自带包：numpy 2.3.5、pandas 3.0.1、Pillow、python-docx、python-pptx、
        openpyxl、lxml、XlsxWriter、dateutil、six、tzdata
实测 matplotlib 缺失
```

**事实 B**：该运行时是"应用所有"的。`installPrimaryRuntime()` 在升级时整体替换（copy → staging → 旧目录 rename → 新目录就位 → 删除旧目录）。其返回的 `pythonDistributions` 明确"不含用户自行安装的包"。**严禁向其中 pip install。**

**事实 G（P2 真机验收发现，决定 D3 修订）**：解释器签名差异会决定"环境能否真正使用"。

| 基底解释器 | 签名 | 能否加载 pip wheel |
|---|---|---|
| DSH 自带 `~/.dsh/dsh-runtimes/*/dependencies/python/bin/python3` | `0x10000(runtime)`（hardened） | ❌ macOS 拒绝（Team ID 不一致） |
| uv 独立版 `~/.local/share/uv/python/*/bin/python3.12` | `0x20002(adhoc)` | ✅ 正常 |

这不是代码缺陷，而是平台约束：**darwin 上不能拿 hardened runtime 解释器当 venv 基底**。
`locateBasePython` 因此改为平台感知：darwin 优先独立解释器，非 darwin 优先 DSH 自带。

**事实 C（含实测修正）**：DSH 有两个路径助手，但**可用范围不同**：

```yaml
dshHomePath('sessions')                   → $DSH_HOME/sessions
dshHomePath('data', 'hydrosystem')        → $DSH_HOME/data/hydrosystem   # 本项目采用
dshPath('state', 'capture')               → $DSH_HOME/state/capture
```

- 源码里两者都通过 `ctx.provide` 注入（`app-boot` 测试也覆盖了 `dshPath`）。
- **实测（本机 0.2.2 系列 Desktop）：patch 的 `!!js` 表达式上下文里没有 `dshPath`**，使用它会直接导致插件激活失败：`ReferenceError: dshPath is not defined`。`dshHomePath` 可用，且官方 `voice-input` bundle 也只用它。
- 因此本项目：**patch 用 `dshHomePath(category, owner)` 表达分类路径**，分类语义由路径段显式给出；同时 `src/config.js` 提供代码侧兜底（缺省时按 `$DSH_HOME` 或 `~/.dsh` 推导），使插件不依赖任何单一表达式符号。

分类定义（源码注释）：`data` 含"已安装软件、运行时"；`state` 含"日志、索引、id"；`cache` 可重建；`config` 为用户手写配置；`backup` 为备份归档。
`owner` 约定为包名去掉 `@deepseek-ai/dsh-` 前缀。

**事实 D**：`hydroutils` 的 `__init__.py` 顶层 `import *` 了全部子模块，因此 `import hydroutils` 需要：
`numpy、pandas、matplotlib、seaborn、cartopy、scipy、xarray、pint、HydroErr、pytz、tzfpy、async_retriever、requests`。

**事实 E**：社区环境管理插件可借鉴的设计（[dsh-venv](https://dsh-plugin.org/zh/plugins/emuco/dsh-venv)、[dsh-python-env](https://dshmarket.com/p/AngelosZou/dsh-python-env/)、[dsh-envkit](https://dshplugin.online/plugins/caoran1314--dsh-envkit)、[环境管理目录](https://dsh-plugins.tech/directory/development/dev-environment-management/python-environment-management?lang=zh-CN)）：

- 有则接管、无则创建、**缺失直接报错不回退系统 Python**
- 环境准备与状态查询暴露为**工具动作**，而非要求用户敲命令
- 诊断结果**附带 hints**，而非裸数据
- 安装走镜像/代理以规避网络问题

**事实 F**：DSH 自身的按会话隔离先例 —— `spill-local` 用 `join(root, 'session-' + hash)` 建立会话命名空间。

---

## 3. 架构

### 3.1 三层契约

```
┌─ L1 工具层  src/packages/<hydro_pkg>/tools/*.js
│    defineTool：参数校验 → 调 L2 → 结果转 ContentBlock
│    约束：不出现 execFile、不拼路径、不知道 python 如何启动
├─ L2 桥接层  src/bridge/ + src/artifacts/
│    契约：invoke({ operation, params, timeoutMs, signal })
│    唯一知道：如何起 python、如何传参、如何取回产物
│    产物层唯一知道：如何计算 key、如何落盘、如何复用与清理
└─ L3 脚本层  src/packages/<hydro_pkg>/python/<operation>.py
     每个操作一个脚本：读请求 → 调上游包 → 输出固定信封
```

### 3.2 JS ↔ Python 信封（唯一锁死的契约）

请求（bridge 写入临时文件）：

```json
{ "schemaVersion": 1, "operation": "diagnose", "params": { }, "artifactDir": "/abs/path" }
```

成功响应（stdout 单行 JSON）：

```json
{
  "ok": true,
  "data": { },
  "artifacts": [{ "name": "figure.png", "path": "/abs/path/figure.png", "kind": "image", "bytes": 12345 }],
  "warnings": []
}
```

失败响应：

```json
{ "ok": false, "error": { "code": "INVALID_INPUT", "message": "…", "retryable": false, "details": { } } }
```

硬性规则：

- **stdout 只输出一行 JSON**；诊断、警告、第三方库日志一律走 **stderr**
- 退出码：`0` 成功、`2` 输入错误、`1` 执行失败
- 脚本可独立手工调试：`venv/bin/python diagnose.py request.json`
- 错误码：`ENV_NOT_READY` / `INVALID_INPUT` / `DATA_PARSING_FAILED` / `UNIT_MISMATCH` / `UPSTREAM_ERROR` / `TIMEOUT` / `INTERNAL`

**路径约定**：Python 侧只把产物写进请求里给定的 `artifactDir`，不自行决定位置——路径策略全部由 JS 侧产物层掌控。

### 3.3 目录结构

```
dsh-hydrosystem/
├── package.json                 # name/exports/files/dsh.bundle/engines.dsh
├── cordis.patch.yml             # Loader 行（先 1 行，后续加 preset 行）
├── src/
│   ├── index.js                 # apply(ctx, config)：只做聚合与配置解析
│   ├── config.js                # Config（schemastery）
│   │
│   ├── bridge/                  # Python 调用
│   │   ├── invoke.js            # execFile 封装：超时 / exec.signal / 信封解析
│   │   ├── envelope.js          # 请求写入、响应校验、错误映射
│   │   └── errors.js            # 错误码 → 模型可读文案
│   │
│   ├── artifacts/               # 产物库（核心，多包共用）
│   │   ├── keys.js              # content-key 计算与归一化
│   │   ├── layout.js            # 数据集/流域/类型 路径解析
│   │   ├── store.js             # 原子写入、复用查找、meta 读写
│   │   ├── classes.js           # 产物类注册表（TTL/镜像策略）
│   │   ├── mirror.js            # 工作区镜像
│   │   └── prune.js             # 保留期清理
│   │
│   ├── data/                    # 数据域控制面（P8）
│   │   ├── locations.js         # locations.json：双空间路径权威表
│   │   ├── settings-bridge.js   # ~/hydro_setting.yml 生态桥（只写一次，绝不覆盖）
│   │   ├── registry.js          # 数据集登记表 <registryDir>/datasets/<id>.json
│   │   ├── readers.js           # 27 公开别名 + 11 自制别名 + reader→kind 映射
│   │   ├── doctor.js            # dataLayer 体检（供 hydro_workspace status）
│   │   └── context.js           # createDataContext：装配 + 惰性就绪
│   │
│   ├── env/                     # 插件自有 Python 环境
│   │   ├── locate.js            # 基底解释器探测（自带 → 系统）
│   │   ├── provision.js         # venv 创建 + pip install + 校验（含文件锁）
│   │   └── runtime-state.js     # runtime.json 读写
│   │
│   ├── packages/
│   │   ├── hydroutils/          # 适配层目录（上游包由 pip 装在 venv，不在此）
│   │   │   ├── README.md        # 说明"适配层 vs 上游包"的边界
│   │   │   ├── index.js         # register(ctx, deps)
│   │   │   ├── tools/           # 5 个工具，一工具一文件
│   │   │   │   ├── workspace.js
│   │   │   │   ├── inspect.js
│   │   │   │   ├── diagnose.js
│   │   │   │   ├── plot.js
│   │   │   │   └── convert.js
│   │   │   └── python/          # 脚本与工具同名；workspace 为纯 JS 控制面，无脚本
│   │   │       ├── probe.py     # 环境能力探测（env 层用）
│   │   │       ├── inspect_data.py
│   │   │       ├── diagnose.py
│   │   │       ├── plot.py
│   │   │       └── convert.py
│   │   └── hydrodataset/        # B 域：数据集管理（P8）
│   │       ├── index.js         # register(ctx, deps)
│   │       ├── tools/
│   │       │   └── dataset.js   # hydro_dataset（6 action）
│   │       └── python/
│   │           └── dataset_download.py
│   │
│   ├── presets/                 # 【后续】hydro-expert
│   └── client/                  # 【后续】专属 UI
│
├── locale/{en,zh}.json
├── icon.svg
├── docs/{DETAIL.md, DETAIL.zh.md}
├── test/
└── .github/workflows/release.yml
```

### 3.4 扩展点

| 未来动作 | 改动范围 | 不动 |
|---|---|---|
| 加第二个水文包 | 新建 `src/packages/<name>/`，`index.js` 加一行注册 | bridge / artifacts / env / 发布配置 |
| 新增产物类型（率定结果等） | `artifacts/classes.js` 加一类 + 对应工具写入 | 存储布局、复用逻辑、清理策略 |
| 加 preset | `cordis.patch.yml` 加一行 + 新建 `src/presets/` | 全部工具代码 |
| 加 UI | `package.json` 加 `./client` + `dsh.client`，新建 `src/client/` | 全部 Host 代码 |

---

## 4. 路径与所有权

### 4.1 四个物理位置

```
$DSH_HOME/
├── profiles/<profile>/node_modules/dsh-hydrosystem/   ← ① 插件代码（包管理器所有，不可写）
├── data/hydrosystem/
│   ├── venv/                                          ← ② 插件安装的软件
│   └── artifacts/                                     ← ③ 产物库（核心）
├── state/hydrosystem/                                 ← ④ 日志、runtime.json、锁、清理状态
└── cache/hydrosystem/tmp/                             ← 临时请求/中间文件（可重建）
```

工作区（可选镜像）：

```
<workspace>/.dsh-hydrosystem/plots/<dataset>/<basin>/<kind>-<key8>.png
```

| 类别 | 位置 | 谁管 | 插件可否写 |
|---|---|---|---|
| 插件代码 | `profiles/<p>/node_modules/dsh-hydrosystem/` | profile 包管理器 | 不可 |
| venv | `$DSH_HOME/data/hydrosystem/venv/` | 插件 | ✅ |
| 产物库 | `$DSH_HOME/hydrosystem/artifacts/` | 插件（静态仓库） | ✅ |
| 日志/状态 | `$DSH_HOME/state/hydrosystem/` | 插件 | ✅ |
| 镜像 | `<workspace>/.dsh-hydrosystem/` | 插件 | ✅ |

**原则**：插件代码目录只读语义；一切运行时状态在 `$DSH_HOME`，按 DSH 分类规范归位（`dshHomePath('data'|'state'|'cache', 'hydrosystem')`）。

patch 写法（实际采用；用 `dshHomePath` 而非 `dshPath`，原因见 §2.1 事实 C）：

```yaml
- insert:
    - id: hydrosystem
      name: 'dsh-hydrosystem'
      config:
        dataRoot:  !!js dshHomePath('data', 'hydrosystem')
        stateRoot: !!js dshHomePath('state', 'hydrosystem')
        cacheRoot: !!js dshHomePath('cache', 'hydrosystem')
```

三项均为**可选**：`src/config.js` 在缺省时自行推导同样的值，因此即使将来 `dshHomePath` 也不可用，插件仍能加载。

---

## 5. 产物库设计

### 5.1 为什么必须是全局库

| 放工作区 | 放全局库 |
|---|---|
| 换一个工作区就看不到 | ✅ 跨对话、跨工作区复用 |
| 工作区可能是远程/临时目录 | ✅ 与工作区解耦 |
| 会污染用户仓库 | ✅ 不进仓库 |
| 用户可见 | ❌ 不可见 → 用**镜像**补足 |

结论：**全局库是唯一权威副本；工作区只放镜像（默认只镜像图）。**

### 5.2 组织维度

```
artifacts/
└── <dataset>/                      数据集维度
    ├── <basin>/                    流域维度
    │   ├── plot/
    │   │   └── timeseries-<key8>/
    │   │       ├── figure.png
    │   │       └── meta.json
    │   ├── diagnose/
    │   │   └── metrics-<key8>/
    │   │       ├── metrics.json
    │   │       └── meta.json
    │   └── convert/
    │       └── series-<key8>/
    │           ├── series.csv
    │           └── meta.json
    └── _multi/                     跨流域聚合产物
        └── plot/
            └── ecdf-<key8>/{figure.png, meta.json}

artifacts/
└── _adhoc/<sourceHash8>/           未命名数据集（按输入文件路径派生）
```

**统一槽位形态**：每个产物都是一个目录 `<kind>-<key8>/`，内含载荷文件 + 固定的 `meta.json`。理由：§5.3 的原子写入要求"tmp → rename 到目标目录"，且 meta 必须有确定位置才能被复用查找与清理读取。

- `dataset`：显式传入优先；否则由输入文件父目录名 + hash 派生，记入 meta
- `basin`：`DataSpec.basinId`；单流域产物归入该流域；跨多流域的产物归入 `_multi`，`meta.basins` 记录全部流域，按流域检索时靠 meta 过滤
- 少量产物时直接扫描目录 + 读 meta 即可，无需索引；规模变大后再加 `_catalog/`

### 5.3 content-key 与复用

```
contentKey = sha256( toolName + toolVersion + normalizedParams
                   + sorted(inputFingerprints) + envFingerprint )
```

- `normalizedParams`：剔除不影响结果的字段（如 `reuse`、`force`、`title` 之外的表现性字段按类决定是否计入）
- `inputFingerprints`：默认 `size + sha256`（内容哈希，正确性优先）；显式 `hashStrategy: 'mtime-size'` 才用 `size + mtime`（超大文件省时）
- `envFingerprint`：hydroutils 版本 + 插件版本 + python 版本（依赖升级会失效旧产物）

**复用流程**：

```
1. 计算 contentKey
2. 目标目录存在 且 meta.contentKey 一致 且 文件校验通过 → 命中，直接返回
3. 未命中 → 写入 <cacheRoot>/tmp/<uuid>/ → 校验 → 原子 rename 到目标目录 → 写 meta.json
```

**控制参数**（plot / diagnose / convert 通用）：

- `reuse?: boolean = true` — 命中即返回，不重算
- `force?: boolean = false` — 忽略已有产物，强制重建

**原子性**：先写临时目录再 rename，杜绝半成品产物被后续复用。

### 5.4 产物记录 `meta.json`

```json
{
  "schemaVersion": 1,
  "artifactId": "demo-selfmade/001/plot/timeseries-a1b2c3d4",
  "class": "plot",
  "kind": "timeseries",
  "dataset": "demo-selfmade",
  "basins": ["001"],
  "scope": "single-basin",
  "createdAt": "2026-11-29T17:20:00Z",
  "producer": { "tool": "hydro_plot", "pluginVersion": "0.1.0" },
  "contentKey": "sha256:…",
  "params": { "kind": "timeseries", "layout": "auto", "dpi": 150 },
  "inputs": [{ "path": "…/001.csv", "column": "q", "bytes": 18234, "mtime": "…", "sha256": "…" }],
  "env": { "hydroutils": "0.2.0", "python": "3.12.14" },
  "files": [{ "name": "figure.png", "bytes": 102400, "sha256": "…" }],
  "ttlDays": 30
}
```

### 5.5 产物类注册表

```js
// artifacts/classes.js
const CLASSES = {
  plot:     { mirror: true,  ttlDays: 30,  keepPerKey: 2 },
  diagnose: { mirror: false, ttlDays: 90,  keepPerKey: 5 },
  convert:  { mirror: false, ttlDays: 7,   keepPerKey: 2 },
  // 未来
  // calibrate: { mirror: false, ttlDays: null },  // null = 永不自动删除（用户成果）
  // model:     { mirror: false, ttlDays: null },
  // report:    { mirror: true,  ttlDays: 180 },
}
```

- `ttlDays: null` 表示**永不自动删除**——率定结果、模型权重这类"丢了就是丢用户工作"的产物必须用 `null`
- `mirror` 决定是否复制到工作区（只建议给小而常看的类）
- 新增水文包时只需在这里注册自有产物类，不改存储与清理逻辑

### 5.6 工作区镜像

- 默认 `mirror: { plots: true }`
- 镜像路径：`<workspace>/.dsh-hydrosystem/plots/<dataset>/<basin>/<kind>-<key8>.png`
- 镜像失败不影响主流程，只记 `warnings`
- 目录不存在时自动创建并写入 `.gitignore`（内容仅 `.dsh-hydrosystem/`）

### 5.7 清理策略

- 时机：插件激活后异步执行一次（`ctx.effect` 内启动，不阻塞加载）+ `hydro_workspace({action:'prune'})`
- 规则：按类的 `ttlDays` / `keepPerKey` 删除；`null` 类跳过
- 安全：只删 `artifacts/` 下符合自身布局的目录；清理状态记入 `state/hydrosystem/prune-state.json`
- 失败静默，下次再试

### 5.8 并发协调

| 场景 | 机制 |
|---|---|
| 多会话并发调用同一工具 | 每次调用独立 `tmp/<uuid>/`，产物按 key 原子 rename；同 key 并发时后到者复用先到者结果 |
| 多会话同时触发 `ensure` | 文件锁 `$DSH_HOME/state/hydrosystem/ensure.lock`；后到者返回"安装进行中" |
| 清理与写入并发 | 清理只处理超期目录；正在写入的目录在 tmp 下，不受影响 |

### 5.9 数据集登记表（数据域 P8）

产物按 `dataset` 组织，因此 `dataset` 必须是一等公民而非临时字符串。

**位置**：`<registryDir>/datasets/<dataset_id>.json`，即 `$DSH_HOME/hydrosystem/registry/datasets/<id>.json`
（**静态仓库**，与数据集一起不随插件卸载消失）

> 注意区分三样东西：**数据集本身**在 `$DSH_HOME/hydrosystem/dataset/<id>/`（用户资产，登记不复制）；
> **登记表**在 `$DSH_HOME/hydrosystem/registry/datasets/<id>.json`（同样是静态仓库，因为
> 「这个目录是什么数据、什么单位、什么 license」是用户的意图，无法从目录名重建）；
> **产物**在 `$DSH_HOME/hydrosystem/artifacts/`（可 prune）。

```json
{
  "schemaVersion": 1,
  "id": "demo-selfmade",
  "kind": "selfmade",
  "reader": "selfmade",
  "path": "/abs/path/to/dataset/demo-selfmade",
  "timeUnits": ["1D"],
  "variables": { "1D": ["q"] },
  "basinCount": 2,
  "timeRange": ["2000-01-01", "2004-12-31"],
  "license": null,
  "preparedAt": "2026-11-29T…",
  "createdAt": "2026-11-29T…",
  "updatedAt": "2026-11-29T…"
}
```

**`kind` 是派生字段**（由 `reader` 决定，不手填）：`public`（27 个公开别名）/ `selfmade`（selfmade、longterm）/
`station`（station、grdc、gages、tghydro、crd）/ `event`（floodevent）/ `forecast`（forecast）/ `other`（rainfall、rsvrinflow）。

**id 规则**：`^[a-z0-9][a-z0-9._-]{0,63}$`，直接用上游 reader 别名（如 `camels_us`、`caravan`）。

**读取**：不经过上游 `open_dataset()`。**一律直接构造 reader**——
`READER_ALIASES[reader]` → `{module, class}` → `class(uri=<登记表里的绝对 path>, **kwargs)`。
`open_dataset()` 内部逐字就是这件事，而它还会把 27 条里 25 条的 `path:"."` 解析成 `datasetsDir` 本身，与
「一个数据集一个子目录」的布局冲突。

**与产物的关系**：产物目录第一级永远是 `dataset` 标识；登记表损坏或被删时产物仍可读（目录自解释），只是失去元数据。

**接入点**（`src/data/registry.js` 导出）：

```js
readDatasetRecord(io, registryDir, id)   // → {ok:true,record} | {ok:false,reason:'missing'|'corrupt'}
writeDatasetRecord(io, registryDir, record)   // 原子写（.tmp → rename）
listDatasetRecords(io, registryDir)      // → {items, skippedCorrupt, corruptFiles}
findOrphanDatasetDirs(io, {datasetsDir, registryDir})   // 有数据目录但无登记表
```

**孤儿找回**：卸载重装后 `registryDir` 在静态仓库里，登记表按理还在；若用户手动删过，
`findOrphanDatasetDirs` 会把「有数据目录、无登记表」的目录列进 `hydro_workspace({action:'status'})` 的
`dataLayer.orphanDirs`，用 `hydro_dataset({action:'register_local'})` 重新登记即可找回。

**`hydro_workspace` 的 `datasets` 动作**（P8-2 已实现）：列已登记的数据集（`id/kind/reader/path/basinCount/timeRange`）。
写操作在 `hydro_dataset`（register_local / download / create_template / list / status / remove）。

---

## 6. 环境管理设计

### 6.1 `runtime.json`（位于 `state/hydrosystem/`）

```json
{
  "schemaVersion": 1,
  "base": { "python": "/abs/…/python3", "version": "3.12.14", "source": "bundled" },
  "venv": { "python": "/abs/…/venv/bin/python3", "createdAt": "2026-…" },
  "packages": { "hydroutils": "0.2.0", "matplotlib": "3.9.x", "cartopy": "0.23.x" },
  "capabilities": { "plotKinds": ["timeseries", "scatter", "…"], "missing": [] },
  "fingerprint": "sha256:…"
}
```

作用：避免每次调用都做 import 探测（matplotlib + cartopy 约 1–2 秒）；指纹变化即失效重建。

### 6.2 `ensure` 流程

```
1. 读 runtime.json → venv python 存在 且 import hydroutils 成功 → ready
2. 获取 ensure.lock（失败则返回"安装进行中"）
3. 定位基底解释器：config.pythonPath → 独立解释器（darwin 优先）→ DSH 自带（非 darwin 或有开关）→ 系统 python3（≥3.10）
4. <base> -m venv <dataRoot>/venv
5. <venv>/bin/python -m pip install --upgrade pip
6. <venv>/bin/python -m pip install hydroutils==0.2.0
7. 校验 import + 逐项探测可选能力 + 记录版本
8. 写 runtime.json，释放锁
9. 失败 → 分类（网络/权限/编译/版本）+ hints
```

原则：有则接管、无则创建、**绝不覆盖**已有 venv、**绝不回退系统 Python 执行工具**、索引可配镜像、超时默认 15 分钟、全程日志落 `state/hydrosystem/logs/`。

### 6.3 可选能力隔离

`cartopy` 是唯一可能让安装失败的重依赖（GEOS/PROJ）：

- 不可用 → `map` kind 从能力列表中剔除
- 其余 7 类图与全部计算工具不受影响
- `hydro_workspace(status)` 明确报告 `missing: ["cartopy"]` 与提示

---

## 7. 工具规格

通用约定：

- 路径参数：相对路径基于当前会话工作目录
- `DataSpec`：

```js
{ path?, inline?, column?, timeColumn?, basinId?, unit? }
```

- 所有产出类工具都支持 `dataset?`、`reuse?`、`force?`

### 7.1 `hydro_workspace`（环境 + 产物管理）

| 项 | 内容 |
|---|---|
| 参数 | `{ action: 'status' \| 'ensure' \| 'list' \| 'prune' \| 'datasets', dataset?, basin?, class?, kind?, limit? = 20, dryRun?, filter? }` |
| 输出 | 按 action 返回：环境状态 / 安装结果 / 产物清单 / 清理结果 |
| 边界 | 唯一会写环境与删产物的工具；不碰用户原始数据 |

- `status`：环境就绪、解释器来源与版本、可选能力、产物统计（按数据集与类计数、占用空间）、hints
- `ensure`：准备环境（带锁）
- `list`：按数据集/流域/类型筛选，返回 `artifactId`、绝对路径、创建时间、输入摘要
- `prune`：按类策略清理，支持 `dryRun`

典型 hints：`"环境未准备：调用 hydro_workspace({action:'ensure'})（约 3–8 分钟，需网络）"`

### 7.2 `hydro_inspect`

| 项 | 内容 |
|---|---|
| 参数 | `{ input, format?: 'auto'\|'csv'\|'json'\|'npz', timeColumn?, valueColumns?, delimiter? }` |
| 输出 | `{ rows, timeRange, interval, columns:[{name,type,unit,missingPct,min,max}], anomalies:[], warnings:[] }` |
| 边界 | **只读、不算、不画、不落产物** |

检出：时间步长、时间单调性、重复时间戳、缺测比例、全常量列、负值（径流不应为负）、极端值。

### 7.3 `hydro_diagnose`

| 项 | 内容 |
|---|---|
| 参数 | `{ observed: DataSpec, simulated: DataSpec, metrics? = ['NSE','KGE','RMSE'], timeRange?, missingPolicy? = 'error', dataset?, reuse? = true, force? = false }` |
| 输出 | `{ metrics:{NSE,KGE,RMSE,Bias,ubRMSE,Corr,R2,FHV,FLV}, nValid, nMissing, artifactId, warnings }` |
| 边界 | **只出数，绝不出图** |

产物槽位：`diagnose/metrics-<key8>/{metrics.json, meta.json}`。上游映射：`stat_error_i`。

### 7.4 `hydro_plot`

| 项 | 内容 |
|---|---|
| 参数 | `{ kind, series, layout? = 'auto', separate? = false, title?, xlabel?, ylabel?, legend?, dpi?, format? = 'png', timeRange?, dataset?, reuse? = true, force? = false }` |
| 输出 | `{ images:[{ path, artifactId, kind, basinIds, width, height, bytes, workspacePath? }] }`（**永远数组**） |
| 边界 | **只出图，绝不算指标** |

`kind` 映射：

| kind | 上游 | 备注 |
|---|---|---|
| `timeseries` | `plot_ts` | 多序列叠加 |
| `rainfall_runoff` | `plot_rainfall_runoff` | 双轴、降水倒挂 |
| `scatter` | `plot_scatter_with_11line` | 观测-模拟 1:1 |
| `box` | `plot_boxes_matplotlib` | 多组对比 |
| `ecdf` | `plot_ecdfs_matplot` | 经验累积分布 |
| `heatmap` | `plot_heat_map` | 矩阵 |
| `fdc` | `cal_fdc` + 自绘 | 上游只算不画 |
| `map` | `plot_map_carto` | **需 cartopy；可选能力** |

多流域布局：

| 条件 | 行为 |
|---|---|
| ≤4 条、同单位 | `overlay` |
| >4 条，或量级差 >10 倍 | `facet`（共享 x 轴） |
| `kind='rainfall_runoff'` | **强制 `facet`** |
| `separate: true` | 每流域独立文件 |
| 单位不一致 | **拒绝**，提示先 `hydro_convert` |

必须处理的三个上游陷阱：

1. **中文字体**：`setup_matplotlib_chinese()` 依赖 SimHei，macOS 默认缺失 → 探测字体，缺失回退英文标签并写 `warnings`
2. **`plot_ts` 的 `dash_lines` 长度 bug**：用 `len(t)` 建数组却按 `range(len(y))` 索引 → bridge 统一 `t` 形态，避免 `IndexError`
3. **NaN 行为**：`plot_ts` 遇 NaN 整条序列改画散点（`"*"`）→ 在描述中说明

### 7.5 `hydro_convert`

| 项 | 内容 |
|---|---|
| 参数 | `{ input: DataSpec \| DataSpec[], targetUnit, sourceUnit?, area?: number \| DataSpec, areaUnit? = 'km^2', dataset?, reuse? = true, force? = false }` |
| 输出 | `{ converted:[{ path, artifactId, unit, samples, min, max, mean }], sourceUnit, targetUnit, factor, warnings }` |
| 边界 | **只改量纲**，不算指标、不画图 |

产物槽位：`convert/series-<key8>/{series.csv, meta.json}`（小数据同时返回 `inline`）。单位不兼容 → `UNIT_MISMATCH`。

---

## 8. 配置面

```js
{
  dataRoot: string,             // !!js dshHomePath('data','hydrosystem')；缺省自动推导
  stateRoot: string,            // !!js dshHomePath('state','hydrosystem')；缺省自动推导
  cacheRoot: string,            // !!js dshHomePath('cache','hydrosystem')；缺省自动推导
  pythonPath: string,           // 空串 = 使用自管环境；非空 = 覆盖（高级用法）
  pipIndexUrl: string,          // 空串 = pip 默认源
  hydroutilsVersion: string,    // 默认 '0.2.0'
  installTimeoutMs: number,     // 默认 900000
  maxInlineSamples: number,     // 默认 4096
  hashStrategy: 'sha256' | 'mtime-size',   // 默认 'sha256'（内容哈希；mtime-size 为超大文件的显式选项）
  mirrorPlots: boolean,         // 默认 true
  mirrorDir: string,            // 空串 = <workspace>/.dsh-hydrosystem
  retentionPlotDays: number,    // 默认 30；0 表示永不删除
  retentionDiagnoseDays: number,// 默认 90；0 表示永不删除
  retentionConvertDays: number, // 默认 7；0 表示永不删除
  enabledPackages: string[],    // 默认 ['hydroutils']
  enabledTools: string[]        // 默认 [] = 全部启用
}
```

> 字段名以此为准，与 `src/config.js` 的 schema 一一对应（扁平命名，避免嵌套 schema 在多版本 DSH 上的解析差异）。

---

## 9. 分阶段计划

| 阶段 | 交付物 | 验收标准 | 明确不做 |
|---|---|---|---|
| **P1 骨架** | `package.json`、`cordis.patch.yml`、空 `apply`、`locale`、`icon.svg`、`docs/DETAIL*.md` | DSH 内可安装；插件行显示正确标题/描述/图标；禁用后无残留 | 任何水文逻辑 |
| **P2 环境 + 工作区工具** | `src/env/*`、`bridge/invoke.js`、`artifacts/*` 骨架、`workspace` 工具（status/ensure） | 全新 `dataRoot` 上 `ensure` 成功；`status` 显示 `ready:true` 且解释器自有；二次调用秒级 | 数据工具 |
| **P3 产物库 + 三工具** | `artifacts/key/layout/store/classes/mirror/prune`、`inspect`、`diagnose`、`plot`（timeseries/scatter/rainfall_runoff） | 同输入二次调用命中复用（返回同一 artifactId）；按数据集/流域可 `list`；工作区出现镜像图 | convert、其余 plot kind |
| **P4 补齐** | `convert` + 其余 plot kind + 字体回退 + 单位校验 + `prune` + 错误文案 | 5 工具全部真实调用；缺 cartopy 时 `map` 优雅剔除；清理按策略生效 | preset / UI |
| **P5 发布物料** | README、DETAIL、market 元数据、`release.yml`、`npm pack` 清单核对 | 新机器从零安装 → `ensure` → 调用，全流程走通 | — |
| **P6 专家 preset** | `src/presets/hydro-expert.js` + patch 行 | 新会话选该模式后工具面与 persona 生效 | — |
| **P7 专属 UI** | `src/client/`（环境状态、产物浏览） | 主题一致、可卸载、无 DOM 泄漏 | — |
| **P8 数据构建包**（后续） | 新增 `src/packages/<data-pkg>/`，调用 `registerDataset()` 产出 `managed` 数据集；`hydro_workspace({action:'datasets'})` 生效 | 构建出的数据集可直接被 diagnose/plot 以 `dataset` 引用 | — |

### 验证策略

- **禁止使用用户现有环境**（`hydrosystem/.venv` 等）做验证
- P2 验收必须在**全新 `dataRoot`** 上执行 `ensure`
- P3 验收必须覆盖：并发两次同参调用只产生一份产物、输入文件变更后 key 变化、`force:true` 重建

---

## 10. 已知风险

| 风险 | 影响 | 应对 |
|---|---|---|
| `cartopy` 安装失败 | `map` 不可用 | 可选能力隔离 |
| 首次 `ensure` 耗时（约 300–500 MB） | 用户等待 | 日志进度 + 15 分钟超时 + hints |
| 网络受限 / 镜像不可达 | 安装失败 | `pipIndexUrl` 可配；错误分类 |
| 产物库无限增长 | 占用磁盘 | 按类 TTL 自动清理；`null` 类除外 |
| `sha256` 哈希大文件慢 | 调用变慢 | 默认 `sha256`（正确性优先）；超大文件可显式改 `mtime-size` |
| 上游 API 与文档不一致 | 行为错误 | bridge 形状统一 + 脚本可独立调试 |
| DSH 升级导致路径助手或 patch 方言变化 | 环境定位失败 | `dataRoot/stateRoot/cacheRoot` 均可被 config 显式覆盖 |

---

## 11. 发布清单（P5 细化）

- `package.json`：`name`、`version`、`type: module`、`main`、`exports`、`files`、`dsh.bundle.patch`、`engines.dsh`、`engines.node`
- `peerDependencies` 指向 `@deepseek-ai/dsh-tools`、`@deepseek-ai/cordis`、`@deepseek-ai/schemastery`
- `files` 必须覆盖：`src/**`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`docs/`、`README.md`、`LICENSE`
- 详情页：`meta.title` / `meta.description` / `meta.detail`（英中双语）
- 发布渠道：npm publish + GitHub Release tgz + market 索引条目

### 11.1 开发期类型检查（P5 前补齐）

`tsc --noEmit` 目前**不可达**：仓库无 `node_modules`、无 devDependencies，且 `tsconfig.json` 的 `lib: ["ES2022"]` 不含 `AbortSignal` 等 DOM/Node 全局。

P5 前需要一次性补齐（不影响运行时，只为开发体验）：

```jsonc
// package.json
"devDependencies": {
  "typescript": "^5.6.0",
  "@types/node": "^22"
}
```

并给 `tsconfig.json` 的 `lib` 追加 `"DOM"`（或依赖 `@types/node` 提供的 `AbortSignal`）。在此之前，`@ts-check` 的收益仅限于编辑器内提示，CI 不跑类型检查。
---

## 12. 验收记录

### P1 骨架（2026-11-29 完成）

**交付**：45 个文件，JS 1749 行 / Python 378 行 / 文档 1080 行；`node --test test/` 38 项全绿。

**验收过程与结果**：

| 检查 | 结果 |
|---|---|
| 清单自检（exports / files / locale / icon / patch 要素 / BOM） | 38/38 通过 |
| 全部 JS `node --check` | 通过 |
| 全部 Python `ast.parse` | 通过 |
| `npm pack --dry-run` | 38 文件 / 44.8 kB，`files` 白名单覆盖完整 |
| `plugin_manager install_bundle` | 安装成功；首次激活 **失败**（见下） |
| 修复后重新激活 | `application: applied`，无警告 |
| `cordis_inspect_query` Config | `status: schema`，schema 完整投影，`packageDir` 指向 profile 链接目录 |

**过程中发现并修复的两个真实缺陷**（都是安装验收才暴露的，静态检查无法发现）：

1. **`dshPath` 在 patch 表达式上下文不可用**
   - 第一次激活报 `ReferenceError: dshPath is not defined`。
   - 源码里 `dshPath` 确实通过 `ctx.provide` 注入、测试也覆盖，但**已发布的 0.2.2 系列 Desktop 的 patch 表达式上下文没有它**。
   - 修复：patch 改用跨版本可用的 `dshHomePath(category, owner)`；同时 `src/config.js` 把三个根字段改为可选并自兜底推导，使插件不再依赖任何单一表达式符号。
   - 防回归：`test/manifest.test.mjs` 增加断言「不得出现 `!!js dshPath(`」。

2. **`Config` 未导出导致配置不校验**
   - 首次激活后 inspect 显示 `status: absent`——`index.js` 只写了自己的 `Config` 模块却没从入口导出，DSH 因此跳过 schema 校验，Plugin Manager 也拿不到设置表单。
   - 修复：`src/index.js` 增加 `export { Config } from './config.js'`；修复后 `status: schema`。

**当前状态**：插件已安装到 `desktop` profile 并激活，**刻意不注册任何工具**（P1 只验证装载链路）。P2 起注册 `hydro_workspace`。

**卸载方式**：`plugin_manager` 的 `set_bundle`（enabled: false）禁用，或 `remove_bundle` 移除。

---

## 13. 开发流程：SDD + TDD（强制门禁）

### 13.1 为什么改

P1 骨架是「先写代码、后补结构测试」。这类做法能验证"装得上"，但**不能证明模块行为正确**——两个真实缺陷（`dshPath` 不可用、`Config` 未导出）都是靠"装一次"才暴露的，而静态清单测试对它们完全无感。

从 P2 起切换为：**先规格、再测试、后实现**。

### 13.2 SDD：规格先行

- 每个模块在实现前必须有 `specs/NN-<module>.md`，状态至少 `approved`。
- 规格必须包含：接口签名、行为规则（编号）、错误码、配置项、**验收用例表（TC-ID）**、未决问题。
- 没有 `approved` 规格 → 不写实现；实现与规格冲突 → 以规格为准，或先改规格再改码。
- 规格索引与模板见 [specs/README.md](specs/README.md)。

### 13.3 TDD：测试先行

每个 TC 一条 `node:test` 用例，**先红后绿**：

```
取 TC → 写测试 → 运行必须失败（失败原因须是"未实现"）→ 最小实现 → 转绿 → 下一条
```

禁止：先写实现再补测试；一次写多条测试再一口气实现（失去红→绿的定位能力）。

### 13.4 零依赖测试的架构约束

仓库不装任何 npm 依赖，因此 `test/unit/` 必须能裸跑。这条约束反过来要求：

| 模块类型 | 设计要求 |
|---|---|
| 纯逻辑（keys / layout / 信封解析 / 配置归一 / 状态谓词） | 直接导出纯函数，零 import |
| 含 I/O（store / mirror / prune / provision） | **注入 `io`**（fs / run / now / logger），测试传假实现 |
| 需要外部二进制（python） | 注入 `runner`；真实调用只在阶段验收手工跑 |

**判据**：若某模块无法零依赖测试，说明策略与 I/O 耦合，先拆分再写测试。

已知需要按此拆分的历史包袱：`src/config.js` 顶层 import `@deepseek-ai/schemastery`，无法裸测 → P2 第一件事拆出 `src/config.normalize.js`（见 specs/02 §7-Q1）。

### 13.5 阶段门禁（Definition of Done）

一个阶段只有在以下全部满足时才算完成：

1. 该阶段涉及的 spec 状态 ≥ `implemented`
2. 全部 TC 有对应测试且为绿
3. `node --test test/` 全绿（含既有回归）
4. 全部 JS `node --check`、全部 Python `ast.parse` 通过
5. 无 BOM、无 CRLF
6. 真机验收：安装/激活/实际调用至少一次（P1 教训：静态检查无法替代）
7. 本阶段发现的缺陷必须固化为**回归用例**后再关闭
8. 回写 PLAN（决策变更、风险、验收记录）

### 13.6 P1 的豁免与补课

P1 不推倒重来，但需在 P2 开工时补齐：

| 补课项 | 方式 |
|---|---|
| 配置契约 | 写 `specs/02-config.md`（已完成）+ 拆纯逻辑 + 15 条 TC |
| 两个历史缺陷 | 固化为回归用例 TC-02-14 / TC-02-15 |
| 工具契约 | P3 为 inspect/diagnose/plot 各写 spec 后再实现 |

### 13.7 当前规格状态

| Spec | 状态 | 下一步 |
|---|---|---|
| `specs/01-envelope.md` | draft | 评审后置 approved → 写 TC-01-* 测试 |
| `specs/02-config.md` | draft | 同上；含纯逻辑拆分任务 |
| `specs/04-env-provision.md` | draft | 同上；16 条 TC |
| `specs/05-tool-workspace.md` | draft | 同上；15 条 TC |
| 03 / 06 / 07 / 08 / 09 / 10 | 待写 | 分别在 P3/P4/P8 前完成 |

### P2 环境自管 + hydro_workspace（2026-11-29 完成）

**交付**：`bridge/{errors,envelope,invoke,node-io}.js`、`env/{locate,provision,runtime-state}.js`、`config.normalize.js`、`packages/hydroutils/{index.js,tools/workspace*.js}`、`python/probe.py`。测试 214 → **235** 条全绿。

**真机验收结果**（工作区内全新目录，未触碰用户环境）：

```
ensure.ready      = true
ensure.base       = uv standalone python 3.12.12（source: standalone）
ensure.packages   = hydroutils 0.2.0 · matplotlib 3.11.2 · seaborn 0.13.2 · cartopy 0.26.0
                    scipy 1.18.1 · xarray 2026.9.0 · pint 0.26.2 · HydroErr 2.0.0 · tzfpy 2.1.2
ensure.caps       = missing: [] · plotKinds: 8 类全可用 · chineseFont: true
首次耗时 87.3s · 二次 ensure → reused:true、零安装、8.0s
```

**本轮挖出并修复的 5 个真实缺陷**（全部是"只有真跑才会暴露"的类型，静态检查与单测都拦不住）：

1. **`inspect.py` 劫持标准库（最隐蔽）**
   工具脚本与 Python 标准库 `inspect` 同名。脚本模式下 `sys.path[0]` = 脚本目录，
   于是 numpy/pandas 内部的 `import inspect` 拿到我们的文件 →
   `AttributeError: module 'inspect' has no attribute 'cleandoc'` →
   表现为"所有依赖 numpy 的模块都导入失败"，但 `python -c "import hydroutils"` 却成功。
   修复：改名 `inspect_data.py` + 子进程设 `PYTHONSAFEPATH=1` + 新增
   `test/stdlib-names.test.mjs`（禁止脚本与标准库同名，并断言子进程有防护）。

2. **macOS hardened runtime 导致 DSH 自带 Python 不可用（架构级）**
   DSH 自带 Python 签名 `flags=0x10000(runtime)`，macOS 强制 library validation，
   pip 的 wheel 签名不同 → `dlopen` 全部失败。修复：`locateBasePython` 平台感知
   （darwin 优先独立解释器，bundled 默认不入池，可由 `allowBundledPythonOnDarwin` 打开）。
   见 §2.1 事实 G 与 D3 修订。

3. **"安装成功但不可用"的假绿（最危险）**
   venv 建好、pip 报成功、`runtime.json` 记录版本，但 `import` 全失败，`ensure` 仍返回
   `ready:true`。修复：快速路径必须**实测** `import hydroutils`；探测结果中
   `hydroutils ∈ missing` 一律硬否决为 `ENV_NOT_READY`（unknown 不豁免）。

4. **`runtime.json` 的 `python` 字段是版本号不是路径**
   初版按路径理解导致本机 `locateBasePython` 直接失败。已修并加回归用例。

5. **首次加锁时 `stateRoot` 不存在 → ENOENT → 首次安装必失败**
   修复：加锁前 `mkdir(stateRoot)` 后重试一次。

**接线层**：`src/index.js` 按 `enabledPackages`/`enabledTools` 装配；`packages/hydroutils/index.js`
把 env/artifacts/datasets 收成工具层 deps。产物层与数据集层当前返回"空"（P3/P8 实现），
这是**事实正确**而非占位——尚无任何工具产出产物。

### P3-a 算指标工具 `hydro_diagnose`（2026-11-29 完成）

**交付**：`tools/diagnose.{logic,js}` + `python/diagnose.py` + 规格 `specs/07-tool-diagnose.md`（TC-07-01..30）。
测试：**324 条全绿**（P2 结束时 235）· Python 侧 52 条（50 绿 + 2 numpy-only skip）。

**真机验证（真实 hydroutils 0.2.0，venv 用后即删）**

```
命令：.verify-venv/bin/python src/packages/hydroutils/python/diagnose.py <request.json>

8 行样例：NSE 0.971817 · KGE 0.970550 · RMSE 0.639463 · Bias 0.213500
          ubRMSE 0.602769 · Corr 0.987410 · R2 0.974979 · FLV -1.163245 · FHV null
40 行对照：9 项全有限（NSE 0.973378 · KGE 0.974014 · FHV -0.382890 · FLV 4.490584 …）
nValid=8 · nMissing=0 · nDropped=0 · dataset 回显正常
```

`FHV=null` 是上游真实行为（`stat_error_i` 用 `round(0.98*n)` 切片，n=8 时为空 → NaN → 降级 null），
已写入 spec 并在验收说明中标注，避免误判为缺陷。

**独立审阅 + 边界破坏测试（两位子智能体并行，互不共享上下文）**

*代码审阅者*给出 3 条阻塞 + 7 条重要 + 11 条次要，并用**变异测试**证明原有测试有 8 处盲区
（改坏实现后测试仍全绿）。

*边界破坏者*新增 36 条真实场景测试（BOM/CRLF、GBK、千分位逗号、重复日期、路径穿越、
全零/常量序列、50 万行 CSV、并发、目录当文件…），其中 9 条直接写成失败用例以复现缺陷。

**两人合计挖出并修复的真实缺陷（每条都有测试守护）**

| 级别 | 缺陷 | 后果 |
|---|---|---|
| P0 | 传给上游的是 Python `list`，而 `stat_error_i` 要求 ndarray | **每次真实调用都 TypeError**，被包成"上游故障"，提示完全指错方向 |
| P0 | `createNodeIo()` 返回嵌套 `io.fs.*`，`invokePython` 按扁平调用 | **每次调用都 `io.writeFile is not a function`**；两侧单测各造假 io 互相掩盖 |
| P1 | 相对路径以插件进程 cwd 为基准 | 用户写 `data/obs.csv` 必然失败，且报错暴露宿主路径 |
| P1 | 路径可越界读任意文件（`../` 与符号链接） | 模型可控 path 成为宿主任意 CSV/JSON 读原语 |
| P1 | 重复时间戳静默错配 | 同一模拟值被复用多次、另一条静默丢弃，指标"看着合理但是错的" |
| P1 | 时间交集丢弃无披露、`samples` 虚报 | 少一个月的站点数据不会触发任何提示 |
| P1 | GBK 编码报错不可执行 | 中文 Excel 导出的 CSV 是高频场景，用户拿不到"另存为 UTF-8"的指引 |
| P1 | 未加引号的千分位 `1,234` 被静默截断成 1 | 指标整体失真且无信号 |
| P1 | 数据退化（常量/全零）被误报为上游故障 | 把用户推向"重装环境" |
| P2 | `inf` 不算缺测、无扩展名报成 `"s"`、null 指标补假 warning、`dataset` 死载荷、无输入体积上限 | 诊断信息错误或误导 |

**由此固化的规则**：新增 R13–R19（重复时间戳、丢弃必报、路径边界、编码、字段数完整性、
非有限值即缺测、合理性质检），以及 `test/integration/invoke-real-io.test.mjs`——
**不造假 io**、用真实文件系统与真实子进程守护桥接契约，正是 P0 两条的根因所在。

### P3-b 安装即自动准备 + 环境瘦身（2026-11-29 完成）

**用户诉求**：插件装完就该直接能用，不该还要在对话里让它"准备环境"；且 500 MB 环境太重。

**实现**

1. **激活即自动准备**（`autoProvision` 默认 true）
   - `apply()` 内同步只做"读 runtime.json + 检查解释器存在"（零子进程，启动不变慢）
   - 随后**后台**启动真实准备，绝不 await
   - 进度写 `<stateRoot>/provision-progress.json`：`locate(5) → venv(15) → install(60) → prune(80) → probe(90) → done(100)`
   - 准备期间调用工具 → 提示"环境正在准备（约剩 N 秒），无需操作"，**不再要求用户发起准备**
   - 幂等：按 stateRoot 去重，重复激活只装一次；`stop()` 可中止且无悬挂
   - **防假绿**：轻量就绪后异步跑一次 `import hydroutils`，失败则把 `runtime.json` 标记失效并自动重建

2. **环境瘦身**（`slimEnvironment` 默认 true）
   - 根因：上游把**文档工具声明成运行时依赖**（mkdocs 全家桶、mkdocstrings、gitpython、numba、rich、tqdm），实测多装约 190 MB
   - 做法：`pip install --no-deps hydroutils` + 显式最小依赖清单；随后**递归**清理 site-packages 内
     `tests/`（61 个、156 MB）、`__pycache__/`、顶层 `pip` 与 `bin/pip*`
   - 安全护栏：只在 site-packages 内、每路径 `realpath` 校验、不跟随逃逸符号链接、单条失败继续
   - 清理在探测之前；探测后再次清扫字节码

**真实用户流程验收**（关掉再打开插件，全程不说一句话）

| 时刻 | 事件 |
|---|---|
| 0:00 | 启用插件（`application: applied`） |
| 0:08 | 进度文件出现：`stage=install 60%`，`venv.tmp-763c926f` 已建 |
| 1:33 | `stage=done 100%`「环境已就绪」；`venv` 就位，无 tmp 残留 |
| — | 体积 **211 MB**（≈原方案 500 MB 的 42%） |
| — | 生产解释器 `sys.prefix = ~/.dsh/data/hydrosystem/venv`，10 个依赖版本齐全 |
| — | 真实诊断跑通：NSE 0.9978 · KGE 0.9835 · RMSE 0.1342 |

**已知边界（诚实记录）**：首次实际调用后 Python 会重新生成字节码，稳态约 **254 MB**（缓存机制，非包内容）。


---

## 14. 环境分层原则（开发 vs 运行）

> 这是用户明确提出的原则，后续所有水文包接入都必须遵守。

### 14.1 两种环境，两种标准

| | **开发期环境**（我在本仓库调试时） | **插件运行环境**（用户机器上的那个 venv） |
|---|---|---|
| 位置 | 仓库内临时目录（`.dev-venv/` 等），用完即删 | `$DSH_HOME/data/hydrosystem/venv` |
| 标准 | **可以复杂**：文档工具、测试框架、调试器、类型检查、profiling 都可以装 | **尽可能瘦**：只装运行必需的，一个都不要多 |
| 谁承担成本 | 我们自己 | 用户（磁盘、下载时间、攻击面、升级风险） |
| 是否随插件发布 | ❌ 不发布 | ✅ 由 `ensure` 生成 |

### 14.2 运行环境的三条硬规则

1. **只装运行必需的**：清单是显式白名单（`SLIM_DEPENDENCIES`），不是"上游说要什么就装什么"。
   上游把文档工具写进 `install_requires` 是上游的错，我们不能照搬。
2. **装完必须清理**：包内 `tests/`、`__pycache__/`、venv 自带 `pip` 一律清掉，且清理后要再探测一次，证明削掉的不是运行必需。
3. **不携带任何开发期配置**：测试配置、CI 配置、调试环境变量、开发依赖、样例数据，都不进插件目录与运行环境。

### 14.3 对应的工程约束

| 约束 | 落地 |
|---|---|
| 发布物只含运行需要的文件 | `package.json` 的 `files` 白名单：仅 `src`、`cordis.patch.yml`、`locale`、`icon.svg`、`docs`、`README.md`、`LICENSE`；`scripts/`、`test/`、`specs/`、`PLAN.md` 一律不发布 |
| 零 npm 依赖 | 无 `dependencies` / `devDependencies`；测试用 Node 内置模块 |
| 运行环境不含开发工具 | 安装走 `--no-deps` + 显式清单；文档工具、numba、rich、tqdm 明确排除 |
| 开发期需要更全的环境时 | 在仓库内建临时 venv（不写 `$DSH_HOME`），或把 `slimEnvironment` 临时设为 `false` 仅用于定位问题；**不允许**把这套依赖写进运行清单 |
| 新增水文包时 | 同样先问三个问题：这个包运行时要什么？哪些是文档/测试/开发才要的？装完能清掉什么？ |

### 14.4 当前实测基线（供后续对比）

| 项 | 数值 |
|---|---|
| 用户运行环境（安装完成） | **211 MB** |
| 首次使用后稳态 | ~254 MB（Python 字节码缓存，非包内容） |
| 若不瘦身（照搬上游依赖） | ~500 MB |
| 节省 | ≈58% |

新增水文包后，若运行环境从 211 MB 显著增长，应先回答"多出来的每个包是否真的是运行必需"，再决定是否接受。

### P3-c / P3-d / P4：产物库 + 画图 + 体检 + 换算（2026-11-29 完成）

**交付**：`artifacts/{keys,layout,store,mirror,prune}` 全部实现 · `hydro_plot`（8 种图）· `hydro_inspect` · `hydro_convert`。
规格 `specs/03|06|08|09` 全部 implemented。测试从 324 条 → **593 条全绿**（JS）+ Python 179 条。

**真机联调（`scripts/smoke-p4.mjs`，真实装配 + 真实 venv + 真实产物库）**

```
注册工具   hydro_workspace, hydro_diagnose, hydro_inspect, hydro_plot, hydro_convert
inspect    rows 365 / interval 1d / date:time flow:number
diagnose   NSE 0.9638 · KGE 0.9179 · RMSE 1.347
plot       1350x675 / 100109B → artifacts/smoke-p4/smoke-001/plot/timeseries-<key8>/
镜像       .dsh-hydrosystem/plot/smoke-p4/smoke-001/timeseries-<key8>.png
复用       同参数二次调用：artifactId 相同、reused=true、不起 Python
convert    mm/d → m^3/s，factor 11.574，365 样本，产物落库
workspace  list 返回 2 条真实产物
```

8 种图各自的真机尺寸/字节与镜像证据见交付报告；生产 venv（`~/.dsh`，211MB）复验 `mm↔in` 换算（25.4 / 0.03937）与绘图均通过。

**审阅与边界破坏（两位独立角色，互不共享上下文）**

- 审阅者：给出 3 阻塞 + 11 重要 + 15 次要，并用**变异测试**证明 6 处"改坏实现测试仍绿"（`dpi` 未进 key、facet 阈值边界、复用判定只比前缀、`unit` 未进指纹、`.gitignore` 覆盖守卫、列类型降级）。
- 边界破坏者：新增 49 条真实场景用例（并发同 key、载荷半删、meta 手改、EXDEV、只读目录、已删工作区、10 万列、`mm→mm`、宽表 stdout、两会话交替…），其中 **10 条直接写成失败用例**复现缺陷。

**合计修复 21 个缺陷，全部有测试守护**（摘要）

| 级别 | 缺陷 | 后果 |
|---|---|---|
| 阻塞 | 三个新工具在真实接线下一调用就 `INTERNAL`（解释器路径写在两份引用里） | 工具全废 |
| 阻塞 | convert 复用命中时返回**旧列**的数据（`inputs` 指纹缺 `column`） | 用旧数据冒充新结果 |
| 阻塞 | 绝对深度同族换算（`mm→mm`、`in→mm`）必然失败 | 文档说支持、实际必炸 |
| 阻塞 | **`ctx.logger` 方法被解构，`this` 丢失** → 激活时报 `this is not a function` | 插件无法激活 |
| 阻塞 | 参数 schema 在 `oneOf` 变体内写 `required` → DSH 拒收**整个包** | 5 个工具一起消失 |
| 重要 | key8 撞车时返回别人的产物；空载荷被当命中；EXDEV 回退必失败；半成品槽位永久卡死 | 产物错配/不可用 |
| 重要 | `legend`/`series.label`/`basinId` 未进 key；`dpi` 边界未测 | 改了图面却复用旧图 |
| 重要 | 复用命中不镜像；镜像可逃出工作区、可复活已删目录、跨流域段写成 `basins[0]` | 用户看不到图 / 污染文件系统 |
| 重要 | `keepPerKey` 跨数据集删产物；`separate` 把 dataset 拆散 | 删错数据 / 产物组织混乱 |
| 重要 | plot 静默丢数据（scatter 奇数条、heatmap 截断、rainfall 借用降水时间轴） | 图表错误且无信号 |
| 重要 | 体检脏 token 让整列失去数值语义；宽表 stdout 被截断成 INTERNAL | 坏数据隐身 |
| 次要 | 镜像/磁盘错误误判为上游故障、`retention` 负数退化为 30 天删除、重复列名静默取第一列、无扩展名报错文案等 | 误导排查 |

**由此新增的两条工程约束**

1. **DSH 参数 DSL 静态体检**（`test/tool-schema-dsl.test.mjs`）：禁止 `oneOf` 变体内出现 `required`、禁止 `required` 写成数组。这类错误会让 `defineTool` **整体拒收**，单测完全看不出来。
2. **依赖 `this` 的回调必须绑定**（`test/unit/node-io.test.mjs`）：`ctx.logger` 是 cordis 服务，解构方法会丢 `this`；且它发生在装配失败的 `catch` 里，会把真正的错误掩盖成 `this is not a function`。


---

## 15. 跨平台要求（Windows / Linux / macOS）

> 用户明确要求：不能只在 macOS 上成立，必须三平台可用；后续用 GitHub CI 矩阵验证。
> 开发机是 macOS，**所有"只在别的平台才暴露"的差异必须靠主动约束 + CI 兜住**。

### 15.1 已修复的三类真实差异

| 差异 | 错误做法 | 正确做法 |
|---|---|---|
| DSH 自带解释器路径 | 一律拼 `dependencies/python/bin/python3` | win32 是 `dependencies/python/python.exe`（**没有** `bin/` 层） |
| 终止子进程 | 只用 `child.kill('SIGKILL')` | win32 用 `taskkill /pid <pid> /T /F` 杀整棵树，再兜底 `kill()`；超时/取消必须整树退出 |
| 独立解释器扫描位 | 只扫 `~/.local/share/uv/...` 与 brew | win32 扫 `%APPDATA%\uv\python`、`%LOCALAPPDATA%\Programs\Python`、`~/.pyenv/pyenv-win/versions`、`<distro>/python.exe` |

### 15.2 编码时必须遵守的规则

1. **路径一律 `path.join` / `path.resolve`**，不拼 `'/'`；比较路径用 `realpath` 后再比（Windows 大小写不敏感，宁可保守拒绝）。
2. **平台判断只经注入的 `io.platform`**，不直接读 `process.platform`（否则无法在别的平台上测）。唯一例外是 IO 适配层 `bridge/node-io.js`。
3. **可执行文件名不得假设 POSIX**：`.exe`、`Scripts/` vs `bin/`、`python` vs `python3` 都要分支。
4. **进程终止走 `terminateChild`**，不要直接 `kill('SIGKILL')`。
5. **Python 脚本只用 `os.path` / `pathlib`**，不硬编码 `/tmp`；不 `shell=True`。
6. **文件名字面量**不得与目标平台的保留名冲突（`CON`、`PRN`、`AUX`、`NUL`、`COM1`、`LPT1`，以及结尾的 `.`、空格）。
7. **换行与编码**：仓库文件统一 LF + UTF-8 无 BOM；写文件时显式 `utf8`（Windows 默认编码不是 UTF-8）。
8. **路径长度**：Windows 默认 260 字符限制；产物目录名要短（我们已用 `<kind>-<key8>`）。
9. **大小写**：Windows/macOS 默认大小写不敏感。数据集/流域段一律小写化（已实现），避免"同一数据集被当成两个"。

### 15.3 三层验证

| 层 | 手段 | 覆盖什么 |
|---|---|---|
| 静态扫描 | `test/cross-platform.test.mjs` | 硬编码 POSIX 路径、`process.platform` 越界使用、`/tmp`、`shell=True` |
| 行为单测 | `test/unit/locate-win32.test.mjs`、`test/unit/terminate-child.test.mjs` | 用假 `io.platform='win32'` 在任意平台验证 Windows 分支 |
| CI 矩阵 | `.github/workflows/ci.yml` 三平台跑 `node --test` + Python 3.9 单测；`env-smoke.yml` 三平台真实建环境（手动/每周） | 真实平台差异 |

> 记一条教训：平台的锅不要靠"记得分支"来防——**要有一条在任意平台都能跑的假 io 测试**，
> 否则 macOS 上的绿灯毫无意义。

### 端到端实测（2026-11-29，用子智能体走真实工具链）

**做法**：开子智能体（与主会话共享同一 Host 工具注册表），让它**真的调用**五个工具，逐字回报返回内容。
这比单测更接近用户视角——它能发现"schema 与逻辑不一致""harness 渲染层拒绝输出"这类只在真实派发时暴露的问题。

**首轮结果**：4 个工具通过，`hydro_workspace` **部分不通过**。

| 工具 | 结果 |
|---|---|
| `hydro_inspect` / `hydro_diagnose` / `hydro_plot` / `hydro_convert` | ✅ 指标经独立复算一致、出图 1350×675/47KB、复用命中、换算 factor 11.574 |
| `hydro_workspace` | ❌ `status` 必崩；`list` / `datasets` / `prune` 正常 |

**P0 缺陷（单测全绿也发现不了）**

```
Error: tool "hydro_workspace" returned invalid output: "value" must match exactly one oneOf branch (matched 0)
```

根因：输出 schema 里 `env.base.source` 的枚举是**手写副本** `['config','bundled','system']`，
漏了 `'standalone'`；而逻辑层 `BASE_SOURCES` 允许它。我们的环境基底正是 uv 独立解释器
（`source: 'standalone'`），于是 `status` 100% 失败——**用户会彻底失去环境入口**。

修复与防护：
1. `workspace.logic` 导出 `BASE_SOURCES`，`workspace.js` 的 enum 改为 `[...BASE_SOURCES]`（单一事实来源，杜绝手写副本漂移）
2. 新增 `test/unit/workspace.schema.test.mjs`：把 logic 的**真实输出**喂给工具定义里**同一份** output.schema 校验，
   并遍历 `BASE_SOURCES` 全集（此前唯一样本是 `source:'system'`，恰好绕过了 bug）
3. 顺带修正 `datasets` 的失实提示（原写"运行 diagnose/plot 会自动登记"，实际注册表是 P8 才实现的空壳）

**复验结果**（同一方式，第二轮）：

```json
{ "ready": true,
  "env": { "base": { "source": "standalone" }, "own": true },
  "hydroutils": { "version": "0.2.0" },
  "capabilities": { "plotKinds": [8 项全可用], "chineseFont": true },
  "artifacts": { "total": 2, "byDataset": { "e2e": 2 } } }
```

**教训（新增第 16 条工程约束）**：**schema 与逻辑必须同源，且必须有"真实输出喂真 schema"的测试**。
只测逻辑（值对不对）或只测 DSL 合法性都不够——两者不一致时，工具在 harness 层被整体拒绝，
而所有单测仍然是绿的。

---

---

---

## 16. 数据包集成计划（第二轮调研后修订，待审阅）

### 16.1 版本取证（你问的"读的是哪个版本"）

| 包 | 我们读的 | PyPI 最新 | 是否最新 |
|---|---|---|---|
| hydroutils | **0.2.0** | 0.2.0 | ✅ 是 |
| hydrodataset | **0.3.0** | 0.3.0 | ✅ 是 |
| hydrodatasource | **0.3.0** | 0.3.0（另有 0.3.1.dev0） | ✅ 是 |
| aqua-fetch | 1.1.0（本项目锁定） | **1.2.1** | 差一个次版本 |
| 当前环境基线 | pandas 3.1.1 · numpy 2.5.5 · xarray 2026.9.0 · scipy 1.18.1 | — | — |

源码取自 uv 缓存（与 hydrosystem 项目锁一致），**三个包都是最新正式版**，不存在"读了旧版"的问题。

### 16.2 依赖冲突：可以解，不用二选一（你问的核心）

**事实链**：

| 事实 | 取证 |
|---|---|
| `aqua-fetch` 最新 1.2.1 **仍然**钉 `pandas<=2.3.3` | PyPI JSON `requires_dist` |
| `xarray` 只要求 `pandas>=2.2` | 已装 xarray 2026.9.0 的 METADATA |
| `hydroutils` 对 pandas **无版本约束** | 其 METADATA |
| `aqua_fetch` 自身只依赖 pandas + requests，体积 1.6 MB | METADATA + du |
| **pandas 2.3.3 与现有栈实测兼容** | 见下方实测 |

**实测（隔离目录，未动生产环境）**：

```
pandas 2.3.3 · numpy 2.5.5 · xarray 2026.9.0 · hydroutils 0.2.0
→ import 全通；NSE 计算正确；plot_ts 出图正常
→ 我们自己的 inspect_data.py / diagnose.py 在 pandas 2.3.3 下均 ok
```

**结论：不冲突，是"版本未对齐"。把 pandas 统一钉到 2.3.3 即可同时满足全部三个包。**
所以**不放弃 aqua_fetch**——它带来 15 个国别 CAMELS + `arcade`/`bull`/`hymod` 等，代价只有 1.6 MB 和一次 pandas 降级（3.1.1 → 2.3.3，同体积）。

**统一环境的正确做法（回答"一个环境怎么避免冲突"）**：不是逐个包按需装，而是——

1. **一份锁文件**：`packaging/requirements.lock.txt` 记录**全部**直接+传递依赖的精确版本（pandas==2.3.3、numpy==2.5.5…），由插件发布时生成、安装时原样执行；
2. **一次解析**：安装时 `pip install -r requirements.lock.txt`，让 pip 只做"照单安装"，不现场解算；
3. **安装后自检（doctor）**：逐个 `import` 校验 + 版本断言（pandas 必须 ≤2.3.3），任一不满足就报"环境被外部改动"，给出重建命令；
4. **插件不声明宽松版本区间**，避免与用户机器上已有包互相拉扯。

### 16.3 安装集合（一次装完，≈118 MB）

| 组 | 内容 | 实测体积 |
|---|---|---|
| 已有 | numpy pandas xarray scipy matplotlib pint tzfpy requests cartopy … | 0 |
| **调整** | pandas 3.1.1 → **2.3.3**（同体积，兼容 aqua_fetch） | 0 |
| A 读取基座 | `tqdm pyyaml h5py h5netcdf` | 11.8 MB |
| B 自建数据 | `geopandas pyogrio networkx polars s3fs fsspec intake ujson zarr kerchunk numcodecs` | 95.4 MB（pyogrio 独占 74.5） |
| C 国别数据集 | `aqua_fetch` | 1.6 MB |
| D 清洗/处理 | `pywavelets openpyxl` | 9.4 MB |
| **合计** | | **≈118 MB → 环境总量约 373 MB** |

**仍然不装（有 grep 证据的零引用死重）**：`bokeh`(27.7) `dask`+`distributed`(10.2) `py7zr` `codetiming` `typer` `eccodes`+`cfgrib`+`eccodeslib`(47) `psycopg2` `sqlalchemy` `pygeohydro` `dataretrieval` `wget` `hydrotopo` `pykalman` `chardet` `loguru` `pint-pandas`，合计约 **188 MB**。
其中 GRIB（eccodes）若将来要读 `.grb2` 再加，属独立能力。

### 16.4 工具划分：以上游已暴露的接口为准（你问的标准）

先列上游**现成的接口面**，再决定包成几个工具——而不是我凭空设计用户意图：

**hydrodataset 已暴露（且 CLI 已经按命令形式公开）**

| 上游接口 / 命令 | 干什么 | 可用性 |
|---|---|---|
| `open_dataset(id, *, source, ctx, **kwargs)` | 唯一读取入口，返回 reader | **直接可用**（工具内部调用） |
| `resolve_data_path(id, *, source, ctx)` | id → 本地/S3 路径 | 直接可用 |
| `get_local_root/get_cache_dir/get_storage_config` | 配置读取 | 直接可用 |
| CLI `list` / `info` / `resolve` / `config` | 数据集目录与配置展示 | **直接可用**（对应工具 action） |
| CLI `ids` | 流域 id 列表 | 直接可用（→ catalog） |
| CLI `read-ts` / `read-attr` | 读时序 / 读属性，支持 `-o` 落盘 | **直接可用**（→ series / catalog） |
| Reader 通用方法 `read_object_ids` / `read_attr_xrdataset` / `read_ts_xrdataset` / `read_area` / `read_mean_prcp` / `get_available_*_features` | 跨 27 个数据集**签名一致** | **直接可用**（这是"一个读工具吃所有数据集"的依据） |
| `MultiDatasetReader.read_data(...)` | 跨数据集按站点 id 批量取数、重复 id 去重 | 直接可用（→ series 的跨数据集模式） |
| `cache_*_xrdataset()` | 内部缓存机制 | **不暴露**（工具自己触发即可） |

**hydrodatasource 已暴露**

| 上游接口 | 干什么 | 可用性 |
|---|---|---|
| 11 个 reader 别名：`selfmade/longterm/forecast/station/tghydro/gages/grdc/rainfall/crd/rsvrinflow/floodevent` | 各自数据集类型 | 直接经 `open_dataset` 使用 |
| `SelfMadeHydroDataset`：`read_site_info`/`read_timeseries`/`read_attributes`/`read_ts_xrdataset`/`read_attr_xrdataset`/`get_*_cols` | 自建数据 | 直接可用 |
| `LongTermDataset.read_global_data` / `SelfMadeForecastDataset.read_forecast*` / `StationHydroDataset.read_station_*` / `TgHydroDatasource.read_graph_data` `/classify_nodes` | 长期/预报/站点/拓扑图 | 直接可用（各自是独立能力） |
| `Grdc.read_grdc_daily_data`/`read_streamflow_xrdataset`；`RsvrInflowReader.read_rsvr_inflow`；`RainfallReader.read_basin_rainfall`；`Crd.reservoir_info` | 特定数据源 | 直接可用 |
| `FloodEventDatasource.extract_flood_events`/`discover_augmented_files`/`load_1basin_flood_events` | 洪水场次 | 可用（需其特有 CSV 头格式） |
| **cleaner 层（5 个类）** | 流量 11 种平滑、水位补缺+梯度、降雨 4 类检查、水库入库反推 | **需适配**：它们是"给 CSV 目录、产出 CSV"的文件式接口，不接 xarray |
| **processor 层（2 个模块）** | DMCA-ESR 事件划分；泰森面雨量 | 函数式，**直接可用** |

**据此划分 5 个数据工具（总数 5 → 10）**：

| # | 工具 | 依据的上游接口面 | 为什么是独立工具 |
|---|---|---|---|
| 6 | `hydro_dataset` | CLI `list/info/resolve/config` + 我们的 `prepare/status/remove` | 管理面（注册、路径、就绪状态）与"读数据"是两件事 |
| 7 | `hydro_catalog` | `read_object_ids`、`read_attr_xrdataset`、`get_available_*_features`、`read_area`、`read_mean_prcp`、`Station.read_station_info/basin_stations/basin_adjacency`、`Tg.read_graph_data`、`Crd.reservoir_info` | 上游把这些都归"非时序静态信息"，且**跨 reader 签名一致** |
| 8 | `hydro_series` | `read_ts_xrdataset`、`Forecast.read_forecast*`、`Station.read_station_ts_xrdataset`、`Grdc.read_streamflow_xrdataset`、`RsvrInflow.read_rsvr_inflow`、跨数据集 `read_multi`（插件自实现） | 时序是另一类：有 `t_range`、有单位、要落产物。**不暴露** `read_timeseries`（隐式清洗、返回 numpy）与 `MultiDatasetReader.read_data`（0.3.0 实现损坏） |
| 9 | `hydro_qc` | cleaner 层 5 个类 | ⏸️ 延后（用户裁定） |
| 10 | `hydro_events` | `processor/dmca_esr.py`、`processor/basin_mean_rainfall.py` + `FloodEventDatasource` | ⏸️ 延后（用户裁定） |

**不单独成工具**（并说明理由）：`cache_*`（内部机制）、`prepare_usgs_data`（联网下载，本期不做）、`RainfallAnalyzer.plot_*`/`plot_rr_events`（出图归 `hydro_plot`）、`access_fs.spec_path`（内部读取原语）、`utils.calculate_basin_offsets`（内部工具）、`TgHydroDatasource` 的 torch 分支（用 `as_numpy=True` 绕过，不装 torch）。

### 16.5 数据组织（详见 `docs/DATA-MANAGEMENT.md`）

核心：**一个数据根 + 登记表 + 统一构造 reader**，公开与自制混放在同一根下、不复制、不按物理分区区分，靠 `kind` 字段区分语义。三个根三种性质：`datasetsDir=$DSH_HOME/hydrosystem/dataset`（用户数据，静态仓库，不随插件卸载消失）、`registryDir=$DSH_HOME/hydrosystem/registry`（登记表，同为静态仓库——用户意图无法从目录名重建）、`artifactsDir=$DSH_HOME/hydrosystem/artifacts`（产物，可 prune）。访问**不走 `open_dataset()`**：一律 `READER_ALIASES[reader]` → `class(uri=<绝对 path>, **kw)` 直接构造（`open_dataset` 内部逐字就是这个，而它会把 25/27 条 `path:"."` 解析成 datasetsDir 本身）。已有数据在机器别处登记时不复制（path 直接指向原路径）。

```
① 上游数据（不复制）：CAMELS_US/ · CARAVAN/Caravan/Caravan/ · 自建 <uri>/{attributes,timeseries/<unit>,shapes}
② 登记表：$DSH_HOME/hydrosystem/registry/datasets/<id>.json
   { schemaVersion, id, kind, reader, path, timeUnits, variables, basinCount, timeRange, license, preparedAt, createdAt, updatedAt }
③ 产物：artifacts/<dataset>/<basin>/{series|attrs|qc|events}/<key8>/…
```
**单位不静默换算**：CAMELS-US 是 `m^3/s`、Caravan 是 `mm/day`；读取时把原单位记进登记表与产物 meta，换算交给 `hydro_convert`。

### 16.6 接口契约

```python
reader = READER_ALIASES[reader]['class'](uri=record['path'], **reader_kwargs)   # 唯一入口
basins = reader.read_object_ids()
attrs  = reader.read_attr_xrdataset(basins, var_lst)                 # xr.Dataset(basin)
ts     = reader.read_ts_xrdataset(basins, t_range, var_lst)          # xr.Dataset(basin,time)
```
cleaner 层走**文件进出适配**：序列→临时 CSV→cleaner→读回→写 qc 产物。

### 16.7 分阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P8-1 环境与锁 ✅ 提交 `7ee6705` | `hydrosystemRoot` 配置（静态仓库 `$DSH_HOME/hydrosystem/`）+ locations.json（双空间路径）+ `~/hydro_setting.yml` 生态桥 + 锁文件整装（105 包 / venv 426 MB）+ doctor `dataLayer` | 全新安装后 `import hydrodataset` / `aqua_fetch` / `hydrodatasource.reader.data_source` 均成功；5 个 hydroutils 工具在 pandas 2.3.3 下回归通过 |
| P8-2 数据集管理 ✅ 提交 `4e8c4a4`/`f36c652`/`3dac760` | 登记表读写（`<hydrosystemRoot>/registry/datasets/<id>.json`）+ `hydro_dataset` 六动作（register_local/download/create_template/list/status/remove） | 自建布局登记→读取→断言流域数/变量/单位（`.live-check` 2 basin × 180 天真机通过） |
| P8-4 真实数据接入 ✅ 提交 `fd8411d`/`cf190a5`/`ecf8117`/`3ce3c1b` | 目录层级自适应（R21 阶段 A：锚点搜索 + 有界枚举流域数）+ 属性列发现第三档（`_load_attr_dataset`）+ `converted` 按家族归因 + 时序步长实测回填 + `read_multi` 真实统计 | 原始 CAMELS-US 包（`~/Projects/data`，72 GB）真机走通：登记自动纠正 `ascend-1` 并枚举 671 个流域 → `object_ids` 525 ms（盲测里同样调用曾 900 s 超时）→ 面积/年均降水 → 两年日流量 → 体检 → 自比诊断 → 绘图，全部通过；详见 `docs/ACCEPTANCE-P8.md` §8 |
| P8-3 读取 ✅ 提交 `f0083d8` + 收尾修复 | `hydro_catalog`（7 动作）+ `hydro_series`（6 动作）；`DataSpec.dataset` 第三形态（物化 CSV）+ `docs/SELF-MADE-DATASET.md` | series 产物可直喂 diagnose/plot；dataset 形态在 `hydro_inspect`/`hydro_diagnose`/`hydro_plot`/`hydro_convert` 真机通过 |

### 16.8 测试

- 单测：假 reader 注入；夹具用 3 流域 × 30 天 selfmade 布局（约 10 KB）
- **关键回归**：P8-1 必须重跑现有 642 条 JS 测试 + Python 187 条，确认 pandas 2.3.3 无回归
- 不联网、不做下载

### 16.9 已确认的裁决（2026-11-30）

1. **全量装**：✅ ≈118 MB，环境总量约 373 MB
2. **pandas 钉版**：✅ `pandas==2.3.3`（aqua_fetch 唯一交集）
3. **数据根**：✅ `$DSH_HOME/hydrosystem/dataset`（静态仓库，与 venv 分离，不随插件卸载消失）
4. **缓存**：✅ `$DSH_HOME/cache/hydrodataset`，经 `~/hydro_setting.yml` 的 `storage.cache` 指向（不写死、不 symlink）
5. **settings**：✅ 接管 `~/hydro_setting.yml`（不存在则生成、存在则尊重），插件侧另存 `stateRoot/locations.json` 视图
6. **工具数量**：✅ 数据侧 **3 个**（dataset / catalog / series），总数 8；qc 和 events 延后（用户裁定）；「工具=agent 可变操作面」与「规则=写死约束」见 §18.5


### 16.10 版本固定（已落地）

见 `packaging/requirements.lock.txt`（85 个包，含传递依赖）与 `packaging/README.md`。规则：

1. 插件**不声明**宽松版本区间；安装按锁文件 `--no-deps` 原样执行
2. 关键 pin：`pandas==2.3.3`、`numpy==2.5.5`、`hydroutils==0.2.0`、`hydrodataset==0.3.0`、`hydrodatasource==0.3.0`、`aqua-fetch==1.1.0`
3. 升级流程：改锁文件 → 全新安装 → 全量回归 → 提交
4. P8-1 实装后需重新 `uv pip freeze` 一次，把"解析值"换成"实装值"

### 16.11 "按需安装"到底可不可行（实证结论）

**可行，但分界线由"模块导入闭包"决定，不是由功能愿望决定。**

| 能力 | 需要 import 的模块 | 新增依赖 | 增量 |
|---|---|---|---|
| **只下载** Caravan | `hydrodataset.caravan` | `tqdm pyyaml` | **≈1.6 MB** |
| **只下载** CAMELS（aqua 系） | `aqua_fetch` | `aqua-fetch` + pandas 降级 | **≈3.2 MB** |
| 读 CAMELS / Caravan | `hydrodataset.hydro_dataset` / `.camels` / `.caravan` | + `h5netcdf h5py` | ≈12 MB |
| 自建/站点/预报/长期/GRDC/gages/洪水/降雨/水库 | **`hydrodatasource.reader.data_source`** | + `geopandas pyogrio polars networkx s3fs fsspec intake ujson zarr kerchunk numcodecs` | **+95 MB** |
| 清洗器 | `hydrodatasource.cleaner.*` | + `pywavelets openpyxl` | +9 MB |
| 处理器（DMCA-ESR / 泰森面雨量） | `hydrodatasource.processor.*` | 无（scipy/geopandas 已在） | 0 |

**关键结论**：
- **"下载工具"确实可以只装 2–3 MB**——`hydrodataset.caravan` 与 `aqua_fetch` 都不碰 `data_source.py`。
- **任何要用 `SelfMadeHydroDataset` 的能力，都必然付 95 MB**。原因是 `hydrodatasource/reader/data_source.py` 在**模块顶层**就 `import geopandas / polars / networkx / access_fs`（access_fs 再拉 intake/kerchunk/zarr/ujson/fsspec）。其中 `polars` 在该文件里**零使用**，是纯死导入——但要绕开它就得改上游源码。
- 因此建议：**默认全量安装（≈118 MB，按你的意见）**，同时保留 `datasetPacks: [download|read|selfmade|qc]` 配置，供受限环境裁剪。若将来想瘦 B 层，正确路径是**给上游提 PR**：把 `polars` 删除、把 `access_fs` 改成函数内延迟导入（可省 ≈10 MB 并把 pyogrio 变为可选）。

### 16.12 上游接口的"可包装性"分级（详见 `docs/UPSTREAM-API.md`）

**结论先说**：绝大部分能力**不用自己写**，直接调上游 Python API 即可；但有 4 类必须写胶水（数据集登记、单位归一、cleaner 文件适配、结果落产物）。**不要 shell 调 CLI**——CLI 是给人看的打印输出，不是结构化数据。

---

## 17. 上游接口清单（可直接调用的功能）

### 17.1 hydrodataset：CLI（7 个命令，Typer）

| 命令 | 签名 | 输出 | 我们是否用 |
|---|---|---|---|
| `list` | `hydrodataset list` | 表格：dataset_id / reader / module.class，末行 `27 datasets` | 不用（读 `READER_ALIASES` 更结构化） |
| `resolve` | `resolve <dataset> [--source/-s]` | 单行绝对路径或 `s3://` | 不用（调 `resolve_data_path()`） |
| `info` | `info <dataset> [-s]` | 6 行：dataset/source/uri/t_range/stations/static features/dynamic features | 不用（调 reader 方法） |
| `ids` | `ids <dataset> [-s] [-n/--limit]` | 每行一个 basin id | 不用（调 `read_object_ids()`） |
| `read-ts` | `read-ts <dataset> [-g 逗号] [-v 逗号] [-t START,END] [-o out.nc\|out.csv]` | 落盘或打印 `ds` | 不用（调 `read_ts_xrdataset()`） |
| `read-attr` | `read-attr <dataset> [--vars] [-o …]` | 同上 | 不用（调 `read_attr_xrdataset()`） |
| `config` | `config` | settings file / default_source / local.root / cache dir / s3（密钥打码） | 不用（调 settings getter） |

> CLI 的价值在于**它证明了上游认为"列数据集/查路径/看信息/列 id/读时序/读属性/看配置"是 7 个独立操作**——这正是我们划分工具 action 的依据。但实现上我们**直接调 Python API**，不 `subprocess` 调 CLI。

### 17.2 hydrodataset：Python API（可直接用）

| 接口 | 签名要点 | 返回 | 可用性 |
|---|---|---|---|
| `open_dataset(id, *, source, ctx, **reader_kwargs)` | 唯一读取入口 | reader 实例 | **直接可用** |
| `resolve_data_path(id, *, source, ctx)` | id → 路径 | `str` | 直接可用 |
| `get_local_root()` / `get_cache_dir()` / `get_storage_config()` / `get_default_source()` | 配置 | 路径/Dict | 直接可用 |
| `READER_ALIASES` | 27 条别名→module/class | dict | 直接可用（用于 `list`） |
| `MultiDatasetReader(cache_dir, datasets, source)` | `.collect_all_ids()` / `.get_global_unique_ids()` / `.read_data(gage_ids, t_range, variables)` | id 映射 / Dict[str, DataFrame] | **直接可用**（跨数据集批量取数） |
| Reader 通用方法 | `read_object_ids()`、`read_attr_xrdataset(gages, vars)`、`read_ts_xrdataset(gages, t_range, vars)`、`read_area(gages)`、`read_mean_prcp(gages, unit)`、`get_available_static_features()`、`get_available_dynamic_features()` | `np.ndarray` / `xr.Dataset` | **直接可用（27 个数据集签名一致）** |
| `cache_attributes_xrdataset()` / `cache_timeseries_xrdataset()` | 建 nc 缓存 | None | 不直接暴露（工具内部按需触发） |

### 17.3 hydrodatasource：reader 层（11 个别名 + 类专属方法）

| 别名 | 类 | 专属方法（可直接用） |
|---|---|---|
| `selfmade` | `SelfMadeHydroDataset` | `read_site_info()`、`read_object_ids()`、`read_timeseries()`、`read_attributes()`、`read_ts_xrdataset()`、`read_attr_xrdataset()`、`read_area()`、`read_mean_prcp()`、`get_attributes_cols()`、`get_timeseries_cols()` |
| `longterm` | `LongTermDataset` | `read_global_data()`、`cache_global_dataset()` |
| `forecast` | `SelfMadeForecastDataset` | `read_forecast_xrdataset()`、`read_forecast()` |
| `station` | `StationHydroDataset` | `read_station_info()`、`read_station_object_ids()`、`read_basin_stations()`、`read_basin_adjacency()`、`read_station_timeseries()`、`read_station_ts_xrdataset()`、`get_stations_by_basin()` |
| `tghydro` | `TgHydroDatasource` | `read_graph_data(as_numpy=True)`、`classify_nodes()`、`read_intermediate_timeseries()` |
| `grdc` | `Grdc` | `read_site_info()`、`read_grdc_daily_data()`、`read_streamflow_xrdataset()` |
| `gages` | `Gages` | `read_site_info()`、`get_constant_cols()`、`read_attr_all()`、`read_relevant_cols()`、`read_target_cols()`（`prepare_usgs_data()` 需联网，本期不用） |
| `floodevent` | `FloodEventDatasource` | `extract_flood_events()`、`load_1basin_flood_events()`、`discover_augmented_files()`、`read_ts_xrdataset_augmented()`、`get_user_contributions_summary()` |
| `rainfall` | `RainfallReader` | `read_station_info()`、`read_basin_station_info()`、`read_basin_stations_rainfall()`、`read_basin_rainfall()` |
| `rsvrinflow` | `RsvrInflowReader` | `read_rsvr_info()`、`read_1rsvr_inflow()`、`read_rsvr_inflow()` |
| `crd` | `Crd` | `.reservoir_info`（GeoDataFrame，无时序） |

### 17.4 hydrodatasource：cleaner / processor 层

| 类/函数 | 接口 | 可用性 |
|---|---|---|
| `StreamflowCleaner(csv, window_size=…)` | `.anomaly_process(methods=[…], output_file=…)` — 11 种：moving_average / kalman / moving_average_diff / robfit / lowpass / FFT / wavelet / rolling_mean / EMA / ewma | **需适配**（文件式：输入单个 CSV，输出列） |
| `WaterlevelCleaner(csv, grad_max, window_size)` | `.anomaly_process(methods=["moving_grad","roll"])` | 需适配 |
| `RainfallCleaner(folder, out)` | `.data_check_yearly()` / `.data_check_hourly_extreme()` / `._consistency_check()` / `._gradient_limit_check()` | 需适配（目录式，产出 4 个 CSV） |
| `RainfallAnalyzer(folder, out)` | 面雨量出图 + 日志 | 不暴露（出图归 `hydro_plot`） |
| `ReservoirInflowBacktrack(folder, out)` | `.rsvr_inflow_clean()` → 库容异常剔除 → Z–W 拟合 → 水量平衡反推 → 负值平抑 → 插值 | 需适配（目录式） |
| `rainfall_runoff_event_identify(rain, flow, rain_min, max_window, multiple, flow_threshold)` | 返回 `DataFrame`（8 列事件表） | **直接可用**（纯函数，Series 进出） |
| `get_rr_events(rain_df, flow_df, basin_area, …)` | 批量版，返回 `dict[basin, DataFrame]` | **直接可用** |
| `plot_rr_events(...)` | 出图 | 不暴露（或用 `hydro_plot` 自己画） |
| `calculate_thiesen_polygons(stations, basin)` / `basin_mean_func(df, weights)` / `stations_within_basin(...)` | 泰森多边形与面雨量 | **直接可用** |
| `calculate_basin_offsets(shp, …)` / `cal_area_from_shp(...)` | 内部工具 | 不暴露 |

### 17.5 必须自己写胶水的 4 件事

| 胶水 | 为什么上游不给 |
|---|---|
| **数据集登记表** | 上游只有"datasets.yml + resolver"，没有"插件自己的数据集实例与状态"概念 |
| **单位归一与记录** | 上游各 reader 单位命名不统一（CAMELS-US `m^3/s`、Caravan `mm/day`、`cms`/`mm` 混用），只写在 xarray attrs 里，不落表 |
| **cleaner 的文件适配** | cleaner 是"给 CSV 目录、产出 CSV"，与我们的 xarray 管道不通 |
| **产物落盘与复用** | 上游无产物概念；这是我们插件自己的产物库职责 |


### 16.13 接口可包装性结论（三分钟版）

上游 78 个源文件里的公开接口，按"能否直接交给 agent 调用"分三级：

| 级别 | 数量 | 典型接口 | 处理方式 |
|---|---|---|---|
| **A 直接包装** | 40+ | `open_dataset` / `resolve_data_path` / `read_object_ids` / `read_attr_xrdataset` / `read_ts_xrdataset` / `read_area` / `read_mean_prcp` / `MultiDatasetReader.read_data` / `rainfall_runoff_event_identify` / `basin_mean_func` / 各 reader 的专有 `read_*` | 直接调 API，套一层"xarray→产物+摘要" |
| **B 需适配** | 12 | 5 个 cleaner（文件式）、`read_graph_data`（torch）、`Crd.reservoir_info`（GeoDataFrame）、`plot_rr_events`（出图）、`prepare_usgs_data`（联网）、`read_grdc_daily_data`（格式苛刻） | 写胶水：临时 CSV 往返 / `as_numpy=True` / 转表 / 出图交给 hydro_plot |
| **C 不暴露** | 20+ | 所有 `cache_*`、`set_data_source_describe`、13 个遗留抽象读方法、`access_fs.spec_path`、内部工具函数、上游空实现 | 不放进工具 schema |

**一句话**：读取与运算几乎全是现成的（A 级 40+），真正要自己写的只有四类"插件职责"——产物落盘、数据集登记、单位归一、cleaner 适配。


---

## 18. 系统架构 V2（多能力域）—— 2026-11-30 定稿

> 完整地图见 `docs/ARCHITECTURE.md`。AI 摘要：**一个 npm 包，一个 venv，一条数据总线，N 个能力域。**

### 18.1 四个能力域

| 域 | 上游包 | 依赖增量 | 工具 | 状态 |
|---|---|---|---|---|
| A 核验与可视化 | hydroutils 0.2.0 | 已装 | inspect/diagnose/plot/convert/workspace（5） | ✅ |
| B 数据管理 | hydrodataset+hydrodatasource 0.3.0 | +118 MB | dataset/catalog/series/qc/events（5） | 🔶 P8 |
| C 模型率定 | hydromodel（版本待调研） | 待调研 | 率定工具 | ⬜ P11 |
| D 深度学习 | torchhydro（版本待调研） | torch（可能 1–2 GB） | LSTM 训练/推理 | ⬜ P12（前置决策：二级 venv） |

域独立：加域 = `src/packages/<name>/` + `PACKAGE_REGISTRARS` 加一行注册，不动 bridge/artifacts/env。

### 18.2 路径四级体系（核心修订）

数据与模型**独立**于插件软件，带 hydro 标记；配置表在用户 home，天然不随 DSH 卸载消失。

```
$DSH_HOME/hydrosystem/{dataset,artifacts,calibrate}（静态仓库，持久资产） + $DSH_HOME/{data,state,cache}/hydrosystem/（插件空间，动态）
$DSH_HOME/state/hydrosystem/（runtime.json · locations.json · 日志 · 锁）
$DSH_HOME/hydrosystem/registry/datasets/（登记表，与数据集同属静态仓库）
$DSH_HOME/cache/hydrodataset/（上游 nc 缓存，可重建）
~/hydro_setting.yml（生态统一配置表：local.root/cache/s3）
```

### 18.3 目录接管（不用 symlink）

上游目录**不是硬编码死目录**，是"默认值写死 + 可经 `~/hydro_setting.yml` 覆盖"（`DEFAULT_SETTING_PATH` / `get_cache_dir()` 兜底 / `LOCAL_ROOT` 兜底都能覆盖）。插件：不存在则生成 `~/hydro_setting.yml` 指向我们的目录；存在则尊重。symlink 跨平台不可靠、多机同步会断，不用作主机制；"数据在别处"用登记路径解决（`local.root` / `SelfMadeHydroDataset(uri=…)` 都指向任意目录）。

### 18.4 工具 vs 规则

- **工具**：agent 的可变操作面（现有 5 + 数据 5 + 未来率定/训练）。
- **规则**：写死约束，不单独给工具 —— 单位不静默换算、数据不复制、访问统一 `open_dataset`、缓存内部触发、就绪校验、并发锁、错误分类。

### 18.5 分阶段 P8–P12（SDD/TDD 门禁贯穿）

P8-1 环境与锁（hydrosystemRoot + locations 双空间 + 接管 hydro_setting.yml + doctor + 全量装 + pandas 2.3.3 回归）
→ P8-2 数据集管理（register/list/status/remove + download(需用户确认) + create-template）
→ P8-3 读取（catalog + series + SELF-MADE-DATASET 模板文档）
→ P9 下载验证（公开数据集端到端，需用户确认）→ P10 发布打磨 → P11 hydromodel → P12 torchhydro。

> 清洗 (hydro_qc) 和事件切分 (hydro_events) 延后，用户裁定。

每阶段流程（已验有效）：SDD 规格→审阅→TDD 红→实现绿→模块验收→独立审阅+边界破坏→真机→提交（附缺陷→测试→规格记录）。
