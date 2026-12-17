// 把 client.js 的界面静态渲染成一张 HTML，用于「没有浏览器」时检查排版。
// 做法：用 vm 加载 client.js → 用一个最小的假 React 把元素树转成 HTML 字符串
// → 套上宿主主题 token → 交给 vision_html_screenshot 截图。
// 限制：只验证静态排版与配色；useState 只取初值，点击、切换语言等交互看不到。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
// 模型页的公式/机理图是宿主渲染好再下发的，静态预览直接把宿主那份构出来喂给客户端，
// 这样预览看到的就是真实排版，而不是「还没连上宿主」的降级链。
import { buildModelView } from '../src/panel/model-views/index.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const LANG = process.argv[2] === 'en' ? 'en' : 'zh';
// 第三个参数可选 add / download：把对应的对话框一起渲出来。
// 可选：add / download 渲对话框；confirm / confirm-add 直接渲「待执行确认框」。
const ARG = process.argv[3] || '';
const PENDING = ARG === 'confirm' ? 'download' : null;
const DIALOG = PENDING ? 'download' : ARG === 'add' || ARG === 'download' ? ARG : null;
// 登记结果页：成功 / 失败两种都要能截图核对（失败那一屏才有「让 agent 帮我」出口）。
const OUTCOME = ARG === 'registered'
  ? {
      kind: 'ok',
      data: {
        dataset: 'my-basin',
        registered: { id: 'my-basin', reader: 'selfmade', path: '/Users/you/data/my-basin', timeUnits: ['1D'], timeRange: ['2018-01-01', '2020-03-10'], basinCount: 2 },
        status: { id: 'my-basin', ready: true, basinCount: 2, missing: [] },
        check: { summary: { basinsChecked: 2, basinsOk: 2, anomalyCount: 1, missingPctMax: 0.4 } },
        warnings: [],
        hints: ['已登记 my-basin（reader=selfmade，时间步长 1D）；目录 /Users/you/data/my-basin 只被记录，未被复制。'],
      },
    }
  : ARG === 'regfail'
    ? { kind: 'fail', message: '你给的目录下有 2 个都像数据集（各自含 attributes/attributes.csv），不替你猜是哪一个。', code: 'INVALID_INPUT', hint: '请把 path 直接指向其中之一，例如 /Users/you/data/wrap/a' }
    : null;
// models / artifacts：直接渲「模型」页与「产物」页（App 首屏固定是数据页）。
// 预览的页面选择：
//   models        模型页（图示视图）
//   formula       模型页（公式视图）——用于核对公式排版
//   artifacts     产物页（含图片预览）
//   wizard        率定向导
const TABS = new Set(['models', 'formula', 'flow', 'artifacts', 'wizard', 'browse']);
const TAB = TABS.has(ARG) ? ARG : null;
// 真实侧边栏不是 900px；要量窄屏表现就改这个（默认按侧栏常见宽度 520）。
const WIDTH = Number(process.env.PREVIEW_WIDTH || 520);
// 画布高度：宽屏横版截图（商店用）可用 PREVIEW_HEIGHT=820 等覆盖，默认 820。
const HEIGHT = Number(process.env.PREVIEW_HEIGHT || 820);
const OUT = new URL(
  `../.ui-preview/index-${LANG}${ARG ? '-' + ARG : ''}.html`,
  import.meta.url,
);

let PREVIEW_LIVE = null;
const FRAG = Symbol.for('hydrosystem.fragment');
const React = {
  Fragment: FRAG,
  createElement(type, props, ...children) {
    return { type, props: props || {}, children };
  },
  // 静态渲染：初值即可，state 的 setter 不做任何事。
  // 例外：实时快照（loading/snapshot/error/at 四键）在预览里直接给一份演示快照，
  // 否则页头的「环境 / 更新于」与「时间覆盖 / 大小」全是占位符，截图会像没做完。
  useState(initial) {
    let value = typeof initial === 'function' ? initial() : initial;
    if (PREVIEW_LIVE && value && typeof value === 'object' &&
        value.loading === true && value.snapshot === null && value.error === null && value.at === null) {
      value = { loading: false, snapshot: PREVIEW_LIVE, error: null, at: new Date('2026-12-07T03:45:11Z') };
    }
    return [value, () => {}];
  },
  // 静态渲染不跑副作用：轮询、事件订阅一律跳过（页面看着是「刚打开」那一帧）。
  useEffect() {},
  useMemo(factory) {
    return factory();
  },
  useRef(initial) {
    return { current: initial };
  },
};

