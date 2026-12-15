# xaj_mz 模型解析报告

**日期**: 2026-12-14  
**来源**: `hydromodel v0.4.0` 内置源码 (4 文件, ~37000 字符已全量读取)  
**工具**: `hydro_model_graph diagnose` + `inspect includeSource=true` + `hydro_model describe`

---

## 1. 源码文件清单

| 文件 | 行数(估) | 内容 |
|------|----------|------|
| `hydromodel/models/xaj.py` | ~600 | 核心：蒸发、产流、分水源、线性水库、Gamma UH、主函数 `xaj()` |
| `hydromodel/models/model_config.py` | ~220 | `MODEL_PARAM_DICT` 参数范围定义、参数校验与注入 |
| `hydromodel/models/param_utils.py` | ~200 | 参数归一化/反归一化、自动检测参数格式 |
| `hydromodel/models/unit_hydrograph.py` | ~250 | 单位线卷积 `uh_conv` (1D/2D/3D)、独立单位线模型接口 |

## 2. 参数表（与 `hydro_model describe` 核对一致）

共 15 参数。xaj_mz 与 xaj 的唯一差异：xaj 用 CS + L（马斯京根演进），xaj_mz 替换为 A + THETA（mizuRoute Gamma 单位线）。

| # | 参数 | 范围 | 单位 | 含义 |
|----|------|------|------|------|
| 1 | K | [0.1, 1.0] | — | 蒸散发折算系数 (FAO-56) |
| 2 | B | [0.1, 0.4] | — | 张力水容量曲线指数 |
| 3 | IM | [0.01, 0.1] | — | 不透水面积比 |
| 4 | UM | [0, 20] | mm | 上层张力水容量 |
| 5 | LM | [60, 90] | mm | 下层张力水容量 |
| 6 | DM | [60, 120] | mm | 深层张力水容量 |
| 7 | C | [0, 0.2] | — | 深层蒸散发系数 |
| 8 | SM | [1, 100] | mm | 自由水容量均值 |
| 9 | EX | [1.0, 1.5] | — | 自由水容量曲线指数 |
| 10 | KI | [0, 0.7] | — | 自由水出流系数（壤中流） |
| 11 | KG | [0, 0.7] | — | 自由水出流系数（地下水） |
| 12 | A | [0, 2.9] | — | Gamma UH 形状参数 (mizuRoute) |
| 13 | THETA | [0, 6.5] | day | Gamma UH 时间尺度参数 |
| 14 | CI | [0, 0.9] | — | 壤中流消退系数 |
| 15 | CG | [0.98, 0.998] | — | 地下水消退系数 |

## 3. 日尺度方程（从源码忠实提取）

**7 个跨步状态**: `WU, WL, WD`（三层土壤含水量, mm）、`S`（自由水蓄水深, mm）、`FR`（产流面积比）、`QI, QG`（线性水库前值, mm/day）

### 3.1 三层蒸发（赵人俊《流域水文模拟》p.76，源码 `calculate_evap`）

```
WM   = UM + LM + DM
Epot = K · PET
eu   = min(WUt + Pt, Epot)

ed   = C·(Epot − eu) − W Lt       若 W Lt < C·LM 且 W Lt < C·(Epot − eu)
ed   = 0                           否则

el   = 0                           若 W Ut + Pt ≥ Epot
el   = (Epot − eu) · W Lt / LM     若 W Lt ≥ C·LM
el   = C·(Epot − eu)               若 W Lt ≥ C·(Epot − eu)
el   = W Lt                        否则

Et   = eu + el + ed
```

### 3.2 蓄满产流（源码 `calculate_prcp_runoff`）

```
PEt   = max(Pt − Et, 0)
W0t   = min(W Ut + W Lt + W Dt,  WM − 1e−5)
WMM  = WM · (1 + B)
a     = WMM · [1 − (1 − W0t/WM)^{1/(1+B)}]

Rt    = PEt − (WM − W0t) + WM · [1 − (PEt + a)/WMM]^{1+B}    若 PEt>0 且 PEt+a<WMM
Rt    = PEt − (WM − W0t)                                       若 PEt>0 且 PEt+a≥WMM
Rt    = 0                                                      若 PEt≤0

Rt    = max(Rt, 0)
R_IMt = PEt · IM
```

### 3.3 三层含水量更新（源码 `calculate_w_storage`）

```
Pdiff = Pt − Et

若 Pdiff > 0:
  W U' = min(W Ut + Pdiff − Rt, UM)
  W D' = max(W Ut + W Lt + W Dt + Pdiff − Rt − UM − LM,  W Dt)
  W L' = W Ut + W Lt + W Dt + Pdiff − Rt − W U' − W D'     (水量平衡闭合)

否则:
  W U' = max(W Ut + Pdiff, 0)
  W D' = W Dt − ed
  W L' = W Lt − el

W Ut+1 = clamp(W U', 0, UM)
W Lt+1 = clamp(W L', 0, LM)
W Dt+1 = clamp(W D', 0, DM)
```

### 3.4 自由水分水源——HF 法（《水文预报》第五版 p.148-149，源码 `sources`）

```
MS    = SM · (1 + EX)

frt   = Rt / PEt                    若 Rt > 0
frt   = FRt                         若 Rt = 0

SSt   = FRt · St / frt              若 Rt > 0  (重新标度)
SSt   = St                          若 Rt = 0

SSt   = min(SSt, SM)
AU    = MS · [1 − (1 − SSt/SM)^{1/(1+EX)}]

RSt   = frt · [PEt − SM + SSt + SM · ((1 − (PEt+AU)/MS)^{1+EX})]    若 PEt+AU < MS
RSt   = frt · (PEt + SSt − SM)                                       否则

RSt   = clamp(RSt, 0, Rt)

Sraw  = SSt + (Rt − RSt) / frt      若 Rt > 0
Sraw  = St                          若 Rt = 0

Snew  = min(Sraw, SM)

RIt   = KI · Snew · frt
RGt   = KG · Snew · frt

St+1  = Snew · (1 − KI − KG)
FRt+1 = frt
```

### 3.5 不透水面积修正

```
RScorr = RSt · (1 − IM)
RIcorr = RIt · (1 − IM)
RGcorr = RGt · (1 − IM)
QSraw  = RScorr + R_IMt
```

### 3.6 壤中流与地下水——线性水库（源码 `linear_reservoir`）

```
QIt+1 = CI · QIt + (1 − CI) · RIcorr
QGt+1 = CG · QGt + (1 − CG) · RGcorr
```

### 3.7 地表径流——Gamma 单位线卷积 ⚠️（源码 `uh_gamma` + `uh_conv`）

```
UH[k] ∝ (k + 0.5)^{A−1} · exp(−(k+0.5) / THETA)    k = 0, 1, …, K−1
分母 = Γ(A) · THETA^A
UH 归一化到 ∑UH = 1
K = 15 (kernel_size 默认值)

QSrouted[t] = Σ_{k=0}^{K−1} UH[k] · QSraw[t − k]
```

### 3.8 总出流

```
Qt = QSrouted[t] + QIt+1 + QGt+1
```

## 4. Validate 工具反馈

使用 `hydro_model_graph validate` + `sourceFormat: "formula"` 进行校验，发现以下工具侧限制：

### 4.1 已确认可接受的语法

- 基本四则运算 `+ - * /`
- 幂运算 `^`
- `min(a, b)`, `max(a, b)`
- Python 风格内联 `if-else`：`exprA if condition else exprB`
- `and` / `or` 逻辑连接词
- 状态时间索引 `WU[t]`, `WU[t+1]`

### 4.2 工具侧报错

| 错误 | 触发条件 | 影响 |
|------|----------|------|
| `duplicate equation or reserved time name 'R'` | 同一变量出现在两条方程左端，如 `R = ...` 后再 `R = max(R, 0)` | 无法表达中间变量二次修正。整个报告中的方程均含此类模式（R, RS, SS, S, WU/WL/WD 等均有 clamp 步骤） |
| `unsupported expression 'lt(WL[t], mul(C, LM))'` | 尝试用函数式写法替代运算符 | 函数式条件表达式不支持 |
| `unsupported Python module statement` | `sourceFormat: "python"` 格式下写了 `import` 或注释 | python 模式只接受纯赋值语句 |
| `expected hydrosystem.semantic-graph/v1` | 尝试 `sourceFormat: "graph"` | graph 格式需完整语义图 schema，不适合逐方程转录 |
| 解析通过但 `diagnostic: "缺少水文过程声明"` | 缺少 `metadata` 或 `hydrology` 字段 | 简化的 min/if-else 方程串可通过解析，但无过程声明被视为不完整 |

### 4.3 根因

`formula` 格式要求每条方程左端变量名唯一，而 XAJ 模型中大量存在"先算一个值，再 clamp 到边界"的模式，需要同一变量出现在两条方程中。这是工具表达能力的缺口，非模型理解问题。

## 5. 缺口清单

| # | 缺口 | 严重程度 | 详情 |
|---|------|----------|------|
| 1 | **Gamma UH 卷积** | 🔴 高 | `QSrouted = uh_conv(QSraw, uh_gamma(A, THETA))` 需维持 14 步历史窗口。递归方程体系无法直接表达卷积求和。需工具侧支持数组/窗口状态或用状态空间近似替代。 |
| 2 | **变量二次赋值** | 🔴 高 | `R = max(R, 0)`、`RS = clamp(RS_raw, 0, R)`、`WU[t+1] = clamp(...)` 等模式需要同一变量两次出现在方程左端。当前 formula 格式不允许。 |
| 3 | **KI+KG 自动缩放** | 🟡 低 | 源码上 `KI+KG ≥ 1` 时按 `(1−ε)/(KI+KG)` 等比压缩。这是数值保护逻辑，非物理方程核心。 |
| 4 | **warmup 递归自调用** | 🟡 低 | `xaj()` 预热期递归调用自身。属工程实现细节，不影响单步方程。 |
| 5 | **sources5mm 备选路径** | 🟢 低 | 非日步长分水源方案。默认不启用 (`source_type="sources"`)，日尺度建模无需处理。 |

## 6. 建议

1. **工具侧**：放开 formula 格式中同一变量二次赋值的限制（至少允许 `var = max(var, 0)` 和 `var = clamp(var, lo, hi)` 这类修正模式）。
2. **工具侧**：增加卷积/滑动窗口表达式原语，如 `conv(x, kernel, window=N)`，以支持 Gamma UH、单位线等汇流模块。
3. **模型侧**：缺口 #1 和 #2 解决后，可将 §3 全部方程一次提交 validate，再走 build 生成候选。