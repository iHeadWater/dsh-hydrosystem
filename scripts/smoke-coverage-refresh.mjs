// R27 真机：对已登记数据集跑 status（缺失时补推导逐流域覆盖+变量并写回登记表），
// 再读回登记表确认落库。这是设计内的正常操作（status 补推导写回），只写插件自己的登记表。
// 用法：node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-coverage-refresh.mjs
import os from 'node:os';
import { createNodeIo } from '../src/bridge/node-io.js';
import { defaultRoots, normalizeConfig } from '../src/config.normalize.js';
import { handleDatasetAction } from '../src/packages/hydrodataset/tools/dataset.logic.js';
import { readDatasetRecord } from '../src/data/registry.js';

const home = process.env.HOME || os.homedir();
const config = normalizeConfig({ home, env: process.env }, defaultRoots(home));
const io = createNodeIo();
const deps = { config, io };

async function main() {
  for (const id of ['camels_ch', 'camels_us', 'selfmade-qc-demo']) {
    const t0 = Date.now();
    let status;
    try {
      status = await handleDatasetAction({ action: 'status', id }, deps);
    } catch (e) {
      console.log(`\n### ${id}: status 失败 — ${e.message}`);
      continue;
    }
    const ds = status.dataset;
    const back = await readDatasetRecord(io, config.registryDir, id);
    const rec = back.ok ? back.record : null;
    const cov = rec && rec.basinCoverage ? Object.values(rec.basinCoverage) : [];
    console.log(`\n### ${id}（${Date.now() - t0} ms）`);
    console.log('  status.timeRange =', JSON.stringify(ds.timeRange), ' coverage =', JSON.stringify(ds.coverage));
    console.log('  status.variables =', ds.variables ? Object.keys(ds.variables).join(', ') : 'null');
    console.log('  落库 basinCoverage 条数 =', cov.length, ' 其中 null =', cov.filter((v) => v === null).length);
    console.log('  落库 timeRange =', JSON.stringify(rec && rec.timeRange));
    if (id === 'camels_us' && rec && rec.basinCoverage) {
      console.log('  落库 02202600 =', JSON.stringify(rec.basinCoverage['02202600']));
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });