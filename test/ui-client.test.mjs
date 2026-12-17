// 客户端插件（client.js）的契约测试。
// 没有浏览器：用 vm 造一个最小的 window/document，假 React 只保留 createElement，
// 然后用假的 ctx.slots 把 apply() 跑一遍，检查注册出来的 key/id 是否成对。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { PUBLIC_READERS } from '../src/data/readers.js';

const CLIENT_FILE = fileURLToPath(new URL('../client.js', import.meta.url));
const SOURCE = readFileSync(CLIENT_FILE, 'utf8');

/** 按 client.js 的用法造最小宿主环境，返回 { module, warnings, styles } */
function loadClient(options = {}) {
  const warnings = [];
  const styles = [];
  let loaded = null;

  const document = {
    getElementById(id) {
      return styles.some((style) => style.id === id) ? styles.find((style) => style.id === id) : null;
    },
    createElement(tag) {
      return { tag, id: '', textContent: '' };
    },
    head: {
      appendChild(node) {
        styles.push(node);
      },
    },
    documentElement: { appendChild() {} },
  };

  const window = {
    __ModuleLoader__: {
      load(entry) {
        loaded = entry;
      },
    },
  };

  // 内存版 localStorage：显示名、语言都靠它落地，桩成空实现就测不出持久化。
  const store = new Map();
  const localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  window.localStorage = localStorage;
  const sandbox = {
    window,
    document,
    navigator: { language: 'zh-CN', clipboard: options.clipboard },
    localStorage,
    console: { warn: (...args) => warnings.push(args.join(' ')), log() {}, error() {} },
    TextDecoder,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: CLIENT_FILE });

  assert.ok(loaded, 'client.js 必须调用 window.__ModuleLoader__.load');
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: options.useState || ((initial) => [typeof initial === 'function' ? initial() : initial, () => {}]),
    useEffect: options.useEffect || (() => {}),
    useRef: (current) => ({ current }),
    useMemo: options.useMemo || ((fn) => fn()),
  };
  const module = loaded.factory((name) => {
    assert.equal(name, 'react', '客户端只应 require("react")');
    return React;
  });
  return { entry: loaded, module, warnings, styles, localStorage };
}

test('TC-17-01 client.js 注册的模块 id 等于包名，且 inject 只有 slots', () => {
  const { entry, module } = loadClient();
  assert.equal(entry.id, 'dsh-hydrosystem');
  assert.equal(module.name, 'dsh-hydrosystem');
  assert.deepEqual([...module.inject], ['slots']);
  assert.equal(typeof module.apply, 'function');
});

test('TC-17-02 样式只插一次，且带固定 id', () => {
  const { module, styles } = loadClient();
  const id = module.__test.styleId;
  assert.equal(styles.filter((style) => style.id === id).length, 1);
  assert.match(module.__test.css(), /--dsw-alias-bg-layer-1/);
});

