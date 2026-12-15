// @ts-check
/**
 * `hydro_dataset` 纯逻辑单测（specs/11 TC-11-*）。
 *
 * 全部用内存假 io（`test/support/fake-io.mjs`）跑，不碰真实文件系统、不起子进程。
 * `download` 的 Python 调用用假的 `invoke`，只断言"传了什么、拿到什么"。
 */

import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import {
  DATASET_ACTIONS,
  DATASET_CONCURRENCY,
  handleDatasetAction,
} from '../../src/packages/hydrodataset/tools/dataset.logic.js'
import { datasetOrigin, datasetRecordPath, readDatasetRecord } from '../../src/data/registry.js'
import { createFakeIo, writeCount } from '../support/fake-io.mjs'

const DATASETS_DIR = resolve('/home/u', 'hydrosystem', 'dataset')
const REGISTRY_DIR = resolve('/home/u', 'hydrosystem', 'registry')

/**
 * 最小配置（只有登记动作会用到的字段）。
 * @returns {any}
 */
function makeConfig() {
  return { datasetsDir: DATASETS_DIR, registryDir: REGISTRY_DIR, installTimeoutMs: 60_000 }
}

/**
 * 造一个「自制数据集目录已就绪」的假 io。
 * @param {Record<string, unknown>} [extra]
 * @returns {any}
 */
function selfmadeIo(extra = {}) {
  const root = join(DATASETS_DIR, 'my-basins')
  return createFakeIo({
    dirs: [DATASETS_DIR, REGISTRY_DIR, root, join(root, 'attributes'), join(root, 'timeseries'), join(root, 'timeseries', '1D')],
    files: {
      [join(root, 'attributes', 'attributes.csv')]: 'basin_id,area\nb1,120.5\nb2,85\n',
      // attributes 里每个 basin 都要有同名 CSV：上游按属性表批量加载，
      // 缺一个就整批 FileNotFoundError（specs/11 R20）。
      [join(root, 'timeseries', '1D', 'b1.csv')]: 'time,flow\n2020-01-01,1.5\n2020-01-02,2.5\n',
      [join(root, 'timeseries', '1D', 'b2.csv')]: 'time,flow\n2020-01-01,1.2\n2020-01-02,2.2\n',
      // units info 是就绪的必要条件（上游 UNIT_FILES 为空会 StopIteration）
      [join(root, 'timeseries', '1D_units_info.json')]: '{ "flow": "mm/d" }',
      .../** @type {Record<string, string>} */ (extra.files ?? {}),
    },
    json: /** @type {Record<string, unknown>} */ (extra.json ?? {}),
    nowMs: Date.parse('2026-01-02T03:04:05.000Z'),
  })
}

/**
 * 统一入口，少写样板。
 * @param {any} io
 * @param {Record<string, unknown>} args
 * @param {Record<string, unknown>} [extraDeps]
 * @returns {Promise<any>}
 */
function run(io, args, extraDeps = {}) {
  return handleDatasetAction(args, { config: makeConfig(), io, ...extraDeps })
}

describe('hydro_dataset：action 契约（TC-11-01）', () => {
  it('管理和核查 action 的并发标记齐全', () => {
    assert.deepEqual([...DATASET_ACTIONS], ['register_local', 'download', 'create_template', 'list', 'status', 'remove',
      'size', 'basin_map', 'check_integrity', 'check_usability'])
    for (const action of DATASET_ACTIONS) {
      assert.equal(typeof DATASET_CONCURRENCY[action], 'boolean', `${action} 缺并发标记`)
    }
  })

  it('list / status / size 可并发', () => {
    assert.equal(DATASET_CONCURRENCY.list, true)
    assert.equal(DATASET_CONCURRENCY.status, true)
    assert.equal(DATASET_CONCURRENCY.size, true)
    for (const action of ['register_local', 'download', 'create_template', 'remove']) {
      assert.equal(DATASET_CONCURRENCY[action], false, `${action} 不应标可并发`)
    }
  })

  it('未知 action 报 INVALID_INPUT 并列出可用值', async () => {
    const io = selfmadeIo()
    await assert.rejects(
      () => run(io, { action: 'register' }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(String(error.details?.hint), /register_local/, 'hint 必须列出可用 action')
        assert.equal(io.ops.filter((op) => op.op === 'writeFile').length, 0, '校验失败不得写盘')
        return true
      },
    )
  })

  it('缺 action 同样报 INVALID_INPUT', async () => {
    const io = selfmadeIo()
    await assert.rejects(() => run(io, {}), /未知 action/)
  })
})

describe('hydro_dataset.register_local：路径与参数校验（TC-11-02…06）', () => {
  it('TC-11-06a 不声明步长时按目录实际步长登记（用户不该被要求声明数据自带的属性）', async () => {
    const io = selfmadeIo()
    const result = await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins') })
    assert.deepEqual(result.registered.timeUnits, ['1D'])
  })

  it('TC-11-06a2 timeseries 里一个已知步长都没有 → INVALID_INPUT 且提示可用步长', async () => {
    const io = selfmadeIo()
    // 只留一个上游不认识的步长目录：自动识别无从下手，这时才该要求用户说明。
    await io.fs.rm(join(DATASETS_DIR, 'my-basins', 'timeseries', '1D'), { recursive: true })
    await io.fs.mkdir(join(DATASETS_DIR, 'my-basins', 'timeseries', '7D'), { recursive: true })
    await assert.rejects(
      () => run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins') }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /timeUnit/)
        assert.match(String(error.details?.hint), /1D/)
        return true
      },
    )
  })

  it('TC-11-06b 一个目录里有多个步长：timeUnits 数组全部登记', async () => {
    const io = selfmadeIo()
    // fixture 只有 timeseries/1D；声明的 3h 不存在 → 仍登记成功，但必须在 missing 里点名，
    // 否则用户以为 3h 也能读（真机事故：只登记一个步长，另一个步长读取报空）。
    const result = await run(io, {
      action: 'register_local',
      id: 'my-basins',
      reader: 'selfmade',
      path: join(DATASETS_DIR, 'my-basins'),
      timeUnits: ['1D', '3h', '1D'],
    })
    assert.deepEqual(result.registered.timeUnits, ['1D', '3h'], '去重且保持用户给的顺序')
    assert.equal(result.registered.ready, false)
    assert.ok(
      result.registered.missing.some((item) => String(item).includes('3h')),
      `missing 里要点名 3h：${JSON.stringify(result.registered.missing)}`,
    )
    assert.ok(
      result.registered.missing.some((item) => String(item).includes('1D') === false),
      '1D 是齐的，不该出现在 missing 里',
    )
  })

  it('TC-11-06c timeUnits 与 timeUnit 同时给 → 按并集', async () => {
    const io = selfmadeIo()
    const result = await run(io, {
      action: 'register_local',
      id: 'my-basins',
      reader: 'selfmade',
      path: join(DATASETS_DIR, 'my-basins'),
      timeUnit: '1D',
      timeUnits: ['3h'],
    })
    assert.deepEqual(result.registered.timeUnits.slice().sort(), ['1D', '3h'].sort())
  })

  it('TC-11-06d timeUnits 不是数组 → INVALID_INPUT', async () => {
    const io = selfmadeIo()
    await assert.rejects(
      () => run(io, {
        action: 'register_local',
        id: 'my-basins',
        reader: 'selfmade',
        path: join(DATASETS_DIR, 'my-basins'),
        timeUnits: '1D',
      }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /timeUnits 必须是数组/)
        return true
      },
    )
  })

  it('timeUnit 大小写敏感（1d 不合法，必须是 1D）', async () => {
    const io = selfmadeIo()
    await assert.rejects(
      () => run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1d' }),
      /timeUnit "1d" 不合法/,
    )
  })

  it('相对路径 → INVALID_INPUT（登记表只记绝对路径）', async () => {
    const io = selfmadeIo()
    await assert.rejects(
      () => run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: 'my-basins', timeUnit: '1D' }),
      /必须是绝对路径/,
    )
  })

  it('路径不存在 → INVALID_INPUT 且不创建目录', async () => {
    const io = selfmadeIo()
    const ghost = join(DATASETS_DIR, 'ghost')
    await assert.rejects(
      () => run(io, { action: 'register_local', id: 'ghost', reader: 'selfmade', path: ghost, timeUnit: '1D' }),
      /不存在/,
    )
    assert.equal(await io.fs.exists(ghost), false, '登记不得顺手 mkdir')
  })

  it('路径是文件 → INVALID_INPUT 说清是文件', async () => {
    const io = selfmadeIo()
    const file = join(DATASETS_DIR, 'a.csv')
    io.files.set(file, 'time,flow\n')
    await assert.rejects(
      () => run(io, { action: 'register_local', id: 'a-file', reader: 'selfmade', path: file, timeUnit: '1D' }),
      /是文件/,
    )
  })

  it('id 不合法不静默规范化', async () => {
    const io = selfmadeIo()
    await assert.rejects(
      () => run(io, { action: 'register_local', id: 'My Data!', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /小写字母/)
        return true
      },
    )
  })

  it('自制数据集缺 reader → INVALID_INPUT 并列出可用 reader', async () => {
    const io = selfmadeIo()
    await assert.rejects(
      () => run(io, { action: 'register_local', id: 'my-basins', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' }),
      (error) => {
        assert.match(error.message, /reader/)
        assert.match(String(error.details?.hint), /selfmade/)
        return true
      },
    )
  })

  it('未知 reader → INVALID_INPUT', async () => {
    const io = selfmadeIo()
    await assert.rejects(
      () => run(io, { action: 'register_local', id: 'my-basins', reader: 'nope', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' }),
      /未知的 reader "nope"/,
    )
  })
})

describe('hydro_dataset.register_local：登记结果（TC-11-07…12）', () => {
  it('登记自制数据集：写登记表、kind 派生为 selfmade、timeUnits 落数组', async () => {
    const io = selfmadeIo()
    const result = await run(io, {
      action: 'register_local',
      id: 'my-basins',
      reader: 'selfmade',
      path: join(DATASETS_DIR, 'my-basins'),
      timeUnit: '1D',
    })

    assert.equal(result.action, 'register_local')
    assert.equal(result.registered.id, 'my-basins')
    assert.equal(result.registered.kind, 'selfmade')
    assert.deepEqual(result.registered.timeUnits, ['1D'])
    assert.equal(result.registered.ready, true, 'attributes 表头齐全 + timeseries 存在应算就绪')

    const record = await readDatasetRecord(io, REGISTRY_DIR, 'my-basins')
    assert.equal(record.ok, true)
    assert.deepEqual(record.record.timeUnits, ['1D'])
    assert.equal(record.record.kind, 'selfmade')
    assert.equal(record.record.path, join(DATASETS_DIR, 'my-basins'))
    assert.equal(record.record.createdAt, '2026-01-02T03:04:05.000Z')
    // TC-11-31：登记时顺带落元信息——`timeRange` 是 DataSpec 第三形态物化时的默认时间窗，
    // 用户省略 input.timeRange 就靠它；不扫的话物化只能报错（specs/12 §2.4）。
    assert.equal(record.record.basinCount, 2, 'basinCount 由 attributes.csv 行数得到')
    assert.deepEqual(record.record.timeRange, ['2020-01-01', '2020-01-02'], 'timeRange 由首个 CSV 首末行得到')
    assert.deepEqual(record.record.variables, { flow: 'mm/d' }, 'variables 来自 units info')
    assert.deepEqual(result.registered.timeRange, ['2020-01-01', '2020-01-02'], '返回值也带上刚扫到的范围')
  })

  it('attributes.csv 缺 area 列 → ready:false 且 hint 指明列名，但登记仍写入', async () => {
    const root = join(DATASETS_DIR, 'bad')
    const io = createFakeIo({
      dirs: [DATASETS_DIR, REGISTRY_DIR, root, join(root, 'attributes'), join(root, 'timeseries'), join(root, 'timeseries', '1D')],
      files: { [join(root, 'attributes', 'attributes.csv')]: 'basin_id,precip\nb1,1\n' },
    })
    const result = await run(io, { action: 'register_local', id: 'bad', reader: 'selfmade', path: root, timeUnit: '1D' })
    assert.equal(result.registered.ready, false)
    assert.ok(result.hints.some((hint) => hint.includes('area')), `hints 应提到 area，实际：${result.hints.join(' | ')}`)
    const record = await readDatasetRecord(io, REGISTRY_DIR, 'bad')
    assert.equal(record.ok, true, '登记仍应成功：就绪是诊断信息，不是门禁')
  })

  it('自制数据集缺 timeseries/ → ready:false', async () => {
    const root = join(DATASETS_DIR, 'no-ts')
    const io = createFakeIo({
      dirs: [DATASETS_DIR, REGISTRY_DIR, root, join(root, 'attributes')],
      files: { [join(root, 'attributes', 'attributes.csv')]: 'basin_id,area\nb1,1\n' },
    })
    const result = await run(io, { action: 'register_local', id: 'no-ts', reader: 'selfmade', path: root, timeUnit: '1D' })
    assert.equal(result.registered.ready, false)
    assert.ok(result.hints.some((hint) => hint.includes('timeseries')))
  })

  it('TC-11-45 公开数据集的空目录不能报 ready:true（否则用户在错路径上收到"就绪"）', async () => {
    const emptyRoot = join(DATASETS_DIR, 'caravan')
    // 只有目录本身、里面一个条目都没有 —— 用户把路径指错了（或下载没解压）
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR, emptyRoot] })
    const result = await run(io, { action: 'register_local', id: 'caravan', path: emptyRoot })
    assert.equal(result.registered.ready, false, '空目录不代表数据可用')
    assert.ok(
      result.registered.missing.some((item) => item.includes('空的')),
      `missing 必须点名"目录是空的"，实际：${JSON.stringify(result.registered.missing)}`,
    )
    assert.ok(
      result.hints.some((hint) => hint.includes('下载') || hint.includes('解压')),
      'hint 要说明怎么补齐（下载/解压/换路径）',
    )
  })

  it('公开别名可省 path，默认 <datasetsDir>/<id>，且不 mkdir', async () => {
    const publicRoot = join(DATASETS_DIR, 'camels_us')
    const io = createFakeIo({
      dirs: [DATASETS_DIR, REGISTRY_DIR, publicRoot, join(publicRoot, 'usgs_streamflow')],
    })
    const result = await run(io, { action: 'register_local', id: 'camels_us' })
    assert.equal(result.registered.path, join(DATASETS_DIR, 'camels_us'))
    assert.equal(result.registered.kind, 'public')
    assert.equal(result.registered.ready, false, '有文件但未命中已知发行布局时不能报就绪')

    const ghostIo = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    await assert.rejects(
      () => run(ghostIo, { action: 'register_local', id: 'camels_us' }),
      (error) => {
        assert.match(error.message, /不存在/)
        return true
      },
    )
    assert.equal(await ghostIo.fs.exists(join(DATASETS_DIR, 'camels_us')), false, '缺目录时不得自动创建')
  })

  it('公开别名指定了别的 reader → INVALID_INPUT', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR, join(DATASETS_DIR, 'camels_us')] })
    await assert.rejects(
      () => run(io, { action: 'register_local', id: 'camels_us', reader: 'selfmade' }),
      /reader 必须留空/,
    )
  })

  it('重复登记 → 警告并保留 createdAt', async () => {
    const io = selfmadeIo()
    await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' })
    const first = await readDatasetRecord(io, REGISTRY_DIR, 'my-basins')

    const laterIo = io
    laterIo.now = () => Date.parse('2026-02-02T00:00:00.000Z')
    const second = await run(laterIo, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' })

    assert.ok(second.warnings.some((warn) => warn.includes('已更新已有登记')))
    const record = await readDatasetRecord(laterIo, REGISTRY_DIR, 'my-basins')
    assert.equal(record.ok, true)
    assert.equal(record.record.createdAt, first.ok === true ? first.record.createdAt : undefined, 'createdAt 必须保留')
    assert.equal(record.record.updatedAt, '2026-02-02T00:00:00.000Z')
  })

  it('登记表损坏时警告并覆盖，而不是静默失败', async () => {
    const io = selfmadeIo()
    io.files.set(datasetRecordPath(REGISTRY_DIR, 'my-basins'), '{ not json')
    const result = await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' })
    assert.ok(result.warnings.some((warn) => warn.includes('损坏')), `warnings：${result.warnings.join(' | ')}`)
    const record = await readDatasetRecord(io, REGISTRY_DIR, 'my-basins')
    assert.equal(record.ok, true)
  })

  it('登记表目录不可写 → INTERNAL（不是 INVALID_INPUT）', async () => {
    const io = selfmadeIo()
    io.fs.writeFile = async () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    }
    await assert.rejects(
      () => run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' }),
      (error) => {
        assert.equal(error.code, 'INTERNAL')
        assert.match(error.message, /registry/)
        return true
      },
    )
  })
})

describe('hydro_dataset.create_template（TC-11-13…15）', () => {
  it('生成 attributes.csv 与 timeseries/<unit>/，预填 basins 行', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    const target = join(DATASETS_DIR, 'new-set')
    const result = await run(io, { action: 'create_template', path: target, timeUnit: '1D', basins: ['b1', 'b2'] })

    assert.equal(result.action, 'create_template')
    assert.equal(result.rows, 2)
    assert.ok(io.dirs.has(join(target, 'attributes')))
    assert.ok(io.dirs.has(join(target, 'timeseries', '1D')))
    const csv = String(io.files.get(join(target, 'attributes', 'attributes.csv')))
    assert.equal(csv.split(/\r?\n/, 1)[0], 'basin_id,area')
    assert.match(csv, /b1,/)
    assert.match(csv, /b2,/)
    assert.equal(result.registered, undefined)
  })

  it('TC-11-26 必须生成 timeseries/<unit>_units_info.json（否则上游根本读不了）', async () => {
    // 真机证据（2026-11-30）：只有 attributes.csv + timeseries/1D/ 的骨架，
    // 上游 `SelfMadeHydroDataset.read_ts_xrdataset(...)` 报
    //   StopIteration（data_source.py:440 `next(... UNIT_FILES ...)`）
    // 因为 set_data_source_describe() 用 glob("timeseries/*_units_info.json") 得到空列表；
    // `read_attr_xrdataset` 则报 IndexError（同处 UNIT_FILES[0]）。
    // 结论：units info 不是可选项，模板必须生成，且单位要跟时间步长对应。
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    const target = join(DATASETS_DIR, 'new-set')
    const result = await run(io, { action: 'create_template', path: target, timeUnit: '1D', basins: ['b1'] })

    const infoPath = join(target, 'timeseries', '1D_units_info.json')
    assert.ok(io.files.has(infoPath), '缺 units info 会让上游读不了这个数据集')
    assert.deepEqual(JSON.parse(String(io.files.get(infoPath))), { flow: 'mm/d' })
    assert.ok(result.structure.includes('timeseries/1D_units_info.json'))
    assert.ok(
      result.hints.some((hint) => hint.includes('units_info')),
      '必须告诉用户 units info 里只登记要用的变量',
    )
  })

  it('TC-11-27 units info 的单位随时间步长变化（1h → mm/h，1M → mm/M）', async () => {
    for (const [unit, expected] of [['1h', 'mm/h'], ['3h', 'mm/3h'], ['8D', 'mm/8d'], ['1M', 'mm/M']]) {
      const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
      const target = join(DATASETS_DIR, `set-${unit}`)
      await run(io, { action: 'create_template', path: target, timeUnit: unit, basins: [] })
      const infoPath = join(target, 'timeseries', `${unit}_units_info.json`)
      assert.deepEqual(JSON.parse(String(io.files.get(infoPath))), { flow: expected }, unit)
    }
  })

  it('TC-11-28 登记缺 units info 的自制数据集 → ready:false 且 hint 点名', async () => {
    const target = join(DATASETS_DIR, 'legacy')
    const io = createFakeIo({
      dirs: [DATASETS_DIR, REGISTRY_DIR, target, join(target, 'attributes'), join(target, 'timeseries'), join(target, 'timeseries', '1D')],
      files: {
        [join(target, 'attributes', 'attributes.csv')]: 'basin_id,area\nb1,10\n',
        [join(target, 'timeseries', '1D', 'b1.csv')]: 'time,flow\n2024-01-01,1.0\n',
      },
    })

    const result = await run(io, {
      action: 'register_local',
      id: 'legacy',
      path: target,
      reader: 'selfmade',
      timeUnit: '1D',
    })
    assert.equal(result.registered.ready, false, '缺 units info 的数据集上游读不了，不能报 ready')
    assert.ok(
      result.hints.some((hint) => hint.includes('units_info')),
      `hint 必须说明缺什么，实际：${JSON.stringify(result.hints)}`,
    )
  })

  it('TC-11-29 basins 里的 id 不能用连字符等上游缓存正则不接受的字符', async () => {
    // 真机证据（2026-11-30）：上游 `_get_batch_files` 用
    //   r"^{prefix}timeseries_{unit}_batch_[A-Za-z0-9_]+_[A-Za-z0-9_]+\.nc$"
    // 匹配缓存文件名。流域 id 含 "-" 时缓存写出来叫 `..._batch_basin-a_basin-b.nc`，
    // 正则匹配不上 → read_ts_xrdataset 静默返回**空 Dataset**（不报错）。
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    await assert.rejects(
      () =>
        run(io, {
          action: 'create_template',
          path: join(DATASETS_DIR, 'bad-ids'),
          timeUnit: '1D',
          basins: ['basin-a'],
        }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(String(error.message), /basin-a/)
        assert.match(String(error.details?.hint), /下划线|_/)
        return true
      },
    )
    assert.equal(io.files.size, 0, '校验失败不得写任何文件')
  })

  it('TC-11-30 status 发现目录里已有非法流域 id 的文件 → hint 警告会读成空数据集', async () => {
    const root = join(DATASETS_DIR, 'legacy-ids')
    const io = createFakeIo({
      dirs: [
        DATASETS_DIR,
        REGISTRY_DIR,
        root,
        join(root, 'attributes'),
        join(root, 'timeseries'),
        join(root, 'timeseries', '1D'),
      ],
      files: {
        [join(root, 'attributes', 'attributes.csv')]: 'basin_id,area\nbasin-a,10\n',
        [join(root, 'timeseries', '1D', 'basin-a.csv')]: 'time,flow\n2024-01-01,1.0\n2024-01-02,2.0\n',
        [join(root, 'timeseries', '1D_units_info.json')]: '{ "flow": "mm/d" }',
      },
    })
    await run(io, {
      action: 'register_local',
      id: 'legacy-ids',
      path: root,
      reader: 'selfmade',
      timeUnit: '1D',
    })
    const result = await run(io, { action: 'status', id: 'legacy-ids' })
    assert.ok(
      result.hints.some((hint) => hint.includes('basin-a')),
      `必须点名非法 id，实际：${JSON.stringify(result.hints)}`,
    )
  })

  it('TC-11-43 缺件必须一次报全（units info + 缺 CSV 同时报）', async () => {
    // 真机事故（2026-12-03）：只报 units info，用户补完再 status 才发现还缺一个
    // basin 的 CSV —— "修一处又冒一处"是最招人烦的体验。就绪检查必须一次报全。
    const root = join(DATASETS_DIR, 'half-broken')
    const io = createFakeIo({
      dirs: [
        DATASETS_DIR,
        REGISTRY_DIR,
        root,
        join(root, 'attributes'),
        join(root, 'timeseries'),
        join(root, 'timeseries', '1D'),
      ],
      files: {
        [join(root, 'attributes', 'attributes.csv')]: 'basin_id,area\na,10\nb,20\n',
        [join(root, 'timeseries', '1D', 'a.csv')]: 'time,flow\n2024-01-01,1.0\n2024-01-02,2.0\n',
      },
    })
    const result = await run(io, {
      action: 'register_local',
      id: 'half-broken',
      path: root,
      reader: 'selfmade',
      timeUnit: '1D',
    })
    assert.equal(result.registered.ready, false)
    const missing = result.registered.missing.join(' | ')
    assert.match(missing, /1D_units_info\.json/)
    assert.match(missing, /1D[/\\]b\.csv|b\.csv/)
  })

  it('R21：variables 参数真正生效（数组与对象两种写法）', async () => {
    const root = join(DATASETS_DIR, 'vars-arr')
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    await run(io, { action: 'create_template', path: root, timeUnit: '1D', variables: ['flow', 'rain'] })
    assert.deepEqual(JSON.parse(io.files.get(join(root, 'timeseries', '1D_units_info.json'))), { flow: 'mm/d', rain: 'mm/d' })

    const root2 = join(DATASETS_DIR, 'vars-obj')
    await run(io, { action: 'create_template', path: root2, timeUnit: '1h', variables: { flow: 'mm/h', sed: 'kg/m3' } })
    assert.deepEqual(JSON.parse(io.files.get(join(root2, 'timeseries', '1h_units_info.json'))), { flow: 'mm/h', sed: 'kg/m3' })

    const root3 = join(DATASETS_DIR, 'vars-default')
    await run(io, { action: 'create_template', path: root3, timeUnit: '1D' })
    assert.deepEqual(JSON.parse(io.files.get(join(root3, 'timeseries', '1D_units_info.json'))), { flow: 'mm/d' })
  })

  it('variables 写法不合法 → INVALID_INPUT（不静默忽略）', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    await assert.rejects(
      () => run(io, { action: 'create_template', path: join(DATASETS_DIR, 'bad-vars'), timeUnit: '1D', variables: 'flow' }),
      (error) => error.code === 'INVALID_INPUT',
    )
    await assert.rejects(
      () => run(io, { action: 'create_template', path: join(DATASETS_DIR, 'bad-vars2'), timeUnit: '1D', variables: { flow: 1 } }),
      (error) => error.code === 'INVALID_INPUT',
    )
  })

  it('目标已存在 → INVALID_INPUT 且不写任何文件', async () => {
    const io = selfmadeIo()
    await assert.rejects(
      () => run(io, { action: 'create_template', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' }),
      /已存在/,
    )
  })

  it('timeUnit 非法 / path 缺失 → INVALID_INPUT', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR] })
    await assert.rejects(() => run(io, { action: 'create_template', timeUnit: '1D' }), /必须提供 path/)
    await assert.rejects(
      () => run(io, { action: 'create_template', path: join(DATASETS_DIR, 'x'), timeUnit: '2D' }),
      /timeUnit "2D" 不合法/,
    )
  })
})

describe('hydro_dataset.list / status / remove（TC-11-16…22）', () => {
  it('空登记表 → 空列表 + 引导 hint', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    const result = await run(io, { action: 'list' })
    assert.deepEqual(result.items, [])
    assert.equal(result.total, 0)
    assert.ok(result.hints.some((hint) => hint.includes('register_local')))
  })

  it('list 支持 kind 过滤，非法 kind 报错', async () => {
    const io = selfmadeIo()
    await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' })
    const mine = await run(io, { action: 'list', kind: 'selfmade' })
    assert.equal(mine.total, 1)
    assert.equal(mine.items[0].kind, 'selfmade')

    const none = await run(io, { action: 'list', kind: 'public' })
    assert.equal(none.total, 0)

    await assert.rejects(() => run(io, { action: 'list', kind: 'nope' }), /kind 只能是/)
  })

  it('list 跳过损坏登记表但如实报告数量', async () => {
    const io = selfmadeIo()
    await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' })
    io.files.set(datasetRecordPath(REGISTRY_DIR, 'broken'), '{oops')
    const result = await run(io, { action: 'list' })
    assert.equal(result.total, 1)
    assert.equal(result.skippedCorrupt, 1)
    assert.ok(result.hints.some((hint) => hint.includes('损坏')))
  })

  it('status 给出 basinCount / timeRange / variables', async () => {
    const io = selfmadeIo()
    await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' })
    io.files.set(join(DATASETS_DIR, 'my-basins', 'timeseries', '1D_units_info.json'), JSON.stringify({ flow: 'mm/d' }))

    const result = await run(io, { action: 'status', id: 'my-basins' })
    assert.equal(result.dataset.ready, true)
    assert.equal(result.dataset.basinCount, 2)
    assert.deepEqual(result.dataset.timeRange, ['2020-01-01', '2020-01-02'])
    assert.deepEqual(result.dataset.variables, { flow: 'mm/d' })
    assert.deepEqual(result.dataset.missing, [])
  })

  it('TC-11-43 status 回 supportedActions（选择题的选项来源）', async () => {
    const io = selfmadeIo()
    await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' })

    const result = await run(io, { action: 'status', id: 'my-basins' })
    assert.deepEqual(result.dataset.supportedActions, {
      catalog: ['object_ids', 'attributes', 'area', 'mean_prcp'],
      series: ['read_ts', 'read_multi'],
    })
  })

  it('TC-11-44 grdc 数据集不许推荐 object_ids 类动作', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR, join(DATASETS_DIR, 'grdc-set')] })
    await run(io, { action: 'register_local', id: 'grdc-set', reader: 'grdc', path: join(DATASETS_DIR, 'grdc-set') })

    const result = await run(io, { action: 'status', id: 'grdc-set' })
    assert.deepEqual(result.dataset.supportedActions, { catalog: [], series: ['read_grdc'] })
  })

  it('status 数据目录被删 → ready:false 并列出缺失项', async () => {
    const io = selfmadeIo()
    await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' })
    await io.fs.rm(join(DATASETS_DIR, 'my-basins'))

    const result = await run(io, { action: 'status', id: 'my-basins' })
    assert.equal(result.dataset.ready, false)
    assert.deepEqual(result.dataset.missing, ['数据目录'])
  })

  it('status 未登记 → INVALID_INPUT 且 hint 指向 list', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    await assert.rejects(
      () => run(io, { action: 'status', id: 'ghost' }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /未登记/)
        assert.match(String(error.details?.hint), /list/)
        return true
      },
    )
  })

  it('首列不是 time → status 给 hint（不静默当成时序）', async () => {
    const root = join(DATASETS_DIR, 'bad-time')
    const io = createFakeIo({
      dirs: [DATASETS_DIR, REGISTRY_DIR, root, join(root, 'attributes'), join(root, 'timeseries'), join(root, 'timeseries', '1D')],
      files: {
        [join(root, 'attributes', 'attributes.csv')]: 'basin_id,area\nb1,1\n',
        [join(root, 'timeseries', '1D', 'b1.csv')]: 'date,flow\n2020-01-01,1\n',
        [join(root, 'timeseries', '1D_units_info.json')]: '{ "flow": "mm/d" }',
      },
    })
    await run(io, { action: 'register_local', id: 'bad-time', reader: 'selfmade', path: root, timeUnit: '1D' })
    const result = await run(io, { action: 'status', id: 'bad-time' })
    assert.equal(result.dataset.timeRange, null)
    assert.ok(result.hints.some((hint) => hint.includes('"time"')), `hints：${result.hints.join(' | ')}`)
  })

  it('R20：attributes 列了 basin 但缺它的 CSV → ready:false（上游会整批 FileNotFoundError）', async () => {
    const root = join(DATASETS_DIR, 'incomplete')
    const io = createFakeIo({
      dirs: [DATASETS_DIR, REGISTRY_DIR, root, join(root, 'attributes'), join(root, 'timeseries'), join(root, 'timeseries', '1D')],
      files: {
        [join(root, 'attributes', 'attributes.csv')]: 'basin_id,area\nb1,1\nb2,2\n',
        [join(root, 'timeseries', '1D', 'b1.csv')]: 'time,flow\n2020-01-01,1\n',
        [join(root, 'timeseries', '1D_units_info.json')]: '{ "flow": "mm/d" }',
      },
    })
    const result = await run(io, { action: 'register_local', id: 'incomplete', reader: 'selfmade', path: root, timeUnit: '1D' })
    assert.equal(result.registered.ready, false)
    assert.ok(result.registered.missing.includes('timeseries/1D/b2.csv（缺失）'), JSON.stringify(result.registered.missing))

    const status = await run(io, { action: 'status', id: 'incomplete' })
    assert.equal(status.dataset.ready, false, 'status 与 register 必须给出同一结论')
    assert.ok(status.dataset.missing.includes('timeseries/1D/b2.csv（缺失）'))
  })

  it('R16：units info 是坏 JSON → ready:false 且点名文件（不是"存在即通过"）', async () => {
    const root = join(DATASETS_DIR, 'badunits')
    const io = createFakeIo({
      dirs: [DATASETS_DIR, REGISTRY_DIR, root, join(root, 'attributes'), join(root, 'timeseries'), join(root, 'timeseries', '1D')],
      files: {
        [join(root, 'attributes', 'attributes.csv')]: 'basin_id,area\nb1,1\n',
        [join(root, 'timeseries', '1D', 'b1.csv')]: 'time,flow\n2020-01-01,1\n',
        [join(root, 'timeseries', '1D_units_info.json')]: '{not json',
      },
    })
    const result = await run(io, { action: 'register_local', id: 'badunits', reader: 'selfmade', path: root, timeUnit: '1D' })
    assert.equal(result.registered.ready, false)
    assert.ok(
      result.registered.missing.some((item) => item.includes('JSON 解析失败')),
      JSON.stringify(result.registered.missing),
    )
  })

  it('非自制成因的 reader 不要求 attributes.csv（station/grdc 等结构由上游决定）', async () => {
    const root = join(DATASETS_DIR, 'station-data')
    const io = createFakeIo({
      dirs: [DATASETS_DIR, REGISTRY_DIR, root],
      // 目录里至少要有它自己的数据文件；空目录不算就绪（TC-11-45 的同一规则）
      files: { [join(root, 'stations.csv')]: 'STCD,name\n1,a\n' },
    })
    const result = await run(io, { action: 'register_local', id: 'my-station', reader: 'station', path: root })
    assert.equal(result.registered.ready, true, `实际 missing：${JSON.stringify(result.registered.missing)}`)
    assert.ok(result.hints.some((hint) => hint.includes('由上游包决定')))
  })

  it('TC-11-45b 非自制 reader 的空目录同样不算就绪', async () => {
    const root = join(DATASETS_DIR, 'station-empty')
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR, root] })
    const result = await run(io, { action: 'register_local', id: 'my-station-empty', reader: 'station', path: root })
    assert.equal(result.registered.ready, false)
    assert.ok(
      result.registered.missing.some((item) => item.includes('空的')),
      JSON.stringify(result.registered.missing),
    )
  })

  it('list 的 ready 现算：数据目录被删 → ready:false（不再硬编码 true）', async () => {
    const root = join(DATASETS_DIR, 'gone')
    const io = createFakeIo({
      dirs: [DATASETS_DIR, REGISTRY_DIR, root, join(root, 'attributes'), join(root, 'timeseries'), join(root, 'timeseries', '1D')],
      files: {
        [join(root, 'attributes', 'attributes.csv')]: 'basin_id,area\nb1,1\n',
        [join(root, 'timeseries', '1D', 'b1.csv')]: 'time,flow\n2020-01-01,1\n',
        [join(root, 'timeseries', '1D_units_info.json')]: '{ "flow": "mm/d" }',
      },
    })
    await run(io, { action: 'register_local', id: 'gone', reader: 'selfmade', path: root, timeUnit: '1D' })
    // 模拟"用户把数据目录删了"：内存 fs 里清掉这些路径
    for (const key of [...io.files.keys()]) {
      if (key.startsWith(root)) io.files.delete(key)
    }
    for (const dir of [...io.dirs]) {
      if (dir.startsWith(root)) io.dirs.delete(dir)
    }
    const listed = await run(io, { action: 'list' })
    const item = listed.items.find((entry) => entry.id === 'gone')
    assert.ok(item, '登记表还在，所以仍应列出')
    assert.equal(item.ready, false, '目录没了就不能报就绪')
  })

  it('register 返回体带上刚扫到的 variables（TC-11-31）', async () => {
    const io = selfmadeIo()
    const result = await run(io, {
      action: 'register_local',
      id: 'my-basins',
      reader: 'selfmade',
      path: join(DATASETS_DIR, 'my-basins'),
      timeUnit: '1D',
    })
    assert.deepEqual(result.registered.variables, { flow: 'mm/d' })
    assert.deepEqual(result.registered.missing, [])
  })

  it('remove 只删登记，数据目录原样保留', async () => {
    const io = selfmadeIo()
    await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: join(DATASETS_DIR, 'my-basins'), timeUnit: '1D' })
    const result = await run(io, { action: 'remove', id: 'my-basins' })

    assert.equal(result.removed, 'my-basins')
    assert.equal(result.dataUntouched, true)
    assert.equal(await io.fs.exists(datasetRecordPath(REGISTRY_DIR, 'my-basins')), false)
    assert.equal(await io.fs.exists(join(DATASETS_DIR, 'my-basins', 'attributes', 'attributes.csv')), true, '数据不得被删')
  })

  it('remove 未登记 → INVALID_INPUT', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    await assert.rejects(() => run(io, { action: 'remove', id: 'ghost' }), /未登记，无法移除/)
  })
})

