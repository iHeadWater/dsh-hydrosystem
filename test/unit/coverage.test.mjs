// @ts-check
/**
 * `data/coverage.js` 单测（specs/11 R27 / TC-24-*）。
 *
 * 全部用内存假 io 跑，不碰真实文件系统。覆盖三条来源：
 *   - CAMELS-CH 官方 sign_*（含 NaN → 无可用期）；
 *   - CAMELS-US 全量空格分列扫描（-999 / QC=M 缺测）；
 *   - 自制 CSV 全量扫描（坏流域不进包络）。
 * 以及 deriveVariables 的三种来源与「数据侧不判定能否率定」。
 */

import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import { deriveCoverage, deriveVariables } from '../../src/data/coverage.js'
import { createFakeIo } from '../support/fake-io.mjs'

const ROOT = resolve('/home/u', 'hydrosystem', 'dataset')
const CH_BASE = join(ROOT, 'camels_ch', 'CAMELS_CH', 'camels_ch', 'camels_ch')
const US_FLOW = join(ROOT, 'camels_us', 'CAMELS_US', 'basin_timeseries_v1p2_metForcing_obsFlow',
  'basin_dataset_public_v1p2', 'usgs_streamflow')

/**
 * CAMELS-CH 官方属性表（首行 # 注释 + 表头 + 数据）。
 * 2009 可用 39 年；2004 sign=NaN/0 年（无可用期）；2007 晚开始。
 */
const CH_ATTR = [
  '# Hydrological signatures calculated with observation-based data.',
  'gauge_id,sign_start_date,sign_end_date,sign_number_of_years,q_mean',
  '2004,NaN,NaN,0,NaN',
  '2007,1996-10-01,2018-09-30,22,1.5',
  '2009,1981-10-01,2020-09-30,39,2.0',
].join('\n')

const CH_OBS_HEADER = 'date,discharge_vol(m3/s),discharge_spec(mm/d),waterlevel(m),precipitation(mm/d),temperature_mean(degC),swe(mm)'

function chIo() {
  return createFakeIo({
    files: {
      [join(CH_BASE, 'static_attributes', 'CAMELS_CH_hydrology_attributes_obs.csv')]: CH_ATTR,
      [join(CH_BASE, 'timeseries', 'observation_based', 'CAMELS_CH_obs_based_2009.csv')]:
        CH_OBS_HEADER + '\n1981-10-01,1,1,1,1,1,1\n',
    },
  })
}

/**
 * 造一个 US 流文件：空格分列 gage YYYY MM DD value QC。
 * @param {string} gage
 * @param {string[]} rows 每行 'YYYY MM DD value QC'
 */
function usFile(gage, rows) {
  return rows.map((row) => `${gage} ${row}`).join('\n') + '\n'
}

function usIo() {
  return createFakeIo({
    files: {
      // 02246000：首末有效日 1980-01-01 ~ 1980-01-03，尾部 -999 不算
      [join(US_FLOW, '02', '02246000_streamflow_qc.txt')]: usFile('02246000', [
        '1980 01 01   130.00 A',
        '1980 01 02   110.00 A',
        '1980 01 03    98.00 A',
        '1980 01 04   -999.00 M',
      ]),
      // 02202600：晚开始 1980-02-14
      [join(US_FLOW, '02', '02202600_streamflow_qc.txt')]: usFile('02202600', [
        '1980 01 01   -999.00 M',
        '1980 02 14    50.00 A',
        '1980 02 15    60.00 A',
      ]),
      // 09999999：全缺测 → 无可用期
      [join(US_FLOW, '09', '09999999_streamflow_qc.txt')]: usFile('09999999', [
        '1980 01 01   -999.00 M',
        '1980 01 02   -999.00 M',
      ]),
    },
  })
}

function selfmadeIo() {
  const root = join(ROOT, 'my-basins')
  return createFakeIo({
    files: {
      [join(root, 'timeseries', '1D', 'b1.csv')]: 'time,flow\n2001-01-01,1.5\n2001-12-31,2.5\n',
      [join(root, 'timeseries', '1D', 'b2.csv')]: 'time,flow\n2002-03-01,1.2\n2003-06-30,2.2\n',
      // b3：日期解析不了 → 无可用期
      [join(root, 'timeseries', '1D', 'b3.csv')]: 'time,flow\nnot-a-date,1\nalso-bad,2\n',
      [join(root, 'timeseries', '1D_units_info.json')]: '{ "flow": "mm/d", "precipitation": "mm/d" }',
    },
  })
}

describe('coverage：CAMELS-CH 官方逐流域时段（TC-24-01..03）', () => {
  it('TC-24-01 读官方 sign_*，NaN 流域 coverage=null 且不进包络', async () => {
    const result = await deriveCoverage(chIo(), { reader: 'camels_ch', path: join(ROOT, 'camels_ch') })
    assert.equal(result.source, 'official')
    assert.deepEqual(result.basinCoverage['2009'], { start: '1981-10-01', end: '2020-09-30', source: 'official', usableYears: 39 })
    assert.deepEqual(result.basinCoverage['2007'], { start: '1996-10-01', end: '2018-09-30', source: 'official', usableYears: 22 })
    assert.equal(result.basinCoverage['2004'], null)
    // 包络 = 可用流域的 min start / max end（2004 不参与）
    assert.deepEqual(result.timeRange, ['1981-10-01', '2020-09-30'])
    assert.ok(result.hints.some((hint) => hint.includes('1 个流域') && hint.includes('无完整可用观测年')))
  })

  it('TC-24-02 官方属性表读不到 → 空覆盖 + 告警，不编范围', async () => {
    const io = createFakeIo({ files: {} })
    const result = await deriveCoverage(io, { reader: 'camels_ch', path: join(ROOT, 'camels_ch') })
    assert.deepEqual(result.basinCoverage, {})
    assert.equal(result.timeRange, null)
    assert.ok(result.hints.length > 0)
  })

  it('TC-24-03 CH 时间步长声明为 1D', async () => {
    const result = await deriveCoverage(chIo(), { reader: 'camels_ch', path: join(ROOT, 'camels_ch') })
    assert.deepEqual(result.timeUnits, ['1D'])
  })
})

