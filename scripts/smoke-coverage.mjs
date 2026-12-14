// R27 逐流域覆盖 + 可读变量的真机验证（只读，不写登记表、不下载）。
// 用法：node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-coverage.mjs
import os from 'node:os';
import { createNodeIo } from '../src/bridge/node-io.js';
import { defaultRoots, normalizeConfig } from '../src/config.normalize.js';
import { listDatasetRecords } from '../src/data/registry.js';
import { deriveCoverage, deriveVariables } from '../src/data/coverage.js';

const home = process.env.HOME || os.homedir();
const config = normalizeConfig({ home, env: process.env }, defaultRoots(home));
const io = createNodeIo();

function counts(cov) {
  const vals = Object.values(cov);
  return { total: vals.length, covered: vals.filter((v) => v !== null).length, unusable: vals.filter((v) => v === null).length };
}

async function main() {
  const { items } = await listDatasetRecords(io, config.registryDir);
  const byId = new Map(items.map((r) => [r.id, r]));
  for (const id of ['camels_ch', 'camels_us', 'selfmade-daily', 'selfmade-qc-demo']) {
    const rec = byId.get(id);
    if (!rec) { console.log(`\n### ${id}: 未登记，跳过`); continue; }
    const t0 = Date.now();
    const cov = await deriveCoverage(io, { reader: rec.reader, path: rec.path, timeUnits: rec.timeUnits });
    const vars = await deriveVariables(io, { reader: rec.reader, path: rec.path, timeUnits: rec.timeUnits });
    const ms = Date.now() - t0;
    console.log(`\n### ${id}（reader=${rec.reader}, ${ms} ms）`);
    console.log('  包络 timeRange =', JSON.stringify(cov.timeRange), ' source =', cov.source, ' timeUnits =', JSON.stringify(cov.timeUnits));
    console.log('  流域计数 =', JSON.stringify(counts(cov.basinCoverage)));
    console.log('  hints =', JSON.stringify(cov.hints));
    console.log('  变量 =', vars ? Object.keys(vars).map((k) => `${k}(${vars[k]})`).join(', ') : 'null');
    if (id === 'camels_us') {
      console.log('  02202600 =', JSON.stringify(cov.basinCoverage['02202600']));
      console.log('  02246000 =', JSON.stringify(cov.basinCoverage['02246000']));
    }
    if (id === 'camels_ch') {
      console.log('  2004(应 null) =', JSON.stringify(cov.basinCoverage['2004']));
      console.log('  2009 =', JSON.stringify(cov.basinCoverage['2009']));
      const late = Object.entries(cov.basinCoverage).filter(([, v]) => v && v.start > '1981-10-01').slice(0, 3);
      console.log('  晚开始样例 =', JSON.stringify(late));
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });