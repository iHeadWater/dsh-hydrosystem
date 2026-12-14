# 11 — 工具 `hydro_dataset`：数据集登记管理

> 状态：implemented（rev3，已按两路 SDD 审阅的 P0/P1 修订）
> 阶段：P8-2
> 依赖：10-env-data
> 对应实现：`src/packages/hydrodataset/tools/dataset.{js,logic.js}` · `src/data/registry.js`

## 1. 背景与范围

`hydro_dataset` 是数据层的入口：agent 用它登记数据集，之后 `hydro_catalog` / `hydro_series` 才能读取。**它只管理登记表，不动数据文件。**

### 1.1 登记表放哪儿（rev2 关键裁决）

登记表放**静态仓库**：`<hydrosystemRoot>/registry/datasets/<id>.json`。

rev1 把它放在 `stateRoot/datasets/`（插件空间，卸载即消失）是设计漏洞：数据本身在静态仓库会保留，但「这个目录是我的数据集、用哪个 reader、时间步长是什么」这个**用户意图**会随卸载一起消失，且无法从任何地方推回来（自制数据的 reader/timeUnit 无法只从目录名推断）。按 §10-1.1 的判断标准（丢了能否自动重建），它属于静态仓库。

配套兜底：`hydro_workspace status` 的 `dataLayer.orphanDirs` 会列出「`datasetsDir` 下存在但未登记」的目录（specs/10 R12），给用户重新登记的线索。

## 2. 接口契约

### 2.1 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `'register_local' \| 'download' \| 'create_template' \| 'list' \| 'status' \| 'remove'` | ✅ | — | 操作（6 个） |
| `id` | string | register_local / status / remove 必填；download 用作目标数据集 id | — | 数据集唯一标识，须匹配 `^[a-z0-9][a-z0-9._-]{0,63}$` |
| `path` | string | register_local（自制/外部）/ create_template 必填；**公开别名可省** | 公开别名 → `<datasetsDir>/<id>` | 数据目录绝对路径（**不复制**，只记录） |
| `reader` | string | 自制数据集 register_local 必填 | — | reader 别名，如 `selfmade` / `longterm` / `station` / `floodevent` |
| `timeUnit` | string | 自制数据集 register_local / create_template 必填 | — | `1h` / `3h` / `1D` / `8D` / `1M`（**单值**，内部转成 `[unit]` 数组） |
| `dataset` | string | action=download 必填 | — | 要下载的公开数据集 id |
| `kind` | string | list 可选 | — | 过滤：`public` / `selfmade` / `station` / `event` / `forecast` / `other`。**`kind` 不是用户输入而是由 `reader` 派生**（映射见 §2.4a），list 只是按派生值过滤 |
| `basins` | string[] | create_template 可选 | — | 预写入 `attributes.csv` 的 basin_id 行 |
| `variables` | string[] | create_template 可选 | — | 预建的上游变量文件名（如 `streamflow.csv`，可省） |

> **为什么 `timeUnit` 是单值而不是数组**：上游 `SelfMadeHydroDataset(uri, time_unit)` 要求 **list**（传 str 会逐字符迭代 → `ValueError`）。但让 agent 填 `["1D"]` 是没必要的噪声——输入收单值，落盘与调用时转 `["1D"]`。登记表里字段名是 `timeUnits: string[]`，与上游一致。

### 2.2 action 语义

#### register_local（登记已有本地目录）

- `path` 必须存在且是目录（R1）。**唯一例外**：`id` 命中公开别名时 `path` 可省，默认取 `<datasetsDir>/<id>`（该目录仍需存在，否则 `INVALID_INPUT`——不静默造目录，见 R1b）。
- 若 `id` 命中公开数据集别名（`hydrodataset.configs.data_resolver.READER_ALIASES` 的 27 条之一）→ `kind:"public"`，`reader` 自动取该 id，`timeUnit` 不需要。**注意必须 import `hydrodataset` 的那份表**：`hydrodatasource.configs.data_resolver` 里合并后是 38 条，用它判断会把 `grdc/selfmade/station` 误判成公开数据集。
- 否则视为自制/外部数据集：
  - `id` 未命中公开别名 且 未给 `reader` → `INVALID_INPUT`（R2）。
  - `reader` ∈ `selfmade|longterm|station|tghydro|grdc|gages|forecast|rainfall|crd|rsvrinflow|floodevent` 之一；自制目录结构的数据集用 `selfmade`，此时 `timeUnit` 必填。
- **只验证轻量就绪**（`ready` 的语义见 §2.3），不扫描 basin 数量、不读时间范围（那是 `status` 的职责，对 CAMELS 671 个流域逐文件扫描太慢）。
- 同 `id` 已登记 → 覆盖 + warning「已更新已有登记」（R3）。

#### download（下载公开数据集）

- 首版只支持 `caravan`（上游 `Caravan.__init__` 会自动下载）。
- **必须先经用户确认**：工具本身不弹确认，规则是 agent 调用前必须向用户说明体积与许可；工具在返回里显式给出 `estimatedBytes` 与 `requiresUserConsent:true`，并拒绝在 `confirm:true` 未给出时执行（R6）。
- 下载目标：`<datasetsDir>/<id>/`，完成后自动写登记表。
- **CAMELS 系列不在本工具范围**：camels_us 等需要 aqua-fetch 单独下载，本工具只负责 `register_local` 指向已下载目录（R7）。

#### create_template（生成自制数据骨架）

在 `path` 下生成 SelfMadeHydroDataset 标准结构：

```
<path>/
├── attributes/attributes.csv          # 表头 basin_id,area（basins 给定时预填行）
└── timeseries/<timeUnit>/             # 空目录
```

`<path>` 必须**不存在**（R8，避免覆盖用户数据）。

#### list（列出已登记数据集）

扫 `registryDir/datasets/*.json`。`kind` 过滤是 AND 语义。登记表目录不存在 → 空列表（R9）。某份 JSON 损坏 → 跳过 + `skippedCorrupt++`（R10）。

#### status（查看就绪状态）

读登记表 + 做一次完整就绪检查（目录存在、`attributes/attributes.csv` 可读且有 `basin_id`/`area` 列、`timeseries` 存在），并**填充** `basinCount` 与 `timeRange`（从 attributes 行数与 timeseries 首末时间）。

#### remove（移除登记）

只删登记表，**不动数据文件**（R5）。

### 2.3 返回

```js
// register_local
{
  action: 'register_local',
  registered: {
    id, kind,            // 'public' | 'selfmade' | 'station' | ...
    reader,              // 实际使用的 reader 别名
    path,                // 绝对路径（原样记录）
    timeUnits,           // string[]，公开数据集为 null
    ready,               // 轻量就绪：path 是目录 && （自制时 attributes.csv 可读）
    basinCount: null,    // 拿不到时为 null；就绪时 register_local 会就地扫（R18）
    timeRange: null,     // 同上
  },
  warnings: string[],
  hints: string[],
}

// download
{
  action: 'download',
  dataset: string,
  downloaded: {
    path, bytes, files, durationMs,
    zipPath,        // 下载目录（_download）或 null；压缩包通常已解压并删除
    resumedFrom, skipped,
    archives,       // 本次下载的压缩包个数
    extractedFiles, // 解压出的文件数
  },
  registered: { /* 同 register_local；下载成功后自动登记，未确认时 null */ },
  requiresUserConsent: boolean,
  estimatedBytes: number | null,
  largeDownload: boolean,
  resumeSupported: boolean,
  hints: string[],
}

// create_template
{
  action: 'create_template',
  path, timeUnit,
  structure: string[],        // 创建的相对路径列表
  rows: number,               // attributes.csv 里预填的 basin 行数
  hints: string[],
}

// list
{
  action: 'list',
  items: Array<{ id, kind, reader, timeUnits, ready, path, hints }>,
  total: number,
  skippedCorrupt: number,
  hints: string[],
}

// status
{
  action: 'status',
  dataset: {
    id, kind, reader, path, timeUnits,
    variables: Record<string, string>,   // 变量名 → 单位（从 timeseries/<unit>_units_info.json 读）
    basinCount: number | null,
    timeRange: [string, string] | null,
    ready: boolean,
    missing: string[],                   // 缺失项，如 ['attributes/attributes.csv']
    license: string | null,
    preparedAt: string | null,
    resolvedFrom: string | null,         // 原始给的路径与最终 uri 不同时有值（R21）
    resolvedHow: 'as-given' | 'ascend-N' | 'descend-N',
    layoutVerified: boolean,             // 目录骨架是否核对过（未核对 ≠ 不能读）
    // 这个数据集能调哪些动作（选择题的选项来源，见 R15b）。与 readers.js 的
    // actionsForReader() 同源，不许两处各写一份。
    supportedActions: { catalog: string[], series: string[] },
  },
  hints: string[],
}

// remove
{ action: 'remove', removed: string, dataUntouched: true, hints: string[] }
```

### 2.4 登记表格式（`<registryDir>/datasets/<id>.json`）

```jsonc
{
  "schemaVersion": 1,
  "id": "my-basin-set",
  "kind": "selfmade",              // public | selfmade | station | event | forecast | ...
  "reader": "selfmade",
  "path": "/Users/me/data/my-basin-set",   // 绝对路径，原样记录
  "timeUnits": ["1D"],             // 与上游 time_unit 同名同型（list）
  "variables": { "streamflow": "mm/d" },
  "basinCount": null,
  "timeRange": null,
  "license": null,
  "preparedAt": "2026-11-30T12:00:00Z",
  "createdAt": "...",
  "updatedAt": "..."
}
```

`basinCount` / `timeRange` / `variables` 由 `status` 填充；`register_local` 在**就绪时**也会就地扫一次并写入（R18：否则 DataSpec 第三形态省略 `timeRange` 无处可依）。扫不到就是 `null`，不是 0。

### 2.4a `reader` → `kind` 映射（唯一来源，实现与文档都从这里取）

| `kind` | `reader` 别名 | 所属包 |
|---|---|---|
| `public` | 27 个公开别名（`camels_us`…`hysets`） | `hydrodataset` |
| `selfmade` | `selfmade` / `longterm` | `hydrodatasource` |
| `station` | `station` / `grdc` / `gages` / `tghydro` / `crd` | `hydrodatasource` |
| `event` | `floodevent` | `hydrodatasource` |
| `forecast` | `forecast` | `hydrodatasource` |
| `other` | `rainfall` / `rsvrinflow`（读法与上面都不同，先登记不保证 catalog/series 全支持） | `hydrodatasource` |

**为什么不把 `kind` 当用户输入**：用户填 `kind:"selfmade"` 但 `reader:"grdc"` 就会自相矛盾，而 `reader` 已经决定了全部行为（模块、类、dim 名、返回形态）。所以 `kind` 是派生字段，`list` 的过滤参数只用于筛这个派生值。

**`variables` 的两处形态不同**（rev3 明确）：工具参数 `variables` 是 `string[]`（"我要读这几个变量"）；登记表里的 `variables` 是 `Record<string,string>`（"这个数据集有哪些变量、各自单位"，由 `status` 从 `timeseries/<unit>_units_info.json` 读出）。转换规则：登记表 → 工具参数 = `Object.keys(variables)`。

### 2.5 读取入口：一律直接构造 reader（rev3 关键裁决，取代 rev2 的双入口）

rev2 曾按「公开数据集走 `open_dataset`、自制/外部走直接构造」分两条路。rev3 取消这个二分——**全部直接构造**，理由来自上游源码事实（0.3.0 wheel，两路审阅共同核实）：

1. `open_dataset()` 的全部作用就是：查注册表拿 reader 别名 → `importlib.import_module(spec["module"])` + `getattr(module, spec["class"])` → `cls(uri=resolve_data_path(...), **reader_kwargs)`（`hydrodataset/configs/data_resolver.py:641-723`）。**直接构造与它逐字等价**，没有任何额外能力。
2. `resolve_data_path` 的 `path` 字段对 27 条别名里 **25 条是 `"."`**（只有 `caravan` 是 `"CARAVAN/Caravan/Caravan"`，`hydrodataset/configs/data_resolver.py:242-276`），而 `_resolve_local()` 恒为 `storage.local.root / relative_path`（`:505-548`，且要求结果 `exists()`）。也就是说 `open_dataset("camels_us", storage.root=<datasetsDir>)` 解析出的是 **`<datasetsDir>` 本身**，不是 `<datasetsDir>/camels_us`——与插件「一个数据集一个子目录」的布局**根本冲突**。rev2 让公开数据集走这条路的写法会在真机上读到错目录或抛 `DatasetResolutionError: Resolved dataset path does not exist`。
3. `_validate_relative_path`（`:376-391`）只作用于**注册表里的 `path` 字符串**，不影响 reader 构造器的 `uri`：`HydroDataset.__init__` 对 `uri` 只要求绝对路径（`hydro_dataset.py:147-159`，相对才 ValueError；不存在会自动 `mkdir(parents=True)`），`hydrodatasource` 的 `HydroData.__init__` 连校验都没有（`reader/data_source.py:46-53`）。