describe('coverage：CAMELS-US 全量扫描（TC-24-04..06）', () => {
  it('TC-24-04 首末有效日，-999/QC=M 不算；包络取 min/max', async () => {
    const result = await deriveCoverage(usIo(), { reader: 'camels_us', path: join(ROOT, 'camels_us') })
    assert.equal(result.source, 'scan')
    assert.deepEqual(result.basinCoverage['02246000'], { start: '1980-01-01', end: '1980-01-03', source: 'scan' })
    assert.deepEqual(result.basinCoverage['02202600'], { start: '1980-02-14', end: '1980-02-15', source: 'scan' })
    assert.deepEqual(result.timeRange, ['1980-01-01', '1980-02-15'])
  })

  it('TC-24-05 全缺测流域 coverage=null，不进包络', async () => {
    const result = await deriveCoverage(usIo(), { reader: 'camels_us', path: join(ROOT, 'camels_us') })
    assert.equal(result.basinCoverage['09999999'], null)
    assert.ok(result.hints.some((hint) => hint.includes('1 个流域') && hint.includes('没有有效径流')))
  })

  it('TC-24-06 US 时间步长声明为 1D', async () => {
    const result = await deriveCoverage(usIo(), { reader: 'camels_us', path: join(ROOT, 'camels_us') })
    assert.deepEqual(result.timeUnits, ['1D'])
  })
})

describe('coverage：自制 CSV 全量扫描（TC-24-07..09）', () => {
  it('TC-24-07 逐流域首末日期，包络 min start / max end', async () => {
    const result = await deriveCoverage(selfmadeIo(), { reader: 'selfmade', path: join(ROOT, 'my-basins'), timeUnits: ['1D'] })
    assert.deepEqual(result.basinCoverage['b1'], { start: '2001-01-01', end: '2001-12-31', source: 'scan' })
    assert.deepEqual(result.basinCoverage['b2'], { start: '2002-03-01', end: '2003-06-30', source: 'scan' })
    assert.deepEqual(result.timeRange, ['2001-01-01', '2003-06-30'])
  })

  it('TC-24-08 坏流域（日期解析不了）coverage=null，不带歪包络', async () => {
    const result = await deriveCoverage(selfmadeIo(), { reader: 'selfmade', path: join(ROOT, 'my-basins'), timeUnits: ['1D'] })
    assert.equal(result.basinCoverage['b3'], null)
    assert.deepEqual(result.timeRange, ['2001-01-01', '2003-06-30'])
    assert.ok(result.hints.some((hint) => hint.includes('1 个流域') && hint.includes('没有可解析日期')))
  })

  it('TC-24-09 没有任何可用流域 → timeRange=null', async () => {
    const root = join(ROOT, 'empty')
    const io = createFakeIo({ files: { [join(root, 'timeseries', '1D', 'x.csv')]: 'time,flow\nbad,1\n' } })
    const result = await deriveCoverage(io, { reader: 'selfmade', path: root, timeUnits: ['1D'] })
    assert.equal(result.timeRange, null)
  })
})

describe('coverage：可读变量（TC-24-10..13）', () => {
  it('TC-24-10 CH 读观测表头 name(unit)，跳过 date，如实无 PET', async () => {
    const variables = await deriveVariables(chIo(), { reader: 'camels_ch', path: join(ROOT, 'camels_ch') })
    assert.ok(variables)
    assert.equal(variables['discharge_vol'], 'm3/s')
    assert.equal(variables['precipitation'], 'mm/d')
    assert.equal(variables['swe'], 'mm')
    assert.equal('date' in variables, false)
    assert.equal('potential_evapotranspiration' in variables, false)
  })

  it('TC-24-11 US 声明 forcing+streamflow+PET/ET', async () => {
    const variables = await deriveVariables(usIo(), { reader: 'camels_us', path: join(ROOT, 'camels_us') })
    assert.ok(variables)
    assert.equal(variables['streamflow'], 'mm/d')
    assert.equal(variables['potential_evapotranspiration'], 'mm/d')
    assert.equal(variables['precipitation'], 'mm/d')
  })

  it('TC-24-12 自制读 units_info.json', async () => {
    const variables = await deriveVariables(selfmadeIo(), { reader: 'selfmade', path: join(ROOT, 'my-basins'), timeUnits: ['1D'] })
    assert.deepEqual(variables, { flow: 'mm/d', precipitation: 'mm/d' })
  })

  it('TC-24-13 读不到任何变量来源 → null（不编造）', async () => {
    const io = createFakeIo({ files: {} })
    assert.equal(await deriveVariables(io, { reader: 'camels_ch', path: join(ROOT, 'camels_ch') }), null)
    assert.equal(await deriveVariables(io, { reader: 'selfmade', path: join(ROOT, 'none'), timeUnits: ['1D'] }), null)
  })
})