const styleNodes = [];
const document = {
  getElementById: () => null,
  createElement: (tag) => ({ tag, id: '', textContent: '' }),
  head: { appendChild: (node) => styleNodes.push(node) },
  documentElement: { appendChild() {} },
};
// KaTeX 的样式表：字体路径按预览文件位置改写成相对路径（真实面板走 /hydrosystem/api/…）。
const KATEX_CSS = readFileSync(new URL('../vendor/katex/katex.min.css', import.meta.url), 'utf8')
  .replace(/url\(fonts\//g, 'url(../vendor/katex/fonts/');

const sandbox = {
  window: { __ModuleLoader__: { load(entry) { sandbox.__entry = entry; } } },
};
// 数据页：没有 fetch → 客户端走「静态预览」分支，用 DEMO_DATASETS 渲染出有数据的样子。
// 其它页（模型/公式/向导/产物/目录浏览）才需要模型视图的假请求。
if (TAB === 'models' || TAB === 'formula' || TAB === 'flow') {
  // 只回答 model-view 这一个请求，其余一律当作失败。
  sandbox.fetch = async (input) => {
    const url = new URL(String(input), 'http://preview.local');
    if (url.pathname === '/hydrosystem/api/model-view') {
      const built = buildModelView(url.searchParams.get('id'), {
        width: Number(url.searchParams.get('w')) || 480,
      });
      const payload = built.ok ? { ok: true, view: built.view } : { ok: false };
      return { ok: true, status: 200, json: async () => payload, text: async () => '' };
    }
    return { ok: false, status: 404, json: async () => null, text: async () => '' };
  };
}
Object.assign(sandbox, {
  document,
  navigator: { language: 'zh-CN' },
  localStorage: { getItem: (key) => (key === 'hydrosystem.locale' ? LANG : null), setItem() {} },
  console,
});
vm.createContext(sandbox);
vm.runInContext(SOURCE, sandbox, { filename: 'client.js' });
const module = sandbox.__entry.factory(() => React);

// 演示数据集：把客户端自带的 DEMO 预览数据反推回宿主快照的原始记录形状，
// 再交给 adaptDataset 映射，这样页面看到的是「连上宿主、有真实字段」的样子。
const DEMO_BYTES = { camels_us: 12884901888, 'accept-selfmade': 1572864, 'accept-broken': 262144, 'station-demo': 4194304 };
const rawDatasets = module.__test.demo.datasets.map((item) => {
  const range = typeof item.range === 'string' && item.range.includes(' ~ ') ? item.range.split(' ~ ') : null;
  const variables = {};
  for (const entry of item.variables || []) variables[entry.name] = entry.unit || '';
  return {
    id: item.id,
    kind: item.kind,
    reader: item.reader,
    origin: item.origin,
    path: item.path,
    directoryBytes: DEMO_BYTES[item.id] || null,
    basinCount: typeof item.basins === 'number' ? item.basins : null,
    timeRange: range && range[0] !== '—' ? range : null,
    timeUnits: item.step && item.step !== '—' ? item.step.split(' / ') : [],
    updatedAt: (item.lastCheck && item.lastCheck.at) || '2026-12-07T03:45:11.413Z',
    ready: item.ready === true,
    hints: item.missing || [],
    variables,
    lastCheck: item.lastCheck || null,
    calibrationRequiresPetDataset: false,
  };
});

// 通过 apply() 拿到真实的渲染函数（和宿主拿到的是同一份），再渲一次。
let render = null;
const ctx = {
  slots: {
    inject(_key, run) {
      const iterator = run();
      let step = iterator.next();
      while (!step.done) step = iterator.next();
    },
    register(definition, component) {
      if (definition.name === 'main') render = component;
      return () => {};
    },
  },
};
module.apply(ctx);
if (!render) throw new Error('没拿到 main 面板的渲染函数');

const escapeHtml = (text) =>
  String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// 只有 HTML 的空元素可以自闭合；svg / g 有子节点（图元就画在里面），漏一个就整张图空白。
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon']);

function renderNode(node) {
  if (node == null || node === false || node === true) return '';
  if (Array.isArray(node)) return node.map(renderNode).join('');
  if (typeof node !== 'object') return escapeHtml(node);
  if (node.type === FRAG) return node.children.map(renderNode).join('');
  if (typeof node.type === 'function') return renderNode(node.type(node.props));
  const attrs = Object.entries(node.props || {})
    .filter(([key, value]) => !['key', 'children', 'onClick', 'dangerouslySetInnerHTML'].includes(key) && value != null && value !== false)
    .map(([key, value]) => {
      const name = key === 'className' ? 'class' : key;
      if (key === 'style' && typeof value === 'object') {
        return ` style="${Object.entries(value).map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}:${v}`).join(';')}"`;
      }
      return ` ${name}="${escapeHtml(value === true ? '' : value)}"`;
    })
    .join('');
  // KaTeX 的 HTML 由宿主渲染好塞进 dangerouslySetInnerHTML，必须原样输出。
  const rawHtml = node.props && node.props.dangerouslySetInnerHTML
    ? String(node.props.dangerouslySetInnerHTML.__html || '')
    : null;
  const inner = rawHtml !== null ? rawHtml : node.children.map(renderNode).join('');
  if (node.type === 'svg') return `<svg${attrs}>${inner}</svg>`;
  if (VOID_TAGS.has(node.type)) return `<${node.type}${attrs}/>`;
  return `<${node.type}${attrs}>${inner}</${node.type}>`;
}