describe('hydro_dataset.download（TC-11-23…25）', () => {
  it('TC-11-23 没有可解析清单的数据集 → INVALID_INPUT 并给出发布页（不假装能下）', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    await assert.rejects(
      () => run(io, { action: 'download', dataset: 'camels_cl' }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /没法由插件自动下载/)
        assert.match(String(error.details?.hint), /register_local/)
        assert.match(String(error.details?.hint), /doi\.org/)
        return true
      },
    )
  })

  it('TC-11-23b 其余公开数据集都能进下载流程（不再只有 caravan）', async () => {
    const ids = ['camels_us', 'camels_dk', 'lamah_ice', 'hysets', 'camels_gb', 'simbi']
    for (const id of ids) {
      const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
      const result = await run(io, { action: 'download', dataset: id }, { invoke: async () => ({ data: {} }) })
      assert.equal(result.requiresUserConsent, true, `${id} 应该能下载`)
      assert.equal(typeof result.downloaded.path, 'string')
    }
  })

  it('TC-11-23c 23 个数据集全部能下载，4 个只有发布页（清单与 public-sources 同源）', async () => {
    const { PUBLIC_SOURCES, DOWNLOADABLE_IDS } = await import('../../src/data/public-sources.js')
    const all = Object.keys(PUBLIC_SOURCES)
    assert.equal(all.length, 27, 'hydrodataset 的 27 个公开别名必须全覆盖')
    assert.equal(DOWNLOADABLE_IDS.length, 23)

    for (const id of DOWNLOADABLE_IDS) {
      const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
      const result = await run(io, { action: 'download', dataset: id }, { invoke: async () => ({ data: {} }) })
      assert.equal(result.requiresUserConsent, true, `${id} 必须能点下载`)
      assert.equal(result.downloaded.path, join(DATASETS_DIR, id))
    }

    for (const id of all.filter((item) => DOWNLOADABLE_IDS.includes(item) === false)) {
      const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
      await assert.rejects(
        () => run(io, { action: 'download', dataset: id }),
        (error) => {
          assert.equal(error.code, 'INVALID_INPUT', `${id} 不该假装能下`)
          assert.match(String(error.details?.hint), /register_local/)
          return true
        },
      )
    }
  })

  it('缺 confirm → 要求用户确认、报体积、不下载不登记', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    /** @type {unknown[]} */
    const calls = []
    const result = await run(io, { action: 'download', dataset: 'caravan' }, {
      invoke: async (...args) => {
        calls.push(args)
        return { data: {} }
      },
    })

    assert.equal(result.requiresUserConsent, true)
    assert.equal(result.registered, null)
    assert.equal(result.downloaded.bytes, 0)
    // 体积必须来自上游真身（Zenodo record 7944025 的 Caravan.zip = 12,515,557,400 字节）。
    // 曾经写成 400MB，比真身小 30 倍，用户会以为「随手点一下」。
    assert.equal(result.estimatedBytes, 12_515_557_400)
    assert.equal(result.largeDownload, true, '超过 1 GiB 必须标记，提示语要显式给体积')
    assert.ok(
      result.hints.some((hint) => hint.includes('11.7 GB')),
      '提示语必须写出人能读的体积，不能只说字节',
    )
    assert.ok(
      result.hints.some((hint) => hint.includes('必须原样告诉用户')),
      '大文件必须要求把体积与耗时告诉用户',
    )
    assert.equal(calls.length, 0, '未确认不得起 Python 下载')
    assert.equal(writeCount(io, datasetRecordPath(REGISTRY_DIR, 'caravan')), 0, '未确认不得写登记表')
  })

  it('缺 Python 调用器 → ENV_NOT_READY（不是静默失败）', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    await assert.rejects(
      () => run(io, { action: 'download', dataset: 'caravan', confirm: true }),
      (error) => {
        assert.equal(error.code, 'ENV_NOT_READY')
        return true
      },
    )
  })

  it('确认后调用 Python 脚本并登记结果', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    /** @type {any[]} */
    const calls = []
    const result = await run(io, { action: 'download', dataset: 'caravan', confirm: true }, {
      invoke: async (script, payload) => {
        calls.push({ script, payload })
        return { data: { bytes: 1234, files: 7, basinCount: 12, timeRange: ['1980-01-01', '2020-12-31'] } }
      },
    })

    assert.ok(calls.length >= 1)
    assert.equal(calls[0].script, 'python/public_download.py')
    assert.equal(calls[0].payload.dataset, 'caravan')
    assert.equal(calls[0].payload.source.kind, 'zenodo')
    assert.equal(result.requiresUserConsent, false)
    assert.equal(result.downloaded.bytes, 1234)

    // 下载完必须自动登记：用户不该再手填一遍路径（也不会出现「下完了台账里没有」）。
    const record = await readDatasetRecord(io, REGISTRY_DIR, 'caravan')
    assert.equal(record.ok, true)
    assert.equal(record.record.kind, 'public')
    assert.equal(record.record.reader, 'caravan')
    assert.equal(result.registered.id, 'caravan')
  })
})
describe('公开数据集：布局探测 + 有界枚举（TC-11-38 / TC-11-39）', () => {
  const DATA_ROOT = resolve('/home/u', 'Projects', 'data')
  const CAMELS_USGS = join(
    DATA_ROOT,
    'CAMELS_US',
    'basin_timeseries_v1p2_metForcing_obsFlow',
    'basin_dataset_public_v1p2',
    'usgs_streamflow',
  )

  /**
   * 造一个"官方 CAMELS 发布包在磁盘上"的假 io（只造目录）。
   * @returns {any}
   */
  function camelsIo() {
    return createFakeIo({
      dirs: [
        DATA_ROOT,
        join(DATA_ROOT, 'CAMELS_US'),
        join(DATA_ROOT, 'CAMELS_US', 'basin_timeseries_v1p2_metForcing_obsFlow'),
        join(DATA_ROOT, 'CAMELS_US', 'basin_timeseries_v1p2_metForcing_obsFlow', 'basin_dataset_public_v1p2'),
        CAMELS_USGS,
      ],
    })
  }

  it('TC-11-40 用户把 path 指到数据集目录本身 → 自动上溯，并枚举出流域数', async () => {
    const io = camelsIo()
    const calls = []
    const result = await run(
      io,
      { action: 'register_local', id: 'camels_us', path: join(DATA_ROOT, 'CAMELS_US') },
      {
        invoke: async (script, params, options) => {
          calls.push({ script, params, options })
          return { ids: ['01013500', '01022500'], total: 671, idKind: 'basin' }
        },
      },
    )
    assert.equal(result.registered.path, DATA_ROOT)
    assert.equal(result.registered.resolvedFrom, join(DATA_ROOT, 'CAMELS_US'))
    assert.equal(result.registered.resolvedHow, 'ascend-1')
    assert.equal(result.registered.layoutVerified, true)
    assert.equal(result.registered.basinCount, 671)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].params.op, 'catalog_object_ids')
    assert.equal(calls[0].params.uri, DATA_ROOT)
    // 枚举预算必须有上界，不能跟着 installTimeoutMs 一起变长（盲测里 900 秒就是灾难）
    assert.ok(calls[0].options.timeoutMs <= 30_000)
    assert.match(result.hints.join(' '), /671/)
  })

  it('TC-11-42 调用器返回的是信封（{ok,data}），必须从 data 里取流域数', async () => {
    // 真机撞过：直接读 result.total 永远是 undefined，于是"枚举成功但没人知道"，
    // basinCount 一直是 null 且没有任何提示。
    const io = createFakeIo({
      dirs: [
        DATA_ROOT,
        join(DATA_ROOT, 'CAMELS_US'),
        join(DATA_ROOT, 'CAMELS_US', 'basin_timeseries_v1p2_metForcing_obsFlow'),
        join(DATA_ROOT, 'CAMELS_US', 'basin_timeseries_v1p2_metForcing_obsFlow', 'basin_dataset_public_v1p2'),
        CAMELS_USGS,
      ],
    })
    const result = await run(
      io,
      { action: 'register_local', id: 'camels_us', path: join(DATA_ROOT, 'CAMELS_US') },
      { invoke: async () => ({ ok: true, data: { ids: ['a'], total: 671, idKind: 'basin' }, warnings: [] }) },
    )
    assert.equal(result.registered.basinCount, 671)
    assert.match(result.hints.join(' '), /已枚举 671 个流域/)
  })

  it('TC-11-41 枚举超时 → 登记照常成功，basinCount 为 null 且 hint 说明', async () => {
    const io = camelsIo()
    const result = await run(
      io,
      { action: 'register_local', id: 'camels_us', path: join(DATA_ROOT, 'CAMELS_US') },
      {
        invoke: async () => {
          const { HydroToolError, ERROR_CODES } = await import('../../src/bridge/errors.js')
          throw new HydroToolError(ERROR_CODES.TIMEOUT, '执行超时（30000ms），未取得结果')
        },
      },
    )
    assert.equal(result.registered.ready, true)
    assert.equal(result.registered.basinCount, null)
    assert.equal(result.registered.layoutVerified, true)
    assert.match(result.hints.join(' '), /没能在 \d+ 秒内枚举流域/)
    assert.match(result.hints.join(' '), /读取具体流域不受影响/)
  })
})