**统一规则**：

| 步骤 | 做法 |
|---|---|
| 1. 找 reader 类 | 公开：`hydrodataset.configs.data_resolver.READER_ALIASES[reader]` 取 `{module, class}`；自制/外部：`hydrodatasource.configs.data_resolver._HDS_READER_ALIASES[reader]` 同形。**必须分别从两个包 import**：`hydrodatasource` 的同名对象是合并后的 38 条，用它判断"是否公开数据集"会把 `grdc/selfmade/station` 误判成公开 |
| 2. 构造 | `cls(uri=<登记表 path 的绝对路径>, **reader_kwargs)`；`SelfMadeHydroDataset` 等还要 `time_unit=[unit]`（**必须 list**，传 str 会逐字符迭代 → `ValueError`） |
| 3. 目录布局 | 一律 `<datasetsDir>/<id>/`（自制数据按 `docs/SELF-MADE-DATASET.md` 的模板）；`path` 字段存的就是这个绝对路径 |
| 4. 生态桥 | 与读取**无关**。`~/hydro_setting.yml` 只服务于「用户在上游 CLI / 自己的脚本里按 dataset id 读数据」这个生态场景。因此 `dataLayer.ready` **不再要求 `settings.synced`**（specs/10 同步修订） |

**`SelfMadeHydroDataset` 的模块出处**（rev3 修正，rev2 未写导致 `ImportError`）：它在 **`hydrodatasource`**，不在 `hydrodataset`——
`from hydrodatasource.reader.data_source import SelfMadeHydroDataset`（`hydrodatasource/reader/data_source.py:65`）。
11 个 hds reader 全部在 `hydrodatasource.reader.*`；27 个公开 reader 全部在 `hydrodataset.*`。登记表里的 `reader` 别名决定去哪个包找。

## 2.6 装配：新包必须接线，否则工具根本不会出现（rev3 新增）

`src/index.js` 的 `PACKAGE_REGISTRARS` 目前只有 `{hydroutils: registerHydroutils}`，`DEFAULT_ENABLED_PACKAGES` 只有 `['hydroutils']`，未知包只 `warn` 后跳过。**不新增接线，`hydro_dataset`/`hydro_catalog`/`hydro_series` 永远不会注册，P8 等于没做。**

本阶段必须一并完成：

| 文件 | 改动 |
|---|---|
| `src/packages/hydrodataset/index.js` | 新建 `registerHydrodataset(ctx, deps)`，同步返回 disposer 数组；注册顺序 `hydro_dataset` → `hydro_catalog` → `hydro_series`（登记是读取的前提，报错信息里也按这个顺序引导） |
| `src/index.js` | `PACKAGE_REGISTRARS` 增加 `hydrodataset: registerHydrodataset` |
| `src/config.normalize.js` | `DEFAULT_ENABLED_PACKAGES = ['hydroutils', 'hydrodataset']` |
| `src/config.js` | `enabledPackages` 的字段说明补上 `hydrodataset` 与新工具名，避免用户在配置面板里看到过期提示 |
| `test/tool-schema-dsl.test.mjs` | `TOOLS_DIR` 从单目录扩成 `['../src/packages/hydroutils/tools/', '../src/packages/hydrodataset/tools/']`——**新包不在扫描范围就等于没有 DSL 守卫**，而 DSL 违例会让整包被 DSH 拒收（该文件头注释记录过真实事故） |

新包与 `hydroutils` 共用**同一份** deps：环境层（`env`）、产物层（`artifacts`）、会话目录（`workingDirectory`）、解释器引用（`paths.python` 在调用时取）、以及本轮新增的数据层上下文（`data`，提供 `collect({interpreter})` 与 `locations`）。**不得**在 `hydrodataset` 里另建 `createArtifactStore()` 或另读一次 `locations.json` —— 那样会出现两个产物根、两份路径表。

### 2.7 旧桩的处置（rev3 明确，避免两套真相）

代码里有两处 P8 前遗留的空实现，**必须在 P8-2 一并清掉**，否则"数据集"会有两个互不相认的注册表：

| 位置 | 现状 | 处置 |
|---|---|---|
| `src/datasets/registry.js` | 整份模块描述的是旧设计：登记表放 `<dataRoot>/datasets/<id>/dataset.json`、类型 `managed/declared/auto`、`resolveDataset()` 自动登记。**与本 spec 冲突**（登记表在静态仓库 `<registryDir>/datasets/<id>.json`、无 auto 类型、不自作主张登记） | **删除该文件**，能力由 `src/data/registry.js` 承接（本阶段新建，只做"读/写单个登记表 JSON + 枚举"，不含任何类型推导） |
| `src/packages/hydroutils/index.js` 的 `createDatasetAdapter()` | 恒返回 `[]`，给 `hydro_workspace({action:'datasets'})` 用 | 改为调用 `src/data/registry.js` 的 `listRegistered()`；`datasets` action 的语义随之变为"列出已登记的**数据源**"，字段：`{id, kind, reader, path, basinCount, timeRange}`。语义变化要同步 `specs/05-tool-workspace.md` 与该 action 的 hints |