const css = styleNodes.map((node) => node.textContent).join('\n');
// 模型页/产物页：直接渲对应组件，喂预览用的静态数据（不连宿主）。
const PREVIEW_ARTIFACTS = [
  // 与 src/artifacts/store.js 的 list() 同形：artifactId / basins[] / summary。
  // 早期预览用的是 id / basin，把「字段不匹配导致产物页整体失灵」这个真 bug 藏住了。
  { artifactId: 'camels_us__01013500__calibration__gr4j-1a2b3c4d', class: 'calibration', kind: 'gr4j-SCE_UA', dataset: 'camels_us', basins: ['01013500'], bytes: 4096, createdAt: '2026-12-06T14:02:00Z', summary: { model: 'gr4j', algorithm: 'SCE_UA', preset: 'fast', metrics: { NSE: 0.7812, KGE: 0.7345, RMSE: 1.2044 }, converged: true, diverged: false } },
  { artifactId: 'camels_us__01052500__calibration__xaj-5e6f7a8b', class: 'calibration', kind: 'xaj-SCE_UA', dataset: 'camels_us', basins: ['01052500'], bytes: 6144, createdAt: '2026-12-06T11:20:00Z', summary: { model: 'xaj', algorithm: 'SCE_UA', preset: 'precise', metrics: { NSE: 0.6120, KGE: 0.5731, RMSE: 2.8810 }, converged: false, diverged: false } },
  { artifactId: 'demo__b1__plot__timeseries-3c4d5e6f', class: 'plot', kind: 'timeseries', dataset: 'demo', basins: ['b1'], bytes: 94208, createdAt: '2026-12-05T09:00:00Z', summary: null },
  { artifactId: 'camels_us___multi__diagnose__metrics-4b5c6d7e', class: 'diagnose', kind: 'metrics', dataset: 'camels_us', basins: ['_multi'], bytes: 2048, createdAt: '2026-12-04T18:30:00Z', summary: null },
];
// 预览用的产物详情：形状与 GET /artifact 一致（notes 在 warnings 里）。
const PREVIEW_ARTIFACT_DETAIL = {
  result: {
    model: 'gr4j',
    algorithm: 'SCE_UA',
    preset: 'fast',
    metrics: { NSE: 0.7812, KGE: 0.7345, RMSE: 1.2044, Bias: -0.0312, ubRMSE: 1.1998, Corr: 0.8861, R2: 0.7701, FHV: 0.211, FLV: 0.104 },
    bestParams: { x1: 412.33, x2: -0.812, x3: 88.04, x4: 1.742 },
    evalWindow: { start: '1990-01-01', end: '2005-12-31' },
    testPeriod: ['2006-01-01', '2010-12-31'],
    nValid: 5480,
    evaluationBudget: { plannedEvaluations: 1800, evaluations: 1800, converged: true },
  },
  warnings: ['预热期用了 365 天，前 365 天的模拟不参与指标计算。'],
  files: [
    { name: 'preview-figure.png', bytes: 94208 },
    { name: 'calibration.json', bytes: 4096 },
    { name: 'params.yaml', bytes: 512 },
  ],
};

