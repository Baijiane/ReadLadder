// v0.4 UI — local dev-app visual probe (read-only against app data).
// Connects to the WebView2 CDP endpoint of the running dev app, walks the main
// views, saves screenshots, and records basic layout/overflow/DOM facts.
//
// Passes:
//   A. 1280×860 CSS px (the reference "wide" desktop layout)  → 01–12
//   B. 1100×800 CSS px (narrow desktop)                       → 13–17
//   C. native window (Windows display scaling: real CSS ≈853px) → 18–22
//      incl. highlights dock opened over the PDF.
// Usage: node app/scripts/v04-ui-visual-probe.mjs [--port 9339] [--out docs/evidence/v0.4-ui-redesign/ui/screens]
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}
const port = arg('port', process.env.CDP_PORT || '9339');
const outDir = path.resolve(arg('out', 'docs/evidence/v0.4-ui-redesign/ui/screens'));
fs.mkdirSync(outDir, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect() {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target =
    targets.find((t) => t.type === 'page' && /localhost:1420|tauri\.localhost/.test(t.url || '')) ||
    targets.find((t) => t.type === 'page');
  if (!target) throw new Error('No page target at CDP port ' + port);
  return target;
}

const target = await connect();
const ws = new WebSocket(target.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
};
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', reject, { once: true });
});
function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  }
  return r.result?.value;
}
async function shot(name) {
  const shotData = await cdp('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const file = path.join(outDir, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(shotData.data, 'base64'));
  return file;
}

await cdp('Page.enable');
await cdp('Runtime.enable');

const report = {
  startedAt: new Date().toISOString(),
  cdpPort: port,
  targetUrl: target.url,
  steps: [],
  consoleErrors: [],
  layoutFacts: {},
};

// Collect runtime exceptions while we walk the views.
ws.addEventListener('message', (event) => {
  try {
    const msg = JSON.parse(event.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      report.consoleErrors.push(d.exception?.description || d.text || 'unknown exception');
    }
  } catch {}
});

const setViewport = async (width, height) => {
  await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
};
const clearViewport = async () => {
  await cdp('Emulation.clearDeviceMetricsOverride');
  await sleep(350);
};

async function click(selector, label) {
  const clicked = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
  if (!clicked) report.steps.push({ label, selector, clicked: false });
  await sleep(450);
  return clicked;
}

async function gridFacts() {
  return evaluate(`(() => {
    const g = document.querySelector('.v4-form-grid');
    if (!g) return null;
    const cs = getComputedStyle(g);
    const labels = [...g.querySelectorAll(':scope > label')].map((el) => {
      const r = el.getBoundingClientRect();
      return { text: (el.childNodes[0]?.textContent || '').trim().slice(0, 18), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) };
    });
    return { columns: cs.gridTemplateColumns, gap: cs.gap, labels, innerWidth };
  })()`);
}

async function snapshot(name, label) {
  await sleep(350);
  const file = await shot(name);
  const facts = await evaluate(`(() => {
    const view = [...document.querySelectorAll('[data-view]')].map((el) => el.getAttribute('data-view')).filter(Boolean);
    const onboarding = !!document.querySelector('[data-onboarding="true"]');
    const settings = document.querySelector('[data-settings-panel]')?.getAttribute('data-settings-panel') || null;
    const doc = document.documentElement;
    const overflow = doc.scrollWidth > innerWidth + 1 ? doc.scrollWidth - innerWidth : 0;
    const bodyText = (document.querySelector('main')?.innerText || '').slice(0, 180).replace(/\\s+/g, ' ');
    const activeNav = document.querySelector('.v4-rail-item.active')?.getAttribute('data-nav') || null;
    const focused = document.activeElement?.tagName || null;
    const r = document.querySelector('.v4-reader');
    const reader = r ? {
      pdf: document.querySelector('.v4-pdf-scroll')?.clientWidth ?? null,
      dock: document.querySelector('.v4-dock')?.hidden ? 0 : (document.querySelector('.v4-dock')?.offsetWidth ?? null),
      assistant: document.querySelector('.v4-assistant')?.hidden ? 0 : (document.querySelector('.v4-assistant')?.offsetWidth ?? null),
      zoom: document.querySelector('.v4-zoom-value')?.textContent?.trim() || null,
      bodyClass: document.querySelector('.v4-reader-body')?.className || null,
    } : null;
    return { view, settings, onboarding, overflow, activeNav, focused, title: document.title, innerWidth, innerHeight, bodyText, reader };
  })()`);
  report.steps.push({ name, label, file: path.relative(process.cwd(), file), ...facts });
  console.log(`[shot] ${name} -> ${facts.view?.join(',') || facts.activeNav} ${facts.settings || ''} innerW=${facts.innerWidth} overflow=${facts.overflow}${facts.reader ? ' reader=' + JSON.stringify(facts.reader) : ''}`);
  return facts;
}

// ---------------------------------------------------------------------------
// Pass A — 1280×860 CSS px reference desktop layout
// ---------------------------------------------------------------------------
await setViewport(1280, 860);
await sleep(500);

// 1) Library
await click('[data-nav="library"]', 'library nav');
await sleep(400);
await snapshot('01-library', '文献库');

// 2) Knowledge browser
await click('[data-nav="knowledge"]', 'knowledge nav');
await sleep(700);
await snapshot('02-knowledge', '知识库浏览');

// 3) Reader (open first document; at 1280 the highlights dock defaults open)
await click('[data-nav="library"]', 'library nav');
await sleep(300);
const openedDoc = await click('.v4-doc', 'first document');
await sleep(2000);
await click('[data-tab-id="scaffold"]', 'reader tab scaffold');
await sleep(300);
await snapshot('03-reader', '阅读工作区（PDF + 高亮 + 精读助手）');
if (openedDoc) {
  await click('[data-tab-id="postread"]', 'reader tab postread');
  await snapshot('04-reader-postread', '阅读工作区 · 复述');
  await click('[data-tab-id="translation"]', 'reader tab translation');
  await snapshot('05-reader-translation', '阅读工作区 · 翻译');
  await click('[data-tab-id="scaffold"]', 'reader tab scaffold');
  await sleep(300);
}

// 4) References
await click('[data-nav="references"]', 'references nav');
await sleep(500);
await click('[data-tab-id="library"]', 'references tab library');
await snapshot('06-references-library', '参考与检索 · 参考库');
await click('[data-tab-id="curation"]', 'references tab curation');
await snapshot('07-references-curation', '参考与检索 · 检索与策展');

// 5) Settings sections
await click('[data-nav="settings"]', 'settings nav');
await sleep(500);
await click('[data-settings-nav="reading"]', 'settings reading');
await snapshot('08-settings-reading', '设置 · 阅读与欢迎');
await click('[data-settings-nav="knowledge"]', 'settings knowledge');
await sleep(900);
await snapshot('09-settings-knowledge', '设置 · 知识库管理');
await click('[data-settings-nav="data"]', 'settings data');
await sleep(400);
await snapshot('10-settings-data', '设置 · 数据与备份');
await click('[data-settings-nav="about"]', 'settings about');
await snapshot('11-settings-about', '设置 · 关于');
await click('[data-settings-nav="provider"]', 'settings provider');
await sleep(500);
await snapshot('12-settings-provider', '设置 · 模型与 API');
report.layoutFacts.providerGrid1280 = await gridFacts();

// ---------------------------------------------------------------------------
// Pass B — 1100×800 CSS px (narrow desktop)
// ---------------------------------------------------------------------------
await setViewport(1100, 800);
await sleep(350);
for (const [nav, name, label] of [
  ['library', '13-library-1100', '文献库 @1100px'],
  ['knowledge', '14-knowledge-1100', '知识库浏览 @1100px'],
  ['references', '15-references-1100', '参考与检索 @1100px'],
  ['settings', '16-settings-1100', '设置 @1100px'],
]) {
  await click(`[data-nav="${nav}"]`, `nav ${nav} at 1100`);
  await sleep(600);
  if (nav === 'settings') {
    await click('[data-settings-nav="provider"]', 'settings provider at 1100');
    await sleep(400);
    report.layoutFacts.providerGrid1100 = await gridFacts();
  }
  await snapshot(name, label);
}
await click('[data-nav="library"]', 'library nav');
await sleep(300);
await click('.v4-doc', 'first document at 1100');
await sleep(1800);
await snapshot('17-reader-1100', '阅读工作区 @1100px');

// ---------------------------------------------------------------------------
// Pass C — native window (real device scale: innerWidth ≈853 CSS px)
// ---------------------------------------------------------------------------
await clearViewport();
await sleep(500);
const nativeWidth = await evaluate('innerWidth');
report.layoutFacts.nativeInnerWidth = nativeWidth;
await click('[data-nav="library"]', 'library nav (native)');
await sleep(500);
await snapshot('18-library-native', `文献库 @native ${nativeWidth}px`);

await click('[data-nav="knowledge"]', 'knowledge nav (native)');
await sleep(800);
await snapshot('19-knowledge-native', `知识库浏览 @native ${nativeWidth}px`);

await click('[data-nav="library"]', 'library nav (native)');
await sleep(300);
await click('.v4-doc', 'first document (native)');
await sleep(2000);
await click('[data-tab-id="scaffold"]', 'reader tab scaffold (native)');
await sleep(300);
await snapshot('20-reader-native', `阅读工作区（PDF + 精读助手）@native ${nativeWidth}px`);

// Open the highlights dock at the native width: it should float over the PDF.
const dockOpened = await click('[aria-controls="reader-dock"]', 'open highlights dock (native)');
await sleep(500);
if (dockOpened) await snapshot('21-reader-native-dock', `阅读工作区 · 打开高亮 (native ${nativeWidth}px)`);
report.layoutFacts.readerNative = await evaluate(`(() => {
  const pane = document.querySelector('.v4-pdf-pane')?.getBoundingClientRect();
  const dock = document.querySelector('.v4-dock')?.getBoundingClientRect();
  const ass = document.querySelector('.v4-assistant')?.getBoundingClientRect();
  const view = document.querySelector('.v4-reader-view')?.getBoundingClientRect();
  const rect = (r) => r ? { x: Math.round(r.x), w: Math.round(r.width), h: Math.round(r.height) } : null;
  return { innerWidth, innerHeight, view: rect(view), pane: rect(pane), dock: rect(dock), assistant: rect(ass), overflow: document.documentElement.scrollWidth - innerWidth };
})()`);

await click('[data-nav="settings"]', 'settings nav (native)');
await sleep(600);
await click('[data-settings-nav="provider"]', 'settings provider (native)');
await sleep(400);
await snapshot('22-settings-provider-native', `设置 · 模型与 API @native ${nativeWidth}px`);
report.layoutFacts.providerGridNative = await gridFacts();

// restore a predictable wide library landing state
await setViewport(1280, 860);
await click('[data-nav="library"]', 'back to library');
await sleep(400);

report.finishedAt = new Date().toISOString();
report.overflowSteps = report.steps.filter((s) => s.overflow > 0).map((s) => ({ name: s.name, overflow: s.overflow }));
report.failedClicks = report.steps.filter((s) => s.clicked === false).map((s) => ({ label: s.label, selector: s.selector }));

const reportFile = path.join(outDir, '..', 'runtime-visual-probe.json');
fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
console.log('report:', path.relative(process.cwd(), reportFile));
console.log('nativeInnerWidth:', nativeWidth);
console.log('providerGrid1280:', JSON.stringify(report.layoutFacts.providerGrid1280));
console.log('providerGrid1100:', JSON.stringify(report.layoutFacts.providerGrid1100));
console.log('providerGridNative:', JSON.stringify(report.layoutFacts.providerGridNative));
console.log('readerNative:', JSON.stringify(report.layoutFacts.readerNative));
console.log('overflow steps:', report.overflowSteps.length ? JSON.stringify(report.overflowSteps) : 'none');
console.log('console exceptions:', report.consoleErrors.length ? JSON.stringify(report.consoleErrors) : 'none');
ws.close();