**为什么不留旧桩**：`hydro_workspace({action:'datasets'})` 与 `hydro_dataset({action:'list'})` 若各返回一套结果，agent 会看到"这里没有数据集、那里有三个"，比没有功能更有害。

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `register_local` 的 `path` 不存在 / 不是目录 → `INVALID_INPUT` |
| R1b | `register_local` 的 `path` 省略时仅允许公开别名；解析出的默认目录不存在 → `INVALID_INPUT`（不 `mkdir`：静默造一个空目录会让 `ready:true` 变成谎言） |
| R2 | 自制数据集缺 `reader` → `INVALID_INPUT` + 可用 reader 列表；缺 `timeUnit`（reader=selfmade/longterm/station/floodevent 时）→ `INVALID_INPUT` |
| R3 | `id` 已登记 → 覆盖写 + warning「已更新已有登记」 |
| R4 | `id` 不匹配 `^[a-z0-9][a-z0-9._-]{0,63}$` → `INVALID_INPUT`（不静默规范化，避免两个不同输入撞成同一个 id） |
| R5 | `remove` 只删登记表，不删数据；未登记的 id → `INVALID_INPUT` |
| R6 | `download` 在 `confirm !== true` 时**不执行下载**，返回 `INVALID_INPUT` + 体积估算 + 许可提示（下载前必须用户确认） |
| R7 | `download` 只对 `data/public-sources.js` 里 `DOWNLOADABLE_IDS`（23 个）成立；**4 个没有机器可读清单的（camels_cl / camels_fr / camels_se / camels_col）** → `INVALID_INPUT`，message 给出发布页并要求改用 `register_local` 登记（绝不假装能下） |
| R8 | `create_template` 的 `path` 已存在 → `INVALID_INPUT`（不覆盖） |
| R9 | `list` 在登记表目录不存在时返回 `items:[], total:0`，不抛错 |
| R10 | `list` 遇到损坏 JSON → 跳过 + `skippedCorrupt++` + hints 含文件名 |
| R11 | 登记表目录不可写 → `INTERNAL`（磁盘权限是环境问题，不是输入问题） |
| R12 | **并发安全**（字段名 `isConcurrencySafe`，与既有工具一致）：`list`=true、`status`=true；`register_local`=false、`download`=false、`create_template`=false、`remove`=false |
| R13 | `download` 为长任务：超时用 `installTimeoutMs` 同量级（默认 900s），进度写 `<stateRoot>/download-progress.json` |
| R14 | `status` 对 `ready:false` 必须给 `missing` 数组，不能只说"未就绪" |
| R16 | **缺件一次报全**（rev4，真机事故）：`ready:false` 时 `missing` 必须把所有缺件一起列出（units info + 每个缺 CSV 的 basin），不能"修一处又冒一处"。JS 侧 `checkReadiness()` 在 units info 残缺时跳过"首列/列名"检查（它们依赖 units info，会给出误导信息），但**必须继续**检查缺 CSV |
| R17 | **读取前的目录就绪预检**（rev4，真机事故）：`dataset_ops._construct_reader()` 对 `reader ∈ {selfmade, longterm}` 先跑 `_assert_layout_ready()`，缺件 → `INVALID_INPUT` + `details.missing` + hint（指向 `create_template`/`status`）。依据：未就绪数据集上 `hydro_series` 只会返回 `Error: StopIteration:`——上游 `set_data_source_describe()` 用 `next(...)` 找 units info，找不到就抛裸异常，用户完全无法定位 |
| R22 | `download` 的体积必须来自上游真身；≥1 GiB 时 `largeDownload:true` 并要求把体积与预计耗时原样告知用户（见 §2.9） |
| R23 | 断点续传由插件实现（Range + `.part`）：已完整 → 不联网；忽略 Range（200）→ 从头写而非追加；不完整 → `UPSTREAM_ERROR` 可重试且保留分片 |
| R24 | 构造自带下载器的 reader（`caravan`）前必须确认目录已就绪，否则 `INVALID_INPUT` + 指路 `download`，不得因"看一眼"触发 GB 级下载（`NETWORK_TOUCHING_READERS`） |
| R25 | `download` 成功后**必须自动登记**（`registerLocalAction({action:'register_local', id, path})`），且登记前 `mkdir -p` 目标目录：否则用户会遇到「下完了但台账里没有」或「路径不存在」这种误导性错误 |
| R26 | 下载走 `python/public_download.py`（标准库）：按平台公开 API 取清单（zenodo/figshare/dataverse/hydroshare/osf/direct）、HTTP Range 续传、解压后剥单层顶层目录、拒绝 `..` 与绝对路径成员、默认删压缩包省磁盘 |
| R15b | **`status` 必须回 `supportedActions`**（`{catalog, series}`）：模型不该靠"调一次、看报错"反推这个数据集能干什么。表来自 `src/data/readers.js` 的 `actionsForReader()`，与 Python 侧 `_require_object_ids_support()` 必须一致（`grdc`/`crd`/`rsvrinflow` 没有 `read_object_ids`；`grdc`/`crd`/`rsvrinflow`/`station`/`forecast` 不走 `read_ts`） |

## 4. 错误与 hints

| 场景 | code | hints |
|---|---|---|
| path 不存在 | `INVALID_INPUT` | 「路径 <path> 不存在，请提供已有数据目录的绝对路径」 |
| path 是文件 | `INVALID_INPUT` | 「路径 <path> 是文件，数据集登记需要一个目录」 |
| id 非法 | `INVALID_INPUT` | 「数据集 id 只能用小写字母/数字/点/下划线/连字符，且以字母或数字开头，如 my-basin-set」 |
| 自制缺 reader | `INVALID_INPUT` | 「自制数据集需要指定 reader（selfmade/longterm/station/...），完整列表见工具描述」 |
| 自制缺 timeUnit | `INVALID_INPUT` | 「reader=selfmade 需要指定时间步长（1h/3h/1D/8D/1M）」 |
| download 未确认 | `INVALID_INPUT` | 「下载 <id> 约 <N> MB，需要用户确认后传 confirm:true 才会执行」 |
| download 非 caravan | `INVALID_INPUT` | 「<id> 不支持自动下载。CAMELS 系列请先用 aqua-fetch 下载，再用 register_local 登记目录」 |
| download 网络失败 | `UPSTREAM_ERROR` | 「下载失败（<错误>），请检查网络后重试」 |
| remove 未登记 | `INVALID_INPUT` | 「数据集 <id> 未登记；可用集见 hydro_dataset list」 |
| create_template 已存在 | `INVALID_INPUT` | 「目录 <path> 已存在，请选择空目录或新路径（本工具不覆盖已有数据）」 |
| 登记表不可写 | `INTERNAL` | 「无法写入登记表目录 <path>，请检查磁盘权限」 |

## 5. 配置项

`hydrosystemRoot` · `datasetsDir` · `registryDir` · `stateRoot`（来自 10-env-data）

## 6. 验收用例