const PREVIEW_SNAPSHOT = {
  generatedAt: '2026-12-07T02:00:00Z',
  env: { ready: true },
  paths: {},
  datasets: [],
  artifacts: { total: 4, recent: PREVIEW_ARTIFACTS, byClass: { calibration: 2, plot: 1, diagnose: 1 }, skippedCorrupt: 0 },
  jobs: [
    { id: 'job-1', dataset: 'camels_us', model: 'gr4j', basins: ['01013500', '01052500'], preset: 'fast', status: 'running', elapsedSeconds: 42 },
  ],
};
// 预览用的模型清单（与 Host modelCatalog 同形；面板连上宿主后这几条会被真实数据替换）。
PREVIEW_LIVE = Object.assign({}, PREVIEW_SNAPSHOT, {
  datasets: rawDatasets,
  paths: { datasetsDir: '~/.dsh/hydrosystem/dataset' },
  dataLayer: { datasetDirBytes: 12889140515 },
});
const PREVIEW_MODELS = [
  { id: 'gr4j', nParams: 4, timeUnits: ['1D'], summary: 'GR4J（4 参数），国际上最常用的日模型之一，单次模拟最快', badge: '快速上手' },
  { id: 'xaj', nParams: 15, timeUnits: ['1D', '1H'], summary: '新安江模型，湿润与半湿润地区常用，15 个参数', badge: '中文流域常用' },
  { id: 'gr5j', nParams: 5, timeUnits: ['1D'], summary: 'GR5J（5 参数），在 GR4J 基础上增加层间交换', badge: null },
  { id: 'hymod', nParams: 5, timeUnits: ['1D'], summary: 'HYMOD（5 参数），概念性水库串联模型', badge: null },
];
// 预览不再展示不可率定的模型（面板里那一段已经删掉），留空数组保持 catalog 同形。
const PREVIEW_EXCLUDED = [];

const tabNode = TAB === 'models' || TAB === 'formula' || TAB === 'flow'
  ? module.__test.CalibrationTab({
      // 模型页默认收起结构示意；只有 flow/formula 这两个专门看示意的 tab 才展开
      shapeView: TAB === 'flow' ? 'flow' : TAB === 'formula' ? 'formula' : undefined,
      t: module.__test.translator(LANG),
      catalog: { models: PREVIEW_MODELS, excluded: PREVIEW_EXCLUDED, calibration: { ready: true, missing: [] } },
      // 宿主渲染好的视图（公式 HTML + 机理图布局）：静态预览没有 effect，直接喂进来。
      modelView: buildModelView('gr4j', { width: Math.max(360, Math.min(520, WIDTH - 58)) }).view || null,
      datasets: module.__test.demo.datasets,
      jobs: PREVIEW_SNAPSHOT.jobs,
      modelParams: { state: {}, ensure() {} },
      onStart: () => Promise.resolve(),
      onCancel() {},
    })
  : TAB === 'browse'
    ? module.__test.DirectoryBrowser({
        t: module.__test.translator(LANG),
        startPath: '',
        // 静态预览没有 effect：直接喂一份宿主 DirectoryListing 形状的样例。
        // 一栏 → 两栏是宿主的形态，所以样例给「已选中 CAMELS_US」的两栏画面。
        initialParent: {
          path: '/Users/you/Projects/data',
          home: '/Users/you',
          crumbs: [
            { name: 'you', path: '/Users/you' },
            { name: 'Projects', path: '/Users/you/Projects' },
            { name: 'data', path: '/Users/you/Projects/data' },
          ],
          entries: [
            { name: 'CAMELS_BR', path: '/Users/you/Projects/data/CAMELS_BR', hidden: false },
            { name: 'CAMELS_US', path: '/Users/you/Projects/data/CAMELS_US', hidden: false },
            { name: 'Caravan', path: '/Users/you/Projects/data/Caravan', hidden: false },
            { name: 'LamaH_CE', path: '/Users/you/Projects/data/LamaH_CE', hidden: false },
            { name: 'my-basin', path: '/Users/you/Projects/data/my-basin', hidden: false },
            { name: 'rainfall_2020', path: '/Users/you/Projects/data/rainfall_2020', hidden: false },
            { name: '.cache', path: '/Users/you/Projects/data/.cache', hidden: true },
          ],
        },
        initialSelected: { name: 'CAMELS_US', path: '/Users/you/Projects/data/CAMELS_US', hidden: false },
        initialChild: {
          path: '/Users/you/Projects/data/CAMELS_US',
          home: '/Users/you',
          crumbs: [
            { name: 'you', path: '/Users/you' },
            { name: 'Projects', path: '/Users/you/Projects' },
            { name: 'data', path: '/Users/you/Projects/data' },
            { name: 'CAMELS_US', path: '/Users/you/Projects/data/CAMELS_US' },
          ],
          entries: [
            { name: 'camels_attributes_v2.0', path: '/Users/you/Projects/data/CAMELS_US/camels_attributes_v2.0', hidden: false },
            { name: 'daymet', path: '/Users/you/Projects/data/CAMELS_US/daymet', hidden: false },
            { name: 'nldas', path: '/Users/you/Projects/data/CAMELS_US/nldas', hidden: false },
            { name: 'usgs_streamflow', path: '/Users/you/Projects/data/CAMELS_US/usgs_streamflow', hidden: false },
          ],
        },
        onPick() {},
        onClose() {},
      })
  : TAB === 'artifacts'
    ? module.__test.ArtifactsTab({ t: module.__test.translator(LANG), snapshot: PREVIEW_SNAPSHOT, detail: PREVIEW_ARTIFACT_DETAIL, fileBase: '.', onEvaluate: function () {}, evaluating: false })
    : null;
