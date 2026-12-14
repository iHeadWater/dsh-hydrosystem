// @ts-check
/**
 * CAMELS-CH 的逐流域时间覆盖（specs/11 R27 / TC-11-45..46）。
 *
 * 背景：旧方案抽样读观测 CSV 取交集，被用户否定（脆弱、会骗到全 NaN 流域）。
 * 现改为读**官方逐流域属性** `CAMELS_CH_hydrology_attributes_obs.csv` 的
 * sign_start_date / sign_end_date / sign_number_of_years（水文年），
 * sign=NaN/0 年的流域标「无可用观测期」并排除出包络。register / status 两处落地。
 */

import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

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
 * 官方水文属性表：首行 # 注释 + 表头 + 逐流域 sign_*。
 * 1000 = NaN/0 年（无可用期）；1001 = 晚开始；其余 1981-10-01~2020-09-30/39 年。
 */
function hydrologyAttributes() {
  const rows = IDS.map((id) => {
    if (id === '1000') return `${id},NaN,NaN,0,NaN`
    if (id === '1001') return `${id},1996-10-01,2018-09-30,22,1.5`
    return `${id},1981-10-01,2020-09-30,39,2.0`
  })
  return '# Hydrological signatures (observation-based).\n'
    + 'gauge_id,sign_start_date,sign_end_date,sign_number_of_years,q_mean\n'
    + rows.join('\n') + '\n'
}

/**
 * 造一份「已解压齐全」的 CAMELS-CH 假发布目录（含官方 sign_* 属性表）。
 * @returns {any}
 */
function camelsChIo() {
  /** @type {Record<string, string>} */
  const files = {}
  for (const name of ATTRIBUTES) {
    files[join(BASE, 'static_attributes', `CAMELS_CH_${name}.csv`)] = 'gauge_id,x\n'
  }
  files[join(BASE, 'static_attributes', 'CAMELS_CH_hydrology_attributes_obs.csv')] = hydrologyAttributes()
  files[join(BASE, 'static_attributes', 'CAMELS_CH_glacier_attributes.csv')] =
    'gauge_id,glacier_area\n' + IDS.map((id) => `${id},0.1`).join('\n') + '\n'
  for (const id of IDS) {
    files[join(SERIES, `CAMELS_CH_obs_based_${id}.csv`)] =
      'date,discharge_vol(m3/s),discharge_spec(mm/d)\n1981-10-01,1.2,0.9\n2020-09-30,2.4,1.8\n'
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

describe('CAMELS-CH 登记用官方 sign_* 推导覆盖（TC-11-45）', () => {
  it('register_local 落库 timeRange=官方包络，basinCoverage 逐流域，NaN 流域排除', async () => {
    const io = camelsChIo()
    const result = await handleDatasetAction(
      { action: 'register_local', id: 'camels_ch', path: join(DATASETS_DIR, 'camels_ch') },
      { config: makeConfig(), io },
    )
    // 包络 = 可用流域 min start / max end（水文年），不是 raw 文件的 1981-01-01~2020-12-31
    assert.deepEqual(result.registered.timeRange, ['1981-10-01', '2020-09-30'])
    assert.deepEqual(result.registered.coverage, { coveredBasins: 330, unusableBasins: 1 })
    const record = JSON.parse(String(io.files.get(datasetRecordPath(REGISTRY_DIR, 'camels_ch'))))
    assert.deepEqual(record.timeRange, ['1981-10-01', '2020-09-30'])
    assert.equal(record.basinCount, 331)
    assert.deepEqual(record.basinCoverage['1009'], { start: '1981-10-01', end: '2020-09-30', source: 'official', usableYears: 39 })
    assert.deepEqual(record.basinCoverage['1001'], { start: '1996-10-01', end: '2018-09-30', source: 'official', usableYears: 22 })
    assert.equal(record.basinCoverage['1000'], null)
  })
})

describe('CAMELS-CH status 缺失时补推导并写回（TC-11-46）', () => {
  it('老登记表缺 timeRange/basinCoverage 时，status 用官方属性补推导并写回', async () => {
    const io = camelsChIo()
    io.files.set(datasetRecordPath(REGISTRY_DIR, 'camels_ch'), JSON.stringify({
      schemaVersion: 1, id: 'camels_ch', kind: 'public', reader: 'camels_ch',
      path: join(DATASETS_DIR, 'camels_ch'), timeUnits: ['1D'], basinCount: 331,
      timeRange: null, layoutVerified: true,
    }))
    const result = await handleDatasetAction({ action: 'status', id: 'camels_ch' }, { config: makeConfig(), io })
    assert.deepEqual(result.dataset.timeRange, ['1981-10-01', '2020-09-30'])
    assert.deepEqual(result.dataset.coverage, { coveredBasins: 330, unusableBasins: 1 })
    assert.ok(result.hints.some((hint) => hint.includes('已推导时间覆盖 1981-10-01~2020-09-30') && hint.includes('官方逐流域属性')))
    const record = JSON.parse(String(io.files.get(datasetRecordPath(REGISTRY_DIR, 'camels_ch'))))
    assert.deepEqual(record.timeRange, ['1981-10-01', '2020-09-30'])
    assert.equal(record.basinCoverage['1000'], null)
  })

  it('status 如实展示观测变量（无 PET），不判定能否率定', async () => {
    const io = camelsChIo()
    await handleDatasetAction(
      { action: 'register_local', id: 'camels_ch', path: join(DATASETS_DIR, 'camels_ch') },
      { config: makeConfig(), io },
    )
    const result = await handleDatasetAction({ action: 'status', id: 'camels_ch' }, { config: makeConfig(), io })
    assert.ok(result.dataset.variables)
    assert.equal(result.dataset.variables['discharge_vol'], 'm3/s')
    assert.equal('potential_evapotranspiration' in result.dataset.variables, false)
  })

  it('覆盖已在登记表、只缺变量时，status 也要把变量写回登记表（回归：变量曾只回返回体不落库）', async () => {
    const io = camelsChIo()
    // 模拟 R27 之前登记的老记录：timeRange/basinCoverage 已有，variables 仍是 null。
    io.files.set(datasetRecordPath(REGISTRY_DIR, 'camels_ch'), JSON.stringify({
      schemaVersion: 1, id: 'camels_ch', kind: 'public', reader: 'camels_ch',
      path: join(DATASETS_DIR, 'camels_ch'), timeUnits: ['1D'], basinCount: 331,
      timeRange: ['1981-10-01', '2020-09-30'],
      basinCoverage: { '1009': { start: '1981-10-01', end: '2020-09-30', source: 'official', usableYears: 39 } },
      variables: null, layoutVerified: true,
    }))
    const result = await handleDatasetAction({ action: 'status', id: 'camels_ch' }, { config: makeConfig(), io })
    assert.equal(result.dataset.variables['discharge_vol'], 'm3/s')
    // 关键：list/面板快照只读登记表，所以变量必须真的落库，而不是只出现在本次返回体。
    const record = JSON.parse(String(io.files.get(datasetRecordPath(REGISTRY_DIR, 'camels_ch'))))
    assert.ok(record.variables, '变量必须写回登记表')
    assert.equal(record.variables['discharge_vol'], 'm3/s')
    assert.equal('potential_evapotranspiration' in record.variables, false)
    // 覆盖已在，不应被这次写回弄丢。
    assert.deepEqual(record.timeRange, ['1981-10-01', '2020-09-30'])
    assert.equal(record.basinCoverage['1009'].usableYears, 39)
  })
})