### 6.1 单元测试（注入 fake io，先红后绿）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-11-01 | fake io：path 是存在的目录，含 attributes.csv（表头 basin_id,area）、timeseries/1D/ 与 `<unit>_units_info.json`、每个 basin 都有 CSV | `register_local {id:'t1', path, reader:'selfmade', timeUnit:'1D'}` | 写入 `<registryDir>/datasets/t1.json`；`timeUnits:['1D']`（数组）；`ready:true`；`basinCount` 已就地扫出 |
| TC-11-02 | 同上，重复登记 | 同参数 | 覆盖写；`warnings` 含「已更新已有登记」 |
| TC-11-03 | path 不存在 | `register_local` | `INVALID_INPUT` |
| TC-11-04 | path 是文件 | `register_local` | `INVALID_INPUT` |
| TC-11-05 | `id:'Bad ID!'` | `register_local` | `INVALID_INPUT`（不静默规范化） |
| TC-11-06 | `id` 是公开别名 `camels_us`（无 reader/timeUnit） | `register_local` | 成功；`kind:'public'`、`reader:'camels_us'`、`timeUnits:null` |
| TC-11-07 | 自制数据但缺 reader | `register_local` | `INVALID_INPUT` + 列出可用 reader |
| TC-11-08 | reader=selfmade 但缺 timeUnit | `register_local` | `INVALID_INPUT` |
| TC-11-09 | 无任何登记 | `list` | `items:[], total:0` |
| TC-11-10 | 已登记 3 个（2 selfmade、1 public） | `list {kind:'selfmade'}` | `total:2` |
| TC-11-11 | 3 个登记表中 1 个 JSON 损坏 | `list` | `total:2`、`skippedCorrupt:1`、hints 含文件名 |
| TC-11-12 | 已登记 t1 | `status {id:'t1'}` | `basinCount` 与 `timeRange` 被填充；`ready:true` |
| TC-11-13 | 已登记 t1 但 attributes.csv 被删 | `status {id:'t1'}` | `ready:false`；`missing` 含 `attributes/attributes.csv` |
| TC-11-14 | 未登记 | `status {id:'ghost'}` | `INVALID_INPUT` |
| TC-11-15 | 已登记 t1 | `remove {id:'t1'}` | 登记表删除；`dataUntouched:true`；path 目录仍存在（fake io 断言无删除调用） |
| TC-11-16 | 未登记 | `remove {id:'ghost'}` | `INVALID_INPUT` |
| TC-11-17 | path 不存在（新建） | `create_template {path, timeUnit:'1D', basins:['b1','b2']}` | 创建 `attributes/attributes.csv`（表头 `basin_id,area` + 2 行）、`timeseries/1D/` 与 `timeseries/1D_units_info.json`；`rows:2` |
| TC-11-18 | path 已存在 | `create_template` | `INVALID_INPUT` |
| TC-11-19 | caravan，`confirm` 未给 | `download {dataset:'caravan'}` | `INVALID_INPUT` + `estimatedBytes` + 「需确认」；**无任何网络调用**（fake run 断言调用次数 0） |
| TC-11-20 | `dataset:'camels_cl'` | `download` | `INVALID_INPUT` + hint 指向发布页与 `register_local` |
| TC-11-23c | 23 个可下载 id 全量 / 4 个不可下载 id | `download` | 前者都返回 `requiresUserConsent:true`，后者全部 `INVALID_INPUT`（清单与 `public-sources.js` 同源断言） |
| TC-11-21 | 登记表目录不可写（fake io 抛 EACCES） | `register_local` | `INTERNAL` |
| TC-11-22 | schema 一致性 | 把 TC-11-01/09/12/17 的真实返回喂 `output.schema` | 全部通过（防 schema 与 logic 脱节） |

### 6.2 真机验收（P8-2 阶段末 smoke）

| ID | 动作 | 期望 |
|---|---|---|
| TC-11-23 | 真机 `create_template` → 填 2 个 basin 的 csv → `register_local` → `status` | `ready:true`、`basinCount:2`、`timeRange` 非空 |
| TC-11-24 | `list` | 含该数据集；`hydro_workspace status` 的 `dataLayer.registeredDatasets` 同步 +1 |
| TC-11-25 | `remove` 后 `list` | 登记消失；数据目录仍在磁盘 |
| TC-11-26 | `create_template` 的产物 | 含 `timeseries/<unit>_units_info.json`，内容 `{"flow": "<步长对应单位>"}` |
| TC-11-27 | 单位随时间步长变化 | `1h`→`mm/h`、`3h`→`mm/3h`、`8D`→`mm/8d`、`1M`→`mm/M` |
| TC-11-28 | 登记缺 units info 的自制数据集 | `ready:false` + hint 点名缺哪个文件（不是"就绪"） |
| TC-11-29 | `create_template` 传 `basins:["basin-a"]` | `INVALID_INPUT` + hint 说明上游缓存正则限制，不写任何文件 |
| TC-11-30 | `status` 发现目录里已有非法 id 文件名 | hint 点名这些 id 会被读成空数据集 |
| TC-11-43 | `status {id:'camels_us'}`（reader=camels_us） | `supportedActions.catalog` 含 object_ids/attributes/area/mean_prcp、`series` 为 `['read_ts','read_multi']`；整体仍含 `output.schema`（R15b） |
| TC-11-44 | `status` 一个 grdc 数据集 | `supportedActions.catalog` 为空、`series:['read_grdc']`（不许推荐必然会 AttributeError 的动作） |
| TC-11-31 | `register_local` 就地扫元信息 | 登记表与返回值都带 `basinCount` / `timeRange` / `variables` |
| TC-11-32 | CSV 列名与 units info 交集为空 | `ready:false` + hint 说"列名改成与登记名完全一致" |
| TC-11-33 | 上游缓存里是空变量批次 | 清理该数据集缓存、重试一次成功，`warnings` 披露清理数量 |

## 7. 未决问题

- Q1（已决）：`download` 不再依赖上游 `download_data_source`，改为自建 `public_download.py`，覆盖 23 个平台可解析的数据集；余 4 个只有论文/申请入口的给发布页。
- Q2：**已决定并实现**——`basinCount` 只读 `attributes.csv` 行数（O(1)），`timeRange` 只读每个步长目录里**第一个** CSV 的首末行（O(1) 文件），不逐文件遍历；671 basin 的 CAMELS 也只是一次小 IO。代价是范围是"近似"（其他流域可能多几天），hint 里已如实说明。
- Q3：登记表要不要支持 `fingerprint`（内容指纹）用于"数据变了"的提示？首版不做（成本高、收益低），靠 `status` 的 `updatedAt` 与用户自查。

