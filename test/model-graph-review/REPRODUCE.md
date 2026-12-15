# 复现命令

在插件仓库根路径运行。选择已安装 hydromodel 0.4.0、PyYAML、NumPy、Numba、SpotPy 和项目 SelfMade reader 的 Python 3.12 隔离解释器。所有新写入指定临时目录，模型源码与 CAMELS 数据只读。

```sh
export DSH_EXTERNAL_TEST_PYTHON=/path/to/review-venv/bin/python
review_root="$(mktemp -d)"
mkdir -p "$review_root/home" "$review_root/pack"
export HOME="$review_root/home"
export DSH_HOME="$review_root/dsh"
export PYTHONDONTWRITEBYTECODE=1
export NUMBA_CACHE_DIR="$review_root/numba"
export MPLCONFIGDIR="$review_root/matplotlib"
export npm_config_cache="$review_root/npm-cache"

"$DSH_EXTERNAL_TEST_PYTHON" -B test/model-graph-review/numerical.py --output "$review_root/numerical"
"$DSH_EXTERNAL_TEST_PYTHON" -B test/model-graph-review/conversion.py > "$review_root/conversion.json"

node scripts/run-tests.mjs test/model-graph-review/workflow.mjs
node --test test/model-graph-review/cache.mjs

npm pack --pack-destination "$review_root/pack"
tar -xzf "$review_root/pack/dsh-hydrosystem-0.0.1.tgz" -C "$review_root/pack"
printf '%s\n' '{"params":{"op":"modelGraph","action":"parse","model":"gr4j"}}' > "$review_root/request.json"
env -u PYTHONPATH PYTHONSAFEPATH=1 "$DSH_EXTERNAL_TEST_PYTHON" -B \
  "$review_root/pack/package/src/packages/hydromodel/python/model_run.py" "$review_root/request.json"
```

端到端测试包含两个独立的失败断言，分别复现预热越界和失败核验丢失。并发测试复现旧核验覆盖新提交。运行结果应保留完整诊断，科学阶段的通过情况与这些失败分开读取。

如有本地 DSH 安装文件，可对 tarball 用真实工具校验器复跑。以下命令只读应用安装文件，使用模拟宿主注册工具。将第二个路径指向该安装对应的 schemastery ESM 入口。

```sh
node test/model-graph-review/host.mjs \
  "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar" \
  "/path/to/@deepseek-ai/schemastery/lib/index.mjs" \
  "$review_root/pack/package"
```

有本地 CAMELS-US 时，提供同一流域的公开 Daymet forcing 与 Daymet 模型输出文件。当前证据用 01022500，运行参数不写入两份原文件。

```sh
"$DSH_EXTERNAL_TEST_PYTHON" -B test/model-graph-review/camels.py \
  "/path/to/01022500_lump_cida_forcing_leap.txt" \
  "/path/to/01022500_05_model_output.txt"
```

仓库全量回归命令是 `npm test` 和 `"$DSH_EXTERNAL_TEST_PYTHON" -B -m unittest discover -s test/python`。压缩的逐组证据可用 `gzip -dc test/model-graph-review/evidence/numerical-cases.csv.gz` 读取。