test('TC-17-03 文案：三个模块名齐全，且不含内部路径', () => {
  const { module } = loadClient();
  const strings = module.__test.strings.zh;
  for (const key of ['tabData', 'tabCalib', 'tabArtifacts']) {
    assert.ok(strings[key], `缺文案 ${key}`);
  }
  const all = Object.values(module.__test.strings)
    .flatMap((dict) => Object.values(dict))
    .join('\n');
  assert.doesNotMatch(all, /specs\//);
  assert.doesNotMatch(all, /\/Users\//);
});

test('TC-17-03b 名字是「水文工作台」，中英字典键集合一致', () => {
  const { module } = loadClient();
  const { zh, en } = module.__test.strings;
  assert.equal(zh.appName, '水文工作台');
  assert.equal(en.appName, 'Hydrology Workbench');
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const key of Object.keys(zh)) {
    assert.ok(String(en[key] || '').length > 0, `英文缺文案 ${key}`);
  }
});

test('TC-17-03b2 代码里每个静态 t(\'key\') 调用都有中英文文案', () => {
  const { module } = loadClient();
  const { zh, en } = module.__test.strings;
  const used = new Set();
  const pattern = /\bt\(\s*'([A-Za-z0-9_]+)'\s*\)/g;
  let match;
  while ((match = pattern.exec(SOURCE)) !== null) used.add(match[1]);
  const missing = [...used].filter((key) => !String(zh[key] || '').trim() || !String(en[key] || '').trim());
  assert.deepEqual(missing, [], `缺文案的 key：${missing.join(', ')}`);
});

test('TC-17-03c 图标是水流纹（SVG path），不再用「水」字', () => {
  const { module } = loadClient();
  const source = readFileSync(CLIENT_FILE, 'utf8');
  assert.match(source, /function WaterWaves/);
  assert.match(source, /viewBox: '0 0 24 24'/);
  assert.match(source, /strokeLinecap: 'round'/);
  assert.doesNotMatch(source, /hyd-glyph/, '不应再存在汉字图标样式');
  assert.match(module.__test.css(), /\.hyd-logo\{/);
});

test('TC-17-04 演示数据形状（骨架期硬编码，接真实路由时本用例同步删除）', () => {
  const { module } = loadClient();
  const demo = module.__test.demo;
  assert.ok(demo.datasets.length >= 3);
  for (const item of demo.datasets) {
    const fields = ['id', 'kind', 'reader', 'path', 'basins', 'range', 'step', 'ready', 'missing', 'variables', 'basinsSample'];
    for (const field of fields) assert.ok(field in item, `dataset 缺 ${field}`);
    assert.ok(Array.isArray(item.missing), 'missing 必须是数组');
    assert.ok(Array.isArray(item.variables), 'variables 必须是数组');
    for (const variable of item.variables) {
      for (const field of ['name', 'unit', 'missingPct']) assert.ok(field in variable, `变量缺 ${field}`);
    }
    if (item.ready !== true) assert.ok(item.missing.length > 0, '未就绪的记录必须写明缺什么');
  }
  const kinds = new Set(demo.datasets.map((item) => item.kind));
  for (const kind of ['public', 'selfmade', 'other']) assert.ok(kinds.has(kind), `演示数据缺 ${kind} 类型`);
  // 「其余数据」那一份是测站数据：类型归 other，具体形态由 dataType 说。
  const other = demo.datasets.find((item) => item.kind === 'other');
  assert.equal(other.dataType, 'station');
  assert.ok(demo.datasets.some((item) => item.kind === 'selfmade' && item.dataType === 'selfmade'));
  assert.ok(demo.calibrations.length >= 2);
  for (const item of demo.calibrations) {
    for (const field of ['model', 'basin', 'preset', 'nse', 'calls']) assert.ok(field in item, `calibration 缺 ${field}`);
  }
  assert.ok(demo.plots.length >= 3);
  assert.ok(demo.others.length >= 2);
});

test('TC-17-05 apply() 注册 main 与 sidebar.panellist，且 key 与侧栏 id 相同', () => {
  const { module } = loadClient();
  const panelId = module.__test.panelId;

  const registered = [];
  const injected = [];
  const ctx = {
    slots: {
      inject(key, run) {
        injected.push(key);
        if (typeof run !== 'function') return;
        const iterator = run();
        let step = iterator.next();
        while (!step.done) step = iterator.next();
      },
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
  };

  module.apply(ctx);

  assert.ok(injected.includes('sidebar.panellist'));
  assert.ok(injected.includes('settings.section'));

  const main = registered.find((item) => item.name === 'main');
  const sidebar = registered.find((item) => item.name === 'sidebar.panellist');
  assert.ok(main, '必须注册 main 面板');
  assert.ok(sidebar, '必须注册侧栏条目');
  assert.equal(main.key, panelId);
  assert.equal(sidebar.id, panelId, 'main.key 必须等于 sidebar 条目 id，否则点了侧栏不会开面板');
  assert.equal(typeof sidebar.label, 'function');
  assert.equal(typeof main.label, 'function');
});

test('TC-17-06 slot 全挂时不抛异常（契约变化只 warn）', () => {
  const { module, warnings } = loadClient();
  const ctx = {
    slots: {
      inject() {
        throw new Error('slot registry unavailable');
      },
      register() {
        throw new Error('should not reach');
      },
    },
  };
  assert.doesNotThrow(() => module.apply(ctx));
  assert.ok(warnings.length >= 1);
});

test('TC-17-08 数据页是「信息条 + 左表右详情」结构，页头不再有副标题与演示标签', () => {
  const { module } = loadClient();
  const css = module.__test.css();
  for (const rule of ['.hyd-databar{', '.hyd-pane{', '.hyd-detail{', '.hyd-misslist{', '.hyd-mini{', '.hyd-bchip{']) {
    assert.ok(css.includes(rule), `样式缺 ${rule}`);
  }
  assert.ok(SOURCE.includes("className: 'hyd-databar'"), '必须渲染数据根信息条');
  // 左右两栏的根类是 hyd-pane；允许带修饰类（如 hyd-data-pane / hyd-model-pane），结构不变。
  assert.ok(/className: 'hyd-pane[ ']/.test(SOURCE), '必须是左右两栏');
  assert.ok(SOURCE.includes("className: 'hyd-detail'"), '必须有详情面板');
  assert.doesNotMatch(SOURCE, /hyd-badge|hyd-subtitle/, '页头不再有演示标签与副标题');
  const { zh } = module.__test.strings;
  assert.equal(zh.subtitle, undefined);
  assert.equal(zh.demoTag, undefined);
});

test('TC-17-09 数据集类型：自动判断（默认）/ 公开 / 自制 / 其余，未知回落到「其余数据」', () => {
  const { module } = loadClient();
  const label = module.__test.kindLabel;
  assert.equal(label('public'), '公开数据集');
  assert.equal(label('selfmade'), '自制数据集');
  assert.equal(label('other'), '其余数据');
  assert.equal(label('station'), '其余数据', '站点数据归到「其余数据」，不再单独一类');
  assert.equal(label('whatever'), '其余数据');
  assert.equal(label('auto'), '自动判断');
  assert.deepEqual(
    Array.from(module.__test.datasetTypes, (item) => item.id),
    ['auto', 'public', 'selfmade', 'other'],
    '自动判断排第一、并作为默认值：用户拿不准时不用被迫先选一个',
  );
});

test('TC-17-09b 数据类型只留日常会用的 6 项，每项都有人话标签与说明', () => {
  const { module } = loadClient();
  const { zh } = module.__test.strings;
  const ids = Array.from(module.__test.dataTypes, (item) => item.id);
  assert.equal(ids.length, 6, '只留 6 项：自动判断 + 5 种常见布局');
  assert.deepEqual(ids, ['auto', 'selfmade', 'longterm', 'floodevent', 'station', 'rainfall']);
  // 界面不再提供站网/GRDC/水库入流/预报/CRD —— 少了就不该留半截选项或文案。
  for (const gone of ['forecast', 'tghydro', 'gages', 'grdc', 'rsvrinflow', 'crd']) {
    assert.ok(!ids.includes(gone), `${gone} 不该再出现在下拉里`);
    assert.equal(zh['helpDt_' + gone], undefined, `${gone} 的说明文案也该删掉`);
  }
  assert.equal(ids[0], 'auto', '自动判断是默认值且排第一');
  for (const id of ids) {
    const label = module.__test.dataTypeLabel(id);
    assert.ok(label && label !== id, `数据类型 ${id} 缺人话标签`);
  }
  assert.equal(module.__test.dataTypeLabel('auto'), '自动判断');
  assert.equal(module.__test.dataTypeLabel('longterm'), '长序列');
  assert.equal(module.__test.dataTypeLabel('floodevent'), '场次洪水');
  assert.equal(zh.fieldDatasetTypeLabel, '数据集类型');
  assert.equal(zh.fieldDataTypeLabel, '数据类型');
  // 帮助从折叠说明改成弹出小窗：每种类型都要有一句自己的解释（不是一段大道理）。
  const datasetKeys = Array.from(module.__test.datasetTypes, (item) => item.id);
  for (const id of datasetKeys) assert.ok(zh['helpKind_' + id], `数据集类型 ${id} 缺小窗说明`);
  for (const id of ids) assert.ok(zh['helpDt_' + id], `数据类型 ${id} 缺小窗说明`);
  assert.ok(zh.helpTitleDatasetType.includes('数据集类型'));
  assert.ok(zh.helpTitleDataType.includes('数据类型'));
});

test('TC-17-10 数据页有两个数据入口：添加已有数据集 / 下载公开数据集', () => {
  const { module } = loadClient();
  const tree = module.__test.DataTab({ t: module.__test.t });
  const actions = collect(tree).find((node) => node.props.className === 'hyd-actions');
  assert.match(textOf(actions), /添加已有数据集.*下载公开数据集/);
});

test('TC-17-11 对话框：登记表单与下载候选都按真实动作说清楚', () => {
  const { module } = loadClient();
  assert.equal(typeof module.__test.dialog, 'function');
  // 界面上不再出现工具名与参数（用户看不懂）；改成一句能直接发给 agent 的人话。
  assert.ok(!SOURCE.includes('action: "download"'), '对话框里不能再暴露工具动作');
  // `registerSnippet()` 保留下来给测试核对参数，但界面不再渲染它（见下一条断言之外）。
  assert.ok(SOURCE.includes('promptAddTemplate'), '登记待执行态要产出人话请求');
  assert.ok(SOURCE.includes('promptDownloadPrefix'), '下载待执行态要产出人话请求');
  assert.ok(SOURCE.includes('pendingTarget'), '要写明数据实际落到哪个目录');
  // 下载候选：27 个公开数据集一个不少，且与 src/data/readers.js 的 PUBLIC_READERS 同集合。
  const catalog = module.__test.publicCatalog;
  assert.equal(catalog.length, 27);
  // 跨 realm：vm 里的数组原型与这里不同，先搬成普通数组再比。
  const ids = Array.from(catalog, (item) => item.id).sort();
  assert.deepEqual(ids, [...PUBLIC_READERS].sort());
  // 体积：只有实测/上游文档分档才写，其余必须 null（显示「体积待查」）。
  const caravan = catalog.find((item) => item.id === 'caravan');
  assert.equal(caravan.bytes, 12515557400, 'caravan 必须写 Zenodo 实测字节数');
  assert.equal(caravan.auto, true);
  assert.equal(
    Object.keys(module.__test.downloadable).filter((id) => module.__test.downloadable[id] === true).length,
    23,
    '23 个平台可解析的数据集都能下载',
  );
  const camelsUs = catalog.find((item) => item.id === 'camels_us');
  assert.equal(camelsUs.bytes, 14565262987, 'CAMELS-US 用 Zenodo 实测字节数，不是估的分档');
  assert.equal(camelsUs.sizeSource, 'zenodo:15529996', '体积必须带出处，否则无法复核');
  assert.equal(module.__test.formatBytes(camelsUs.bytes), '13.6 GiB');
  assert.equal(module.__test.formatBytes(521600377), '497 MB');
  // 实测过的都写字节数；真的查不到体积的只剩 6 个（上游只给论文/无体积接口）。
  const noBytes = Array.from(catalog.filter((item) => item.bytes === null), (item) => item.id).sort();
  assert.deepEqual(
    noBytes,
    ['camels_cl', 'camels_col', 'camels_fr', 'camels_gb', 'camels_se', 'camelsh_kr'],
    `只有这 6 个查不到体积，实际 ${noBytes.join(',')}`,
  );
  // 查不到体积的三个大头必须已经实测进来（这几轮就是为了把它们从「下载时才知」里摘掉）。
  const measured = Object.fromEntries(Array.from(catalog, (item) => [item.id, item.bytes]));
  assert.equal(measured.lamah_ce, 16322360486);
  assert.equal(measured.hysets, 24452493309);
  assert.equal(measured.bull, 2228193887);
  assert.equal(measured.estreams, 11507767716);
  assert.equal(measured.simbi, 132031377);
  assert.equal(measured.camels_dk, 1546393382);
  assert.equal(measured.camelsh, 4176462827);
  // 近似值必须标出来，别让人以为精确到字节（HydroShare 只写「9.3 GB」）。
  assert.equal(measured.lamah_ice, 9985793151);
  assert.equal(module.__test.sizeText(catalog.find((item) => item.id === 'lamah_ice')), '≈9.3 GiB');
  assert.equal(module.__test.sizeText(catalog.find((item) => item.id === 'camels_us')), '13.6 GiB');
  // 每个公开数据集都要有发布页：查不到体积时这是唯一能让用户自己动手的路。
  const noHome = Array.from(catalog.filter((item) => !item.home), (item) => item.id);
  assert.deepEqual(noHome, [], '27 个公开数据集都要给出发布页地址');
  assert.ok(catalog.find((item) => item.id === 'camels_gb').home.startsWith('https://data-package.ceh.ac.uk/'));
  assert.ok(module.__test.strings.zh.sizeUnknownProbe.includes('发布页'));
  // 三个模块名统一两个字。
  assert.equal(module.__test.strings.zh.tabData, '数据');
  assert.equal(module.__test.strings.zh.tabCalib, '模型');
  assert.equal(module.__test.strings.zh.tabArtifacts, '产物');
});

test('TC-17-14 下载列表：23 个能下、4 个只给发布页，名字是发布页链接', async () => {
  const { module: app } = loadClient()
  const catalog = app.__test.publicDatasets || app.__test.publicCatalog || []
  assert.equal(catalog.length, 27, '公开数据集必须全量列出')

  const home = app.__test.publicHome
  const downloadable = app.__test.downloadable
  assert.ok(downloadable, '__test 要暴露可下载清单，供测试与界面同源')
  const ids = Object.keys(downloadable).filter((id) => downloadable[id] === true)
  assert.equal(ids.length, 23, '23 个平台可解析的数据集都要能点下载')
  for (const id of ['camels_cl', 'camels_fr', 'camels_se', 'camels_col']) {
    assert.equal(downloadable[id], undefined, `${id} 上游没有机器可读清单，不能放假按钮`)
  }
  for (const item of catalog) {
    assert.ok(home[item.id], `${item.id} 必须有发布页链接（下划线挂名字上）`)
  }
})

test('TC-17-16 下载确认框：一句话说明 + 体积/目标目录 + 下载/取消', () => {
  const { module } = loadClient();
  const { zh, en } = module.__test.strings;
  // 一行说清「谁执行、做什么、结果如何」——不再让用户自己把话转给 agent。
  assert.ok(zh.pendingDownloadLead.includes('DSH Agent'));
  assert.ok(zh.pendingDownloadLead.includes('下载到目标目录'));
  assert.ok(zh.pendingDownloadLead.includes('自动登记'));
  assert.ok(zh.pendingAddLead.includes('数据台账'));
  // 目录必须带数据集名字（`~/.dsh/hydrosystem/dataset/<id>`），不能只是个根目录。
  const api = module.__test;
  const dialog = api.DataDialog({ t: api.t, pending: 'download', picked: 'camels_ch', datasetsDir: '/test/datasets' });
  // 确认框现在有两行 .hyd-target：先「预计下载体积」，后「目标目录」。目录在带 code 的那行。
  const targets = collect(dialog).filter((node) => node.props.className === 'hyd-target');
  assert.ok(targets.length >= 2, '确认框要同时给出体积与目标目录两行');
  const target = targets.find((node) => /\/test\/datasets\/camels_ch/.test(textOf(node)));
  assert.ok(target, '目标目录行要带数据集名字');
  assert.match(textOf(target), /\/test\/datasets\/camels_ch/);
  // 下载改由面板内确定性执行：确认框给一句话说明（后台下载 + 完成登记 + 可暂停续传），
  // 不再放「把提示词转发给 agent」的提示词框。
  assert.ok(SOURCE.includes("t('downloadConfirmation')"));
  assert.ok(zh.downloadConfirmation.includes('后台'));
  assert.ok(zh.downloadConfirmation.includes('暂停'));
  assert.ok(en.downloadConfirmation.toLowerCase().includes('background'));
  // 按钮区：取消是次要按钮，下载是主按钮。
  const footIdx = SOURCE.indexOf("t('btnDownload')");
  const seg = SOURCE.slice(footIdx - 700, footIdx);
  assert.ok(seg.includes("className: 'hyd-btn ghost'"), '取消是次要按钮');
  assert.ok(seg.includes("className: 'hyd-btn primary'"), '下载是主按钮');
  assert.equal(zh.btnDownload, '下载');
  assert.equal(zh.btnCancel, '取消');
  // 旧文案（让用户自己转发）必须消失。
  assert.equal(zh.pendingSay, undefined);
  assert.equal(en.pendingSay, undefined);
});

test('TC-17-11b 添加已有数据集：可拖拽、也可点开系统目录选择框', async () => {
  const { module } = loadClient();
  const { zh } = module.__test.strings;
  assert.ok(SOURCE.includes("className: 'hyd-drop'"), '要有拖拽区');
  assert.ok(SOURCE.includes('onDrop: onDrop'));
  assert.ok(SOURCE.includes('getPathForFile'), '新 Electron 要走 webUtils.getPathForFile');
  // 「点击后跳出文件目录」走宿主原生选择框，不是网页的 <input type=file>。
  assert.ok(SOURCE.includes('openDirectoryPicker'), '拖拽区点击要能打开目录选择框');
  assert.ok(SOURCE.includes("ctx.get('uiWorkspace')"), '绑定宿主的 uiWorkspace.pickDirectory');
  assert.ok(zh.dropHint.includes('选择文件夹'), '点击行要说清是选择文件夹');
  // 三态：picked / cancelled / unavailable —— 只有「没有选择框」才退到应用内浏览器。
  module.__test.setDirectoryPicker(null);
  const noService = await module.__test.openDirectoryPicker();
  assert.equal(noService.status, 'unavailable');
  module.__test.setDirectoryPicker(() => Promise.reject(new Error('directory picker failed: unavailable')));
  return module.__test
    .openDirectoryPicker()
    .then((outcome) => {
      // 原生选择框在纯浏览器访问时是 reject，不是「用户取消」——必须弹应用内浏览器兜底。
      assert.equal(outcome.status, 'unavailable');
      module.__test.setDirectoryPicker(() => Promise.resolve(null));
      return module.__test.openDirectoryPicker();
    })
    .then((outcome) => {
      assert.equal(outcome.status, 'cancelled', '用户主动取消不该再弹浏览器');
      module.__test.setDirectoryPicker(() => Promise.resolve('/tmp/x'));
      return module.__test.openDirectoryPicker();
    })
    .then((outcome) => {
      assert.equal(outcome.status, 'picked');
      assert.equal(outcome.path, '/tmp/x');
    });
});

test('TC-17-11e 应用内目录浏览器：原生选择框不可用时也能浏览并选中', () => {
  const { module } = loadClient();
  const { zh } = module.__test.strings;
  // 浏览器靠 uiWorkspace.listDirectory（host 侧 RPC），不依赖任何原生能力。
  assert.ok(SOURCE.includes('listDirectory'), '要用 uiWorkspace.listDirectory 列目录');
  assert.ok(SOURCE.includes('function DirectoryBrowser'), '要有应用内目录浏览器组件');
  assert.ok(zh.browseUnavailable.includes('填完整路径'), '列不了目录时要给手填兜底');
  assert.ok(zh.browsePickThis.includes('这个文件夹'));
  const calls = [];
  module.__test.setDirectoryLister((path) => {
    calls.push(path);
    return Promise.resolve({
      path: path || '/Users/me',
      home: '/Users/me',
      crumbs: [{ name: 'me', path: '/Users/me' }],
      entries: [{ name: 'data', path: '/Users/me/data' }],
    });
  });
  return module.__test.browseDirectory(undefined).then((outcome) => {
    assert.equal(outcome.listing.path, '/Users/me');
    assert.equal(outcome.listing.entries[0].name, 'data');
    assert.equal(calls.length, 1);
    module.__test.setDirectoryLister(() => Promise.reject(new Error('nope')));
    return module.__test.browseDirectory('/x');
  }).then((outcome) => {
    // 失败要带原因回来：界面显示「列不了目录」+ 宿主原话，而不是一直转圈。
    assert.equal(outcome.listing, null, '列目录失败时不能当成功返回');
    assert.equal(outcome.reason, 'nope', '失败原因要原样带出来，否则排查不到');
    module.__test.setDirectoryLister(null);
    return module.__test.browseDirectory('/y');
  }).then((outcome) => {
    assert.equal(outcome.listing, null);
    assert.ok(outcome.reason, '连服务都没有时也要给一个原因码');
  });
});

test('TC-17-11c 目录 → 数据集 id：自动起名，认出公开数据集别名', () => {
  const { module } = loadClient();
  const { zh } = module.__test.strings;
  assert.ok(SOURCE.includes('idFromPath'), '目录名要能自动变成 id');
  assert.ok(SOURCE.includes('publicAliasOf'), '目录里带着公开数据集别名时要自动认出来');
  // 对话框里不再让用户手填数据集名字：id 从目录名来，显示名在数据列表里改。
  assert.ok(!SOURCE.includes("t('fieldId')"), '对话框里不该再有「数据集 id」这一栏');
  assert.ok(SOURCE.includes('detectedAlias'), '认出公开数据集别名时要给一句提示');
  assert.ok(zh.publicNoType.includes('不用选'), '公开数据集要说明不用选数据类型');
});

test('TC-17-11d 登记片段与真实工具参数逐条对齐（register_local 没有 kind）', () => {
  const { module } = loadClient();
  const { registerSnippet } = module.__test;
  // 公开数据集：只给 path（reader 留空由插件按 id 取）。
  const pub = registerSnippet({ id: 'camels_us', dir: '/data/CAMELS_US', kind: 'public', dataType: 'auto' });
  assert.ok(pub.includes('action: "register_local"'));
  assert.ok(pub.includes('id: "camels_us"'));
  assert.ok(pub.includes('path: "/data/CAMELS_US"'));
  assert.ok(!pub.includes('reader:'), '公开数据集的 reader 必须留空');
  assert.ok(!pub.includes('kind:'), 'register_local 没有 kind 参数，写上去会被拒');
  // 自动判断：落到通用自制布局；步长不选就不写，由工具按目录里实际有的步长识别。
  const auto = registerSnippet({ id: 'acc', dir: '/data/acc', kind: 'auto', dataType: 'auto' });
  assert.ok(auto.includes('reader: "selfmade"'));
  assert.ok(!auto.includes('timeUnit'), '不选步长时不该替用户编一个（工具会按目录识别）');
  // 用户明确只登记其中几个步长时才写进去。
  const narrowed = registerSnippet({ id: 'acc', dir: '/data/acc', kind: 'auto', dataType: 'selfmade', timeUnits: ['1D', '3h'] });
  assert.ok(narrowed.includes('timeUnits: ["1D","3h"]'));
  const single = registerSnippet({ id: 'acc', dir: '/data/acc', kind: 'auto', dataType: 'selfmade', timeUnits: ['1D'] });
  assert.ok(single.includes('timeUnit: "1D"'));
  // 具体类型：读什么写什么；不需要步长的 reader 不写 timeUnit。
  const station = registerSnippet({ id: 'st', dir: '/data/st', kind: 'other', dataType: 'station' });
  assert.ok(station.includes('reader: "station"'));
  assert.ok(!station.includes('timeUnit:'), 'station 不需要步长，写上是噪音');
  // 选了「自动判断」但目录名本身是公开数据集：仍然不能写 reader。
  const autoPublic = registerSnippet({ id: 'camels_us', dir: '/data/CAMELS_US', kind: 'auto', dataType: 'auto' });
  assert.ok(!autoPublic.includes('reader:'), '目录名命中公开别名时也不该写 reader');
  assert.ok(!autoPublic.includes('timeUnit:'));
  // 步长枚举与上游一致，只有这五种。
  assert.deepEqual(Array.from(module.__test.timeUnits), ['1h', '3h', '1D', '8D', '1M']);
});

test('TC-17-13b 目录名派生 id：公开别名原样保留（CAMELS_US 不能变成 camels-us）', () => {
  const { module } = loadClient();
  const { idFromPath, publicAliasOf } = module.__test;
  // 大小写 + 前缀后缀都要认出来，否则会落进「自制数据集」分支并被要求填 reader。
  assert.equal(idFromPath('/Users/me/data/CAMELS_US'), 'camels_us');
  assert.equal(idFromPath('/Users/me/data/camels_us'), 'camels_us');
  assert.equal(idFromPath('/Volumes/disk/camels_us_v2/'), 'camels_us');
  assert.equal(publicAliasOf('CAMELS_US'), 'camels_us');
  // 普通目录：小写 + 非字母数字折成连字符，且不以连字符开头结尾。
  assert.equal(idFromPath('/Users/me/data/My Basin 2020'), 'my-basin-2020');
  assert.equal(idFromPath('/Users/me/data/--weird--'), 'weird');
  assert.equal(publicAliasOf('/Users/me/data/My Basin 2020'), '');
});

test('TC-17-13 数据集显示名可改：只影响这里，不动真实文件夹', () => {
  const { module, localStorage } = loadClient();
  const { zh } = module.__test.strings;
  // 组件用的是 window.localStorage，这里直接验读写函数的行为。
  module.__test.saveDisplayNames({ camels_us: '美国 671 流域' });
  const raw = localStorage.getItem('hydrosystem.displayNames');
  assert.ok(raw.includes('671'), '显示名要写进 localStorage');
  assert.deepEqual(module.__test.readDisplayNames().camels_us, '美国 671 流域');
  // 每条演示数据都带默认显示名，界面上不会出现「只有 id」的裸行。
  for (const item of Array.from(module.__test.demo.datasets)) {
    assert.ok(item.name && item.name !== item.id, `数据集 ${item.id} 缺默认显示名`);
  }
  assert.ok(zh.renameHint.includes('不动真实文件夹'));
  assert.equal(zh.colName, '名称');
});

test('TC-17-12 对话框的遮罩、输入框、代码块样式齐全', () => {
  const { module } = loadClient();
  const css = module.__test.css();
  for (const rule of ['.hyd-modal{', '.hyd-dialog{', '.hyd-input,.hyd-select{', '.hyd-code{', '.hyd-pubrow{']) {
    assert.ok(css.includes(rule), `样式缺 ${rule}`);
  }
  assert.match(css, /\.hyd-root\{[^}]*position:relative/, '遮罩要有定位祖先');
});

test('TC-17-07 注册时抛错只 warn，不影响另一个 slot', () => {
  const { module, warnings } = loadClient();
  const registered = [];
  const ctx = {
    slots: {
      inject(key, run) {
        const iterator = run();
        let step = iterator.next();
        while (!step.done) step = iterator.next();
      },
      register(definition) {
        if (definition.name === 'main') throw new Error('main occupied');
        registered.push(definition);
        return () => {};
      },
    },
  };
  assert.doesNotThrow(() => module.apply(ctx));
  assert.ok(warnings.some((line) => line.includes('sidebar registration failed')));
  assert.ok(registered.some((item) => item.name === 'settings.section'));
});
test('TC-17-15 数据页文案书面化：拖拽区两行、无时间步长选择、帮助链接在标签下方', () => {
  const { module } = loadClient();
  const { zh, en } = module.__test.strings;
  // 拖拽区就两行：一行说明拖拽，一行说明点击；不再有第三行彩色小字。
  assert.equal(zh.dropTitle, '将数据文件夹拖拽至此处');
  assert.equal(zh.dropHint, '或点击此处选择文件夹');
  assert.equal(zh.dropPick, undefined, '第三行「点这里选文件夹…」已合并到上一行');
  assert.ok(!SOURCE.includes("className: 'pick'"), '不再渲染第三行');
  // 目录说明改成书面语，且不出现口语的「只登记」。
  assert.equal(zh.fieldDirHint, '仅记录路径，不复制文件。');
  assert.ok(!zh.fieldDirHint.includes('只登记'));
  // 时间步长不再让用户选：没有 chips、没有对应文案。
  assert.equal(zh.fieldTimeUnit, undefined, '步长完全随数据集，不再提供选择');
  assert.ok(!SOURCE.includes('hyd-units'), '不渲染步长按钮组');
  assert.ok(SOURCE.includes('TIME_UNITS'), '但工具支持的步长常量仍在，用于生成片段/说明');
  // 「这是什么？」挂在标签正下方，用下划线样式。
  assert.ok(SOURCE.includes("'.hyd-dialog .row .lab{display:flex;flex-direction:column"), '标签与链接上下排列');
  assert.ok(SOURCE.includes('text-decoration:underline;text-underline-offset:2px'), '帮助链接是下划线样式');
  // 英文侧同步。
  assert.equal(en.dropTitle, 'Drag the data folder here');
  assert.equal(en.fieldDirHint, 'Records the path only; files are not copied.');
  assert.equal(en.fieldTimeUnit, undefined);
});

test('TC-17-17 真实通道：端点前缀固定，登记表一行能映射成面板形状', () => {
  const app = loadClient().module.__test
  assert.equal(app.apiBase, '/hydrosystem/api')

  // 完整记录：时间范围与步长原样进界面，流域数用登记表的真实值。
  const row = app.adaptDataset({
    id: 'camels_us',
    kind: 'public',
    reader: 'camels_us',
    path: '/data/camels_us',
    timeUnits: ['1D'],
    ready: true,
    hints: [],
    basinCount: 671,
    timeRange: ['1980-01-01', '2014-12-31'],
  })
  assert.equal(row.id, 'camels_us')
  assert.equal(row.kind, 'public')
  assert.equal(row.basins, 671)
  assert.equal(row.range, '1980-01-01 ~ 2014-12-31')
  assert.equal(row.step, '1D')
  assert.equal(row.ready, true)
  assert.deepEqual(Array.from(row.missing), [])

  // 缺字段不许编数字：流域数 / 时间范围 / 步长一律显示「—」。
  const sparse = app.adaptDataset({ id: 'x', kind: 'selfmade', ready: false, hints: ['缺少 timeseries/1D_units_info.json'] })
  assert.equal(sparse.basins, null)
  assert.equal(sparse.range, '—')
  assert.equal(sparse.step, '—')
  assert.equal(sparse.ready, false)
  assert.deepEqual(Array.from(sparse.missing), ['缺少 timeseries/1D_units_info.json'])

  // 多步长数据集：一个目录同时有 3h 和 1D 时两个都显示。
  const multi = app.adaptDataset({ id: 'y', timeUnits: ['3h', '1D'] })
  assert.equal(multi.step, '3h / 1D')
})

test('TC-17-17b R27 数据卡：时段点号格式进指标行，路径下如实展示可读变量（缺 PET 也照实列）', () => {
  const app = loadClient().module.__test
  // 时段范围用点号日期（1981.10.01~2020.09.30），与「大小 / 时间步长」同行。
  const ch = app.adaptDataset({
    id: 'camels_ch', kind: 'public', reader: 'camels_ch', ready: true,
    timeUnits: ['1D'], basinCount: 331, timeRange: ['1981-10-01', '2020-09-30'],
    variables: { discharge_vol: 'm3/s', precipitation: 'mm/d', temperature_mean: 'degC' },
  })
  assert.equal(ch.rangeDot, '1981.10.01~2020.09.30')
  assert.equal(ch.range, '1981-10-01 ~ 2020-09-30', '表格列仍用原格式')
  // 变量对象 → [{name,unit,zh,en,title,titleEn}]：保留真实变量，配中英双语释义（随界面语言切换）。
  // 客户端跑在 vm 上下文里，对象原型跨realm，用 JSON 归一后再比。
  const plain = (x) => JSON.parse(JSON.stringify(x))
  assert.deepEqual(plain(ch.variables), [
    { name: 'discharge_vol', unit: 'm3/s', zh: '流量·体积', en: 'Discharge (vol.)', title: 'discharge_vol · 体积流量，单位立方米/秒 · m3/s（立方米/秒）', titleEn: 'discharge_vol · Volumetric discharge, m³/s · m3/s' },
    { name: 'precipitation', unit: 'mm/d', zh: '降雨', en: 'Precipitation', title: 'precipitation · 降水量 · mm/d（毫米/天）', titleEn: 'precipitation · Precipitation · mm/d' },
    { name: 'temperature_mean', unit: 'degC', zh: '平均气温', en: 'Mean temp.', title: 'temperature_mean · 日平均气温 · degC（摄氏度）', titleEn: 'temperature_mean · Daily mean temperature · degC' },
  ])
  assert.equal(ch.variables.some((v) => /pet|evapotranspiration/i.test(v.name)), false)

  // 拿不到变量 → 空数组（界面显示「—」），不编造。
  assert.deepEqual(plain(app.adaptDataset({ id: 'z', variables: null }).variables), [])
  // 数组形态也兼容，同样配双语释义。
  assert.deepEqual(plain(app.adaptVariables([{ name: 'flow', unit: 'mm/d' }, { name: 'rain' }])),
    [
      { name: 'flow', unit: 'mm/d', zh: '流量', en: 'Flow', title: 'flow · 河流流量 · mm/d（毫米/天）', titleEn: 'flow · River discharge · mm/d' },
      { name: 'rain', unit: '', zh: '降雨', en: 'Rain', title: 'rain · 降水量', titleEn: 'rain · Precipitation' },
    ])
  // 中文释义：降雨 / 潜在蒸散发 / 蒸散发 分得清；认不出的变量原样退回英文名（不编造含义）。
  assert.equal(app.describeVariable('precipitation', 'mm/d').zh, '降雨')
  assert.equal(app.describeVariable('potential_evapotranspiration', 'mm/d').zh, '潜在蒸散发')
  assert.equal(app.describeVariable('evapotranspiration', 'mm/d').zh, '蒸散发')
  assert.equal(app.describeVariable('mystery_var', '').zh, 'mystery_var')
  assert.equal(app.describeVariable('mystery_var', '').title, 'mystery_var')
  // 英文释义同样齐全（界面切到 EN 时用），未知变量中英都退回英文名。
  assert.equal(app.describeVariable('precipitation', 'mm/d').en, 'Precipitation')
  assert.equal(app.describeVariable('potential_evapotranspiration', 'mm/d').en, 'Potential ET')
  assert.equal(app.describeVariable('mystery_var', '').en, 'mystery_var')
  assert.equal(app.describeVariable('mystery_var', '').titleEn, 'mystery_var')
  // 无时段 → 点号格式也是「—」。
  assert.equal(app.adaptDataset({ id: 'w' }).rangeDot, '—')

  // 源码：指标行含 fieldRange（第 4 项），详情 meta 在路径下渲染变量行。
  const { module } = loadClient()
  const css = module.__test.css()
  assert.ok(css.includes('.hyd-data-metrics{display:grid;grid-template-columns:1fr 1fr 1fr 1.8fr;gap:8px;}'), '指标行前三格等宽、日期格稍宽（方案 B，均匀平铺且日期正常字号）')
  assert.ok(css.includes('.hyd-metric-range b{font-size:14px;white-space:nowrap'), '时间覆盖整段日期强制不换行（不从中间断成两行）')
  assert.ok(css.includes('border:1px solid var(--hyd-line);padding:11px 9px 12px;border-radius:10px;display:grid;gap:4px;text-align:center;}'), '每个指标格标签相对数值水平居中（用户要求每格居中）')
  assert.ok(SOURCE.includes("className: item[0] === t('fieldRange') ? 'hyd-metric-range'"), '时段格打上 hyd-metric-range 类')
  assert.ok(css.includes('.hyd-varlist{') && css.includes('.hyd-vartag{'), '变量行样式齐全')
  assert.ok(SOURCE.includes("[t('fieldRange'), current.rangeDot]"), '时段进指标行（点号格式）')
  assert.ok(SOURCE.includes("label: t('fieldVars')"), '路径下渲染变量行')
  // 变量标签：整条一行（中文名/英文名 + 英文名·单位），短标签可同行多个；随界面语言切换。
  assert.ok(SOURCE.includes("var label = lang === 'en' ? (v.en || v.name) : (v.zh || v.name);"), '变量标签按当前语言选中/英文名')
  assert.ok(SOURCE.includes("var tip = lang === 'en' ? (v.titleEn || v.name) : (v.title || v.name);"), '悬浮解释也按语言切换')
  assert.ok(SOURCE.includes("h('b', null, label)"), '变量标签以选中的语言名为首')
  assert.ok(css.includes('.hyd-vartag{display:inline-flex;align-items:baseline;gap:5px;white-space:nowrap'), '变量标签整条一行不换行（长名也一行，短的同行多个）')
  assert.ok(SOURCE.includes('var lang = props.lang === \'en\' ? \'en\' : \'zh\';'), 'DataTab 接收当前语言')
  assert.ok(SOURCE.includes('lang: lang,'), 'App 把语言传给 DataTab')
  // 悬浮解释用 CSS 伪元素 tooltip（`data-tooltip` 属性），不走原生 title（某些宿主下原生 title 不弹）。
  assert.ok(SOURCE.includes("'data-tooltip': tip"), '变量标签用 data-tooltip 属性而非原生 title')
  assert.ok(css.includes('.hyd-vartag::after{content:attr(data-tooltip)'), 'CSS ::after 从 data-tooltip 取悬浮解释文字')
  assert.ok(css.includes('.hyd-vartag:hover::after,.hyd-vartag:focus-visible::after{opacity:1'), '悬浮 0.3s 后滑出 tooltip')
  // 路径：块级满宽 + 在「/」处软折行，长路径不缩成左边一小条。
  assert.ok(css.includes('.hyd-field .hyd-path-value{display:block;width:100%'), '路径值块级满宽')
  assert.ok(SOURCE.includes("value: pathNodes(current.path)"), '路径按目录边界软折行')
  assert.ok(SOURCE.includes("valueClass: 'hyd-path-value'"), '路径值打上 hyd-path-value 类')
  const pn = app.pathNodes('/a/b/c')
  assert.ok(Array.isArray(pn) && pn.some((n) => n && n.type === 'wbr'), 'pathNodes 在分隔符后插入 wbr 软换行点')
  assert.equal(app.pathNodes(''), '', '空路径原样返回')
})

test('TC-17-18 真实通道：体积格式化与工具层同口径；无 fetch 时不假装在线', () => {
  const app = loadClient().module.__test
  assert.equal(app.formatBytesText(14565262987), '13.6 GiB')
  assert.equal(app.formatBytesText(0), '0 B')
  assert.equal(app.formatBytesText(null), '—')
})

test('TC-17-19 登记可交给会话；下载改由面板内确定性执行（不再把下载提示词丢给 agent）', () => {
  const app = loadClient().module.__test

  // 没有会话服务时明确失败，而不是假装已开始。
  app.setSessionStarter(null)
  assert.equal(app.startAgentPrompt('看这个目录').ok, false)

  /** @type {string[]} */
  const sent = []
  app.setSessionStarter((prompt) => {
    sent.push(prompt)
    return { ok: true, mode: 'session' }
  })
  const result = app.startAgentPrompt('请帮我登记这个目录')
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'session')
  assert.deepEqual(sent, ['请帮我登记这个目录'])

  // 下载确认按钮现在调 onDownload → downloads.command(id,'start',{confirm:true})，
  // 由面板内确定性执行；不再把下载提示词交给会话，也不该有旧的 /download 请求。
  const source = SOURCE
  assert.match(source, /props\.onDownload\(picked\)/)
  assert.match(source, /downloads\.command\(id, 'start', \{ confirm: true \}\)/)
  assert.doesNotMatch(source, /apiPost\('\/download'/)
  // 登记仍保留「让 agent 帮我登记」的会话通道（需要现场判断目录层级时才用）。
  assert.match(source, /props\.handoff\.start\(prompt, id/)
})

test('TC-17-20 核查：确定性程序就地跑，不开会话', () => {
  const { module } = loadClient()
  const zh = module.__test.strings.zh
  const en = module.__test.strings.en

  assert.equal(zh.fieldInspect, '核查结果')
  assert.equal(zh.inspectRun, '核查')
  assert.equal(en.fieldInspect, 'Check result')
  // 文案要说清是「就地确定性体检」，不再把用户支去开对话。
  assert.match(zh.inspectNever, /确定性/)
  assert.match(zh.inspectNever, /就地|几秒/)
  assert.equal(zh.inspectNever.includes('新对话'), false, '核查结果不该出现在新对话里')
  assert.equal('inspectPrompt' in zh, false, '核查提示词已删除')

  assert.equal(zh.dataRunUsability, '核查全部流域')
  // 核查启动/取消走 apiDataPost：旧宿主 404/405 会映射成「完全退出 DSH」指引，而不是泛化报错。
  assert.match(SOURCE, /apiDataPost\('\/dataset-audit-start'/)
  assert.match(SOURCE, /apiDataPost\('\/dataset-audit-cancel'/)
  assert.match(SOURCE, /h\('progress',/)
  assert.match(zh.dataAuditProgress, /\{done\}\/\{total\}/)
  assert.match(SOURCE, /function CheckResult/)
  assert.match(SOURCE, /function normalizeCheck/)
  assert.doesNotMatch(SOURCE, /inspectPrompt/)
  // 「什么时候该核查」要有话说。
  assert.match(zh.inspectHint, /刚下载|刚登记/)
  assert.match(zh.checkSummary, /\{ok\}/)
  assert.match(zh.checkSummary, /\{anomalies\}/)

  // normalizeCheck 要同时吃「新鲜结果」与「登记表 lastCheck」两种形状。
  const fresh = module.__test.normalizeCheck({
    checkedAt: '2026-12-07T03:00:00Z',
    variable: 'streamflow',
    timeRange: ['1980-01-01', '2020-12-31'],
    summary: { basinsChecked: 3, basinsOk: 3, basinCount: 671, sampled: true, ok: true, anomalyCount: 2, missingPctMax: 0.01 },
    basins: [{ basinId: '01052500', ok: true, rows: 14975, missingPct: 0.01, anomalyCount: 2 }],
  })
  assert.equal(fresh.variable, 'streamflow')
  assert.equal(fresh.summary.basinsChecked, 3)
  assert.equal(fresh.basins.length, 1)
  assert.match(fresh.range, /1980-01-01 ~ 2020-12-31/)

  const stored = module.__test.normalizeCheck({
    at: '2026-12-07T03:00:00Z',
    variable: 'streamflow',
    basinsChecked: 3,
    basinsOk: 3,
    basinCount: 671,
    sampled: true,
    ok: true,
    anomalyCount: 2,
    missingPctMax: 0.01,
  })
  assert.equal(stored.summary.basinsChecked, 3)
  assert.equal(stored.basins, null, 'lastCheck 没有逐流域明细')
  assert.equal(module.__test.normalizeCheck(null), null)
})

test('TC-17-20b 逐流域核查：缺测/负值给出具体日期样例', () => {
  const { module } = loadClient()
  const t = (key) => module.__test.strings.zh[key] ?? key
  const issues = module.__test.basinAuditIssues({
    status: 'review', unit: '1D',
    missing: { precipitation: 1, potential_evapotranspiration: 0, streamflow: 0 },
    negative: { precipitation: 0, potential_evapotranspiration: 0, streamflow: 1 },
    missingSample: { precipitation: ['2001-02-15'] },
    negativeSample: { streamflow: ['2001-05-20'] },
  }, t)
  const joined = issues.join(' | ')
  assert.match(joined, /降水缺测 1 步/)
  assert.match(joined, /2001-02-15/)
  assert.match(joined, /径流有 1 个负值/)
  assert.match(joined, /2001-05-20/)
  // 没有样例日期时不硬塞「例如」。
  const noSample = module.__test.basinAuditIssues({
    status: 'review', unit: '1D',
    missing: { precipitation: 3, potential_evapotranspiration: 0, streamflow: 0 },
    negative: { precipitation: 0, potential_evapotranspiration: 0, streamflow: 0 },
  }, t).join(' | ')
  assert.match(noSample, /降水缺测 3 步/)
  assert.equal(noSample.includes('例如'), false)
})

test('TC-17-20c 结构性缺测的可选变量单独说明，不按「缺测 N 步」误报', () => {
  const { module } = loadClient()
  const t = (key) => module.__test.strings.zh[key] ?? key
  // CAMELS-CH 观测版无 PET 时序：optionalMissing 命中，PET 的 missing 计数虽为全量也不应渲染成缺测告警。
  const issues = module.__test.basinAuditIssues({
    status: 'review', unit: '1D',
    missing: { precipitation: 0, potential_evapotranspiration: 400, streamflow: 0 },
    negative: { precipitation: 0, potential_evapotranspiration: 0, streamflow: 0 },
    optionalMissing: ['potential_evapotranspiration'],
  }, t).join(' | ')
  assert.match(issues, /潜在蒸散/)
  assert.match(issues, /结构性缺失/)
  assert.equal(issues.includes('缺测 400 步'), false)
  // 没有 optionalMissing 时不出现该说明。
  const plain = module.__test.basinAuditIssues({
    status: 'ready', unit: '1D',
    missing: { precipitation: 0, potential_evapotranspiration: 0, streamflow: 0 },
    negative: { precipitation: 0, potential_evapotranspiration: 0, streamflow: 0 },
  }, t).join(' | ')
  assert.equal(plain.includes('结构性缺失'), false)
})

test('TC-17-21 新会话落在当前工作区、用标准模式', () => {
  const { module } = loadClient()
  const app = module.__test

  // 宿主 preset 注册表里 default 就是 standard；新会话必须显式要它，否则会落到别的模式。
  assert.equal(app.agentPreset, 'standard')
  assert.match(SOURCE, /agentPreset: AGENT_PRESET/)
  assert.match(SOURCE, /agentPreset: '?AGENT_PRESET'?/)

  // 侧栏没有「当前工作区」读接口，只能从最近更新的那个会话的 cwd 推。
  const sessionRow = (id, cwd, updatedAt, origin) => ({
    agentAvailable: true,
    sessionId: id,
    updatedAt,
    running: false,
    blank: false,
    cwd,
    ...(origin === undefined ? {} : { origin }),
  })
  const sessions = {
    list: {
      getSnapshot: () => ({
        ids: ['a', 'b', 'c'],
        byId: {
          a: sessionRow('a', '/Users/x/old', 100),
          b: sessionRow('b', '/Users/x/project', 900),
          c: sessionRow('c', '/Users/x/project', 999, 'subagent'),
        },
      }),
    },
  }
  assert.equal(app.currentProjectPath(sessions), '/Users/x/project', '取最近更新、且跳过子智能体')

  // 没有任何会话带 cwd 时返回 null（调用方据此退化成按默认方式建会话）。
  assert.equal(
    app.currentProjectPath({ list: { getSnapshot: () => ({ ids: [], byId: {} }) } }),
    null,
  )
  // 服务形状不对也不能抛，界面要能照常显示。
  assert.equal(app.currentProjectPath({}), null)

  // 建会话时先用 workspaces.create 把目录换成工作区 id，拿不到才退回带 cwd 建。
  assert.match(SOURCE, /workspaces\.create\(\{ path: projectPath \}\)/)
  assert.match(SOURCE, /workspaceId: resolved, agentPreset: AGENT_PRESET/)
  assert.match(SOURCE, /cwd: projectPath, agentPreset: AGENT_PRESET/)
})

/* ------------------------------------------------------------------ *
 * TC-17-21…24：模型页与产物页（第七轮）
 * ------------------------------------------------------------------ */

/** 把 createElement 树摊平成字符串，便于断言「这句话出现在页面上」。 */
function flatten(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flatten).join(' ')
  if (typeof node === 'object' && node.props) {
    // 假 React 的 createElement 把子节点放在 node.children（不是 props.children）。
    return [
      flatten(node.children),
      Object.values(node.props).filter((v) => typeof v === 'string').join(' '),
    ].join(' ')
  }
  return ''
}

test('TC-17-21 结构示意图：10 个可率定模型都有模块链，且内容说人话（不是变量名堆）', () => {
  const { module } = loadClient();
  const app = module.__test;
  const calibratable = [
    'gr4j', 'xaj', 'xaj_mz', 'gr1a', 'gr2m', 'gr3j', 'gr5j', 'gr6j', 'hymod', 'dhf',
  ];
  for (const id of calibratable) {
    assert.ok(app.models[id], `模型 ${id} 缺结构示意`);
    assert.ok(app.models[id].main.length >= 4, `模型 ${id} 的模块链太短`);
  }
  const gr4j = flatten(app.FlowChart({ flow: app.MODEL_FLOWS.gr4j, onToggle: () => {} }));
  assert.match(gr4j, /降水/);
  assert.match(gr4j, /UH1/);
  assert.match(gr4j, /径流/);
  // 其余模型走线性流程，也要画得出来。
  const linear = flatten(app.FlowChart({ flow: app.autoFlow(app.models.gr1a), onToggle: () => {} }));
  assert.match(linear, /hyd-flowchart/);
  // 未知模型不画（宁可空着，也不要画一张假的图）。
  assert.equal(app.ModelShape({ t: app.t, model: 'no_such_model' }), null);
});

test('TC-17-32 结构示意：图示/公式两视图可切换；每个模块都有解释；公式覆盖 10 个模型', () => {
  const { module } = loadClient();
  const app = module.__test;
  const zh = app.strings.zh;
  for (const key of ['shapeFlow', 'shapeFormula', 'shapeFlowHint', 'shapeFormulaHint']) {
    assert.ok(zh[key], `缺文案 ${key}`);
    assert.ok(app.strings.en[key], `英文缺文案 ${key}`);
  }

  // 两个切换按钮都在，各占一半宽度，公式排在前面（默认视图 = 公式）。
  const tree = flatten(app.ModelShape({ t: app.t, model: 'gr4j' }));
  assert.match(tree, /公式/);
  assert.match(tree, /图示/);
  assert.ok(tree.indexOf('公式') < tree.indexOf('图示'), '公式应排在图示之前');
  assert.match(SOURCE, /initialView === 'flow' \? 'flow' : 'formula'/);
  // 两格各占一半：flex:1 1 0 + width:50%。
  assert.match(SOURCE, /\.hyd-seg-inline \.hyd-seg-item\{flex:1 1 0;width:50%/);
  // 说明文字不再上页面，只留成 title 提示。
  assert.match(SOURCE, /title: t\('shapeFormulaHint'\)/);
  assert.match(SOURCE, /title: t\('shapeFlowHint'\)/);
  assert.doesNotMatch(SOURCE, /view === 'flow' \? t\('shapeFlowHint'\)/);
  assert.doesNotMatch(SOURCE, /t\('modelSchematicHint'\)/);
  // 图示里模块可点（点开看图下方的解释），解释来自 MODULE_NOTES。
  assert.match(SOURCE, /className: 'node kind-' \+ String\(node\.kind \|\| 'proc'\)/);
  assert.match(SOURCE, /onToggle\(isOpen \? null : \{ id: String\(node\.id\), note: String\(note\) \}\)/);
  assert.match(SOURCE, /className: 'hyd-flownote' \}, note\)/);

  // 模型链里的每个 key 都必须有解释，不能有「点了没反应」的模块。
  const missing = [];
  for (const [id, shape] of Object.entries(app.models)) {
    for (const item of shape.main) {
      if (typeof app.MODULE_NOTES[item.key] !== 'string' || app.MODULE_NOTES[item.key].length < 10) {
        missing.push(id + ':' + item.key);
      }
    }
  }
  assert.equal(missing.join(','), '', '这些模块没有解释：' + missing.join(', '));

  // 公式视图按计算顺序给出步骤，参数名用模型真实参数名。
  const calibratable = ['gr4j', 'xaj', 'xaj_mz', 'gr1a', 'gr2m', 'gr3j', 'gr5j', 'gr6j', 'hymod', 'dhf'];
  for (const id of calibratable) {
    const formulas = app.MODEL_FORMULAS[id];
    assert.ok(formulas && Array.isArray(formulas.steps), `模型 ${id} 缺公式视图`);
    assert.ok(formulas.steps.length >= 4, `模型 ${id} 的公式步骤太少`);
    for (const step of formulas.steps) {
      assert.ok(typeof step.label === 'string' && step.label.length > 0, `${id} 有步骤缺标题`);
      assert.ok(typeof step.formula === 'string' && step.formula.length >= 4, `${id} 的「${step.label}」缺公式`);
    }
  }
  // gr4j 的公式必须出现真实参数名（x1..x4），不能是空壳。
  const gr4jFormula = flatten(app.ModelShape({ t: app.t, model: 'gr4j', initialView: 'formula' }));
  assert.match(gr4jFormula, /x1/);
  assert.match(gr4jFormula, /hyd-formula-body/);
})

test('TC-17-33 流动图：GR4J 画出 90%/10% 分叉、地下水交换与出口，且不出界', () => {
  const { module } = loadClient();
  const app = module.__test;
  const flow = app.MODEL_FLOWS.gr4j;
  assert.ok(flow, 'GR4J 应有显式流动图');
  const ids = flow.nodes.map((n) => n.id);
  for (const id of ['p', 'e', 'net', 's', 'pr', 'uh1', 'uh2', 'r', 'f', 'q']) {
    assert.ok(ids.includes(id), `缺节点 ${id}`);
  }
  const labels = flow.nodes.map((n) => n.label).join(' ');
  assert.match(labels, /降水/);
  assert.match(labels, /UH1/);
  assert.match(labels, /UH2/);
  assert.match(labels, /汇流水箱/);
  assert.match(labels, /地下水交换/);
  const edgeLabels = flow.edges.map((e) => e.label || '').join(' ');
  assert.match(edgeLabels, /90%/);
  assert.match(edgeLabels, /10%/);
  // 交换项挂在汇流水箱旁边（子标签写清 x2 与来源），不再单独拉一条长线。
  assert.match(labels, /地下水交换/);
  const subs = flow.nodes.map((n) => n.sub || '').join(' ');
  assert.match(subs, /x2 · 由 R 算/);
  assert.match(subs, /90% · x4 天/);

  // 全部节点、折线都在画布内，不许有画到框外的线。
  for (const node of flow.nodes) {
    assert.ok(node.x >= 0 && node.y >= 0, `节点 ${node.id} 坐标为负`);
    assert.ok(node.x + node.w <= flow.width, `节点 ${node.id} 横向出界`);
    assert.ok(node.y + node.h <= flow.height, `节点 ${node.id} 纵向出界`);
  }
  for (const edge of flow.edges) {
    for (const point of edge.points) {
      assert.ok(point[0] >= 0 && point[0] <= flow.width, '折线横向出界：' + point.join(','));
      assert.ok(point[1] >= 0 && point[1] <= flow.height, '折线纵向出界：' + point.join(','));
    }
  }

  // 点开的解释键必须真实存在，不能点了没反应。
  const missing = flow.nodes.filter((n) => n.note && typeof app.MODULE_NOTES[n.note] !== 'string').map((n) => n.note);
  assert.equal(missing.join(','), '');

  // 没有显式图的模型走线性流程：一格一个模块。
  for (const id of ['xaj', 'gr1a', 'gr2m', 'gr3j', 'gr5j', 'gr6j', 'hymod', 'dhf', 'xaj_mz']) {
    const auto = app.autoFlow(app.models[id]);
    assert.equal(auto.nodes.length, app.models[id].main.length, `${id} 的线性流程节点数不对`);
    assert.equal(auto.edges.length, auto.nodes.length - 1, `${id} 的连线数不对`);
  }

  // SVG 画出来带箭头与标签。
  const svg = flatten(app.FlowChart({ flow: flow, onToggle: () => {} }));
  assert.match(svg, /hyd-flowchart/);
  assert.match(svg, /edge-mark/);
  assert.match(svg, /edge-label/);
  assert.match(svg, /184 412/);
});

test('TC-17-34 公式排版：一行一条规则、参数标色、指数抬成上标', () => {
  const { module } = loadClient();
  const app = module.__test;
  assert.equal(app.formulaLines('a = 1\n\nb = 2').join('|'), 'a = 1|b = 2');

  const tokens = app.mathTokens('Perc = S′·(1 − (1 + (4/9 · S′/x1)⁴)^(−1/4))');
  assert.ok(tokens.some((t) => t.type === 'var' && t.value === 'x1'), 'x1 应标成参数');
  assert.ok(tokens.some((t) => t.type === 'sup' && t.value === '−1/4'), '指数应抬成上标');
  // 上标会吃掉 ^( ) 这三个字符（视觉上由 <sup> 表示），其余字符一个都不能少。
  assert.equal(tokens.map((t) => t.value).join(''), 'Perc = S′·(1 − (1 + (4/9 · S′/x1)⁴)−1/4)', '分段不能丢字符');

  assert.ok(app.mathTokens('SH1(s) = (s/x4)^2.5').some((t) => t.type === 'sup' && t.value === '2.5'));
  assert.ok(!app.mathTokens('max(P − E, 0)').some((t) => t.type === 'var'), 'max 里的 x 不是参数');
  assert.ok(!app.mathTokens('xx1').some((t) => t.type === 'var'), 'xx1 不是参数');

  // 渲染出的每一行都是独立 div（不再让浏览器把表达式从中间折开）。
  const body = flatten(app.ModelShape({ t: app.t, model: 'gr4j', initialView: 'formula' }));
  assert.match(body, /hyd-formula-line/);
  assert.match(body, /hyd-var/);
});

test('TC-17-35 公式断行断在语义处：除号另起一行、行尾逗号不留在式子里', () => {
  const { module } = loadClient();
  const app = module.__test;

  // 跨 realm 的数组原型不同，deepEqual 会假红；比 join 出来的字符串。
  assert.equal(
    app.splitFormulaLine('Ps = x1·(1 − (St/x1)²) ÷ (1 + (St/x1)²)').join('|'),
    'Ps = x1·(1 − (St/x1)²)|÷ (1 + (St/x1)²)',
    '除号要另起一行，否则窄栏里会被浏览器从中间硬折',
  );
  assert.equal(app.splitFormulaLine('a = 1，b = 2；').join('|'), 'a = 1|b = 2', '行尾逗号分号只是断行标记');
  assert.equal(app.splitFormulaLine('  ').length, 0, '空行不要产出空 div');
  assert.equal(app.splitFormulaLine(null).length, 0);

  // 软换行只在运算符后留机会，数字中间不留。
  const broken = app.softBreaks('a = 1 + 2');
  assert.ok(broken.includes('\u200b'), '运算符后要留零宽断点');
  assert.equal(broken.replace(/\u200b/g, ''), 'a = 1 + 2', '只插断点，不改字符');

  // 下标：`_{...}` 成组、`_t` 单字符，都抬成 <sub>。
  const subTokens = app.mathTokens('q9_t = ∑_{k=1..2} UH1_k');
  assert.ok(subTokens.some((t) => t.type === 'sub' && t.value === 't'), '_t 应成下标');
  assert.ok(subTokens.some((t) => t.type === 'sub' && t.value === 'k=1..2'), '_{} 成组下标');
  assert.equal(subTokens.map((t) => t.value).join(''), 'q9t = ∑k=1..2 UH1k', '下标不能丢字符');
  assert.ok(!app.mathTokens('snake_case_name').some((t) => t.type === 'sub'), '普通下划线命名不是下标');

  // 组件树里真的要出现 sub 节点（mathTokens 产出后还得被渲染成 <sub>）。
  const tree = app.ModelShape({ t: app.t, model: 'gr4j', initialView: 'formula' });
  const types = [];
  (function walk(node) {
    if (node == null || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node.type === 'string') types.push(node.type);
    if (node.type && typeof node.type === 'function') return walk(node.type(node.props));
    (node.children || []).forEach(walk);
  })(tree);
  assert.ok(types.includes('sub'), '公式里应出现 <sub> 下标');
  assert.ok(types.includes('sup'), '公式里应出现 <sup> 上标');
});

test('TC-17-22 模型页接的是 Host 真实接口：目录、参数范围、计划、启动、取消', () => {
  assert.match(SOURCE, /apiGet\('\/models'\)/);
  assert.match(SOURCE, /apiGet\('\/model-params\?model=' \+ encodeURIComponent\(id\)\)/);
  assert.match(SOURCE, /apiGet\('\/calibration-plan\?dataset=' \+ encodeURIComponent\(dataset\)/);
  assert.match(SOURCE, /apiPost\('\/calibrate', payload\)/);
  assert.match(SOURCE, /apiPost\('\/calibrate-cancel', \{ jobId: jobId \}\)/);
  // 预算与档位来自 Host（不许 client 自己写死 1800 这类数字）。
  assert.doesNotMatch(SOURCE, /plannedEvaluations\s*[:=]\s*\d{3,}/);
  assert.match(SOURCE, /budget\.plannedEvaluations/);
});

test('TC-17-23 率定向导：必填只三件套，默认值能直接跑；高级项全部折叠', () => {
  const { module } = loadClient();
  const zh = module.__test.strings.zh;
  for (const key of ['wizardPickModel', 'wizardPickDataset', 'wizardPickBasin', 'wizardTrain', 'wizardTest']) {
    assert.ok(zh[key], `缺文案 ${key}`);
  }
  // 提交体的字段名必须与工具参数一致（否则 Host 侧校验会全红）。
  assert.match(SOURCE, /trainPeriod: trainPeriod/);
  assert.match(SOURCE, /testPeriod: testPeriod/);
  assert.match(SOURCE, /basins: pickedBasins/);
  assert.match(SOURCE, /preset: preset/);
  assert.match(SOURCE, /loss: loss/);
  assert.match(SOURCE, /algorithm: algorithm/);
  // 高级项（预热/面积/河道/参数范围）只在展开后渲染。
  assert.match(SOURCE, /advanced\s*\?\s*h\(\s*'div'/);
  assert.match(SOURCE, /wizardMaxBasins/);
});

test('TC-17-24 产物页：指标/参数/注意事项/文件四块，缺数据时显示「没有判定」', () => {
  const { module } = loadClient();
  const zh = module.__test.strings.zh;
  for (const key of ['artifactMetrics', 'artifactParams', 'artifactWarnings', 'artifactFiles', 'artifactEmpty', 'noVerdict']) {
    assert.ok(zh[key], `缺文案 ${key}`);
  }
  assert.match(SOURCE, /apiGet\('\/artifact\?id=' \+ encodeURIComponent\(id\)\)/);
  // 指标标题必须写明是训练期：参数就是在这一段上调的，数字系统性偏乐观。
  assert.ok(zh.artifactTrainMetrics.includes('训练期'), '指标标题要写明训练期');
  assert.match(SOURCE, /result\.metrics/);
  assert.match(SOURCE, /result\.bestParams/);
  assert.match(SOURCE, /info\.warnings/);
  // warnings 必须排在指标之前（先看哪里不对劲，再看好不好）——只在产物页函数体里比。
  const artifactsBody = SOURCE.slice(SOURCE.indexOf('function ArtifactsTab(props)'), SOURCE.indexOf('function hasFetch()'));
  assert.ok(
    artifactsBody.indexOf("t('artifactWarnings')") < artifactsBody.indexOf("t('artifactTrainMetrics')"),
    '注意事项要排在指标前面',
  );
  // 产物分类标签本地化（不能把 calibration 这种英文直接怼到界面上）。
  assert.equal(module.__test.classLabel(module.__test.t, 'calibration'), '率定');
});

test('TC-17-25 环境没就绪时，模型页明确说原因并禁用「开始率定」，不给出假按钮', () => {
  const { module } = loadClient();
  const zh = module.__test.strings.zh;
  assert.ok(zh.envNotReady.includes('不能率定'), '要先说清为什么不能点');
  assert.ok(zh.envNotReadyHint.length > 0, '还要说怎么才能点上');
  assert.match(SOURCE, /var envReady = env === null \? true : env\.ready === true;/);
  assert.match(SOURCE, /className: 'hyd-btn hyd-mini accent', disabled: true \}, t\('btnCalibrate'\)/);
  // 不可率定的模型只给一句人话原因，不给按钮（靠 scope 判定，不依赖模型对象上有没有 calibratable 字段）。
  assert.match(SOURCE, /var excludedHere = isExcludedModel\(scope, current\);/);
  // 内置列表不再展示「暂不支持率定」分组：不能率定的模型不对外露面（m22201）。
  assert.ok(!SOURCE.includes("id: 'excluded'"), '不该再有 excluded 分组');
  assert.ok(!SOURCE.includes('DEMO_MODELS_EXCLUDED'), '演示常量也要清掉');
  // 主操作按钮用强调色：接入模型 + 开始率定。
  assert.match(SOURCE, /className: 'hyd-btn hyd-mini accent', disabled: onboarding/);
  // 模型名统一大写代号（显示名走一个函数，列表与详情共用）。
  assert.equal(module.__test.modelDisplayName({ id: 'gr4j', name: 'gr4j' }), 'GR4J');
  assert.equal(module.__test.modelDisplayName({ id: 'xaj_mz' }), 'XAJ-MZ');
  assert.equal(module.__test.modelDisplayName({ name: 'GR4J', modelRef: 'external:x:1' }), 'GR4J');
  // 模型标签换成实体感标签（色块 + 圆点），列表与详情都走 modelBadge。
  assert.match(SOURCE, /hyd-tag flag /);
  assert.equal(module.__test.modelBadge(module.__test.t, '快速上手').tone, 'quick');
  assert.equal(module.__test.modelBadge(module.__test.t, '中文流域常用').tone, 'cjk');
  // 参数数量写成「15 参数」并做成标签（原来是一句「15 个参数」的灰字）。
  assert.equal(module.__test.strings.zh.modelParamsUnit, '参数');
  assert.match(SOURCE, /className: 'hyd-tag flag plain' \}, String\(current\.nParams \|\| 0\) \+ ' ' \+ t\('modelParamsUnit'\)\)/);
  // 时间尺度标签：1D / 1H，接入模型缺省 1D。
  assert.equal(module.__test.modelTimeLabel({ id: 'gr4j', timeUnits: ['1D'] }), '1D');
  assert.equal(module.__test.modelTimeLabel({ id: 'xaj', timeUnits: ['1D', '1H'] }), '1D / 1H');
  assert.equal(module.__test.modelTimeLabel({ modelRef: 'external:x:1' }), '1D');
  assert.equal(module.__test.modelTimeLabel({ id: 'gr4j' }), '');
  // 左列表与右侧卡片按黄金分割排布（左窄右宽），不是 1fr 1fr。
  assert.match(SOURCE, /grid-template-columns:minmax\(0,1fr\) minmax\(0,1\.618fr\)/);
});

test('TC-17-26 产物列表按宿主真实字段适配：artifactId / basins[]（不是 id / basin）', () => {
  const { module } = loadClient();
  const { artifactIdOf, artifactBasinsText, artifactModelOf, artifactNseOf } = module.__test;
  // 与 src/artifacts/store.js 的 list() 同形。
  const item = {
    artifactId: 'camels_us__01013500__calibration__gr4j-1a2b3c4d',
    path: '/artifacts/camels_us/01013500/calibration/gr4j-1a2b3c4d',
    class: 'calibration',
    kind: 'gr4j-SCE_UA',
    dataset: 'camels_us',
    basins: ['01013500'],
    createdAt: '2026-12-07T01:00:00.000Z',
    bytes: 4096,
    files: [{ name: 'calibration.json', bytes: 4096 }],
    summary: { model: 'gr4j', algorithm: 'SCE_UA', preset: 'fast', metrics: { NSE: 0.7812, KGE: null, RMSE: 1.2 }, converged: true, diverged: false },
  };
  assert.equal(artifactIdOf(item), item.artifactId);
  assert.equal(artifactBasinsText(item), '01013500');
  assert.equal(artifactModelOf(item), 'gr4j');
  assert.equal(artifactNseOf(item), 0.7812);
  // 没有 summary 时退回 kind 前缀（kind 是 `${model}-${algorithm}`）。
  assert.equal(artifactModelOf({ artifactId: 'x', kind: 'xaj_mz-SCE_UA' }), 'xaj_mz');
  assert.equal(artifactNseOf({ artifactId: 'x', kind: 'gr4j-SCE_UA' }), null);
  assert.equal(artifactBasinsText({ artifactId: 'x', basins: [] }), '—');
  // 空对象不能抛，也不能编出 id。
  assert.equal(artifactIdOf({}), '');
  assert.equal(artifactIdOf(null), '');
})

test('TC-17-27 不可率定模型不给「开始率定」按钮，改为一句人话原因', () => {
  const { module } = loadClient();
  const { isExcludedModel, excludedReasonText, t } = module.__test;
  // 关键：excluded 项没有 calibratable 字段，必须靠 scope 判定，否则按钮会漏出来。
  assert.equal(isExcludedModel('excluded', { id: 'xaj_slw' }), true);
  assert.equal(isExcludedModel('calibratable', { id: 'gr4j', nParams: 4 }), false);
  assert.equal(isExcludedModel('calibratable', { id: 'x', calibratable: false }), true);
  assert.equal(excludedReasonText(t, 'no-param-range', ''), t('whyNoParams'));
  assert.equal(excludedReasonText(t, 'incompatible-signature', ''), t('whyIncompatible'));
  assert.equal(excludedReasonText(t, 'output-unit-m3s', ''), t('whyOutputUnit'));
  assert.equal(excludedReasonText(t, undefined, '上游的一句话'), '上游的一句话');
  assert.equal(excludedReasonText(t, undefined, ''), t('whyExcluded'));
  // 结构图只对画得出的模型渲染标题（否则会出现只有标题的空块）。
  assert.equal(module.__test.models.semi_xaj, undefined);
})

test('TC-17-28 率定向导：流域可搜索/可手输，提交前给一句「将要跑什么」', () => {
  const { module } = loadClient();
  const zh = module.__test.strings.zh;
  assert.match(SOURCE, /wizardBasinQuery/);
  assert.match(SOURCE, /typedBasins/);
  // 不能再把「只列前 40 个」当唯一入口。
  assert.ok(!/basins\.slice\(0, 40\)\.map\(function \(id\)/.test(SOURCE), '流域列表不能只截前 40 个当入口');
  assert.ok(zh.wizardSummary.includes('流域'));
  assert.ok(zh.wizardSummary.includes('训练'));
  assert.ok(zh.wizardSummary.includes('验证'));
  // dhf 的两个必填项必须在第一层出现（条件是模型 id）。
  assert.match(SOURCE, /base\.id === 'dhf'/);
  // 档位与目标函数不能再把英文代号怼到按钮上。
  assert.ok(zh.wizardPresetFast.includes('快速'));
  assert.ok(zh.wizardLossNSE.includes('NSE'));
  assert.match(SOURCE, /LOSS_CHOICES/);
})

test('率定配置显示四个日期控件，接入模型的参数范围经过校验后随任务提交', async () => {
  const states = [];
  let position = 0;
  const submissions = [];
  const { module } = loadClient({
    useState(initial) {
      const index = position++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
  });
  const app = module.__test;
  const model = { id: 'bucket', name: '双水库', modelRef: 'model:sha256:' + 'a'.repeat(64),
    parameters: [{ name: 'scale', min: 0.1, max: 0.9 }], warmupSteps: 0 };
  function render() {
    position = 0;
    return collect(app.CalibrationWizard({
      t: app.t, model, datasets: [{ id: 'sample', ready: true }], basins: ['B001'], initialBasins: ['B001'],
      initialTrain: ['2000-01-01', '2001-01-01'], initialTest: ['2001-01-02', '2001-04-02'],
      onClose() {}, onSubmit(payload) { submissions.push(payload); },
    }));
  }
  const fields = render();
  assert.deepEqual(fields.filter((node) => node.props.type === 'date').map((node) => node.props.value),
    ['2000-01-01', '2001-01-01', '2001-01-02', '2001-04-02']);
  const advanced = fields.find((node) => node.type === 'button' && textOf(node).trim().startsWith('高级选项'));
  assert.equal(advanced.props['aria-expanded'], false);
  advanced.props.onClick();
  const lower = () => render().find((node) => node.props['aria-label'] === '下限 · scale');
  const submit = () => render().find((node) => node.type === 'form').props.onSubmit({ preventDefault() {} });
  lower().props.onChange({ target: { value: '0' } });
  await submit();
  assert.equal(submissions.length, 0);
  assert.match(textOf(render().find((node) => node.props.role === 'alert')), /0\.1 至 0\.9/);
  lower().props.onChange({ target: { value: '0.2' } });
  await submit();
  assert.equal(submissions[0].modelRef, model.modelRef);
  assert.deepEqual(Object.keys(submissions[0].paramRanges), ['scale']);
  assert.deepEqual(Array.from(submissions[0].paramRanges.scale), [0.2, 0.9]);
});

test('TC-17-29 面板刷新时机可见：切页立刻刷、页面重新可见时刷、头部显示上次刷新时间', () => {
  const { module } = loadClient();
  const zh = module.__test.strings.zh;
  const en = module.__test.strings.en;
  // 用户要能回答「我的状态是什么时候刷的」——头部必须显示时间，而不是只有轮询。
  assert.ok(zh.freshAt.length > 0);
  assert.ok(Object.prototype.hasOwnProperty.call(en, 'freshAt'), '中英键集合必须一致');
  assert.ok(Object.prototype.hasOwnProperty.call(en, 'freshHint'));
  assert.match(SOURCE, /function clockText\(/, '要有只到秒的钟点格式化');
  assert.match(SOURCE, /className: 'hyd-fresh'/, '头部要有可点击的刷新时间');
  // 切 tab 就是「我想看最新的」，必须立刻取一次。
  assert.match(SOURCE, /setTab\(item\.id\);\s*\n\s*\/\/[^\n]*\n\s*void live\.refresh\(\);|setTab\(item\.id\);[\s\S]{0,200}void live\.refresh\(\);/);
  // 后台标签页的定时器会被节流，切回来要补一次。
  assert.match(SOURCE, /addEventListener\('visibilitychange'/);
})

test('TC-17-30b 核查日期填了不存在的日子：在「调整核查日期」旁给红色临时提示，下次点击即清', () => {
  const { module } = loadClient()
  const app = module.__test
  // 纯判定：不存在的日子（9 月 31 日）必须判 invalid，而不是静默放行让按钮「没反应」。
  assert.equal(app.auditDateProblem(['1980-10-01', '2014-09-31']), 'invalid')
  assert.equal(app.auditDateProblem(['2014-02-30', '2014-12-31']), 'invalid')
  assert.equal(app.auditDateProblem(['1980-10-01', '2014-09-30']), null)
  // 闰年 2 月 29 日是真的存在，不能误判。
  assert.equal(app.auditDateProblem(['2000-02-29', '2000-12-31']), null)
  assert.equal(app.auditDateProblem(['1900-02-29', '1900-12-31']), 'invalid')
  // 漏填一端 → incomplete；没自定义（走默认覆盖）→ 不报错。
  assert.equal(app.auditDateProblem(['1980-10-01', '']), 'incomplete')
  assert.equal(app.auditDateProblem(['', '2014-09-30']), 'incomplete')
  assert.equal(app.auditDateProblem(null), null)
  // 起止写反由 run() 自动交换，不在这里拦。
  assert.equal(app.auditDateProblem(['2014-09-30', '1980-10-01']), null)

  // 提示贴在 summary（「调整核查日期」那一行）里，折叠状态也看得见。
  assert.ok(SOURCE.includes("dateError ? h('span', { className: 'hyd-audit-date-error', role: 'alert' }, dateError) : null"),
    '红色提示渲染在调整核查日期旁边')
  assert.ok(SOURCE.includes('var problem = auditDateProblem(range);'), '点击核查时校验日期')
  assert.ok(SOURCE.includes('// 上一次点击留下的日期提示：这次点击先清掉（改好了就自然消失）。\n          setDateError(null);'),
    '下一次点击先清掉上次的提示')
  const css = app.css()
  assert.ok(css.includes('.hyd-audit-date-error{margin-left:8px;color:var(--hyd-bad'), '提示是红色小字')
  // 中英文案都要有，且键集合一致。
  const zh = app.strings.zh
  const en = app.strings.en
  for (const key of ['dataAuditDateIncomplete', 'dataAuditDateInvalid']) {
    assert.ok(zh[key] && zh[key].length > 0, `中文文案 ${key}`)
    assert.ok(Object.prototype.hasOwnProperty.call(en, key), `英文文案 ${key}`)
  }
  assert.match(zh.dataAuditDateInvalid, /9 月没有 31 日/, '要说清哪种日子不存在')
})

test('TC-17-30c 流域地图缓存：关掉再打开不再请求，数据变了才重取，失败不缓存', async () => {
  const reply = {
    ok: true,
    map: {
      sources: ['camels_name.txt', 'HCDN_nhru_final_671.shp'],
      features: [{ id: '01013500', name: 'Fish River', area_km2: 2252.7,
        polygons: [[[[-69, 47], [-68, 47], [-68, 48], [-69, 47]]]] }],
    },
  }
  let calls = 0
  const { module } = loadClient({
    fetch: async (url) => {
      calls += 1
      assert.match(String(url), /\/dataset-map\?dataset=camels_us/, '按数据集取边界')
      return { ok: true, status: 200, json: async () => reply }
    },
  })
  const app = module.__test
  app.clearMapCache()
  const dataset = { id: 'camels_us', path: '/data', updatedAt: '2026-12-01T00:00:00Z', basinCount: 671 }

  const first = await app.loadDatasetMap(dataset)
  assert.equal(calls, 1)
  assert.equal(first.features[0].rings.length, 1, '多边形已摊平成环，直接可画')
  assert.deepEqual(first.sources, reply.map.sources)

  // 关掉再打开：不再发请求，且拿到的是同一个对象（图层缓存也能跟着复用）。
  const second = await app.loadDatasetMap(dataset)
  assert.equal(calls, 1, '第二次打开不该再请求宿主')
  assert.equal(second, first, '复用同一份解析结果')
  assert.equal(app.cachedMap(dataset), first, '挂载前就能同步拿到缓存，不闪「加载中」')

  // 快速连点：同一份正在路上时复用同一个 Promise，只算一次。
  app.clearMapCache()
  const [a, b] = await Promise.all([app.loadDatasetMap(dataset), app.loadDatasetMap(dataset)])
  assert.equal(calls, 2, '并发只发一次请求')
  assert.equal(a, b)

  // 重新登记 / 数据变了（updatedAt、path、流域数任一变化）→ 缓存失效，重取。
  for (const changed of [
    { ...dataset, updatedAt: '2026-12-02T00:00:00Z' },
    { ...dataset, path: '/data-elsewhere' },
    { ...dataset, basinCount: 674 },
  ]) {
    assert.equal(app.cachedMap(changed), null, '身份变了不能拿旧图糊弄')
  }
  await app.loadDatasetMap({ ...dataset, updatedAt: '2026-12-02T00:00:00Z' })
  assert.equal(calls, 3, '数据变了要重取')

  // 失败不写缓存：下一次打开还会重试，而不是把错误永久缓存住。
  let failures = 0
  const broken = loadClient({ fetch: async () => { failures += 1; throw new Error('宿主没响应'); } }).module.__test
  broken.clearMapCache()
  await assert.rejects(() => broken.loadDatasetMap(dataset))
  await assert.rejects(() => broken.loadDatasetMap(dataset))
  assert.equal(failures, 2, '失败后仍会重试')
  assert.equal(broken.cachedMap(dataset), null)

  // 组件接线：首帧就用缓存（不闪「加载中」），命中时不发请求；图层按 features 复用。
  assert.ok(SOURCE.includes('React.useState(function () { return cachedMap(dataset); })'), '挂载首帧直接画缓存')
  assert.ok(SOURCE.includes('if (hit) { setLocal(hit); return; }'), '命中缓存不请求宿主')
  assert.ok(SOURCE.includes('var reused = MAP_LAYERS.get(features);'), '重新挂载复用算好的图层，不重投影几万个点')
})

test('TC-17-30d 数据状态列表与详情对齐：就绪=绿色「就绪」，否则「未就绪」', () => {
  const { module } = loadClient()
  const { zh, en } = module.__test.strings
  assert.equal(zh.statusReady, '就绪')
  assert.equal(zh.statusIncomplete, '未就绪')
  assert.equal(en.statusReady, 'Ready')
  assert.equal(en.statusIncomplete, 'Not ready')
  // 列表与详情共用同一判定，且就绪不再叫「目录可读」。
  assert.ok(SOURCE.includes("return t(item.ready ? 'statusReady' : 'statusIncomplete');"), '状态判定统一为 就绪/未就绪')
  assert.ok(!SOURCE.includes("item.ready ? 'dataDirectoryReadable'"), '就绪不再显示「目录可读」')
  // 列表标签就绪用绿色 ok（与详情 StatusTag 的 ok 同色），未就绪用 warn。
  assert.ok(SOURCE.includes("'hyd-tag flag ' + (item.ready ? 'ok' : 'warn')"), '列表就绪=ok 绿、未就绪=warn')
  const css = module.__test.css()
  assert.ok(css.includes('.hyd-tag.flag.ok{background:color-mix(in srgb,var(--hyd-ok) 15%,transparent);color:var(--hyd-ok);}'), '列表就绪标签是绿色')
  assert.ok(css.includes('.hyd-tag.flag.warn{'), '未就绪标签有警示底色')
  // 状态列表头与标签同列居中，「就绪」正对「状态」。
  assert.ok(css.includes('.hyd-data-table .hyd-table td:nth-child(3){text-align:center;}'), '状态列（第 3 列）表头与单元格都居中')
})

test('TC-17-30 核查区标题不换行、异常要说到「哪一列、什么问题」、卡片时间覆盖有回退', () => {
  const { module } = loadClient();
  const zh = module.__test.strings.zh;
  const en = module.__test.strings.en;
  // 标题「核查结果」四个字曾被挤成两行：不许换行，按钮不许拉伸。
  assert.match(SOURCE, /'\.hyd-sec-h\{display:flex;align-items:baseline;gap:8px;flex-wrap:nowrap;\}'/);
  assert.match(SOURCE, /\.hyd-sec-h h2\{[^}]*white-space:nowrap/);
  assert.match(SOURCE, /\.hyd-sec-h \.hyd-btn\{margin-left:auto;flex:0 0 auto;\}/);
  // 异常必须给「列 + 计数 + 例子」，不能只有一个数字。
  assert.ok(zh.anomalyLabel.EXTREME_VALUES.includes('极端值'));
  assert.ok(Object.prototype.hasOwnProperty.call(en.anomalyLabel, 'EXTREME_VALUES'));
  assert.match(SOURCE, /function anomalyBrief\(/);
  assert.match(SOURCE, /function anomalyLabelOf\(/);
  assert.match(SOURCE, /className: 'hyd-anoms'/);
  // 公开数据集登记表没有 timeRange/timeUnits：核查实测过一次就该填上。
  const adapted = module.__test.adaptDataset({ lastCheck: {
    timeRange: { start: '1980-01-01', end: '2014-12-31' }, interval: '1d',
  } });
  assert.deepEqual([...adapted.timeRange], ['1980-01-01', '2014-12-31']);
  assert.equal(adapted.range, '1980-01-01 ~ 2014-12-31');
  assert.equal(adapted.step, '1d');
});

test('数据根已发现的目录可直接登记，地图从对应数据行展开', () => {
  const state = [];
  let index = 0;
  const { module } = loadClient({
    // 「继续下载」按钮要新版宿主接口（dataActionsVersion>=1）且有 fetch 才渲染。
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, downloads: [] }) }),
    useState(initial) {
      const slot = index++;
      if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial;
      return [state[slot], (next) => { state[slot] = next; }];
    },
  });
  const api = module.__test;
  const [first, second] = api.demo.datasets;
  const render = () => {
    index = 0;
    return collect(api.DataTab({ t: api.t, datasets: [first, second], snapshot: {
      paths: { datasetsDir: '/test/dataset' },
      dataLayer: { orphanDirs: ['found'], downloadOnlyDirs: ['camels_ch'] },
      dataActionsVersion: 1,
    } }));
  };
  const nodes = render();
  nodes.find((node) => node.type === 'button' && textOf(node).includes('登记此目录')).props.onClick();
  const dialog = render().find((node) => node.type === api.DataDialog);
  assert.equal(dialog.props.dir, '/test/dataset/found');
  nodes.filter((node) => node.props.className?.includes('hyd-map-toggle'))[1].props.onClick({ stopPropagation() {} });
  const body = render().find((node) => node.props.className === 'hyd-table').children.at(-1);
  assert.equal(body.type, 'tbody');
  const mapRow = collect(body).find((node) => node.props.className === 'hyd-data-map-row');
  assert.equal(mapRow.children[0].children[0].props.dataset.id, second.id);

  // 「继续下载」在 DatasetDownloadTasks 子组件里（collect 不展开函数组件），直接渲染它验证：
  // 仅下载目录（legacy）给出「继续下载」，点了把 id 交给 onPick（DataTab 里即 pickDownload）。
  const picked = [];
  const tasks = collect(api.DatasetDownloadTasks({
    t: api.t,
    jobs: [{ id: 'camels_ch', path: '/test/dataset/camels_ch', status: 'legacy' }],
    command: () => Promise.resolve({}), failure: null,
    onPick: (id) => { picked.push(id); }, handoff: null,
  }));
  const resume = tasks.find((node) => node.type === 'button' && textOf(node).includes('继续下载'));
  assert.ok(resume, '仅下载目录要给出「继续下载」入口');
  resume.props.onClick();
  assert.deepEqual(picked, ['camels_ch']);
});

test('可用性面板显示默认覆盖日期和每个流域的具体复核原因', () => {
  let index = 0;
  const { module } = loadClient({ useState(initial) {
    const value = index++ === 0 ? { usability: { status: 'done', result: {
      total: 1, counts: { review: 1 }, timeRange: ['2000-01-01', '2001-01-01'],
      results: [{ id: 'B01', unit: '1D', status: 'review', steps: 367, usableSteps: 359,
        missing: { streamflow: 7 }, outsideCoverage: { streamflow: 5 }, duplicate: 1 }],
    } } } : initial;
    return [value, () => {}];
  } });
  const api = module.__test;
  const tree = api.DatasetAudit({ t: api.t, dataset: { id: 'test', timeRange: ['2000-01-01', '2001-01-01'] } });
  assert.match(textOf(tree), /默认使用数据集时间覆盖.*2000-01-01.*2001-01-01/);
  assert.match(textOf(tree), /B01.*径流缺测 7 步.*其中 5 步超出.*重复时间戳 1 处/);
});

test('从率定返回的数据页能按原流域、步长和预热覆盖日期启动单流域复核', async () => {
  const requests = [];
  const { module } = loadClient({ fetch: async (url, options) => {
    requests.push({ url, payload: JSON.parse(options.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, audit: { status: 'running' } }) };
  } });
  const api = module.__test;
  const focus = { dataset: 'demo', basinId: 'B01', timeUnit: '1D', range: ['1999-12-02', '2001-01-31'] };
  const tree = collect(api.DatasetAudit({ t: api.t, dataset: { id: 'demo', timeUnits: ['1h', '1D'] }, focus }));
  const run = tree.find((node) => node.type === 'button' && textOf(node).trim() === '复查此时段');
  assert.equal(run.props.disabled, false);
  run.props.onClick();
  assert.deepEqual(requests, [{ url: '/hydrosystem/api/dataset-audit-start', payload: {
    dataset: 'demo', kind: 'recheck_basin', basinId: 'B01', timeUnit: '1D', timeRange: focus.range,
  } }]);
});

test('流域质量页翻页保留当前详情，并把有效复核并入对应流域', () => {
  let position = 0;
  const states = [];
  const broad = ['1980-01-01', '2014-12-31'];
  const verified = ['1980-10-01', '2014-09-30'];
  const rows = Array.from({ length: 7 }, (_, index) => ({
    id: 'B0' + index, unit: '1D', status: 'review', steps: 12784, usableSteps: 12418,
    window: broad, continuousUsableRange: verified, continuousUsableSteps: 12418,
  }));
  const variables = ['precipitation', 'potential_evapotranspiration', 'streamflow'];
  const { module } = loadClient({ useState(initial) {
    const index = position++;
    if (!(index in states)) states[index] = index === 0 ? {
      usability: { status: 'done', result: { results: rows, variables } },
      rechecks: { '["B00","1D"]': { status: 'done', timeRange: verified, result: {
        variables, results: [{ id: 'B00', unit: '1D', window: verified, status: 'ready', steps: 12418, usableSteps: 12418 }],
      } } },
      confirmed: [
        { id: 'B01', unit: '1D', window: verified, variables: ['precipitation'] },
      ],
    } : initial;
    return [states[index], value => { states[index] = value; }];
  } });
  const api = module.__test;
  const render = () => {
    position = 0;
    return collect(api.DatasetAudit({ t: api.t, dataset: { id: 'demo', timeUnits: ['1D'], variables: { temperature_min: 'C' } } }));
  };
  const nodes = render();
  assert.match(textOf(nodes.find(node => node.props?.className === 'hyd-quality-row is-verified')), /B00.*完整覆盖.*复核已通过/);
  assert.equal(nodes.find(node => node.props?.className === 'hyd-quality-stat bad').props.disabled, true);
  const basin = () => render().find(node => node.props?.className === 'hyd-quality-basin');
  const periodRow = () => {
    const row = collect(basin()).find(node => node.type?.name === 'PeriodRangeRow');
    return row ? textOf(row.type(row.props)) : '';
  };
  assert.match(textOf(basin()) + ' ' + periodRow(), /B00.*完整覆盖.*复核已通过/);
  assert.doesNotMatch(textOf(basin()), /用此时段配置率定/);
  const list = nodes.find(node => node.props?.className === 'hyd-quality-list');
  const next = collect(list).find(node => node.type === 'button' && node.props?.['aria-label'] === api.t('dataNext'));
  next.props.onClick();
  assert.match(textOf(basin()), /B00/);
  assert.match(textOf(render().find(node => node.props?.className === 'hyd-quality-list')), /B06/);
  assert.ok(nodes.some(node => node.type === 'label' && textOf(node).includes('最低气温')));
});

test('批量修复的逐流域进度和停止按钮跟在批量操作区内', () => {
  let index = 0;
  const { module } = loadClient({ useState(initial) {
    return [index++ === 0 ? {
      usability: { status: 'done', result: { status: 'checked', results: [
        { id: 'A', unit: '1D', status: 'review', missing: { streamflow: 2 } },
      ] } },
      repair: { status: 'running', done: 1, total: 4 },
    } : initial, () => {}];
  } });
  const api = module.__test;
  const nodes = collect(api.DatasetAudit({ t: api.t, dataset: { id: 'demo' } }));
  const actions = nodes.find(node => node.props?.className === 'hyd-quality-repair');
  const bar = collect(actions).find(node => node.type === 'progress');
  assert.equal(bar.props.value, 1);
  assert.equal(bar.props.max, 4);
  assert.match(textOf(actions), /批量修复异常值.*已处理 1\/4 个流域.*停止修复/);
  assert.equal(nodes.filter(node => node.type === 'progress').length, 1);
});

test('流域时间轴保留缺测后再次有效的区间，并标注区间起止', () => {
  let index = 0;
  const { module } = loadClient({ useState(initial) {
    return [index++ === 0 ? {
      usability: { status: 'done', result: { status: 'checked', results: [
        { id: 'B01', unit: '1D', status: 'review', window: ['2000-01-01', '2000-01-10'],
          steps: 10, usableSteps: 8, continuousUsableRange: ['2000-01-01', '2000-01-05'],
          coverageRuns: [[0, 5, 0], [5, 7, 1], [7, 10, 0]] },
      ] } },
    } : initial, () => {}];
  } });
  const api = module.__test;
  const detail = collect(api.DatasetAudit({ t: api.t, dataset: { id: 'demo' } }));
  const component = detail.find(node => node.type?.name === 'BasinCoverageTimeline');
  const segments = collect(component.type(component.props)).filter(node => node.props?.className?.startsWith('hyd-quality-track-segment'));
  assert.equal(segments.length, 3);
  assert.match(segments[1].props['aria-label'], /缺测.*2000-01-06.*2000-01-07/);
  assert.match(segments[2].props['aria-label'], /有效.*2000-01-08.*2000-01-10/);
  assert.equal(segments[1].props.title, undefined, '区间提示改由自定义浮层显示，不再用原生 title');
  const css = module.__test.css();
  assert.match(css, /\.hyd-quality-track-segment\.state-0[^{]*\{background:var\(--hyd-brand\)/);
  assert.match(css, /\.hyd-quality-track-segment\.state-1[^{]*\{background:var\(--hyd-bad\)/);
});

test('悬停或拖动时间轴可查看该时段的标签与起止日期', () => {
  let auditIndex = 0;
  let inTimeline = false;
  let timelineCalls = 0;
  let tipValue = null;
  const { module } = loadClient({ useState(initial) {
    if (inTimeline) {
      const slot = timelineCalls++;
      if (slot < 2) return [initial, () => {}];
      return [tipValue, value => { tipValue = value; }];
    }
    return [auditIndex++ === 0 ? {
      usability: { status: 'done', result: { status: 'checked', results: [
        { id: 'B01', unit: '1D', status: 'review', window: ['2000-01-01', '2000-01-10'],
          steps: 10, usableSteps: 8, continuousUsableRange: ['2000-01-01', '2000-01-05'],
          coverageRuns: [[0, 5, 0], [5, 7, 1], [7, 10, 0]] },
      ] } },
    } : initial, () => {}];
  } });
  const api = module.__test;
  const detail = collect(api.DatasetAudit({ t: api.t, dataset: { id: 'demo' } }));
  const component = detail.find(node => node.type?.name === 'BasinCoverageTimeline');
  const renderTimeline = () => {
    inTimeline = true;
    timelineCalls = 0;
    const tree = component.type(component.props);
    inTimeline = false;
    return collect(tree);
  };
  const track = renderTimeline().find(node => node.props?.className === 'hyd-quality-track');
  const at = x => ({ currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 1000 }) }, clientX: x, buttons: 1 });
  // 第 6 天落在缺测段 [5,7)：显示缺测标签与 2000-01-06 ~ 2000-01-07。
  track.props.onPointerMove(at(600));
  const missing = renderTimeline().find(node => node.props?.className === 'hyd-quality-tooltip');
  assert.ok(missing, '指针移到缺测段时应出现时段信息');
  assert.match(textOf(missing), /缺测.*2000-01-06.*2000-01-07.*2 天/);
  assert.equal(missing.props.style.left, '600px');
  // 第 8 天落在有效段 [7,10)：显示有效标签与 2000-01-08 ~ 2000-01-10。
  track.props.onPointerMove(at(850));
  const valid = renderTimeline().find(node => node.props?.className === 'hyd-quality-tooltip');
  assert.match(textOf(valid), /有效.*2000-01-08.*2000-01-10.*3 天/);
  // 靠近右边缘时浮层位置被夹在轨道范围内，不会溢出面板。
  track.props.onPointerDown({ ...at(995), pointerId: 3, currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 1000 }), setPointerCapture() {} } });
  const edge = renderTimeline().find(node => node.props?.className === 'hyd-quality-tooltip');
  assert.equal(edge.props.style.left, '896px');
  // 指针移出后浮层消失。
  track.props.onPointerLeave({ buttons: 0 });
  assert.equal(renderTimeline().some(node => node.props?.className === 'hyd-quality-tooltip'), false);
});

test('很短的时段也能被悬停命中：指针靠近时整段上浮并显示提示', () => {
  let auditIndex = 0;
  let inTimeline = false;
  let timelineCalls = 0;
  let tipValue = null;
  const { module } = loadClient({ useState(initial) {
    if (inTimeline) {
      const slot = timelineCalls++;
      if (slot < 2) return [initial, () => {}];
      return [tipValue, value => { tipValue = value; }];
    }
    return [auditIndex++ === 0 ? {
      usability: { status: 'done', result: { status: 'checked', results: [
        { id: 'B01', unit: '1D', status: 'review', window: ['2000-01-01', '2000-01-10'],
          steps: 10, usableSteps: 9, continuousUsableRange: ['2000-01-01', '2000-01-04'],
          coverageRuns: [[0, 3, 0], [3, 4, 1], [4, 10, 0]] },
      ] } },
    } : initial, () => {}];
  } });
  const api = module.__test;
  const detail = collect(api.DatasetAudit({ t: api.t, dataset: { id: 'demo' } }));
  const component = detail.find(node => node.type?.name === 'BasinCoverageTimeline');
  const renderTimeline = () => {
    inTimeline = true;
    timelineCalls = 0;
    const tree = component.type(component.props);
    inTimeline = false;
    return collect(tree);
  };
  const track = () => renderTimeline().find(node => node.props?.className === 'hyd-quality-track');
  // 轨道只有 20px 宽：缺测段（1 天）仅 2px，指针几乎不可能正好压在它上面。
  const point = x => ({ currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 20 }) }, clientX: x, buttons: 1 });
  const activeSegments = nodes => nodes.filter(node => node.props?.className?.startsWith('hyd-quality-track-segment') && node.props.className.includes('is-active'));
  // 指针落在相邻有效段里、距缺测段 0.5px：仍吸附到缺测段并让它整段上浮。
  track().props.onPointerMove(point(8.5));
  const hovered = renderTimeline();
  assert.match(textOf(hovered.find(node => node.props?.className === 'hyd-quality-tooltip')), /缺测.*2000-01-04.*2000-01-04.*1 天/);
  const activeMissing = activeSegments(hovered);
  assert.equal(activeMissing.length, 1);
  assert.match(activeMissing[0].props.className, /state-1/);
  assert.match(api.css(), /\.hyd-quality-track-segment\.is-active\{[^}]*transform:translateY\(-5px\)/);
  assert.match(api.css(), /\.hyd-quality-track::before\{content:"";position:absolute;inset:-6px 0;\}/);
  // 移到长段中间时，上浮和提示都切回有效段；短段不再占用。
  track().props.onPointerMove(point(17));
  const moved = renderTimeline();
  assert.match(textOf(moved.find(node => node.props?.className === 'hyd-quality-tooltip')), /有效.*2000-01-05.*2000-01-10.*6 天/);
  const activeValid = activeSegments(moved);
  assert.equal(activeValid.length, 1);
  assert.match(activeValid[0].props.className, /state-0/);
});