### R15 DSH 值 schema DSL 约束（2026-11-30 真机事故）

`defineTool` 用 DSH 自己的 JSON-schema 子集编译工具定义；写了它不认识的键，
**整个包**装配失败（注册层捕获后只留一行 warn，用户看到的是工具凭空消失）。

本工具踩过两处：
- 输出 schema 的 `timeRange` 用了 `minItems`/`maxItems` → 不支持（数组节点只允许
  `type` + `items`）；
- `variables` 的 `additionalProperties: {type:'string'}` → 只接受**布尔**。

因此新增守门测试 `test/tool-schema-dsl.test.mjs`：真正 import 每个工具定义，
用 `test/support/dsh-schema-dsl.mjs`（逐条镜像上游 allowed-key 表的本地校验器）
同时校验 `parameters` 与 `output.schema`；并在能找到 DSH 安装时比对镜像表是否漂移。

### R16 `timeseries/<unit>_units_info.json` 是硬要求（2026-11-30 真机事故）

上游 `SelfMadeHydroDataset.set_data_source_describe()` 用
`glob("timeseries/*_units_info.json")` 组装 `UNIT_FILES`：

- 列表为空 → `read_ts_xrdataset` 抛 `StopIteration`（`get_timeseries_cols()` 里的 `next(...)`），
  `read_attr_xrdataset` 抛 `IndexError`（`UNIT_FILES[0]`）。
- 因此**只有**`attributes.csv` + `timeseries/<unit>/` 的骨架是读不了的，模板必须生成它；
  `register_local` 必须据此把 `ready` 判为 false 并点名缺哪个文件。
- 只有登记在 units info 里的列会被读；`area` 是例外（由 attributes 提供，固定 km²）。

### R17 流域 id 只能用 `[A-Za-z0-9_]`（2026-11-30 真机事故）

上游 `_get_batch_files()` 用正则
`^{prefix}timeseries_{unit}_batch_[A-Za-z0-9_]+_[A-Za-z0-9_]+\.nc$` 匹配它自己写的缓存文件。
id 含 `-`（如 `basin-a`）时缓存文件名匹配不上，`read_ts_xrdataset` **静默返回空 Dataset**
（不抛错、无警告，所有变量消失）。

- `create_template` 收到含非法字符的 `basins` → `INVALID_INPUT` + hint 建议改成下划线；
- `status` 扫描到目录里已有这类文件名 → hint 点名（不阻断：用户数据不能替他改名）。

### R18 `register_local` 要落元信息（2026-11-30 真机事故）

`timeRange` 不只是给人看的：`DataSpec` 第三形态（`{dataset, basinId, variable}`）**省略
`timeRange`** 时，物化器就用登记表里的范围当默认窗口。rev3 曾把它定成"仅 `status` 填"，
结果真机上 `hydro_diagnose {observed:{dataset,basinId,variable}}` 直接报"没有登记时间范围，
无法确定读哪一段"——用户按文档省略了可选参数，却撞上一个必填缺口。

- `register_local` 在 `ready === true` 时**顺带扫一遍**（复用 `scanTimeseries`：每个步长只读
  一个 CSV 的首末行 + `attributes.csv` 行数），把 `basinCount` / `timeRange` / `variables`
  落进登记表，并在返回值里带上刚扫到的 `timeRange`。
- 扫不到（公共数据集、目录里还没数据）不阻断登记，字段留 `null`；此时物化必须显式给
  `input.timeRange`，否则 `INVALID_INPUT` 并提示"先跑 `hydro_dataset status`"。
- 代价：多几次 `readFile`（不含逐文件扫描），换取"省略可选参数也能用"。

### R19 CSV 列名必须与 units info 的键**完全一致**（2026-11-30 真机事故）

上游 `set_data_source_describe()` 做 `vars_final = [v for v in csv_columns if v in units_info]`
（`data_source.py:508`）：**对不上的列被静默丢掉**。用户若把单位写进列名
（`flow(mm/d)`）而 units info 写 `flow`，交集为空，`read_ts_xrdataset` 抛的是
`ValueError: var_lst must all be in Data variables: *empty*`——完全看不出是列名问题。

- `register_local` / `status` 在 units info 与首个 CSV 表头都读得到时比对一次：数据列与
  登记名**交集为空** → `ready: false` + hint 点名（"改成与登记名完全一致，单位写在 units info 里"）。
- `create_template` 生成的示例 CSV 用裸变量名（`time,flow`），单位只写进
  `timeseries/<unit>_units_info.json`；文档同步这条硬规则。

### R20 上游批次缓存不校验源文件 → 插件自愈一次（2026-11-30 真机事故）

上游按 `<dataset_name>_timeseries_<unit>_batch_*.nc` 缓存批处理结果，**从不校验源 CSV 是否
变过**。用户把列名从 `flow(mm/d)` 改成 `flow` 之后，旧的空批次仍被命中，于是永远报
`var_lst must all be in Data variables: *empty*`，看起来像数据没写好。

- Python 侧（`dataset_ops.py`）捕获该错误 → 只清理**这个数据集**的派生缓存
  （`<CACHE_DIR>/<dataset_name>_*.nc`）→ 重试一次 → 成功则 `warnings` 里如实披露
  "已清理 N 个过期缓存文件并重试"；清理不到文件或重试仍失败则原样抛出。
- 清理范围严格限定为 `<dataset_name>_*.nc`（派生文件，可随时重建；不动别的数据集）。
- 该错误若发生在 `ready` 之后（例如用户手动改数据），`status` 的列名检查仍会先给出更准的提示。

### R21 目录层级自适应：用户给的路径未必是 reader 要的 `uri`（2026-11-30 真机盲测发现）

**现象**：用户手工下载的官方数据包，点进去的那一层往往不是上游 reader 期望作为 `uri` 的那一层。

实例（CAMELS-US，官方发布包）：

```
用户会给的：  ~/Projects/data/CAMELS_US
上游要的：    <uri>/CAMELS_US/basin_timeseries_v1p2_metForcing_obsFlow/basin_dataset_public_v1p2/usgs_streamflow/<HUC>/<basin>_streamflow_qc.txt
              → 正确 uri = ~/Projects/data     （比用户给的路径**高一层**）
```