const wizardNode = TAB === 'wizard'
  ? module.__test.CalibrationWizard({
      t: module.__test.translator(LANG),
      model: { id: 'gr4j', nParams: 4, summary: 'GR4J（4 参数），国际上最常用的日模型之一，单次模拟最快', badge: '快速上手' },
      datasets: [
        { id: 'camels_us', ready: true },
        { id: 'demo_basin', ready: true },
      ],
      // 预览用：假装已经拿到流域列表、计划与默认时间窗（真实面板是 fetch 来的）。
      basins: ['02202600', '02203900', '02204000'],
      initialBasins: ['02202600'],
      initialTrain: '1990-01-01 ~ 2005-12-31',
      initialTest: '2006-01-01 ~ 2010-12-31',
      plan: {
        periods: { ok: true, trainPeriod: ['1990-01-01', '2005-12-31'], testPeriod: ['2006-01-01', '2010-12-31'] },
        presets: [
          { preset: 'fast', budget: { plannedEvaluations: 1800 } },
          { preset: 'precise', budget: { plannedEvaluations: 7200 } },
        ],
      },
      onClose() {},
      onSubmit: () => Promise.resolve(),
    })
  : null;
// 预览要和生产一样外面套 .hyd-root：所有 --hyd-* token 都定义在它上面，
// 少了它颜色全是继承来的黑色、边框直接失效，量出来的宽度也没有意义。
const body = TAB
  ? '<div class="hyd-root">' + renderNode(TAB === 'wizard' ? wizardNode : tabNode) + '</div>'
  : renderNode(render({}));
const overlay = DIALOG || OUTCOME
  ? renderNode(
      module.__test.dialog({
        t: module.__test.translator(LANG),
        mode: DIALOG,
        pending: PENDING,
        // 预览用一份像样的样例，否则路径与名字是空占位。
        picked: PENDING === 'download' ? 'camels_us' : null,
        dir: DIALOG === 'add' || OUTCOME ? '/Users/you/data/wrap' : '',
        id: OUTCOME ? 'my-basin' : '',
        kind: OUTCOME ? 'selfmade' : 'auto',
        outcome: OUTCOME,
        handoff: { start() {} },
        onRegistered() {},
        onClose() {},
      }),
    )
  : '';

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>hydrosystem UI preview</title>
<style>
:root{
  --dsw-alias-bg-layer-1:#ffffff; --dsw-alias-bg-layer-2:#f5f6f8;
  --dsw-alias-label-primary:#1b1d22; --dsw-alias-label-secondary:#4b5058;
  --dsw-alias-label-tertiary:#7c828c; --dsw-alias-label-caption:#9aa0a9;
  --dsw-alias-border-l1:rgba(20,20,30,.10); --dsw-alias-border-l2:rgba(20,20,30,.16);
  --dsw-alias-brand-primary:#1f6feb; --dsw-alias-state-success-primary:#1a7f37;
  --dsw-alias-state-warn-primary:#9a6700; --dsw-alias-state-error-primary:#b42318;
}
html,body{margin:0;padding:0;background:#eef0f3;font-family:-apple-system,"PingFang SC",system-ui,sans-serif;}
#frame{width:${WIDTH}px;height:${HEIGHT}px;margin:0;background:#fff;overflow:hidden;display:flex;}
    /* .hyd-root 里全是 flex/absolute 子元素，作为 flex item 会被压成 0 宽；
       绝对定位的弹层需要一个确定的包含块，否则量出来的宽度全是假的。 */
    #frame .hyd-root{flex:1 1 auto;min-width:0;}
#frame > *{flex:1;min-width:0;}
#stage{position:relative;flex:1;min-width:0;display:flex;}
</style>
<style id="panel-css">${css}</style>
<style id="katex-css">${KATEX_CSS}</style>
</head><body><div id="frame"><div id="stage">${body}${overlay}</div></div></body></html>`;

mkdirSync(new URL('../.ui-preview/', import.meta.url), { recursive: true });
writeFileSync(OUT, html);
console.log('written', fileURLToPath(OUT), html.length, 'bytes');
