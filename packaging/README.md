# packaging/

运行环境的**版本权威来源**。

| 文件 | 作用 |
|---|---|
| `requirements.lock.txt` | 唯一权威版本清单（105 个包，含传递依赖）。安装、开发、CI 都按它执行 |

## 规则

1. **插件不得声明宽松版本区间**（`>=x`、`~=x` 之类）。DSH 插件跑在用户机器上，宽松区间会与用户已有包互相拉扯。
2. **不许绕过本文件升级任何包**。
3. **升级流程**：改 `requirements.lock.txt` → 全新安装 → 跑全量回归 → 提交。
   全量回归 = `npm test`（`node scripts/run-tests.mjs "test/**/*.test.mjs"`）+ `python3 -m unittest discover -s test/python`。
4. **安装方式**：`pip install --no-deps -r packaging/requirements.lock.txt`
   （用 `--no-deps` 是因为 hydroutils 的声明里带着 mkdocs/numba 等文档工具，我们已验收过瘦身做法）

## 关键 pin 及理由

| 包 | 版本 | 理由 |
|---|---|---|
| `pandas` | **2.3.3** | `aqua-fetch` 硬性 `<=2.3.3`；`xarray` 要求 `>=2.2`；交集只有这一档。已实测与 numpy 2.5.5 / xarray 2026.9 / hydroutils 0.2.0 兼容 |
| `numpy` | 2.5.5 | 与 pandas 2.3.3 / scipy 1.18 / matplotlib 3.11 实测兼容 |
| `hydroutils` | 0.2.0 | 经源码审阅的版本（hydro_stat 35 个公开函数等） |
| `hydrodataset` | 0.3.0 | 经源码审阅；PyPI 最新 |
| `hydrodatasource` | 0.3.0 | 经源码审阅；PyPI 最新稳定版 |
| `aqua-fetch` | 1.1.0 | 与 hydrosystem 项目锁一致；1.2.1 的 pandas 约束没有放松 |

## 生成方式

```bash
# 首次安装依赖后：用真实安装结果冻结，替换掉当前的"解析值"
uv pip freeze --python "$DSH_HOME/data/hydrosystem/venv/bin/python" \
  > packaging/requirements.lock.txt
# 然后人工确认上面那 6 个关键 pin 没被改动
```