`register_local` 当时对公开别名只检查"目录存在"，于是把 `.../CAMELS_US` 原样存进登记表；等真正读数据时上游拼成
`.../CAMELS_US/CAMELS_US/...` 找不到目录。**这类确定性信息不该让 agent 反复试错去猜。**

**裁决**：`register_local` 必须自己做**有界的、确定性的**根目录探测，并把探测结果落进登记表。
原则：能靠文件系统判断的不问模型；探测有明确上界（层数、候选数、时间），失败时给出**可读的候选清单**而不是"找不到"。

**探测算法（两段，先便宜后贵）**

阶段 A —— 纯文件系统（零子进程，恒定执行）：
1. `P` 归一成绝对路径 + `realpath`。
2. 若 `P` 自身满足该 reader 的结构特征 → `root = P`（`how: 'as-given'`）。
3. 否则看 `P` 的**直接子目录**（深度 1）：恰有 1 个满足 → `root = 该子目录`（`how: 'descend-1'`）。
4. 否则看 `P` 的**祖先**（最多上溯 2 层）：命中 → `how: 'ascend-1' / 'ascend-2'`。
5. **多于 1 个候选时不猜** → `INVALID_INPUT`，`details.candidates` 列出全部候选绝对路径，hint 说明"请直接把 `path` 指向其中之一"。

自制布局（`selfmade` / `longterm`）的结构特征是 `attributes/attributes.csv`（复用 R18/§2.4 的判定），
阶段 A 即可定案，**不进入阶段 B**。

> **实现状态（2026-11-30）**：阶段 A 已实装于 `src/data/layout-probe.js`
> （`probeSelfMadeRoot` / `probePublicRoot` / `probeDatasetRoot`，表在 `src/data/layouts.js`）。
> 公开别名的判定改为**锚点搜索**：在 `P` 自身及下 ≤4 层找后缀的最后一段
> （`usgs_streamflow`），命中后逐级上溯核对每一段名字，反推出 `uri`。
> 这样做是因为实际用户的路径可能落在任意深度（`.../basin_dataset_public_v1p2`
> 甚至 `usgs_streamflow` 本身），只做"候选根 + 完整后缀"的存在性检查覆盖不到。
> 真机验证：四个不同深度起点（`.../CAMELS_US`、`~/Projects/data`、
> `.../basin_dataset_public_v1p2`、`.../usgs_streamflow`）全部解析到 `~/Projects/data`。
>
> 阶段 B **只保留了"枚举流域数"这一件事**（`catalog_object_ids`，预算
> `min(30s, installTimeoutMs/3)`，失败降级成 `basinCount:null` 不影响登记）：
> 盲测证明构造 reader 本身会扫整棵目录树，把它放进注册期只是把 900 秒超时搬到注册期。
> `caravan` 族跳过（构造会触发下载/触网）；同路径重复登记沿用上次结果，不再起子进程。

阶段 B —— 问上游（仅公开 reader，有上界）：
1. 候选序列 = `[P]` + 祖先（≤2 层）+ `P` 之下深度 ≤2 的目录（最多 8 个，按名字排序保证可复现）。
2. 先用"目录里深度 ≤3 内至少有一个普通文件"过滤空目录，减少无谓构造。
3. 依次 `probe_dataset(reader, uri=候选)`：构造 reader 并调 `read_object_ids()`，**第一个成功者胜出**；
   失败只记录一行原因，不抛。
4. 命中后写登记表：`path = 胜出的 uri`、`resolvedFrom = 用户原始路径`、`resolvedHow = as-given|descend-1|ascend-1|ascend-2|probed`、
   `basinCount = len(ids)`（`read_object_ids` 本来就要过一次）。
5. 全不成功 → `INVALID_INPUT` + `details.tried = [{path, reason}]`（最多 5 条）+ hint 说明该 reader 期望的结构。

**硬约束**

- 上界必须写死在代码里：祖先 ≤2 层、下沉 ≤2 层、候选 ≤8、阶段 B 总超时 = `installTimeoutMs` 的 1/3。
- **不联网**：一律 `download=False`；构造函数会自动下载的 reader（`caravan` 族）**跳过阶段 B**，
  改为只做阶段 A + 明确 hint（"这个数据集需要先下载"）。
- 探测结果**只写登记表**，不改用户目录、不复制数据。
- 重复登记同一目录时，探测结果命中缓存（登记表里已有 `resolvedHow` 且 `path` 仍存在）→ 不再探测。
- 阶段 A 命中时 `resolvedHow` 必须写清是"下沉"还是"上溯"，便于用户理解插件动过他的路径语义。

**验收用例**

| 编号 | 输入 | 期望 |
| --- | --- | --- |
| TC-11-34 | selfmade 数据集目录的直接父目录 | `path` 自动下沉一层到含 `attributes/attributes.csv` 的目录，`resolvedHow: 'descend-1'` |
| TC-11-35 | 两个子目录都含 `attributes/attributes.csv` | `INVALID_INPUT`，`details.candidates` 含两条绝对路径，不写登记表 |
| TC-11-36 | 公开别名给的是数据集目录本身（CAMELS 的 `.../CAMELS_US`） | 探测上溯一层，`path` 变成 `.../data`，`resolvedFrom` 保留原值 |
| TC-11-37 | 公开别名给的路径完全不对（空目录） | `INVALID_INPUT`，`details.tried` 每条带原因，hint 说明期望结构；不写登记表 |
| TC-11-38 | `caravan` 且目录为空 | 不做阶段 B（不触网），`ready:false` + hint 指向 `download` |
| TC-11-39 | 已登记且 `path` 仍存在 | 再登记同目录不再起子进程（探测次数 0）；枚举出的流域数沿用上次 |
| TC-11-40 | 公开别名且布局已验证 | 有界枚举一次流域数：`basinCount` 为真实值，预算 ≤30 秒 |
| TC-11-41 | 枚举超时 | 登记照常成功，`basinCount:null` + hint 说明"没能在 N 秒内枚举"且"读取具体流域不受影响" |
| TC-11-43 | attributes 列了 a/b，只有 a.csv，且无 units info | `missing` 同时含 `1D_units_info.json` 与 `1D/b.csv`（R16） |
| TC-11-44 | 自制目录缺 units info + 缺一个 basin 的 CSV | 读取（`read_ts`）→ `INVALID_INPUT`，message 一次点名两项，hint 指向 `create_template`（R17） |
| TC-11-45 | CAMELS-CH 发布目录齐全（331 个流域，观测 1981-01-01~2020-12-31） | `camelsChTimeRange` 抽样 7 个流域取交集 → `['1981-01-01','2020-12-31']`，`uniform:true` |
| TC-11-46 | 老登记表 `timeRange:null`（camels_ch） | `status` 补扫并**写回**登记表，hint 说明「已补扫为 X~Y（抽样 N 个流域取交集）」 |
| TC-11-47 | CAMELS-CH 目录缺观测文件 | 读序列前抛 `INVALID_INPUT`（不是 `NameError`），message 点名 CAMELS-CH |
| TC-11-42 | 调用器返回信封 `{ok,data}` | `basinCount` 必须从 `data.total` 取到；真机曾因直读 `result.total` 而静默漏掉枚举结果 |

