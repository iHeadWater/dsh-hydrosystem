// @ts-check
/**
 * CAMELS-CH 的时间覆盖补扫（specs/11 R26）。
 *
 * 背景：`datasetTimeMetadata()` 只对 camels_us 有静态时间表；CAMELS-CH 的登记表
 * 因此长期是 `timeRange: null`，面板只能显示「未知」，率定向导也拿不到默认时间窗。
 * 现在改为抽样读若干流域的观测 CSV 取**交集**，并在 register / status 两处落地。
 */

import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import { camelsChTimeRange } from '../../src/data/camels-ch.js'
import { handleDatasetAction } from '../../src/packages/hydrodataset/tools/dataset.logic.js'
import { datasetRecordPath } from '../../src/data/registry.js'
import { createFakeIo } from '../support/fake-io.mjs'

const DATASETS_DIR = resolve('/home/u', 'hydrosystem', 'dataset')
const REGISTRY_DIR = resolve('/home/u', 'hydrosystem', 'registry')
const BASE = join(DATASETS_DIR, 'camels_ch', 'CAMELS_CH', 'camels_ch', 'camels_ch')
const SERIES = join(BASE, 'timeseries', 'observation_based')
const IDS = Array.from({ length: 331 }, (_, i) => String(1000 + i))

const ATTRIBUTES = [
  'climate_attributes_obs', 'geology_attributes', 'glacier_attributes',
  'humaninfluence_attributes', 'hydrogeology_attributes', 'hydrology_attributes_obs',
  'landcover_attributes', 'soil_attributes', 'topographic_attributes',
]

/**
 * 一份观测 CSV。
 * @param {string} start
 * @param {string} end
 */
function observationCsv(start, end) {
  return 'date,discharge_vol(m3/s),discharge_spec(mm/d)\n'
    + `${start},NaN,NaN\n${start},1.2,0.9\n${end},2.4,1.8\n`
}

/**
 * 造一份「已解压齐全」的 CAMELS-CH 假发布目录。
 * @param {{ranges?: Record<string, [string, string]>}} [options]
 * @returns {any}
 */
function camelsChIo(options = {}) {
  /** @type {Record<string, string>} */
  const files = {}
  for (const name of ATTRIBUTES) {
    files[join(BASE, 'static_attributes', `CAMELS_CH_${name}.csv`)] = 'gauge_id,x\n'
  }
  files[join(BASE, 'static_attributes', 'CAMELS_CH_glacier_attributes.csv')] =
    'gauge_id,glacier_area\n' + IDS.map((id) => `${id},0.1`).join('\n') + '\n'
  for (const [id, range] of Object.entries(options.ranges ?? {})) {
    files[join(SERIES, `CAMELS_CH_obs_based_${id}.csv`)] = observationCsv(range[0], range[1])
  }
  for (const id of IDS) {
    const key = join(SERIES, `CAMELS_CH_obs_based_${id}.csv`)
    files[key] ??= observationCsv('1981-01-01', '2020-12-31')
  }
  for (const ext of ['shp', 'shx', 'dbf', 'prj']) {
    files[join(BASE, 'catchment_delineations', `CAMELS_CH_catchments.${ext}`)] = 'x'
  }
  return createFakeIo({
    dirs: [DATASETS_DIR, REGISTRY_DIR, join(DATASETS_DIR, 'camels_ch'), BASE, SERIES],
    files,
    nowMs: Date.parse('2026-12-12T08:00:00.000Z'),
  })
}

/** @returns {any} */
function makeConfig() {
  return { datasetsDir: DATASETS_DIR, registryDir: REGISTRY_DIR, installTimeoutMs: 60_000 }
}

describe('camelsChTimeRange：抽样取交集（TC-11-45）', () => {
  it('所有流域一致时直接给出同一个窗口', async () => {
    const io = camelsChIo()
    const span = await camelsChTimeRange(io, BASE, IDS)
    assert.deepEqual(span?.timeRange, ['1981-01-01', '2020-12-31'])
    assert.equal(span?.uniform, true)
    assert.equal(span?.sampled, 7)
  });

  it('起止不一致时取交集（最晚的开始 + 最早的结束），并标记 uniform=false', async () => {
    const io = camelsChIo({ ranges: { '1000': ['1990-01-01', '2020-12-31'] } })
    const span = await camelsChTimeRange(io, BASE, IDS)
    assert.deepEqual(span?.timeRange, ['1990-01-01', '2020-12-31'])
    assert.equal(span?.uniform, false);
  });

  it('一个文件都读不到时返回 null（不编造范围）', async () => {
    const io = createFakeIo({ dirs: [BASE, SERIES] })
    assert.equal(await camelsChTimeRange(io, BASE, IDS), null);
  });

  it('没有可用流域 id 时返回 null', async () => {
    const io = camelsChIo()
    assert.equal(await camelsChTimeRange(io, BASE, []), null);
  });
});

describe('CAMELS-CH 登记与 status 会补上时间范围（TC-11-46）', () => {
  it('register_local 落库时写入 timeRange', async () => {
    const io = camelsChIo()
    const result = await handleDatasetAction(
      { action: 'register_local', id: 'camels_ch', path: join(DATASETS_DIR, 'camels_ch') },
      { config: makeConfig(), io },
    )
    assert.deepEqual(result.registered.timeRange, ['1981-01-01', '2020-12-31']);
    const record = JSON.parse(String(io.files.get(datasetRecordPath(REGISTRY_DIR, 'camels_ch'))));
    assert.deepEqual(record.timeRange, ['1981-01-01', '2020-12-31']);
    assert.equal(record.basinCount, 331);
  });

  it('老登记表缺 timeRange 时，status 补扫并写回', async () => {
    const io = camelsChIo();
    io.files.set(datasetRecordPath(REGISTRY_DIR, 'camels_ch'), JSON.stringify({
      schemaVersion: 1, id: 'camels_ch', kind: 'public', reader: 'camels_ch',
      path: join(DATASETS_DIR, 'camels_ch'), timeUnits: ['1D'], basinCount: 331,
      timeRange: null, layoutVerified: true,
    }));
    const result = await handleDatasetAction({ action: 'status', id: 'camels_ch' }, { config: makeConfig(), io });
    assert.deepEqual(result.dataset.timeRange, ['1981-01-01', '2020-12-31']);
    assert.ok(result.hints.some((hint) => hint.includes('已补扫为 1981-01-01~2020-12-31')));
    const record = JSON.parse(String(io.files.get(datasetRecordPath(REGISTRY_DIR, 'camels_ch'))));
    assert.deepEqual(record.timeRange, ['1981-01-01', '2020-12-31']);
  });
});