test('最长连续有效时段单行显示、不出现可见滑块，仍可用指针拖动查看', () => {
  let index = 0;
  const { module } = loadClient({ useState(initial) {
    return [index++ === 0 ? {
      usability: { status: 'done', result: { status: 'checked', results: [
        { id: 'B01', unit: '1D', status: 'review', window: ['2000-01-01', '2000-01-10'],
          steps: 10, usableSteps: 8, continuousUsableRange: ['2000-01-01', '2000-01-05'] },
      ] } },
    } : initial, () => {}];
  } });
  const api = module.__test;
  const css = api.css();
  assert.match(css, /\.hyd-quality-period\{[^}]*justify-content:space-between/);
  assert.match(css, /\.hyd-quality-period\{[^}]*scrollbar-width:none/);
  assert.match(css, /\.hyd-quality-period::-webkit-scrollbar\{display:none/);
  const nodes = collect(api.DatasetAudit({ t: api.t, dataset: { id: 'demo' } }));
  const component = nodes.find(node => node.type?.name === 'PeriodRangeRow');
  assert.ok(component, '时长行必须由 PeriodRangeRow 渲染');
  const row = component.type(component.props);
  assert.match(textOf(row), /最长连续有效时段.*2000-01-01.*2000-01-05/);
  let captured = null;
  const element = { scrollWidth: 600, clientWidth: 400, scrollLeft: 0,
    setPointerCapture(id) { captured = id; } };
  row.props.onPointerDown({ currentTarget: element, clientX: 200, pointerId: 7 });
  assert.equal(captured, 7);
  row.props.onPointerMove({ currentTarget: element, clientX: 150, buttons: 1 });
  assert.equal(element.scrollLeft, 50, '向左拖动 50px 应把内容向右滚 50px');
  row.props.onPointerUp({ currentTarget: element });
  row.props.onPointerMove({ currentTarget: element, clientX: 100, buttons: 1 });
  assert.equal(element.scrollLeft, 50, '松开后不应继续跟随指针滚动');
  // 内容放得下时不需要进入拖动状态。
  const narrow = { scrollWidth: 320, clientWidth: 400, scrollLeft: 0, setPointerCapture() { assert.fail('不应捕获指针'); } };
  row.props.onPointerDown({ currentTarget: narrow, clientX: 100, pointerId: 8 });
  row.props.onPointerMove({ currentTarget: narrow, clientX: 50, buttons: 1 });
  assert.equal(narrow.scrollLeft, 0);
});

test('旧报告的完整时间轴在选中流域时自动读取', async () => {
  let index = 0;
  let renderTimeline = false;
  const requests = [];
  const { module } = loadClient({
    useState(initial) {
      return [index++ === 0 ? { usability: { status: 'done', result: { status: 'checked', results: [
        { id: 'B01', unit: '1D', status: 'review', window: ['2000-01-01', '2000-01-10'], steps: 10, usableSteps: 8 },
      ] } } } : initial, () => {}];
    },
    useEffect(effect) {
      if (renderTimeline) effect();
    },
    fetch: async (url) => {
      requests.push(url);
      return { ok: true, status: 200, json: async () => ({ ok: true, coverage: {} }) };
    },
  });
  const api = module.__test;
  const detail = collect(api.DatasetAudit({ t: api.t, dataset: { id: 'demo' } }));
  const component = detail.find(node => node.type?.name === 'BasinCoverageTimeline');
  renderTimeline = true;
  const timeline = component.type(component.props);
  assert.deepEqual(requests, ['/hydrosystem/api/dataset-audit-coverage?dataset=demo&basinId=B01&timeUnit=1D']);
  assert.match(textOf(timeline), /正在读取时间轴/);
  assert.equal(collect(timeline).some(node => node.type === 'button'), false);
});

test('流域详情显示修复后遗留的长缺口，并给出使用最长连续有效时段率定的选择', () => {
  let index = 0;
  const requests = [];
  const window = ['1980-01-01', '2014-12-31'];
  const continuous = ['1980-10-01', '2010-09-30'];
  const { module } = loadClient({
    useState(initial) {
    return [index++ === 0 ? {
      usability: { status: 'done', result: { status: 'checked', results: [
        { id: '01121000', unit: '1D', status: 'review', window, continuousUsableRange: continuous, continuousUsableSteps: 10957 },
      ] } },
      repair: { status: 'done', result: { total: 1, filled: 0, repaired: 0, complete: 0, unchanged: 1, outcomes: [
        { id: '01121000', unit: '1D', window, filled: 0, remaining: 823, gaps: [
          { variable: 'streamflow', reason: 'long-gap', steps: 92, longest: 92, window: ['2010-10-01T00:00:00', '2010-12-31T00:00:00'] },
        ] },
      ] } },
    } : initial, () => {}];
  },
  fetch: async (url, options) => {
    requests.push({ url, payload: JSON.parse(options.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, audit: { status: 'running' } }) };
  } });
  const api = module.__test;
  const nodes = collect(api.DatasetAudit({ t: api.t, dataset: { id: 'camels_us' } }));
  const basin = nodes.find(node => node.props?.className === 'hyd-quality-basin');
  assert.match(textOf(basin), /仍有 823 个缺测或无效值.*超过 3 步.*2010-10-01.*2010-12-31.*92 步/);
  const choice = collect(basin).find(node => node.props?.className === 'hyd-audit-notice hyd-quality-longest');
  assert.ok(choice, '修复后仍有缺测时，必须给出「选择最长连续有效时段」的建议');
  assert.match(textOf(choice), /修复后仍有缺测.*1980-10-01.*2010-09-30.*选择最长连续有效时段/);
  assert.doesNotMatch(textOf(basin), /按上方连续有效时段复查/, '有可选时段时不再只给一句文字建议');
  const button = collect(choice).find(node => node.type === 'button');
  assert.equal(button.props.disabled, false);
  button.props.onClick();
  assert.deepEqual(requests, [{ url: '/hydrosystem/api/dataset-audit-start', payload: {
    dataset: 'camels_us', kind: 'recheck_basin', basinId: '01121000', timeUnit: '1D', timeRange: continuous,
    variables: ['precipitation', 'potential_evapotranspiration', 'streamflow'],
  } }]);
});

test('核查设置使用数据页的变量数组，默认三项，提交实际变量名', () => {
  let index = 0;
  const states = [];
  const requests = [];
  const { module } = loadClient({
    useState(initial) {
      const key = index++;
      if (!(key in states)) states[key] = initial;
      return [states[key], update => {
        states[key] = typeof update === 'function' ? update(states[key]) : update;
      }];
    },
    fetch: async (url, options) => {
      requests.push({ url, payload: JSON.parse(options.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true, audit: { status: 'running' } }) };
    },
  });
  const api = module.__test;
  const dataset = { id: 'camels_us', variables: [
    { name: 'streamflow', unit: 'mm/d' },
    { name: 'temperature_min', unit: 'degC' },
    { name: 'solar_radiation', unit: 'W/m2' },
  ] };
  function render() {
    index = 0;
    return collect(api.DatasetAudit({ t: api.t, dataset }));
  }
  const fields = collect(render().find(node => node.type === 'fieldset' && node.props.className === 'hyd-audit-variables'))
    .filter(node => node.type === 'label');
  assert.deepEqual(fields.map(label => textOf(label).trim()), ['降水', '潜在蒸散', '径流', '最低气温', '太阳辐射']);
  assert.deepEqual(fields.map(label => collect(label).find(node => node.type === 'input').props.checked), [true, true, true, false, false]);
  collect(fields[3]).find(node => node.type === 'input').props.onChange({ target: { checked: true } });
  render().find(node => node.type === 'button' && textOf(node).trim() === api.t('dataRunUsability')).props.onClick();
  assert.deepEqual(requests, [{ url: '/hydrosystem/api/dataset-audit-start', payload: {
    dataset: 'camels_us', kind: 'check_usability',
    variables: ['precipitation', 'potential_evapotranspiration', 'streamflow', 'temperature_min'],
  } }]);
});

test('率定向导显示所选步长的核查缺项并带原配置进入数据页', async () => {
  let index = 0;
  let runEffects = true;
  const states = [];
  const requests = [];
  const review = [];
  const { module } = loadClient({
    useEffect(fn) { if (runEffects) fn(); },
    useState(initial) {
      const slot = index++;
      if (!(slot in states)) states[slot] = typeof initial === 'function' ? initial() : initial;
      return [states[slot], (next) => { states[slot] = typeof next === 'function' ? next(states[slot]) : next; }];
    },
    fetch: async (url, options) => {
      if (!url.endsWith('/calibration-data')) return { ok: true, json: async () => ({ ok: true }) };
      requests.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ ok: true, data: { range: ['1999-12-02', '2001-01-31'], rows: [
        { id: 'B01', status: 'blocked', missing: ['potential_evapotranspiration'] },
      ] } }) };
    },
  });
  const api = module.__test;
  const train = ['2000-01-01', '2000-12-31'];
  const validation = ['2001-01-01', '2001-01-31'];
  const render = () => {
    index = 0;
    return collect(api.CalibrationWizard({ t: api.t, model: { id: 'xaj', timeUnits: ['1D', '1H'] },
      datasets: [{ id: 'demo', ready: true, timeUnits: ['1h', '1D'] }], basins: ['B01', 'B02'], onReview: (focus) => review.push(focus),
      focus: { dataset: 'demo', timeUnit: '1h', draft: { basins: ['B01'], trainPeriod: train, testPeriod: validation, warmup: '30' } },
    }));
  };
  render();
  runEffects = false;
  await new Promise((resolve) => setImmediate(resolve));
  const nodes = render();
  assert.deepEqual(requests, [{ dataset: 'demo', model: 'xaj', timeUnit: '1h', trainPeriod: train, testPeriod: validation, warmupLength: 30, basins: ['B01'] }],
    '带所选流域：服务端据此把「已核对」列表裁到本次所选');
  assert.ok(nodes.some((node) => node.type === 'span' && textOf(node).trim() === '缺少率定输入'));
  assert.ok(nodes.find((node) => node.props.type === 'submit').props.disabled);
  nodes.find((node) => node.type === 'button' && textOf(node).trim() === '去数据页复查').props.onClick();
  assert.equal(review[0].timeUnit, '1h');
  assert.equal(review[0].basinId, 'B01');
  assert.equal(review[0].draft.trainPeriod, train);
  assert.equal(review[0].draft.warmup, '30');
});

test('率定向导多选流域时把所选流域传给计划请求，共同时段内的已复核流域显示已核对本时段', async () => {
  let index = 0;
  let runEffects = true;
  const states = [];
  const urls = [];
  const { module } = loadClient({
    useEffect(fn) { if (runEffects) fn(); },
    useState(initial) {
      const slot = index++;
      if (!(slot in states)) states[slot] = typeof initial === 'function' ? initial() : initial;
      return [states[slot], (next) => { states[slot] = typeof next === 'function' ? next(states[slot]) : next; }];
    },
    fetch: async (url) => {
      urls.push(url);
      if (url.includes('/calibration-plan')) {
        return { ok: true, json: async () => ({ ok: true, plan: {
          dataset: 'demo', timeRange: { start: '1990-10-01', end: '2009-09-30' },
          periods: { ok: true, trainPeriod: ['1991-10-01', '2004-05-06'], testPeriod: ['2004-05-07', '2009-09-30'], warmupDays: 365 },
          auditWindows: [],
        } }) };
      }
      if (url.includes('/calibration-data')) {
        return { ok: true, json: async () => ({ ok: true, data: { range: ['1990-10-01', '2009-09-30'], checking: false, rows: [
          { id: 'B01', status: 'ready', window: ['1984-10-01', '2014-09-30'] },
          { id: 'B02', status: 'ready', window: ['1990-10-01', '2012-09-30'] },
        ] } }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  const api = module.__test;
  const render = () => {
    index = 0;
    return collect(api.CalibrationWizard({
      t: api.t, model: { id: 'xaj', timeUnits: ['1D'] },
      datasets: [{ id: 'demo', ready: true, timeUnits: ['1D'] }], basins: ['B01', 'B02', 'B03'],
      focus: { dataset: 'demo', timeUnit: '1D', draft: { basins: ['B01', 'B02'],
        trainPeriod: ['1991-10-01', '2004-05-06'], testPeriod: ['2004-05-07', '2009-09-30'], warmup: '365' } },
    }));
  };
  render();
  runEffects = false;
  await new Promise((resolve) => setImmediate(resolve));
  const nodes = render();
  const planUrl = urls.find((url) => url.includes('/calibration-plan'));
  assert.ok(planUrl && planUrl.includes('basins=B01%2CB02'), '多选时计划请求要带所选流域，让服务端取共同已复核时段');
  assert.equal(nodes.filter((node) => node.type === 'span' && textOf(node).trim() === '已核对本时段').length, 2);
  assert.ok(!nodes.some((node) => node.type === 'span' && textOf(node).trim() === '建议复核'));
  assert.ok(!nodes.some((node) => node.type === 'button' && textOf(node).trim() === '去数据页复查'));
});

test('删除弹窗对外部目录只提供移除登记', async () => {
  // 目录归属现在由宿主 GET /dataset-removal-options 异步核实（有意收紧安全），
  // 不再信客户端传来的 canDeleteSource。测试要让 effect 真的跑、fetch 真的回。
  const renderWith = async (canDeleteSource) => {
    const state = [];
    let index = 0;
    const { module } = loadClient({
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, options: { path: '/test/source', canDeleteSource } }) }),
      useEffect(fn) { fn(); },
      useState(initial) {
        const slot = index++;
        if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial;
        return [state[slot], (next) => { state[slot] = next; }];
      },
    });
    const api = module.__test;
    const render = () => {
      index = 0;
      return textOf(api.DatasetRemoveDialog({ t: api.t, name: 'CAMELS', dataset: { id: 'camels', path: '/test/source' } }));
    };
    render();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return render();
  };
  const external = await renderWith(false);
  assert.match(external, /\/test\/source.*仅移除登记/);
  assert.doesNotMatch(external, /删除源文件并移除登记/);
  const managed = await renderWith(true);
  assert.match(managed, /删除源文件并移除登记/);
});

test('TC-17-31 小按钮不许被表格样式拉满整行（`.hyd-mini` 曾重名）', () => {
  const { module } = loadClient();
  // `.hyd-mini` 同时被用作表格与按钮修饰类，表格的 width:100% 曾把「核查」拉成 504px 宽。
  assert.ok(!/'\\.hyd-mini\{width:100%/.test(SOURCE), '裸 .hyd-mini 不许带 width:100%');
  assert.match(SOURCE, /'table\.hyd-mini\{width:100%;border-collapse:collapse/);
  assert.match(SOURCE, /'table\.hyd-mini th\{/);
  assert.match(SOURCE, /'table\.hyd-mini td\{/);
  assert.match(SOURCE, /'table\.hyd-mini \.num\{/);
});

test('TC-17-36 模型页：公式页与机理图由宿主数据渲染（KaTeX / 图元 / 点击说明）', () => {
  const { module } = loadClient();
  const app = module.__test;

  // 宿主已经把公式渲染成 HTML：客户端只负责放到页面上，不再自己排公式。
  const view = {
    schema: 'model-view/v1',
    model: 'gr4j',
    title: 'GR4J',
    summary: '四参数日模型',
    params: [{ name: 'x1', label: '产流水箱容量', unit: 'mm' }],
    steps: [
      {
        id: 'net',
        title: '净雨与净蒸散',
        purpose: '把降水和蒸散合成净输入',
        inputs: ['P', 'E'],
        outputs: ['Pn', 'En'],
        latex: ['\\Delta = P - E'],
        note: '先算差再分正负',
        params: ['x1'],
        nodes: ['p'],
      },
    ],
    math: { net: [{ ok: true, html: '<span class="katex">Δ = P − E</span>' }] },
    diagram: {
      width: 400,
      height: 300,
      nodes: [
        { id: 'p', kind: 'input', label: '降水 P', x: 10, y: 10, w: 76, h: 40, layer: 0, step: 'net' },
        { id: 's', kind: 'tank', label: '产流水箱', sub: '容量 x1', x: 10, y: 90, w: 78, h: 96, layer: 1, step: 'net', params: ['x1'] },
      ],
      edges: [{ from: 'p', to: 's', kind: 'flow', label: 'Pn', points: [{ x: 48, y: 50 }, { x: 48, y: 90 }], labelX: 48, labelY: 70, params: ['x1'] }],
    },
  };

  // 假 React 不会执行子组件（h(FormulaPage, …) 只是元素），所以要直接调用它。
  const page = app.FormulaPage({ t: app.t, view: view });
  const text = textOf(page);
  const classes = classesOf(page);
  // 外壳负责公式/图示切换：默认落在公式页
  const shell = collect(app.ModelViewPanel({ t: app.t, view: view, initialView: 'formula' }));
  assert.ok(shell.some((node) => node.type === app.FormulaPage), '默认显示公式页');
  const flowShell = collect(app.ModelViewPanel({ t: app.t, view: view, initialView: 'flow' }));
  assert.ok(flowShell.some((node) => node.type === app.ModelDiagram), '切到图示');

  // 公式页：目的、输入、公式、输出、说明，一个都不能少。
  assert.ok(text.includes('净雨与净蒸散'), '步骤标题');
  assert.ok(text.includes('把降水和蒸散合成净输入'), '计算目的');
  assert.ok(text.includes('先算差再分正负'), '解释');
  assert.ok(text.includes('formulaInputs') || text.includes('输入'), '输入变量');
  assert.ok(classes.some((name) => name.includes('hyd-math-line')), '公式行');
  // 参数用强调色标签
  assert.ok(classes.some((name) => name.includes('hyd-aparam')), '参数 chip');

  // 分段控件：两个选项 + 一个滑块
  const seg = classesOf(app.SegControl({ value: 'formula', onChange() {}, options: [{ value: 'formula', label: '公式' }, { value: 'flow', label: '图示' }] }));
  assert.ok(seg.some((name) => name.includes('hyd-seg-thumb')), '选中滑块');
  assert.equal(seg.filter((name) => name.includes('hyd-seg-item')).length, 2, '两个选项');

  // 机理图：水箱带水位、输入是圆、连线有箭头，节点可点（data-node + onClick）。
  const diagram = collect(app.ModelDiagram({ t: app.t, view: view }));
  const kinds = diagram.map((node) => (node.props && node.props.className) || '');
  assert.ok(kinds.some((name) => name.includes('node-water')), '水箱要画水位');
  assert.ok(kinds.some((name) => name.includes('node-circle') && name.includes('kind-input')), '输入用圆形');
  assert.ok(kinds.some((name) => name.includes('edge-mark')), '连线要有箭头');
  assert.ok(kinds.some((name) => name.includes('edge-param')), '分流比例标在路径上');
  const clickable = diagram.filter((node) => node.type === 'g' && node.props && node.props['data-node']);
  assert.equal(clickable.length, 2, '每个图元都能点');
  assert.equal(typeof clickable[0].props.onClick, 'function');
});

test('TC-17-37 模型页回到卡片样式：结构示意在详情卡里，KaTeX 接线暂时搁置', () => {
  // 上一轮把示意搬到正文整宽，用户在窄侧栏里整页被撑乱；先回退到卡片内。
  assert.equal(/className: 'hyd-view'/.test(SOURCE), false, '不再有独立的正文段');
  assert.match(SOURCE, /shapeOpen \|\| props\.shapeView/);
  assert.match(SOURCE, /setShapeOpen\(!shapeOpen\)/);
  // KaTeX / 机理图的实现与描述数据保留在仓库里，只是不接线。
  assert.match(SOURCE, /KaTeX 公式页与机理图暂时搁置/);
  const { module } = loadClient();
  const tree = module.__test.CalibrationTab({
    t: module.__test.t,
    catalog: { models: [{ id: 'gr4j', nParams: 4, summary: 's', badge: null }], excluded: [], calibration: { ready: true, missing: [] } },
    datasets: [],
    jobs: [],
    modelParams: { state: {}, ensure() {} },
    shapeView: 'formula',
  });
  const detail = collect(tree).filter((node) => node.props && node.props.className === 'hyd-detail');
  assert.equal(detail.length, 1, '一个详情卡片');
  assert.equal(collect(detail[0]).some((node) => node.type === module.__test.ModelShape), true, '示意在卡片里');
  // 默认收起：不传 shapeView 时不渲染，页面保持短
  const collapsed = collect(module.__test.CalibrationTab({
    t: module.__test.t,
    catalog: { models: [{ id: 'gr4j', nParams: 4, summary: 's', badge: null }], excluded: [], calibration: { ready: true, missing: [] } },
    datasets: [], jobs: [], modelParams: { state: {}, ensure() {} },
  }));
  assert.equal(collapsed.filter((node) => node.type === module.__test.ModelShape).length, 0, '默认收起');
  // 旧的文字版双视图还在（公式在前、图示在后）。
  const shape = collect(module.__test.ModelShape({ t: module.__test.t, model: 'gr4j' }));
  assert.ok(shape.some((node) => node.props && String(node.props.className || '').includes('hyd-formula-line')), '默认是公式页');
  const flowEl = module.__test.ModelShape({ t: module.__test.t, model: 'gr4j', initialView: 'flow' });
  assert.ok(collect(flowEl).some((node) => node.type === module.__test.FlowChart), '切到图示渲染 FlowChart');
});

test('TC-17-38 模型页不再向宿主取视图：不 fetch、不显示取数失败提示', () => {
  // 接线期间出过「取不到」的降级提示；回退后模型页只用仓库内的静态描述，不联网。
  const shape = SOURCE.slice(SOURCE.indexOf('function ModelShape'), SOURCE.indexOf('function JobStrip'));
  assert.equal(/useModelView\(/.test(shape), false, 'ModelShape 里不许再取视图');
  assert.equal(/useElementWidth\(/.test(shape), false, '也不量宽度');
  assert.match(shape, /var failedNote = null;/);
  const { module } = loadClient();
  const tree = collect(module.__test.ModelShape({ t: module.__test.t, model: 'gr4j' }));
  assert.equal(tree.filter((node) => node.type === module.__test.ModelViewPanel).length, 0, '不渲染 KaTeX 面板');
});
/** 组件树里的所有 class 名（假 React 把 props.className 放在 props 上） */
function classesOf(tree) {
  return collect(tree).map((node) => (node.props && node.props.className) || '');
}

/** 组件树里的所有文本（collect() 只收元素，文本要单独捞） */
function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node) + ' ';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return textOf(node.children);
  return '';
}

// 组件树摊平成数组（flatten() 返回字符串，这里要按元素断言）
function collect(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out;
  if (typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    node.forEach((item) => collect(item, out));
    return out;
  }
  if (typeof node === 'object') {
    // props 可能是 null（React.createElement('div', null, …)），但子节点照样要往下走
    if (node.props) out.push(node);
    collect(node.children, out);
  }
  return out;
}

test('TC-17-39 任务区保留运行任务，较早的已结束任务可从历史展开', () => {
  const { module } = loadClient();
  const now = Date.parse('2026-12-07T12:00:00Z');
  const jobs = [
    { id: 'run', status: 'running', model: 'gr4j', dataset: 'camels_us', basins: ['a'], preset: 'fast', startedAt: '2026-12-07T11:59:00Z' },
    { id: 'fresh', status: 'done', model: 'gr4j', dataset: 'camels_us', basins: ['a'], preset: 'fast', startedAt: '2026-12-07T11:58:00Z', endedAt: '2026-12-07T11:59:30Z' },
    { id: 'stale', status: 'done', model: 'xaj', dataset: 'camels_us', basins: ['a'], preset: 'fast', startedAt: '2026-12-07T10:00:00Z', endedAt: '2026-12-07T10:30:00Z' },
  ];
  const visible = module.__test.visibleJobs(jobs, now);
  assert.deepEqual(visible.map((job) => job.id), ['run', 'fresh'], '太旧的结束任务不能再占着界面');

  // 有结束的任务时给「清除已结束」按钮
  const tree = module.__test.JobStrip({ t: module.__test.t, jobs: jobs, now: now, onClear() {} });
  const classes = classesOf(tree);
  assert.ok(classes.some((name) => String(name).includes('hyd-btn')), '有清除按钮');
  assert.match(textOf(tree), /清除已结束/);
  const archived = module.__test.JobStrip({ t: module.__test.t, jobs: [jobs[2]], now: now });
  assert.match(textOf(archived), /已结束任务（1）/);
  assert.ok(!classesOf(archived).includes('hyd-job-entry'));
  assert.equal(module.__test.JobStrip({ t: module.__test.t, jobs: [], now }), null);
});

test('产物库为空时也展示任务，展开后可看进度、参数范围并打开已保存产物', () => {
  const { module } = loadClient();
  const app = module.__test;
  const job = {
    id: 'task', status: 'running', kind: 'calibrate', model: 'bucket', dataset: 'sample', basins: ['B001'],
    settings: { modelName: '双水库', trainPeriod: ['2000-01-01', '2001-01-01'], parameterRanges: { scale: [0.1, 0.9] } },
    progress: [{ basinId: 'B001', phase: 'optimizing', evaluations: 35, plannedEvaluations: 90 }],
  };
  const body = app.ArtifactsTab({ t: app.t, snapshot: { artifacts: { recent: [] } }, jobs: [job], focusJobId: job.id });
  assert.equal(body.children[0].type, app.JobStrip);
  const taskSection = app.JobStrip(body.children[0].props);
  const trigger = collect(taskSection).find((node) => node.props.className === 'hyd-job-trigger');
  assert.equal(trigger.props['aria-expanded'], true);
  assert.match(textOf(trigger), /双水库.*搜索最优参数/);
  const detail = collect(taskSection).find((node) => node.props.job === job);
  const running = detail.type(detail.props);
  assert.match(textOf(running), /已评估 35 次 · 计划 90 次/);
  const ranges = collect(running).find((node) => node.props.values === job.settings.parameterRanges);
  assert.match(textOf(ranges.type(ranges.props)), /scale .*0\.1 – 0\.9/);

  const artifactId = 'sample/B001/calibration/result';
  let opened;
  const finished = detail.type({
    ...detail.props, onArtifact(id) { opened = id; },
    job: { ...job, status: 'done', result: { artifactId, bestParams: { scale: 0.4 } } },
  });
  const open = collect(finished).find((node) => node.type === 'button' && textOf(node).trim() === '查看产物');
  open.props.onClick();
  assert.equal(opened, artifactId);
});

test('TC-17-40 产物 ID 可点击打开所在文件夹（宿主按 id 重算目录）', () => {
  assert.match(SOURCE, /artifactRevealHint/);
  assert.match(SOURCE, /className: 'hyd-linkbtn '/);
  assert.match(SOURCE, /onClick: props\.onReveal/);
  // 前端不允许自己拼路径：传的是 id
  assert.match(SOURCE, /apiPost\('\/reveal', \{ artifactId: artifactId \}\)/);
  const { module } = loadClient();
  const field = module.__test.Field({ label: '产物 ID', value: 'demo/b1/plot/x', mono: true, onClick() {} });
  const tree = collect(field);
  assert.ok(tree.some((node) => String((node.props && node.props.className) || '').includes('hyd-linkbtn')), '值是按钮');
  assert.deepEqual(module.__test.strings.zh.artifactRevealHint.length > 0, true);
});

test('TC-17-54 复用已有结果的率定任务要说明「0 秒」是复用，不是没算', () => {
  const { module } = loadClient();
  const app = module.__test;
  const base = {
    id: 'cal-1', kind: 'calibrate', dataset: 'camels_us', model: 'xaj', basins: ['02202600'],
    status: 'done', startedAt: '2026-12-10T10:00:00Z', endedAt: '2026-12-10T10:00:00Z', elapsedSeconds: 0,
    settings: { modelName: 'xaj', preset: 'fast' }, progress: [],
  };
  const reused = collect(app.JobStrip({ t: app.t, jobs: [{ ...base, result: { reused: true } }], now: Date.parse('2026-12-10T10:01:00Z'), onCancel() {} }));
  assert.ok(reused.some((node) => /这次复用了已有结果/.test(textOf(node))), '复用要写出来');
  const fresh = collect(app.JobStrip({ t: app.t, jobs: [{ ...base, elapsedSeconds: 1001, result: { reused: false } }], now: Date.parse('2026-12-10T10:20:00Z'), onCancel() {} }));
  assert.equal(fresh.some((node) => /这次复用了已有结果/.test(textOf(node))), false);
});

test('TC-17-53 评估起不来时界面要把原因说出来（并发满/环境没准备好都不能静默）', () => {
  const { module } = loadClient();
  const app = module.__test;
  const artifactId = 'camels_us/b1/calibration/xaj-sce_ua-deadbeef';
  const snapshot = {
    artifacts: {
      recent: [{ artifactId, class: 'calibration', dataset: 'camels_us', basins: ['b1'], createdAt: '2026-12-10T10:00:00Z' }],
      byClass: { calibration: 1 },
    },
  };
  const detail = {
    artifactId,
    meta: { artifactId, class: 'calibration', dataset: 'camels_us', basins: ['b1'], extra: { result: { model: 'xaj' } } },
    files: [],
  };
  function render(evaluateError) {
    return app.ArtifactsTab({
      t: app.t,
      snapshot,
      jobs: [],
      now: Date.parse('2026-12-10T10:05:00Z'),
      onEvaluate() {},
      onReveal() {},
      evaluating: false,
      detail,
      evaluateError,
    });
  }
  const message = '已有 2 个率定在跑（上限 2）。请等一个完成，或取消后再启动。';
  const failed = collect(render({ artifactId, message }));
  const notice = failed.find((node) => node.props && node.props.role === 'alert');
  assert.ok(notice, '失败原因要渲染成 alert');
  assert.match(textOf(notice), /已有 2 个率定在跑/);

  // 换一个产物时不能把上一条的错误挂在新产物下面
  const other = render({ artifactId: 'camels_us/b1/calibration/other', message });
  assert.equal(collect(other).some((node) => node.props && node.props.role === 'alert'), false);
  // 没有错误时不显示任何 alert
  const clean = render(null);
  assert.equal(collect(clean).some((node) => node.props && node.props.role === 'alert'), false);
});

test('公式样式加载成功时显示排版，失败时显示 MathML，复制始终使用源 LaTeX', async () => {
  for (const cssAvailable of [true, false]) {
    const states = [];
    const effects = [];
    const calls = [];
    let copied;
    let position = 0;
    const equation = { name: 'Ps', module: 'production', formula: 'Ps = x1',
      latex: String.raw`\mathit{Ps}=x_{1}`, math: '<math><mi>x</mi></math>', mathHtml: '<span class="katex-display">x</span>' };
    const { module } = loadClient({
      clipboard: { async writeText(value) { copied = value; } },
      useState(initial) {
        const index = position++;
        if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
        return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
      },
      useEffect(effect) { effects.push(effect); },
      async fetch(path) {
        calls.push(path);
        if (path.endsWith('/katex.css')) return new Response(cssAvailable ? '.katex{}' : '', { status: cssAvailable ? 200 : 404 });
        return Response.json({ ok: true, graph: { status: 'parsed', view: { equations: [equation], variables: {} } } });
      },
    });
    const app = module.__test;
    const page = app.CalibrationTab({ t: app.t, catalog: { models: [{ id: 'gr4j' }], externalModels: [] } });
    const graph = collect(page).find((node) => node.type?.name === 'ModelGraph');
    const initialPosition = position;
    effects.length = 0;
    graph.type(graph.props);
    effects[0]();
    await new Promise(setImmediate);
    assert.deepEqual(calls, ['/hydrosystem/api/model-graph', '/hydrosystem/api/katex.css']);
    position = initialPosition;
    const tabs = collect(graph.type(graph.props)).find((node) => node.type?.name === 'GraphTabs');
    assert.ok(tabs, '公式、模型、计算三个视图挂在 GraphTabs 里');
    const formulas = collect(tabs.type(tabs.props)).find((node) => node.type?.name === 'GraphEquations');
    assert.ok(formulas, '公式视图应挂载 GraphEquations');
    const content = collect(formulas.type(formulas.props));
    const math = content.find((node) => node.type?.name === 'GraphMath');
    assert.equal(math.type(math.props).props.dangerouslySetInnerHTML.__html,
      cssAvailable ? equation.mathHtml : equation.math);
    const copy = content.find((node) => node.type === 'button' && textOf(node).trim() === 'LaTeX');
    await copy.props.onClick();
    assert.equal(copied, equation.latex);
  }
});

test('非目录材料的内置模型在界面直接请求静态源码解析', async () => {
  const states = [];
  const effects = [];
  const calls = [];
  let position = 0;
  const { module } = loadClient({
    useState(initial) {
      const index = position++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
    useEffect(effect) { effects.push(effect); },
    async fetch(path, init) {
      calls.push([path, JSON.parse(init.body)]);
      return Response.json({ ok: true, graph: {
        status: 'partial', entrypoint: 'hydromodel.models.gr5j:gr5j', diagnostics: ['方程待补全'],
        sourceAnalysis: { version: '0.4.0', files: ['hydromodel/models/gr5j.py'],
          calls: [{ caller: 'gr5j', callee: 'routing', file: 'hydromodel/models/gr5j.py', line: 180 }],
          inputs: ['p_and_e'], nodes: 128, edges: 255, diagnosticCount: 1 },
      } });
    },
  });
  const app = module.__test;
  const pane = app.CalibrationTab({ t: app.t, catalog: { models: [{ id: 'gr5j', nParams: 5 }], externalModels: [] } });
  const graph = collect(pane).find((node) => node.type?.name === 'ModelGraph');
  assert.ok(graph, 'GR5J 应挂载模型解析组件');
  const tabStateCount = position;
  effects.length = 0;
  graph.type(graph.props);
  effects[0]();
  await new Promise(setImmediate);
  assert.deepEqual(calls, [['/hydrosystem/api/model-graph', { model: 'gr5j', action: 'parse', confirmRun: false }]]);
  position = tabStateCount;
  const result = graph.type(graph.props);
  assert.match(textOf(result), /模型解析.*方程待补全/s);
  assert.match(textOf(result), /还没有完整的模型方程/);
  assert.match(textOf(result), /hydromodel\.models\.gr5j:gr5j.*gr5j → routing/s);
  const labels = collect(result).filter((node) => node.type === 'button').map((node) => textOf(node).trim());
  assert.ok(labels.includes('交给 DSH Agent 解析'));
  assert.ok(!labels.includes('生成可运行模型'));
});

test('模型接入在右栏打开，核对阶段只检查，确认阶段才执行并选中新版本', async () => {
  const states = [];
  let position = 0;
  const calls = [];
  const model = { id: 'bucket', name: 'Bucket', modelRef: 'model:sha256:' + 'a'.repeat(64),
    version: '1.0.0', parameters: [{ name: 'a', unit: 'mm', min: 1, max: 2 }], warmupSteps: 0 };
  const { module } = loadClient({
    useState(initial) {
      const index = position++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
    async fetch(path, init) {
      calls.push([path, JSON.parse(init.body)]);
      return { ok: true, json: async () => ({ ok: true, model }) };
    },
  });
  const app = module.__test;
  const button = (tree, label) => collect(tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  const catalog = { models: [{ id: 'gr4j', nParams: 4 }], externalModels: [] };
  function renderTab() {
    position = 0;
    return app.CalibrationTab({ t: app.t, catalog, onModelAdded(value) { catalog.externalModels.push(value); } });
  }
  button(renderTab(), '＋ 接入模型').props.onClick();
  const pane = collect(renderTab()).find((node) => node.props.className?.includes('is-onboarding'));
  const wizard = collect(pane).find((node) => node.type === app.ModelOnboarding);
  assert.ok(wizard);
  assert.ok(collect(pane).some((node) => node.props.className === 'hyd-model-list'));
  const panelStateCount = position;
  function renderWizard() {
    position = panelStateCount;
    return app.ModelOnboarding(wizard.props);
  }
  const selection = collect(renderWizard()).find((node) => node.type === 'input' && node.props.type === 'file');
  const source = readFileSync(new URL('../examples/model-onboarding/two_store_daily.py', import.meta.url), 'utf8');
  const bytes = new TextEncoder().encode(source);
  selection.props.onChange({ currentTarget: { files: [{ name: 'demo.py', size: bytes.length,
    arrayBuffer: async () => bytes.buffer }] } });
  await new Promise(setImmediate);
  await button(renderWizard(), '检查模型').props.onClick();
  assert.deepEqual(calls, [['/hydrosystem/api/model-inspect', { files: [{ name: 'demo.py', text: source }] }]]);
  assert.match(textOf(renderWizard()), /已通过静态检查/);
  button(renderWizard(), '下一步').props.onClick();
  assert.equal(calls.length, 1);
  await button(renderWizard(), '信任此版本并试跑').props.onClick();
  assert.equal(calls[1][0], '/hydrosystem/api/model-approve');
  assert.equal(calls[1][1].trusted, true);
  assert.equal(calls[1][1].modelRef, model.modelRef);
  const finished = renderTab();
  // 试跑通过后的提示在 ExternalSource 里（真实 React 会挂载这个子组件），
  // 测试的 collect/textOf 只走元素树，所以要像 ModelGraph 那样把它展开一次。
  const trialSource = collect(finished).find((node) => node.type?.name === 'ExternalSource');
  assert.ok(trialSource, '接入后的模型详情应挂载 ExternalSource');
  assert.match(textOf(trialSource.type(trialSource.props)), /已通过接口试跑/);
  assert.equal(collect(finished).some((node) => node.type === app.ModelOnboarding), false);
});

test('模型接入提示旧宿主，并把空响应以及非 JSON 响应转换成可读错误', async () => {
  const states = [];
  let position = 0;
  const responses = [
    new Response(null, { status: 404 }),
    new Response('<html>Unavailable</html>', { status: 200 }),
    Response.json({ ok: false, error: { message: '模型清单缺少参数。' } }, { status: 400 }),
  ];
  let requests = 0;
  const { module } = loadClient({
    useState(initial) {
      const index = position++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
    async fetch() {
      requests += 1;
      return responses.shift();
    },
  });
  const app = module.__test;
  const catalog = { models: [] };
  function render() {
    position = 0;
    const tab = app.CalibrationTab({ t: app.t, catalog });
    const wizard = collect(tab).find((node) => node.type === app.ModelOnboarding);
    return wizard ? app.ModelOnboarding(wizard.props) : tab;
  }
  const button = (label) => collect(render()).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('＋ 接入模型').props.onClick();
  const fileInput = collect(render()).find((node) => node.type === 'input');
  const bytes = new TextEncoder().encode('# Example');
  fileInput.props.onChange({ currentTarget: { files: [{ name: 'example.py', size: bytes.length,
    arrayBuffer: async () => bytes.buffer }] } });
  await new Promise(setImmediate);
  assert.match(textOf(render()), /当前 DSH 宿主尚未加载模型接入接口/);
  assert.equal(button('检查模型').props.disabled, true);
  await button('检查模型').props.onClick();
  assert.equal(requests, 0);

  catalog.externalModels = [];
  for (const expected of [/HTTP 404/, /HTTP 200/, /模型清单缺少参数。/]) {
    assert.equal(button('检查模型').props.disabled, false);
    await button('检查模型').props.onClick();
    const alert = collect(render()).find((node) => node.props.role === 'alert');
    assert.match(textOf(alert), expected);
    assert.doesNotMatch(textOf(alert), /Unexpected end of JSON input/);
  }
  assert.equal(requests, 3);
});

test('TC-17-43 createFolder 的几种失败都归一成 { ok:false, reason }', async () => {
  const { module } = loadClient();
  const app = module.__test;
  // 跨 vm realm 的对象原型不同，deepEqual 会假红，只能逐字段断言。
  const shape = (result) => `${result.ok}|${result.path || ''}|${result.reason || ''}`;

  app.setDirectoryCreator(null);
  assert.equal(shape(await app.createFolder('/Users/me', 'data')), 'false||no-service');

  let calls = 0;
  app.setDirectoryCreator((parent, name) => {
    calls += 1;
    assert.equal(parent, '/Users/me');
    assert.equal(name, 'data');
    return '/Users/me/data';
  });
  assert.equal(shape(await app.createFolder('/Users/me', 'data')), 'true|/Users/me/data|');

  assert.equal(shape(await app.createFolder('', 'data')), 'false||invalid', '空父路径不该打到宿主');
  assert.equal(shape(await app.createFolder('/Users/me', '')), 'false||invalid', '空名字不该打到宿主');
  assert.equal(calls, 1, '参数非法时不应该调宿主的 createDirectory');

  app.setDirectoryCreator(() => '');
  assert.equal(shape(await app.createFolder('/Users/me', 'data')), 'false||empty');

  app.setDirectoryCreator(() => Promise.reject(new Error('EEXIST')));
  assert.equal(shape(await app.createFolder('/Users/me', 'data')), 'false||EEXIST');

  app.setDirectoryCreator(() => {
    throw new Error('no-service');
  });
  assert.equal(shape(await app.createFolder('/Users/me', 'data')), 'false||no-service');
});

test('TC-17-44 目录浏览器能新建文件夹，且真的接上了宿主的 createDirectory', () => {
  const { module } = loadClient();
  const app = module.__test;

  // 接线：apply() 里必须把 uiWorkspace.createDirectory 交给浏览器。
  assert.match(SOURCE, /setDirectoryCreator\(function \(parent, name\)/);
  assert.match(SOURCE, /service\.createDirectory\(parent, name\)/);
  assert.match(SOURCE, /className: 'hyd-pick-create'/, '新建是一个居中小框');
  assert.match(SOURCE, /confirmCreate\(\)/);
  assert.match(SOURCE, /disabled: creatingFolder \|\| String\(folderDraft \|\| ''\)\.trim\(\) === ''/, '名字为空时「新建」必须禁用');
  assert.match(SOURCE, /\.hyd-pick-create-box\{/, '新建小框要有自己的样式');
  // 宿主的做法：列回目标层、再把新建的那个选中，而不是把整个会话切进新目录。
  assert.match(SOURCE, /list\(target\)\.then\(function \(level\)/, '建成后列回目标层');
  assert.match(SOURCE, /select\(\{ name: name, path: result\.path, hidden: false \}\)/, '然后把新建的选中');

  // 渲染：页脚必须有「新建文件夹」入口。
  const tree = app.DirectoryBrowser({
    t: (key) => module.__test.strings.zh[key],
    onPick() {},
    onClose() {},
    startPath: '',
  });
  const texts = textOf(tree);
  assert.match(texts, /新建文件夹/);
  assert.match(texts, /选择这个文件夹/);
  assert.match(texts, /取消/);
});

test('TC-17-45 目录对话框是页面级弹层，且尺寸与宿主同款窗口一致', () => {
  const { module } = loadClient();
  const css = module.__test.css();

  // 宿主的「选择工作区」是 680×500、盖住整页的弹层；我们的面板只有 480 宽，
  // 若沿用面板内的 absolute 遮罩，对话框会被挤成窄条 —— 必须提到视口层级。
  assert.match(css, /\.hyd-pickover\{position:fixed;inset:0;/, '弹层要固定在视口上');
  assert.match(css, /\.hyd-pickdlg\{[^}]*width:min\(680px,100%\)/, '宽度对齐宿主的 680px');
  assert.match(css, /\.hyd-pickdlg\{[^}]*height:min\(500px,calc\(100vh - 32px\)\)/, '高度对齐宿主的 500px');
  assert.match(css, /\.hyd-pick-col\{[^}]*flex:1 1 0;min-width:256px;/, '两栏均分，256px 是下限');

  assert.match(SOURCE, /className: 'hyd-modal hyd-pickover'/, '目录浏览器要用页面级弹层');
  assert.match(
    SOURCE,
    /if \(event && event\.target === event\.currentTarget && onClose\) onClose\(\);/,
    '点遮罩空白处应关闭',
  );
});

test('TC-17-41 目录浏览器不把 null 当路径交给宿主（否则一打开就是「无法列目录」）', async () => {
  const { module } = loadClient();
  const app = module.__test;
  const seen = [];
  app.setDirectoryLister((path) => {
    seen.push(path);
    return Promise.resolve({ path: '/Users/me', home: '/Users/me', crumbs: [], entries: [] });
  });

  const fromHome = await app.browseDirectory(null);
  assert.equal(seen[0], undefined, 'null 必须归一成 undefined（宿主只认「绝对路径」或「不传」）');
  assert.equal(fromHome.listing.path, '/Users/me');

  await app.browseDirectory('');
  assert.equal(seen[1], undefined);

  await app.browseDirectory('/Users/me/data');
  assert.equal(seen[2], '/Users/me/data', '绝对路径要原样传下去');

  app.setDirectoryLister(() => Promise.reject(new Error('directory-unreadable')));
  const failed = await app.browseDirectory(undefined);
  assert.equal(failed.listing, null);
  assert.match(failed.reason, /directory-unreadable/);
});

test('TC-17-42 目录浏览器从输入框起手，列不出就退回主目录', () => {
  assert.match(SOURCE, /props\.startPath\.charAt\(0\) === '\//, '输入框里是绝对路径时从那里开始');
  assert.match(SOURCE, /!options\.retried && typeof path === 'string' && path !== ''/, '起手路径列不出来时要重试一次');
  assert.match(
    SOURCE,
    /var fallback = lastBrowsedPath && lastBrowsedPath !== path \? lastBrowsedPath : null;/,
    '重试时退回上次目录或主目录',
  );
  assert.match(SOURCE, /startPath: dir,/, '把输入框当前值交给浏览器');
});

test('TC-17-46 目录浏览器照宿主的「一栏→两栏」走：选中才长出右栏，路径可直接输入', () => {
  const { module } = loadClient();
  const app = module.__test;
  const t = (key) => module.__test.strings.zh[key];

  // 宿主的形态：没选中只有一栏，选中之后右栏才出现；点右栏是「前进一层」。
  assert.match(SOURCE, /selected !== null && child !== null\s*\? renderColumn/, '没选中时只有一栏');
  assert.match(SOURCE, /function advance\(entry\) \{\s*if \(child === null\) return;\s*setParent\(child\);/, '点右栏=current 层前进');

  // 跳转要「两栏落地」：同时列目标层与父层，并把目标在父层里选中。
  assert.match(SOURCE, /var parentCrumb = trail\.length >= 2 \? trail\[trail\.length - 2\] : null;/, '看出目标有没有父层');
  assert.match(SOURCE, /function settle\(level, match\)/, '两栏一次落定');
  assert.match(SOURCE, /if \(level\.entries\[i\] && level\.entries\[i\]\.path === target\.path\) \{ match = level\.entries\[i\]; break; \}/, '在父层里认出目标');

  // 面包屑右侧整条是路径编辑热区：打字 = 前缀过滤，回车 = 走过去，Esc = 放弃。
  assert.match(SOURCE, /className: 'hyd-pick-edit'/, '要有路径编辑热区');
  assert.match(SOURCE, /className: 'hyd-pick-input'/, '热区点开变成输入框');
  assert.match(SOURCE, /if \(event\.key === 'Escape'\) \{\s*setPathDraft\(null\);/, 'Esc 收起输入框');
  assert.match(SOURCE, /if \(event\.key !== 'Enter'\) return;/, '只有回车才算走过去');
  assert.match(SOURCE, /typedPrefix = pathDraft\.slice\(/, '没回车时按前缀过滤当前层');

  // 图元：文件夹开/关两态、chevron、铅笔、加号、勾。
  for (const glyph of ['folderGlyph(open)', 'chevronGlyph()', 'pencilGlyph()', 'plusGlyph()', 'checkGlyph()']) {
    assert.ok(SOURCE.includes('function ' + glyph.split('(')[0] + '('), `缺 ${glyph}`);
  }

  // 渲染：带选中 = 两栏；不带选中 = 一栏。
  const twoPane = app.DirectoryBrowser({
    t,
    startPath: '',
    initialParent: {
      path: '/a',
      home: '/a',
      crumbs: [{ name: 'a', path: '/a' }],
      entries: [{ name: 'b', path: '/a/b', hidden: false }],
    },
    initialSelected: { name: 'b', path: '/a/b', hidden: false },
    initialChild: {
      path: '/a/b',
      home: '/a',
      crumbs: [{ name: 'a', path: '/a' }, { name: 'b', path: '/a/b' }],
      entries: [{ name: 'c', path: '/a/b/c', hidden: false }],
    },
    onPick() {},
    onClose() {},
  });
  const twoPaneCols = collect(twoPane).filter((node) => node.props && node.props.className === 'hyd-pick-col');
  assert.equal(twoPaneCols.length, 2, '选中之后要看到两栏');

  const onePane = app.DirectoryBrowser({
    t,
    startPath: '',
    initialParent: {
      path: '/a',
      home: '/a',
      crumbs: [{ name: 'a', path: '/a' }],
      entries: [{ name: 'b', path: '/a/b', hidden: false }],
    },
    initialSelected: null,
    initialChild: null,
    onPick() {},
    onClose() {},
  });
  const onePaneCols = collect(onePane).filter((node) => node.props && node.props.className === 'hyd-pick-col');
  assert.equal(onePaneCols.length, 1, '还没选中时只有一栏');
  assert.match(textOf(onePane), /选择这个文件夹/);
});

test('TC-17-47 登记是确定性直跑：点一下就在面板里登记，只有失败才请 agent', () => {
  const { module } = loadClient();
  const app = module.__test;
  const t = (key) => module.__test.strings.zh[key];

  // 1) 代码层：不再把登记交给会话，改成 POST /register。
  assert.doesNotMatch(SOURCE, /setPending\('add'\)/, '登记不该再走"确认 → 开会话"那条路');
  assert.match(SOURCE, /function apiPostDetail\(path, payload\)/, '失败原因要能读到 code/hint');
  assert.match(SOURCE, /apiPostDetail\('\/register', \{ path: dir, id: id, dataType: dataType \}\)/, '登记要直接打面板端点');
  assert.match(SOURCE, /function runRegister\(\)/, '要有直跑登记的入口');
  assert.match(SOURCE, /function renderOutcome\(state\)/, '结果要落在同一个弹窗里');
  assert.match(SOURCE, /body\.registration/, '读返回体的 registration 字段');

  // 2) 文案层：失败才出现「让 agent 帮我」，且提示词里带目录与原因。
  for (const key of ['regRunning', 'regOk', 'regWarn', 'regFailed', 'regRetry', 'regAskAgent', 'regAskAgentHint', 'regDone']) {
    assert.equal(typeof t(key), 'string', `缺文案 ${key}`);
  }
  assert.match(t('regAgentPrompt'), /\{dir\}/, '提示词要带目录');
  assert.match(t('regAgentPrompt'), /\{id\}/, '提示词要带 id');
  assert.match(t('regAgentPrompt'), /\{reason\}/, '提示词要带失败原因');
  // 英文键集合必须与中文一致（TC-17-03b 只查整体，这里再盯这组）。
  for (const key of ['regRunning', 'regOk', 'regFailed', 'regAskAgent', 'regDone']) {
    assert.equal(typeof module.__test.strings.en[key], 'string', `英文缺文案 ${key}`);
  }

  // 3) 成功结果页：说清登记了什么 + 自检结论，且不含「让 agent」按钮的文案。
  const ok = app.DataDialog({
    t,
    mode: 'add',
    onClose() {},
    onConfirm() {},
    handoff: { start() {} },
    outcome: {
      kind: 'ok',
      data: {
        dataset: 'acc_mid',
        registered: { id: 'acc_mid', reader: 'selfmade', path: '/data/acc_mid', timeUnits: ['1D'], timeRange: ['2000-01-01', '2003-12-31'], basinCount: 2 },
        status: { id: 'acc_mid', ready: true, basinCount: 2, missing: [] },
        check: { summary: { basinsChecked: 2, basinsOk: 2, anomalyCount: 1, missingPctMax: 0 } },
        warnings: ['时间覆盖是从数据里实测出来的'],
        hints: [],
      },
    },
  });
  const okText = textOf(ok);
  assert.match(okText, /登记完成/, '成功态标题');
  assert.match(okText, /就绪，能直接读/, '要告诉用户能不能读');
  assert.match(okText, /acc_mid/, '要显示登记出来的 id');
  assert.match(okText, /2000-01-01 ~ 2003-12-31/, '要显示时间覆盖');
  assert.match(okText, /自查：2\/2 个流域正常/, '要显示自查结论');
  assert.doesNotMatch(okText, /让 agent 帮我登记/, '成功时不该出现 agent 出口');

  // 4) 失败结果页：原因 + 返回修改 + 一个 agent 出口。
  const failed = app.DataDialog({
    t,
    mode: 'add',
    dir: '/data/wrap',
    id: 'acc_mid',
    onClose() {},
    onConfirm() {},
    handoff: { start() {} },
    outcome: { kind: 'fail', message: '你给的目录下有 2 个都像数据集', code: 'INVALID_INPUT', hint: '请把 path 直接指向其中之一' },
  });
  const failedText = textOf(failed);
  assert.match(failedText, /没能登记/);
  assert.match(failedText, /2 个都像数据集/, '失败原因要原样显示');
  assert.match(failedText, /请把 path 直接指向其中之一/, 'hint 要显示');
  assert.match(failedText, /返回修改/);
  assert.match(failedText, /让 agent 帮我登记/, '失败时才给 agent 出口');
});

test('模型解析页在英文模式下使用英文界面文案（U4 硬编码中文走 i18n）', async () => {
  const states = [];
  const effects = [];
  const calls = [];
  let position = 0;
  const { module } = loadClient({
    useState(initial) {
      const index = position++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
    useEffect(effect) { effects.push(effect); },
    async fetch(path, init) {
      calls.push([path, JSON.parse(init.body)]);
      return Response.json({ ok: true, graph: {
        status: 'partial', entrypoint: 'hydromodel.models.gr5j:gr5j', diagnostics: ['缺少产流方程'],
        sourceAnalysis: { version: '0.4.0', files: ['hydromodel/models/gr5j.py'],
          calls: [{ caller: 'gr5j', callee: 'routing', file: 'hydromodel/models/gr5j.py', line: 180 }],
          inputs: ['p_and_e'], nodes: 128, edges: 255, diagnosticCount: 1 },
      } });
    },
  });
  const app = module.__test;
  const en = app.translator('en');
  // 1) 字典层面：键集合一致，en 文案不含中文，原有中文文案保持逐字一致。
  const { zh, en: enDict } = app.strings;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(enDict).sort(), '中英字典键集合必须一致');
  const cjk = /[\u3400-\u9fff\uF900-\uFAFF]/;
  assert.deepEqual(Object.keys(enDict).filter((key) => cjk.test(enDict[key])), [], '英文文案里不能残留中文');
  assert.equal(zh.graphModelAnalysisTitle, '模型解析', '中文标题保持原样');
  assert.equal(zh.graphEquationPending, '方程待补全', '中文状态保持原样');
  assert.equal(zh.graphAskAgent, '交给 DSH Agent 解析', '中文按钮保持原样');
  assert.equal(zh.wizardCalMonthYear, '请选择完整自然月或自然年，包含首日和末日。', '自然月/年提示保持原样');
  assert.equal(zh.uiListSep, '、', '中文列表分隔符保持原样');
  assert.equal(enDict.graphModelAnalysisTitle, 'Model analysis');
  assert.equal(enDict.graphEquationPending, 'Equations incomplete');
  assert.equal(enDict.uiListSep, ', ');

  // 2) 渲染层面：模型解析组件在 en 下显示英文标签与提示，且 t 已传到各个子块。
  const pane = app.CalibrationTab({ t: en, catalog: { models: [{ id: 'gr5j', nParams: 5 }], externalModels: [] } });
  const graph = collect(pane).find((node) => node.type?.name === 'ModelGraph');
  assert.ok(graph, 'GR5J 应挂载模型解析组件');
  assert.equal(graph.props.t, en, 'ModelGraph 应拿到 en 翻译函数');
  const tabStateCount = position;
  effects.length = 0;
  graph.type(graph.props);
  effects[0]();
  await new Promise(setImmediate);
  assert.deepEqual(calls, [['/hydrosystem/api/model-graph', { model: 'gr5j', action: 'parse', confirmRun: false }]]);
  position = tabStateCount;
  const result = graph.type(graph.props);
  const text = textOf(result);
  assert.match(text, /Model analysis/, '标题应为英文');
  assert.match(text, /Equations incomplete/, '解析状态应为英文');
  assert.match(text, /No complete model equations yet/, '缺失方程提示应为英文');
  assert.match(text, /Why is completion needed\?/, '补全说明折叠标题应为英文');
  assert.match(text, /Source entrypoint and dependencies/, '源码入口折叠标题应为英文');
  assert.match(text, /View parse log/, '解析记录折叠标题应为英文');
  assert.match(text, /Let DSH Agent parse/, '交给 Agent 按钮应为英文');
  assert.ok(collect(result).some((node) => node.type === 'button' && textOf(node).trim() === 'Refresh'), '刷新按钮应为英文');
  assert.doesNotMatch(text, /模型解析|方程待补全|还没有完整的模型方程|为什么需要补全？|查看解析记录|源码入口与依赖|交给 DSH Agent 解析/,
    '这些界面文案不应再残留中文（后端诊断原文除外）');
});

test('模型页不再显示「开发中」提示', () => {
  const states = [];
  let position = 0;
  const { module } = loadClient({
    useState(initial) {
      const index = position++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
    async fetch() { return { ok: true, json: async () => ({ ok: true, graph: { status: 'partial' } }) }; },
  });
  const app = module.__test;
  for (const dict of [app.strings.zh, app.strings.en]) {
    assert.equal('modelDev' in dict, false);
    assert.equal('modelDevHint' in dict, false);
  }
  const catalog = { models: [{ id: 'gr5j', nParams: 5 }], externalModels: [] };
  function renderTab() {
    position = 0;
    return app.CalibrationTab({ t: app.t, catalog });
  }
  // 模型列表页头。
  const tab = renderTab();
  assert.doesNotMatch(textOf(tab), /开发中|In development/);
  // 接入模型面板的标题与提示。
  const button = collect(tab).find((node) => node.type === 'button' && textOf(node).trim() === '＋ 接入模型');
  assert.ok(button);
  button.props.onClick();
  const pane = collect(renderTab()).find((node) => node.props.className?.includes('is-onboarding'));
  assert.ok(pane, '点击后应打开接入模型面板');
  const wizard = collect(pane).find((node) => node.type === app.ModelOnboarding);
  assert.ok(wizard, '接入模型面板应挂载 ModelOnboarding');
  assert.doesNotMatch(textOf(app.ModelOnboarding(wizard.props)), /开发中|In development/);
  // 模型解析区标题（GR5J 挂载 ModelGraph；单独实例避免状态槽位串用）。
  const { module: graphModule } = loadClient({
    async fetch() { return { ok: true, json: async () => ({ ok: true, graph: { status: 'partial' } }) }; },
  });
  const graphApp = graphModule.__test;
  const graphTab = graphApp.CalibrationTab({ t: graphApp.t, catalog: { models: [{ id: 'gr5j', nParams: 5 }], externalModels: [] } });
  const graph = collect(graphTab).find((node) => node.type?.name === 'ModelGraph');
  assert.ok(graph, 'GR5J 应挂载模型解析组件');
  assert.doesNotMatch(textOf(graph.type(graph.props)), /开发中|In development/);
});

test('TC-17-30e 数据页：来源列（下载/登记）、编号前缀与四属性放大', () => {
  const { module } = loadClient()
  const api = module.__test
  const zh = api.strings.zh
  const en = api.strings.en
  assert.equal(zh.colOrigin, '来源')
  assert.equal(zh.originDownload, '下载')
  assert.equal(zh.originRegistered, '登记')
  assert.equal(zh.datasetId, '编号')
  assert.equal(en.colOrigin, 'Source')
  assert.equal(en.originDownload, 'Downloaded')
  assert.equal(en.originRegistered, 'Registered')
  assert.equal(en.datasetId, 'ID')
  // origin 透传到适配后的数据卡；没带的（旧数据 / 静态演示）保持 null，不硬猜。
  assert.equal(api.adaptDataset({ id: 'a', origin: 'download' }).origin, 'download')
  assert.equal(api.adaptDataset({ id: 'a', origin: 'registered' }).origin, 'registered')
  assert.equal(api.adaptDataset({ id: 'a' }).origin, null)
  const css = api.css()
  // 表头四列：名称 / 来源 / 状态 / 流域地图；第 2/3/4 列不换行，来源列与状态列同列居中。
  assert.ok(css.includes('.hyd-data-table .hyd-table th:nth-child(2),.hyd-data-table .hyd-table th:nth-child(3),.hyd-data-table .hyd-table th:nth-child(4){white-space:nowrap;width:1%;}'), '来源/状态/地图三列表头不换行')
  assert.ok(css.includes('.hyd-data-table .hyd-table th:nth-child(2),.hyd-data-table .hyd-table th:nth-child(3),.hyd-data-table .hyd-table td:nth-child(2),.hyd-data-table .hyd-table td:nth-child(3){text-align:center;}'), '来源列与状态列居中')
  assert.ok(css.includes('.hyd-data-origin{display:inline-block;'), '来源标签样式')
  assert.ok(css.includes('.hyd-data-origin.download{'), '下载来源标签样式')
  assert.ok(css.includes('.hyd-data-origin.registered{'), '登记来源标签样式')
  // 四属性：标签 12px/600、数值 18px/700，卡片带边框；时间覆盖 14px 仍不换行。
  assert.ok(css.includes('.hyd-data-metrics{display:grid;grid-template-columns:1fr 1fr 1fr 1.8fr;gap:8px;}'), '四属性格子间距加大')
  assert.ok(css.includes('.hyd-data-metrics span{display:block;font-size:12px;font-weight:600;'), '属性标签加大加粗')
  assert.ok(css.includes('.hyd-data-metrics b{font-size:18px;font-weight:700;'), '属性数值放大到 18px')
  assert.ok(css.includes('.hyd-metric-range b{font-size:14px;white-space:nowrap'), '时间覆盖 14px 且整段不换行')
  assert.ok(css.includes('@container (max-width:520px){.hyd-data-metrics{grid-template-columns:repeat(3,minmax(0,1fr));}'), '断点放宽到 520px，放大的字在窄容器里不挤')
  // 源码：表头、来源标签、地图展开行跨四列、详情头编号前缀。
  assert.ok(SOURCE.includes("h('th', { scope: 'col' }, t('colOrigin'))"), '表头出现「来源」列')
  assert.ok(SOURCE.includes("className: 'hyd-data-origin ' + item.origin"), '行内渲染来源标签')
  assert.ok(SOURCE.includes('colSpan: 4'), '地图展开行跨四列')
  assert.ok(SOURCE.includes("t('datasetId') + ' '"), '详情头编号带「编号」前缀')
})

test('TC-17-30f 数据页渲染：来源列出现「下载 / 登记」，详情头显示「编号 camels_us」', () => {
  const { module, localStorage } = loadClient()
  const api = module.__test
  // 模拟用户给 camels_us 起过本机显示名（只存 localStorage），这样显示名 ≠ 内部 id。
  localStorage.setItem('hydrosystem.displayNames', JSON.stringify({ camels_us: 'CAMELS 美国' }))
  const [base] = api.demo.datasets
  const download = { ...base, id: 'camels_us', name: 'camels_us', origin: 'download' }
  const registered = { ...base, id: 'my_basins', name: 'my_basins', kind: 'selfmade', origin: 'registered' }
  const nodes = collect(api.DataTab({ t: api.t, datasets: [download, registered], snapshot: {
    paths: { datasetsDir: '/test/dataset' }, dataLayer: {}, dataActionsVersion: 1,
  } }))
  const table = nodes.find((node) => node.props.className === 'hyd-table')
  const headers = collect(table).filter((node) => node.type === 'th').map((node) => textOf(node).trim())
  assert.deepEqual(headers, ['名称', '来源', '状态', '流域地图'], '来源列插在名称与状态中间')
  const origins = collect(table).filter((node) => typeof node.props.className === 'string' && node.props.className.startsWith('hyd-data-origin'))
  assert.deepEqual(origins.map((node) => [node.props.className, textOf(node).trim()]), [
    ['hyd-data-origin download', '下载'],
    ['hyd-data-origin registered', '登记'],
  ])
  const text = textOf(nodes)
  assert.match(text, /编号\s*camels_us/, '显示名与 id 不同时，详情头带「编号 camels_us」')
  assert.doesNotMatch(text, /编号\s*my_basins/, '显示名等于 id 时不重复显示编号')
})