### R27 时间覆盖是逐流域的，从最好可用来源推导，永不写死（2026-12-12 用户否定抽样交集方案后定稿）

**演进**：先报「下载完不显示时间范围」→ 临时方案对 CAMELS-CH 抽样 7 个流域读首末日期取交集（旧 R22 段）。
用户否定：① 插件里写死 CAMELS-US 的 `1980-01-01~2014-12-31` 是错的；② 抽样取交集脆弱——
万一抽到的 CSV 是错的？交集之外的流域要率定怎么办？③ 公开数据集自己难道没给范围？

**真机证据（全量扫描，非抽样）**：
- CAMELS-US 674 个流域：起始日真是 1980-01-01 的只有 **590** 个，**84** 个晚于 1980（最晚 1989）；
  **434** 个流域的**末个有效日**早于 2014-12-31（文件尾部用 `-999` 补齐）。率定用过的 `02202600`
  真实首末有效日是 `1980-02-14 ~ 2014-09-30`，不是写死的范围。→ 写死范围对几百个流域是假的。
- CAMELS-CH **官方逐流域时段**就在 `static_attributes/CAMELS_CH_hydrology_attributes_obs.csv` 的
  `sign_start_date` / `sign_end_date` / `sign_number_of_years` 三列（水文年 10-01~09-30）。
  331 个流域里 **42** 个 `sign=NaN/0 年`（无完整可用观测年）。
- **有日期 ≠ 有数据**：CH `2004` 号流域原始文件 14610 行、日期 1981~2020 齐全，但径流有效值 **0 天**（全 NaN）；
  官方 `sign=NaN` 正确标「无可用观测期」。抽样读首末日期会被它骗到。
- CAMELS-US 的属性文件（name/topo/clim/hydro）**没有任何逐流域日期列**，只能扫文件。

**裁决（统一机制，来源是声明表不是核心 if）**：
1. 登记表存两样：`timeRange` = **包络** `[min start, max end]`（仅展示「这份数据横跨 X~Y」）；
   `basinCoverage` = **每个流域自己的** `{start, end, source, usableYears?}`（率定用）。
2. 来源优先级统一规则：**官方逐流域 metadata > 实际文件扫描**。
   - `camels_ch`：读官方 `sign_*`（一个 CSV 拿全 331 流域，O(1)）；`NaN` → 该流域 `coverage:null` +
     「无可用观测期」告警，排除出包络。`source:'official'`。
   - `camels_us`：无官方逐流域日期 → **全量**扫 `usgs_streamflow` 每个文件的**首末有效日**
     （空格分列 `gage YYYY MM DD value QC`；`value<=-990` 或 `QC=='M'` 视为缺测）。`source:'scan'`。
   - `selfmade/longterm/…`：**全量**扫 `timeseries/<unit>/<basin>.csv` 首末有效日。`source:'scan'`。
   - 这是 `src/data/coverage.js` 里的一张声明表（像 `layouts.js`/`readers.js`），核心只有一套引擎。
3. **全量扫，不抽样**（US 674 文件实测 ~3s，登记时可接受）。坏流域（日期解析不了/值全缺）→
   该流域 `coverage:null` + 告警，**不进包络**，一个坏文件不带歪整体。
4. **率定按流域自己的范围**取 70/30 窗：`calibrationPlan(dataset, model, …, basin)` 读
   `basinCoverage[basin]`，不用包络/交集 → 晚开始、早结束的流域都能率定。
5. **登记主动取信息**：`register_local` 一律跑覆盖推导落库；`status` 缺失/过期重推；
   `list`/面板快照只读已落库的值（不在每次轮询重扫几百个文件）。
6. **可读变量**（`variables`）也从真实来源取，供数据页在路径下方展示：
   - `camels_ch`：读一个观测 CSV 的表头（`name(unit)`）→ 真实列（**无 PET**，如实展示）。
   - `camels_us`：上游 reader 声明的 forcing+streamflow+PET/ET 列（`camels_us.py` 源）。
   - `selfmade`：`timeseries/<unit>_units_info.json`。
   - **数据侧只展示真实数据情况，不因缺 PET 判定「不能率定」**——有的模型不需要 PET，
     率定可行性是模型侧的事（用户 m22607）。

- 位置：`deriveCoverage()` / `deriveVariables()`（`src/data/coverage.js`）；
  `datasetTimeMetadata()`（`src/data/layouts.js`）退化为**只透传登记值，不再编造任何范围**。
- 真机值：CH 官方包络 `1981-10-01 ~ 2020-09-30`（289 个可用流域）；US 包络 `1980-01-01 ~ 2014-12-31`
  但逐流域各异（`02202600` = `1980-02-14 ~ 2014-09-30`）。

> 顺带修掉一个同源真机缺陷：`dataset_ops._assert_no_surprise_download()` 里用了 `Path`
> 但模块只在无关函数里局部 import，导致**任何 camels_ch 读序列都变成
> `INTERNAL NameError: name 'Path' is not defined`**。已改为模块级 `from pathlib import Path`，
> 并由 TC-11-47 盯住。

> CAMELS-CH 的 `observation_based` 观测文件**没有潜在蒸散发**（列只有降水/气温/日照/SWE/水位/流量）。
> 数据页如实展示这些变量即可；是否补 `simulation_based` 的 `pet_sim` 率定通道是模型侧的事，另行讨论。