describe('公开数据集：不重复枚举、不触网（TC-11-39b / TC-11-38b）', () => {
  const DATA_ROOT = resolve('/home/u', 'Projects', 'data')
  const CAMELS_DIRS = [
    DATA_ROOT,
    join(DATA_ROOT, 'CAMELS_US'),
    join(DATA_ROOT, 'CAMELS_US', 'basin_timeseries_v1p2_metForcing_obsFlow'),
    join(DATA_ROOT, 'CAMELS_US', 'basin_timeseries_v1p2_metForcing_obsFlow', 'basin_dataset_public_v1p2'),
    join(DATA_ROOT, 'CAMELS_US', 'basin_timeseries_v1p2_metForcing_obsFlow', 'basin_dataset_public_v1p2', 'usgs_streamflow'),
  ]

  it('TC-11-39b 同一路径再次登记 → 沿用上次的流域数，不再起子进程', async () => {
    const io = createFakeIo({
      dirs: CAMELS_DIRS,
      json: {
        [datasetRecordPath(REGISTRY_DIR, 'camels_us')]: {
          schemaVersion: 1,
          id: 'camels_us',
          kind: 'public',
          reader: 'camels_us',
          path: DATA_ROOT,
          timeUnits: null,
          variables: null,
          basinCount: 671,
          timeRange: null,
          license: null,
          resolvedFrom: join(DATA_ROOT, 'CAMELS_US'),
          resolvedHow: 'ascend-1',
          layoutVerified: true,
          preparedAt: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    })
    let calls = 0
    const result = await run(
      io,
      { action: 'register_local', id: 'camels_us', path: join(DATA_ROOT, 'CAMELS_US') },
      { invoke: async () => { calls += 1; return { ids: [], total: 0 } } },
    )
    assert.equal(calls, 0, '路径与布局都没变，不该再扫一次')
    assert.equal(result.registered.basinCount, 671)
    assert.match(result.hints.join(' '), /沿用上次/)
  })

  it('TC-11-38b caravan 不做阶段 B（构造 reader 会触发下载/触网）', async () => {
    const caravanRoot = resolve('/home/u', 'Projects', 'data')
    const io = createFakeIo({
      dirs: [
        caravanRoot,
        join(caravanRoot, 'CARAVAN'),
        join(caravanRoot, 'CARAVAN', 'Caravan'),
        join(caravanRoot, 'CARAVAN', 'Caravan', 'Caravan'),
      ],
    })
    let calls = 0
    const result = await run(
      io,
      { action: 'register_local', id: 'caravan', path: caravanRoot },
      { invoke: async () => { calls += 1; return { ids: [], total: 0 } } },
    )
    assert.equal(calls, 0)
    assert.equal(result.registered.layoutVerified, true)
    assert.equal(result.registered.basinCount, null)
  })
})

describe('数据集来源 origin：下载 vs 登记（TC-11-46…49）', () => {
  it('TC-11-46 登记外部已有目录 → origin=registered', async () => {
    const io = selfmadeIo()
    const result = await run(io, {
      action: 'register_local',
      id: 'my-basins',
      reader: 'selfmade',
      path: join(DATASETS_DIR, 'my-basins'),
      timeUnit: '1D',
    })
    assert.equal(result.registered.origin, 'registered')
    const record = await readDatasetRecord(io, REGISTRY_DIR, 'my-basins')
    assert.equal(record.ok, true)
    assert.equal(record.record.origin, 'registered')
  })

  it('TC-11-47 下载到插件数据目录 → origin=download', async () => {
    const io = createFakeIo({ dirs: [DATASETS_DIR, REGISTRY_DIR] })
    const result = await run(io, { action: 'download', dataset: 'caravan', confirm: true }, {
      invoke: async () => ({ data: { bytes: 1234, files: 7, basinCount: 12, timeRange: ['1980-01-01', '2020-12-31'] } }),
    })
    assert.equal(result.registered.origin, 'download')
    const record = await readDatasetRecord(io, REGISTRY_DIR, 'caravan')
    assert.equal(record.ok, true)
    assert.equal(record.record.origin, 'download')
  })

  it('TC-11-48 老登记表没有 origin → 读出来补 null，按路径推断来源', async () => {
    const io = createFakeIo({ dirs: [REGISTRY_DIR], json: {
      [datasetRecordPath(REGISTRY_DIR, 'legacy')]: {
        schemaVersion: 1, id: 'legacy', kind: 'selfmade', reader: 'selfmade',
        path: join(DATASETS_DIR, 'legacy'), timeUnits: ['1D'],
      },
    } })
    const record = await readDatasetRecord(io, REGISTRY_DIR, 'legacy')
    assert.equal(record.ok, true)
    assert.equal(record.record.origin, null)
    assert.equal(datasetOrigin(record.record, DATASETS_DIR), 'download')
    assert.equal(datasetOrigin({ ...record.record, path: '/home/u/Projects/data' }, DATASETS_DIR), 'registered')
    assert.equal(datasetOrigin({ ...record.record, path: DATASETS_DIR }, DATASETS_DIR), 'registered',
      'path 恰好等于数据根时不算「下载进来的」')
    assert.equal(datasetOrigin({ ...record.record, origin: 'registered' }, DATASETS_DIR), 'registered',
      '显式 origin 优先于路径推断')
  })
})
