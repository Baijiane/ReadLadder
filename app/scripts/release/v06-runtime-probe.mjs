// v0.6 UI final runtime probe.
//
// Connects to the already-running production executable over WebView2's CDP
// endpoint (the launcher sets --remote-debugging-port), reloads the webview,
// and walks the final v0.6 experience:
//
//   fresh profile onboarding ("先连接你的 AI 服务")
//   -> set localStorage bypass + reload -> empty library (sidebar: 文献库/积累/设置)
//   -> Settings (AI / 数据 / 关于) -> 积累 (词汇本 / 句式本 empty states)
//   -> import app/fixtures/single-column.pdf via the hidden file input
//   -> reader (no sidebar) -> real mouse drag over the text layer
//   -> 精读助手 panel: words request expected to show a graceful
//      "no provider configured" error in a fresh profile
//   -> annotation buttons: underline + highlight saved, counted, listed
//   -> Escape closes panel -> reload -> annotations still painted
//   -> 900x650 narrow viewport overflow checks
//   -> v0.7 cobalt-blue theme checks: tokens, blue active nav, CTA contrast
//
// It also takes screenshots and writes runtime-probe.json.
//
// Usage (normally invoked by run-v06-runtime-probe.ps1):
//   node app/scripts/release/v06-runtime-probe.mjs --port 9351 \
//     --out-dir docs/evidence/v0.6-ui/package/runtime
//
// The probe itself does not call any model provider. The launcher supplies a
// fresh, isolated RESEARCH_READER_DATA_DIR and WEBVIEW2_USER_DATA_FOLDER.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const port = Number(arg('port', process.env.CDP_PORT || '9351'));
const outDir = path.resolve(
  arg('out-dir', path.join(repoRoot, 'docs', 'evidence', 'v0.6-ui', 'package', 'runtime')),
);
const fixture = path.resolve(arg('fixture', path.join(repoRoot, 'app', 'fixtures', 'single-column.pdf')));
const expectTitles = arg('expect-titles', '研读 · 本地阅读工作台|ResearchReader')
  .split('|')
  .map((s) => s.trim())
  .filter(Boolean);
const expectVersion = arg('expect-version', '0.6.0');
const expectCobalt = String(arg('expect-cobalt', '#2448ff')).toLowerCase();
const expectCobaltStrong = String(arg('expect-cobalt-strong', '#1a37d6')).toLowerCase();
const expectCobaltDeep = String(arg('expect-cobalt-deep', '#1226a8')).toLowerCase();
const expectCobaltSoft = String(arg('expect-cobalt-soft', '#e9eeff')).toLowerCase();
const expectCobaltLine = String(arg('expect-cobalt-line', '#c6d2ff')).toLowerCase();
const expectCanvas = String(arg('expect-canvas', '#f5f7fb')).toLowerCase();
const expectYellow = String(arg('expect-yellow', '#ffd84d')).toLowerCase();
const expectWidth = Number(arg('expect-width', '1320'));
const expectHeight = Number(arg('expect-height', '840'));
const narrowWidth = Number(arg('narrow-width', '900'));
const narrowHeight = Number(arg('narrow-height', '650'));
const doNarrow = !args.includes('--no-narrow');
const timeoutMs = Number(arg('timeout-ms', '30000'));
const screens = !args.includes('--no-screens');

fs.mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- small colour helpers for the cobalt-theme checks ----------------------
function parseRgbColor(value) {
  const s = String(value || '').trim();
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split('').map((c) => c + c).join('') : hex[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const m = s.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function channelLuminance(c) {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}
function relativeLuminance(rgb) {
  return 0.2126 * channelLuminance(rgb[0]) + 0.7152 * channelLuminance(rgb[1]) + 0.0722 * channelLuminance(rgb[2]);
}
function contrastRatio(fg, bg) {
  const a = parseRgbColor(fg);
  const b = parseRgbColor(bg);
  if (!a || !b) return null;
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
function sameRgb(a, b) {
  const ca = parseRgbColor(a);
  const cb = parseRgbColor(b);
  return !!ca && !!cb && ca.every((v, i) => Math.abs(v - cb[i]) <= 1);
}

if (!fs.existsSync(fixture)) {
  console.error(`Fixture PDF not found: ${fixture}`);
  process.exit(3);
}
const fixtureStat = fs.statSync(fixture);

// ---- find the WebView2 page target ----------------------------------------
let target = null;
const targetDeadline = Date.now() + timeoutMs;
let lastTargetsError = null;
while (Date.now() < targetDeadline) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await res.json();
    target =
      targets.find((t) => t.type === 'page' && /tauri\.localhost|localhost:1420/i.test(t.url || '')) ||
      targets.find((t) => t.type === 'page');
    if (target) break;
  } catch (error) {
    lastTargetsError = String(error);
  }
  await sleep(500);
}
if (!target) {
  console.error(`No CDP page target on 127.0.0.1:${port}. Last error: ${lastTargetsError}`);
  process.exit(2);
}

// ---- CDP plumbing ---------------------------------------------------------
const ws = new WebSocket(target.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
const exceptions = [];
const consoleErrors = [];
const logErrors = [];

ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
    return;
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    const details = msg.params?.exceptionDetails || {};
    exceptions.push({
      text: details.exception?.description || details.text || 'unknown exception',
      url: details.url || null,
      line: details.lineNumber ?? null,
      column: details.columnNumber ?? null,
    });
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
    consoleErrors.push(
      (msg.params.args || [])
        .map((a) => a.value ?? a.description ?? a.type ?? '')
        .join(' ')
        .slice(0, 500),
    );
  }
  if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
    const e = msg.params.entry;
    logErrors.push({ text: String(e.text || '').slice(0, 500), url: e.url || null, source: e.source || null });
  }
};

await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', () => reject(new Error('WebSocket connection failed')), { once: true });
});

function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const r = await cdp('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate error');
  }
  return r.result?.value;
}

async function waitFor(expression, timeout = 30000, label = '') {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeout) {
    try {
      last = await evaluate(expression);
      if (last) return last;
    } catch (error) {
      last = String(error);
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label || expression} (last=${JSON.stringify(last)})`);
}

await cdp('Page.enable');
await cdp('Runtime.enable');
await cdp('Log.enable');
await cdp('DOM.enable');

// Reload so load-time exceptions/console errors are captured after listeners
// are attached, and so the probe starts from the default fresh-profile view.
await cdp('Page.reload', { ignoreCache: false });
await sleep(500);
await waitFor(
  `(() => {
    const root = document.getElementById('root');
    if (!root || root.children.length === 0) return false;
    return !!document.querySelector('#onboarding-main') || document.querySelectorAll('[data-nav]').length >= 3;
  })()`,
  40000,
  'app hydration after reload',
);
await sleep(1500);

// ---- DOM snapshot ---------------------------------------------------------
const SNAPSHOT_EXPR = `(() => {
  const text = ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').trim();
  const norm = (el) => ((el && (el.innerText || el.textContent)) || '').replace(/\\s+/g, ' ').trim();
  const navEls = Array.from(document.querySelectorAll('[data-nav]')).filter((el) =>
    ['library', 'learn', 'settings'].includes(el.getAttribute('data-nav')));
  const nav = navEls.map((b) => ({
    nav: b.getAttribute('data-nav'),
    label: b.getAttribute('aria-label'),
    title: b.getAttribute('title'),
    text: norm(b).slice(0, 40),
    active: b.getAttribute('aria-current') === 'page',
    disabled: b.disabled === true || b.getAttribute('aria-disabled') === 'true',
    tag: b.tagName.toLowerCase(),
  }));
  const active = navEls.find((b) => b.getAttribute('aria-current') === 'page');
  const activeTabEl = document.querySelector('[data-settings-tab][aria-selected="true"]');
  const activePanelEl = document.querySelector('[data-settings-panel]');
  const activeLearnTabEl = document.querySelector('[data-learn-tab][aria-selected="true"]');
  const activePanelTabEl = document.querySelector('[data-panel-tab][aria-selected="true"]');
  const root = document.getElementById('root');
  const onboardingEl = document.querySelector('#onboarding-main');
  const coachEl = document.querySelector('.v6-coach');
  const ul = document.querySelector('#coach-annotate-underline');
  const hl = document.querySelector('#coach-annotate-highlight');
  const nt = document.querySelector('#coach-annotate-note');
  const cs = getComputedStyle(document.documentElement);
  const btnInfo = (b) => (b ? {
    disabled: b.disabled === true,
    pressed: b.getAttribute('aria-pressed'),
    label: b.getAttribute('aria-label') || b.getAttribute('title') || '',
    state: b.getAttribute('data-highlight-state') || null,
  } : null);
  return {
    title: document.title,
    url: location.href,
    readyState: document.readyState,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    dpr: window.devicePixelRatio,
    rootChildren: root ? root.children.length : -1,
    scrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body ? document.body.scrollWidth : -1,
    overflowX: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0) - window.innerWidth,
    nav,
    navCount: nav.length,
    activeNav: active ? active.getAttribute('data-nav') : null,
    viewEls: Array.from(document.querySelectorAll('[data-view]')).map((e) => e.getAttribute('data-view')).filter(Boolean),
    headings: Array.from(document.querySelectorAll('h1, h2')).map((h) => norm(h)).filter(Boolean).slice(0, 14),
    bodyTextLength: text.length,
    bodyTextHead: text.slice(0, 500),
    hasOnboarding: !!onboardingEl,
    onboarding: {
      heading: norm(document.querySelector('#onboarding-heading')),
      hasBaseUrl: !!document.querySelector('#onboarding-base-url'),
      hasModel: !!document.querySelector('#onboarding-model'),
      hasKey: !!document.querySelector('#onboarding-key'),
      hasSave: !!document.querySelector('#onboarding-save'),
      hasTest: !!document.querySelector('#onboarding-test'),
      status: norm(document.querySelector('#onboarding-status')),
    },
    hasLibraryHeading: !!document.querySelector('#library-heading'),
    hasSettingsHeading: !!document.querySelector('#settings-heading'),
    hasLearnHeading: !!document.querySelector('#learn-heading'),
    hasReaderHeading: !!document.querySelector('#reader-heading'),
    tabIds: Array.from(document.querySelectorAll('[data-settings-tab]')).map((b) => b.getAttribute('data-settings-tab')),
    activeSettingsTab: activeTabEl ? activeTabEl.getAttribute('data-settings-tab') : null,
    activeSettingsPanel: activePanelEl ? activePanelEl.getAttribute('data-settings-panel') : null,
    library: {
      heading: norm(document.querySelector('#library-heading')),
      empty: !!document.querySelector('.v5-library-empty'),
      emptyHeading: norm(document.querySelector('#library-empty-heading')),
      docRows: document.querySelectorAll('.v5-doc-row').length,
      docTitles: Array.from(document.querySelectorAll('.v5-doc-row .v5-doc-title')).map((e) => norm(e)).slice(0, 10),
      hasImportButton: !!document.querySelector('#library-import-button'),
      hasEmptyImport: !!document.querySelector('#library-empty-import'),
      hasFileInput: !!document.querySelector('#library-file-input'),
      error: norm(document.querySelector('#library-error')),
      notice: norm(document.querySelector('#library-notice')),
    },
    learn: {
      heading: norm(document.querySelector('#learn-heading')),
      tabIds: Array.from(document.querySelectorAll('[data-learn-tab]')).map((b) => b.getAttribute('data-learn-tab')),
      activeTab: activeLearnTabEl ? activeLearnTabEl.getAttribute('data-learn-tab') : null,
      hasWordsPanel: !!document.querySelector('#learn-panel-words'),
      hasSentencesPanel: !!document.querySelector('#learn-panel-sentences'),
      emptyWords: text.includes('还没有收藏的词汇'),
      emptySentences: text.includes('还没有收藏的句式'),
    },
    reader: {
      heading: norm(document.querySelector('#reader-heading')),
      pages: document.querySelectorAll('.pdf-page').length,
      textSpans: document.querySelectorAll('.textLayer span').length,
      annotationRects: document.querySelectorAll('.annotation-rect').length,
      underlineRects: document.querySelectorAll('.annotation-rect.annotation-underline').length,
      highlightRects: document.querySelectorAll('.annotation-rect.annotation-highlight').length,
      noteRects: document.querySelectorAll('.annotation-rect.annotation-note').length,
      annotationRows: document.querySelectorAll('[data-annotation-row]').length,
      zoom: norm(document.querySelector('#reader-zoom-value')),
      status: norm(document.querySelector('.v5-reader-status')),
      hasScroll: !!document.querySelector('#reader-scroll'),
      error: norm(document.querySelector('.v5-reader-error')),
      notesCount: norm(document.querySelector('#reader-notes-count')),
      panelOpen: !!document.querySelector('#reader-panel'),
      panelTabActive: activePanelTabEl ? activePanelTabEl.getAttribute('data-panel-tab') : null,
      hasBack: !!document.querySelector('#reader-back'),
      hasEyeCare: !!document.querySelector('#reader-eye-care'),
      hasTranslateButton: !!document.querySelector('#reader-translate-button'),
      hasAnnotationsButton: !!document.querySelector('#reader-annotations-button'),
    },
    coach: {
      present: !!coachEl,
      stage: coachEl ? coachEl.getAttribute('data-coach-stage') : null,
      error: norm(document.querySelector('#coach-error')),
      loading: !!document.querySelector('#coach-loading'),
      words: document.querySelectorAll('[data-testid="coach-word"]').length,
      noWords: !!document.querySelector('#coach-no-words'),
      tooLong: !!document.querySelector('#coach-too-long'),
      sentence: !!document.querySelector('#coach-sentence'),
      quote: norm(document.querySelector('.v6-coach-quote')).slice(0, 200),
      textHead: norm(coachEl).slice(0, 320),
      annotationHint: norm(document.querySelector('.v6-annotation-hint')),
      annotate: { underline: btnInfo(ul), highlight: btnInfo(hl), note: btnInfo(nt) },
    },
    settingsDetail: {
      hasAiBaseUrl: !!document.querySelector('#ai-base-url'),
      hasAiModel: !!document.querySelector('#ai-model'),
      hasAiApiKey: !!document.querySelector('#ai-api-key'),
      hasAiSave: !!document.querySelector('#ai-save'),
      hasAiTest: !!document.querySelector('#ai-test'),
      hasDataExport: !!document.querySelector('#data-export'),
      hasClearWorkspace: !!document.querySelector('#data-clear-workspace'),
      hasWipeAll: !!document.querySelector('#data-wipe-all'),
      mentionsVersion: text.includes(${JSON.stringify(expectVersion)}),
      aiSaveBg: (() => { const el = document.querySelector('#ai-save'); return el ? getComputedStyle(el).backgroundColor : null; })(),
      aiSaveColor: (() => { const el = document.querySelector('#ai-save'); return el ? getComputedStyle(el).color : null; })(),
    },
    theme: {
      cobalt: cs.getPropertyValue('--v7-cobalt').trim(),
      cobaltStrong: cs.getPropertyValue('--v7-cobalt-strong').trim(),
      cobaltDeep: cs.getPropertyValue('--v7-cobalt-deep').trim(),
      cobaltSoft: cs.getPropertyValue('--v7-cobalt-soft').trim(),
      cobaltLine: cs.getPropertyValue('--v7-cobalt-line').trim(),
      accent: cs.getPropertyValue('--v5-accent').trim(),
      yellow: cs.getPropertyValue('--v7-yellow').trim(),
      canvas: cs.getPropertyValue('--v7-bg').trim(),
      activeNavBg: active ? getComputedStyle(active).backgroundColor : null,
      activeNavColor: active ? getComputedStyle(active).color : null,
    },
    localStorageKeys: Object.keys(window.localStorage || {}),
  };
})()`;

async function snapshot() {
  return evaluate(SNAPSHOT_EXPR);
}

const screenshots = [];
async function takeShot(name) {
  if (!screens) return null;
  try {
    const shot = await cdp('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const file = path.join(outDir, name);
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    const rec = { file: name, bytes: fs.statSync(file).size };
    screenshots.push(rec);
    return rec;
  } catch (error) {
    screenshots.push({ file: name, error: String(error) });
    return null;
  }
}

const checks = [];
function addCheck(id, passed, detail) {
  checks.push({ id, passed: !!passed, detail: String(detail) });
}

const overflowSnaps = [];
function noteOverflow(label, snap) {
  overflowSnaps.push({ label, innerWidth: snap.innerWidth, innerHeight: snap.innerHeight, overflowX: snap.overflowX });
}

async function clickNav(id) {
  return evaluate(
    `(() => { const b = Array.from(document.querySelectorAll('[data-nav]')).find((e) => e.getAttribute('data-nav') === '${id}'); if (!b) return false; b.click(); return true; })()`,
  );
}

async function clickSettingsTab(id) {
  return evaluate(
    `(() => { const b = document.querySelector('#settings-tab-${id}'); if (!b) return false; b.click(); return true; })()`,
  );
}

// ---- fresh profile: onboarding gate --------------------------------------
let firstBoot = null;
let firstBootError = null;
try {
  firstBoot = await snapshot();
  noteOverflow('first-boot', firstBoot);
  await takeShot('00-onboarding.png');
} catch (error) {
  firstBootError = String(error);
}

// ---- bypass onboarding for the rest of the walk (documented probe step) ---
let bypassError = null;
try {
  await evaluate(`(() => { localStorage.setItem('rr.v06.onboarding.done', '1'); return true; })()`);
  await cdp('Page.reload', { ignoreCache: false });
  await sleep(600);
  await waitFor(
    `(() => {
      const root = document.getElementById('root');
      return !!root && root.children.length > 0 && document.querySelectorAll('[data-nav]').length >= 3 && !!document.querySelector('#library-heading');
    })()`,
    40000,
    'library after onboarding bypass reload',
  );
  await sleep(1500);
} catch (error) {
  bypassError = String(error);
}

// ---- initial view (empty library) ----------------------------------------
let initial = null;
try {
  initial = await snapshot();
  noteOverflow('initial-library', initial);
  await takeShot('01-library-empty.png');
} catch (error) {
  bypassError = bypassError ? `${bypassError}; ${error}` : String(error);
}

// ---- Settings: three tabs ------------------------------------------------
let settingsView = null;
let settingsSubviews = [];
let settingsViewError = null;
try {
  const opened = await clickNav('settings');
  if (!opened) settingsViewError = 'settings nav button not found';
  await waitFor(`!!document.querySelector('#settings-heading')`, 10000, 'settings view');
  await sleep(600);
  settingsView = await snapshot();
  noteOverflow('settings', settingsView);
  await takeShot('10-view-settings.png');
  const tabIds = settingsView.tabIds || [];
  for (const tabId of tabIds) {
    let tabError = null;
    try {
      const clicked = await clickSettingsTab(tabId);
      if (!clicked) tabError = `tab button not found: ${tabId}`;
      await waitFor(
        `(() => { const t = document.querySelector('[data-settings-tab][aria-selected="true"]'); return !!t && t.getAttribute('data-settings-tab') === '${tabId}'; })()`,
        8000,
        `settings tab ${tabId}`,
      );
      await sleep(500);
    } catch (error) {
      tabError = String(error);
    }
    const snap = await snapshot();
    noteOverflow(`settings-${tabId}`, snap);
    settingsSubviews.push({ tab: tabId, ...snap, clickError: tabError });
    await takeShot(`20-settings-${tabId}.png`);
  }
} catch (error) {
  settingsViewError = settingsViewError ? `${settingsViewError}; ${error}` : String(error);
}

// ---- back to library ------------------------------------------------------
let libraryAfterSettings = null;
let libraryReturnError = null;
try {
  const back = await clickNav('library');
  if (!back) libraryReturnError = 'library nav button not found';
  await waitFor(`!!document.querySelector('#library-heading')`, 10000, 'library view after settings');
  await sleep(500);
  libraryAfterSettings = await snapshot();
  noteOverflow('library-after-settings', libraryAfterSettings);
} catch (error) {
  libraryReturnError = String(error);
}

// ---- 积累 (learn): words / sentences empty states -----------------------
let learnWords = null;
let learnSentences = null;
let learnError = null;
try {
  const opened = await clickNav('learn');
  if (!opened) learnError = 'learn nav button not found';
  await waitFor(`!!document.querySelector('#learn-heading')`, 10000, 'learn view');
  await sleep(600);
  learnWords = await snapshot();
  noteOverflow('learn-words', learnWords);
  await takeShot('30-learn-words.png');
  const clickedSentences = await evaluate(
    `(() => { const b = document.querySelector('#learn-tab-sentences'); if (!b) return false; b.click(); return true; })()`,
  );
  if (!clickedSentences) throw new Error('learn-tab-sentences button not found');
  await waitFor(
    `(() => { const t = document.querySelector('[data-learn-tab][aria-selected="true"]'); return !!t && t.getAttribute('data-learn-tab') === 'sentences'; })()`,
    8000,
    'learn sentences tab',
  );
  await sleep(500);
  learnSentences = await snapshot();
  noteOverflow('learn-sentences', learnSentences);
  await takeShot('31-learn-sentences.png');
} catch (error) {
  learnError = String(error);
}

// ---- back to library after learn ----------------------------------------
let libraryAfterLearn = null;
let libraryAfterLearnError = null;
try {
  const back = await clickNav('library');
  if (!back) libraryAfterLearnError = 'library nav button not found';
  await waitFor(`!!document.querySelector('#library-heading')`, 10000, 'library view after learn');
  await sleep(500);
  libraryAfterLearn = await snapshot();
  noteOverflow('library-after-learn', libraryAfterLearn);
} catch (error) {
  libraryAfterLearnError = String(error);
}

// ---- import the fixture through the hidden file input (CDP) --------------
let importError = null;
let afterImport = null;
try {
  await cdp('DOM.getDocument', { depth: 0 });
  const found = await cdp('DOM.querySelector', { nodeId: 0, selector: '#library-file-input' }).catch(() => null);
  let nodeId = found && found.nodeId;
  if (!nodeId) {
    const doc = await cdp('DOM.getDocument', { depth: 0 });
    const q = await cdp('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#library-file-input' });
    nodeId = q.nodeId;
  }
  if (!nodeId) throw new Error('library-file-input node not found');
  await cdp('DOM.setFileInputFiles', { nodeId, files: [fixture] });
  await waitFor(
    `(() => document.querySelectorAll('.v5-doc-row').length >= 1 || !!document.querySelector('#reader-heading'))()`,
    60000,
    'document to appear after import',
  );
  await sleep(800);
  afterImport = await snapshot();
  noteOverflow('after-import', afterImport);
  await takeShot('40-after-import.png');
  if (!afterImport.hasReaderHeading) {
    const clicked = await evaluate(
      `(() => { const r = document.querySelector('.v5-doc-row'); if (!r) return false; r.click(); return true; })()`,
    );
    if (!clicked) throw new Error('no .v5-doc-row to open after import');
  }
} catch (error) {
  importError = String(error);
}

// ---- reader view + text layer ---------------------------------------------
let readerView = null;
let readerError = null;
try {
  await waitFor(`!!document.querySelector('#reader-heading')`, 30000, 'reader view');
  await waitFor(`document.querySelectorAll('.pdf-page').length >= 1`, 30000, 'pdf pages');
  await waitFor(`document.querySelectorAll('.textLayer span').length >= 1`, 40000, 'pdf text layer');
  await sleep(1000);
  readerView = await snapshot();
  noteOverflow('reader', readerView);
  await takeShot('41-reader.png');
} catch (error) {
  readerError = String(error);
}

// ---- drag selection over the text layer -> 精读助手 panel -----------------
let selectionInfo = null;
let coachOpen = null;
let coachState = 'not-attempted';
let coachRetryPresent = null;
let coachError = null;
let anchorWait = 'not-attempted';
let anchorReady = false;
let beforeClick = null;
let afterUnderline = null;
let afterHighlight = null;
let annotationClickError = null;
let annotationsPanel = null;
let annotationsPanelError = null;
let panelClosed = false;

async function computeSelectionCoords() {
  return evaluate(`(() => {
    const pg = document.querySelector('.pdf-page[data-page="1"]');
    if (!pg) return { error: 'page 1 missing' };
    const spans = Array.from(pg.querySelectorAll('.textLayer span')).filter((s) => (s.textContent || '').trim());
    const norm = (s) => (s.textContent || '').replace(/\\s+/g, ' ').trim();
    const si = spans.findIndex((s) => norm(s).includes('Careful readers distinguish'));
    if (si < 0) return { error: 'start span missing', sample: spans.slice(0, 6).map(norm) };
    let ei = -1;
    for (let i = si; i < spans.length; i++) {
      if (norm(spans[i]).includes('evidence supports')) { ei = i; break; }
    }
    if (ei < 0) ei = Math.min(si + 1, spans.length - 1);
    const a = spans[si];
    const b = spans[ei];
    const textNode = (el) => { for (const n of el.childNodes) { if (n.nodeType === 3 && n.textContent) return n; } return null; };
    const an = textNode(a);
    const bn = textNode(b);
    if (!an || !bn) return { error: 'text node missing' };
    const sIdx = an.textContent.indexOf('Careful readers distinguish');
    if (sIdx < 0) return { error: 'start index missing' };
    const em = bn.textContent.match(/evidence supports\\.?/);
    const eIdx = em ? em.index + em[0].length : bn.textContent.length;
    const range = document.createRange();
    range.setStart(an, sIdx);
    range.setEnd(bn, eIdx);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1);
    if (!rects.length) return { error: 'no client rects' };
    const first = rects[0];
    const last = rects[rects.length - 1];
    return {
      s: { x: Math.round(first.left + 3), y: Math.round(first.top + first.height / 2) },
      e: { x: Math.round(last.right - 3), y: Math.round(last.top + last.height / 2) },
      selected: range.toString().replace(/\\s+/g, ' ').trim().slice(0, 240),
      rectCount: rects.length,
      firstTop: Math.round(first.top),
      lastBottom: Math.round(last.bottom),
      innerHeight: window.innerHeight,
      innerWidth: window.innerWidth,
    };
  })()`);
}

try {
  if (readerView) {
    await evaluate(`(() => { const p = document.querySelector('.pdf-page[data-page="1"]'); if (p) p.scrollIntoView({ block: 'start' }); return !!p; })()`);
    await sleep(900);
    let coords = await computeSelectionCoords();
    for (let attempt = 0; attempt < 4; attempt++) {
      if (coords.error) break;
      if (coords.s.y > 110 && coords.e.y < coords.innerHeight - 40) break;
      const delta = Math.round((coords.s.y + coords.e.y) / 2 - coords.innerHeight / 2);
      await evaluate(`(() => { const sc = document.querySelector('#reader-scroll'); if (!sc) return false; sc.scrollBy(0, ${delta}); return true; })()`);
      await sleep(500);
      coords = await computeSelectionCoords();
    }
    selectionInfo = coords;
    if (!coords.error) {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: coords.s.x, y: coords.s.y });
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: coords.s.x, y: coords.s.y, button: 'left', clickCount: 1 });
      for (let k = 1; k <= 10; k++) {
        const t = k / 10;
        const x = Math.round(coords.s.x + (coords.e.x - coords.s.x) * t);
        const y = Math.round(coords.s.y + (coords.e.y - coords.s.y) * t);
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
        await sleep(25);
      }
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: coords.e.x, y: coords.e.y, button: 'left', clickCount: 1 });

      let panelSeen = false;
      for (let i = 0; i < 80; i++) {
        await sleep(250);
        panelSeen = await evaluate(`!!document.querySelector('#reader-panel') && !!document.querySelector('.v6-coach')`);
        if (panelSeen) break;
      }
      await sleep(400);
      coachOpen = await snapshot();
      noteOverflow('coach-open', coachOpen);
      await takeShot('50-coach-open.png');

      if (panelSeen) {
        for (let i = 0; i < 60; i++) {
          const st = await evaluate(`(() => {
            const c = document.querySelector('.v6-coach');
            if (!c) return 'gone';
            if (c.querySelector('#coach-words')) return 'words';
            if (c.querySelector('#coach-error')) return 'error';
            if (c.querySelector('#coach-no-words')) return 'no-words';
            if (c.querySelector('#coach-too-long')) return 'too-long';
            if (c.querySelector('#coach-loading')) return 'loading';
            return 'other';
          })()`);
          if (st !== 'loading' && st !== 'other') {
            coachState = st;
            break;
          }
          await sleep(500);
        }
        coachRetryPresent = await evaluate(`!!document.querySelector('#coach-retry')`);

        // Wait until the selection anchor has been captured for annotation
        // (the "这处暂时无法标注" hint disappears and the buttons stay enabled).
        for (let i = 0; i < 80; i++) {
          anchorWait = await evaluate(`(() => {
            const u = document.querySelector('#coach-annotate-underline');
            if (!u) return 'no-button';
            if (document.querySelector('.v6-annotation-hint')) return 'hint';
            if (u.disabled) return 'disabled';
            return 'ready';
          })()`);
          if (anchorWait === 'ready') { anchorReady = true; break; }
          await sleep(250);
        }
        beforeClick = await snapshot();
        noteOverflow('coach-before-annotate', beforeClick);
        await takeShot('51-coach-words-error.png');
      }
    }
  }
} catch (error) {
  coachError = String(error);
}

// ---- annotations: underline, then highlight ------------------------------
try {
  if (beforeClick && anchorReady) {
    const clickedU = await evaluate(
      `(() => { const b = document.querySelector('#coach-annotate-underline'); if (!b || b.disabled) return false; b.click(); return true; })()`,
    );
    if (!clickedU) throw new Error('underline button could not be clicked');
    for (let i = 0; i < 80; i++) {
      await sleep(250);
      const n = await evaluate(`document.querySelectorAll('.annotation-rect.annotation-underline').length`);
      if (n >= 1) break;
    }
    await sleep(600);
    afterUnderline = await snapshot();
    noteOverflow('annotation-underline', afterUnderline);
    await takeShot('52-annotation-underline.png');

    let hlReady = false;
    for (let i = 0; i < 40; i++) {
      hlReady = await evaluate(
        `(() => { const b = document.querySelector('#coach-annotate-highlight'); return !!b && !b.disabled; })()`,
      );
      if (hlReady) break;
      await sleep(250);
    }
    if (!hlReady) throw new Error('highlight button not enabled after underline');
    const clickedH = await evaluate(
      `(() => { const b = document.querySelector('#coach-annotate-highlight'); if (!b || b.disabled) return false; b.click(); return true; })()`,
    );
    if (!clickedH) throw new Error('highlight button could not be clicked');
    for (let i = 0; i < 80; i++) {
      await sleep(250);
      const n = await evaluate(`document.querySelectorAll('.annotation-rect.annotation-highlight').length`);
      if (n >= 1) break;
    }
    await sleep(600);
    afterHighlight = await snapshot();
    noteOverflow('annotation-highlight', afterHighlight);
    await takeShot('53-annotations-saved.png');
  }
} catch (error) {
  annotationClickError = String(error);
}

// ---- annotations tab lists both rows; Escape closes the panel -----------
try {
  const clickedTab = await evaluate(
    `(() => { const b = document.querySelector('#reader-tab-annotations'); if (!b) return false; b.click(); return true; })()`,
  );
  if (!clickedTab) throw new Error('reader-tab-annotations not found');
  await waitFor(
    `(() => { const t = document.querySelector('[data-panel-tab][aria-selected="true"]'); return !!t && t.getAttribute('data-panel-tab') === 'annotations'; })()`,
    8000,
    'annotations panel tab',
  );
  await sleep(500);
  annotationsPanel = await snapshot();
  noteOverflow('annotations-panel', annotationsPanel);
  await takeShot('54-annotations-panel.png');
} catch (error) {
  annotationsPanelError = String(error);
}

try {
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(500);
  panelClosed = !(await evaluate(`!!document.querySelector('#reader-panel')`));
  if (!panelClosed) {
    await evaluate(`document.querySelector('#reader-panel-close')?.click()`);
    await sleep(500);
    panelClosed = !(await evaluate(`!!document.querySelector('#reader-panel')`));
  }
  await takeShot('55-reader-after-panel.png');
} catch (error) {
  coachError = coachError ? `${coachError}; ${error}` : String(error);
}

// ---- reload: saved annotations must still be painted ---------------------
let afterReload = null;
let finalView = null;
let reloadError = null;
let persistedRects = 0;
let persistedUnderlineRects = 0;
let persistedHighlightRects = 0;
let persistedRows = 0;
try {
  await cdp('Page.reload', { ignoreCache: false });
  await sleep(600);
  await waitFor(
    `(() => { const root = document.getElementById('root'); return !!root && root.children.length > 0 && document.querySelectorAll('[data-nav]').length >= 3; })()`,
    40000,
    'app hydration after reload',
  );
  await sleep(1500);
  afterReload = await snapshot();
  noteOverflow('after-reload-library', afterReload);
  await takeShot('60-after-reload-library.png');
  if (!afterReload.hasReaderHeading) {
    await waitFor(`document.querySelectorAll('.v5-doc-row').length >= 1`, 15000, 'saved document row after reload');
    await evaluate(`document.querySelector('.v5-doc-row')?.click()`);
    await waitFor(`!!document.querySelector('#reader-heading')`, 30000, 'reader view after reload');
    await waitFor(`document.querySelectorAll('.pdf-page').length >= 1`, 30000, 'pdf pages after reload');
    await waitFor(`document.querySelectorAll('.textLayer span').length >= 1`, 40000, 'pdf text layer after reload');
  }
  for (let i = 0; i < 60; i++) {
    persistedRects = await evaluate(`document.querySelectorAll('.annotation-rect').length`);
    if (persistedRects >= 2) break;
    await sleep(300);
  }
  await sleep(500);
  persistedUnderlineRects = await evaluate(`document.querySelectorAll('.annotation-rect.annotation-underline').length`);
  persistedHighlightRects = await evaluate(`document.querySelectorAll('.annotation-rect.annotation-highlight').length`);
  persistedRows = await evaluate(`document.querySelectorAll('[data-annotation-row]').length`);
  finalView = await snapshot();
  noteOverflow('final-after-reload-reader', finalView);
  await takeShot('61-after-reload-reader.png');
} catch (error) {
  reloadError = String(error);
}

// ---- narrow viewport overflow check (reader + library) --------------------
let narrow = null;
let narrowError = null;
if (doNarrow) {
  try {
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: narrowWidth,
      height: narrowHeight,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(700);
    const narrowReader = await snapshot();
    noteOverflow('narrow-reader', narrowReader);
    await takeShot('80-narrow-reader.png');
    const backClicked = await evaluate(
      `(() => { const b = document.querySelector('#reader-back'); if (!b) return false; b.click(); return true; })()`,
    );
    if (!backClicked) throw new Error('reader-back button not found in narrow reader');
    await waitFor(`!!document.querySelector('#library-heading')`, 10000, 'library view in narrow viewport');
    await sleep(500);
    const narrowLibrary = await snapshot();
    noteOverflow('narrow-library', narrowLibrary);
    await takeShot('81-narrow-library.png');
    await cdp('Emulation.clearDeviceMetricsOverride');
    await sleep(500);
    const cleared = await snapshot();
    narrow = {
      width: narrowWidth,
      height: narrowHeight,
      reader: narrowReader,
      library: narrowLibrary,
      clearedInnerWidth: cleared.innerWidth,
      clearedInnerHeight: cleared.innerHeight,
    };
  } catch (error) {
    narrowError = String(error);
    try {
      await cdp('Emulation.clearDeviceMetricsOverride');
    } catch {
      // ignore
    }
  }
}

// ---- checks --------------------------------------------------------------
addCheck(
  'onboarding_gate_shown',
  !!firstBoot && firstBoot.hasOnboarding === true && firstBoot.navCount === 0 &&
    (firstBoot.onboarding.heading || '').includes('先连接你的 AI 服务'),
  firstBoot ? `hasOnboarding=${firstBoot.hasOnboarding} navCount=${firstBoot.navCount} heading=${JSON.stringify(firstBoot.onboarding.heading)} error=${firstBootError}` : `no first boot snapshot (${firstBootError})`,
);
addCheck(
  'onboarding_fields_present',
  !!firstBoot && firstBoot.onboarding.hasBaseUrl && firstBoot.onboarding.hasModel && firstBoot.onboarding.hasKey && firstBoot.onboarding.hasSave && firstBoot.onboarding.hasTest,
  firstBoot ? `baseUrl=${firstBoot.onboarding.hasBaseUrl} model=${firstBoot.onboarding.hasModel} key=${firstBoot.onboarding.hasKey} save=${firstBoot.onboarding.hasSave} test=${firstBoot.onboarding.hasTest}` : 'no first boot snapshot',
);
addCheck('document_title', !!initial && expectTitles.includes(initial.title), `document.title=${JSON.stringify(initial && initial.title)} accepted=${JSON.stringify(expectTitles)}`);
addCheck(
  'window_size',
  !!initial && initial.innerWidth === expectWidth && initial.innerHeight === expectHeight,
  initial ? `innerWidth=${initial.innerWidth} innerHeight=${initial.innerHeight} expect=${expectWidth}x${expectHeight} dpr=${initial.dpr}` : 'no initial snapshot',
);
addCheck('app_hydrated', !!initial && initial.navCount === 3 && initial.rootChildren > 0, initial ? `navCount=${initial.navCount} rootChildren=${initial.rootChildren} bypassError=${bypassError}` : `no initial snapshot (${bypassError})`);
const navIds = initial ? (initial.nav || []).map((n) => n.nav) : [];
addCheck(
  'sidebar_nav_ids',
  navIds.length === 3 && ['library', 'learn', 'settings'].every((id) => navIds.includes(id)),
  `nav ids=${JSON.stringify(navIds)}`,
);
addCheck(
  'initial_library_view',
  !!initial && initial.activeNav === 'library' && initial.hasLibraryHeading === true && initial.bodyTextLength > 80,
  initial ? `activeNav=${initial.activeNav} hasLibraryHeading=${initial.hasLibraryHeading} bodyTextLength=${initial.bodyTextLength} headings=${JSON.stringify(initial.headings.slice(0, 4))}` : 'no initial snapshot',
);
addCheck(
  'empty_state_visible',
  !!initial && initial.library.empty === true && initial.library.emptyHeading.length > 0 && initial.library.hasImportButton === true && initial.library.hasFileInput === true && initial.library.docRows === 0,
  initial ? `empty=${initial.library.empty} emptyHeading=${JSON.stringify(initial.library.emptyHeading)} importButton=${initial.library.hasImportButton} fileInput=${initial.library.hasFileInput} docRows=${initial.library.docRows}` : 'no initial snapshot',
);
addCheck(
  'rail_has_chinese_labels_and_icons',
  !!initial && (initial.nav || []).every((n) => (n.label || n.title || '').trim().length > 0),
  initial ? `nav labels=${JSON.stringify((initial.nav || []).map((n) => n.label || n.title || n.text))}` : 'no initial snapshot',
);
addCheck(
  'settings_view_active',
  !!settingsView && settingsView.activeNav === 'settings' && settingsView.hasSettingsHeading === true && settingsViewError === null,
  settingsView ? `activeNav=${settingsView.activeNav} hasSettingsHeading=${settingsView.hasSettingsHeading} error=${settingsViewError}` : `no settings snapshot (${settingsViewError})`,
);
const tabIdsSeen = settingsView ? settingsView.tabIds || [] : [];
addCheck(
  'settings_tabs_exact',
  tabIdsSeen.length === 3 && ['ai', 'data', 'about'].every((id, i) => tabIdsSeen[i] === id),
  `settings tabs=${JSON.stringify(tabIdsSeen)}`,
);
for (const sub of settingsSubviews) {
  addCheck(
    `settings_${sub.tab}_renders`,
    sub.activeSettingsTab === sub.tab && sub.activeSettingsPanel === sub.tab && sub.bodyTextLength > 80 && !sub.clickError,
    `activeSettingsTab=${sub.activeSettingsTab} activeSettingsPanel=${sub.activeSettingsPanel} bodyTextLength=${sub.bodyTextLength} clickError=${sub.clickError}`,
  );
}
const aiSub = settingsSubviews.find((s) => s.tab === 'ai');
addCheck(
  'settings_ai_fields',
  !!aiSub && aiSub.settingsDetail.hasAiBaseUrl && aiSub.settingsDetail.hasAiModel && aiSub.settingsDetail.hasAiApiKey && aiSub.settingsDetail.hasAiSave && aiSub.settingsDetail.hasAiTest,
  aiSub ? `baseUrl=${aiSub.settingsDetail.hasAiBaseUrl} model=${aiSub.settingsDetail.hasAiModel} apiKey=${aiSub.settingsDetail.hasAiApiKey} save=${aiSub.settingsDetail.hasAiSave} test=${aiSub.settingsDetail.hasAiTest}` : 'no ai subview',
);
const dataSub = settingsSubviews.find((s) => s.tab === 'data');
addCheck(
  'settings_data_controls',
  !!dataSub && dataSub.settingsDetail.hasDataExport && dataSub.settingsDetail.hasClearWorkspace && dataSub.settingsDetail.hasWipeAll,
  dataSub ? `export=${dataSub.settingsDetail.hasDataExport} clear=${dataSub.settingsDetail.hasClearWorkspace} wipeAll=${dataSub.settingsDetail.hasWipeAll}` : 'no data subview',
);
const aboutSub = settingsSubviews.find((s) => s.tab === 'about');
addCheck(
  'settings_about_version',
  !!aboutSub && aboutSub.settingsDetail.mentionsVersion === true,
  aboutSub ? `about mentions ${expectVersion}=${aboutSub.settingsDetail.mentionsVersion} bodyTextLength=${aboutSub.bodyTextLength}` : 'no about subview',
);
addCheck(
  'settings_back_to_library',
  !!libraryAfterSettings && libraryAfterSettings.activeNav === 'library' && libraryAfterSettings.hasLibraryHeading === true && libraryReturnError === null,
  libraryAfterSettings ? `activeNav=${libraryAfterSettings.activeNav} hasLibraryHeading=${libraryAfterSettings.hasLibraryHeading} error=${libraryReturnError}` : `no snapshot (${libraryReturnError})`,
);
addCheck(
  'learn_view_active',
  !!learnWords && learnWords.activeNav === 'learn' && learnWords.hasLearnHeading === true && learnError === null && learnWords.bodyTextLength > 60,
  learnWords ? `activeNav=${learnWords.activeNav} hasLearnHeading=${learnWords.hasLearnHeading} bodyTextLength=${learnWords.bodyTextLength} error=${learnError}` : `no learn snapshot (${learnError})`,
);
addCheck(
  'learn_tabs_exact',
  !!learnWords && (learnWords.learn.tabIds || []).length === 2 && ['words', 'sentences'].every((id, i) => learnWords.learn.tabIds[i] === id),
  learnWords ? `learn tabs=${JSON.stringify(learnWords.learn.tabIds)}` : 'no learn snapshot',
);
addCheck(
  'learn_words_empty_state',
  !!learnWords && learnWords.learn.activeTab === 'words' && learnWords.learn.emptyWords === true,
  learnWords ? `activeTab=${learnWords.learn.activeTab} emptyWords=${learnWords.learn.emptyWords}` : 'no learn snapshot',
);
addCheck(
  'learn_sentences_empty_state',
  !!learnSentences && learnSentences.learn.activeTab === 'sentences' && learnSentences.learn.emptySentences === true,
  learnSentences ? `activeTab=${learnSentences.learn.activeTab} emptySentences=${learnSentences.learn.emptySentences}` : 'no learn sentences snapshot',
);
addCheck(
  'learn_return_to_library',
  !!libraryAfterLearn && libraryAfterLearn.activeNav === 'library' && libraryAfterLearn.hasLibraryHeading === true && libraryAfterLearnError === null,
  libraryAfterLearn ? `activeNav=${libraryAfterLearn.activeNav} hasLibraryHeading=${libraryAfterLearn.hasLibraryHeading} error=${libraryAfterLearnError}` : `no snapshot (${libraryAfterLearnError})`,
);
addCheck(
  'import_adds_document',
  !!afterImport && importError === null && (afterImport.library.docRows >= 1 || afterImport.hasReaderHeading === true),
  afterImport ? `docRows=${afterImport.library.docRows} docTitles=${JSON.stringify(afterImport.library.docTitles)} readerOpen=${afterImport.hasReaderHeading} error=${importError}` : `import error=${importError}`,
);
addCheck(
  'reader_view_active',
  !!readerView && readerError === null && readerView.hasReaderHeading === true && readerView.reader.pages >= 1 && readerView.reader.hasScroll === true,
  readerView ? `heading=${JSON.stringify(readerView.reader.heading)} pages=${readerView.reader.pages} activeNav=${readerView.activeNav} error=${readerError}` : `reader error=${readerError}`,
);
addCheck(
  'reader_hides_sidebar',
  !!readerView && readerView.navCount === 0 && readerView.reader.hasBack === true && readerView.reader.hasEyeCare === true && readerView.reader.hasTranslateButton === true && readerView.reader.hasAnnotationsButton === true,
  readerView ? `navCount=${readerView.navCount} back=${readerView.reader.hasBack} eyeCare=${readerView.reader.hasEyeCare} translate=${readerView.reader.hasTranslateButton} annotations=${readerView.reader.hasAnnotationsButton}` : 'no reader snapshot',
);
addCheck(
  'reader_text_layer_rendered',
  !!readerView && readerView.reader.textSpans > 0,
  readerView ? `textSpans=${readerView.reader.textSpans} pages=${readerView.reader.pages}` : 'no reader snapshot',
);
addCheck(
  'selection_coords_found',
  !!selectionInfo && !selectionInfo.error && selectionInfo.selected.length > 0,
  selectionInfo ? `error=${selectionInfo.error || 'none'} selected=${JSON.stringify(selectionInfo.selected || '')} rectCount=${selectionInfo.rectCount}` : 'not attempted',
);
addCheck(
  'coach_panel_appears_on_selection',
  !!coachOpen && coachOpen.coach.present === true && coachOpen.reader.panelOpen === true,
  coachOpen ? `present=${coachOpen.coach.present} panelOpen=${coachOpen.reader.panelOpen} stage=${coachOpen.coach.stage} quote=${JSON.stringify(coachOpen.coach.quote)} error=${coachError}` : `no coach snapshot (${coachError})`,
);
addCheck(
  'coach_quote_matches_selection',
  !!coachOpen && /Careful readers distinguish/i.test(coachOpen.coach.quote || coachOpen.coach.textHead || ''),
  coachOpen ? `quote=${JSON.stringify(coachOpen.coach.quote)}` : 'no coach snapshot',
);
addCheck(
  'coach_state_resolved',
  ['error', 'words', 'no-words', 'too-long'].includes(coachState),
  `coachState=${coachState} (fresh profile with no provider configured is expected to be "error")`,
);
addCheck(
  'coach_error_is_graceful',
  coachState !== 'error' || !!(coachOpen && coachOpen.coach.error && coachRetryPresent === true),
  coachState === 'error' ? `error=${JSON.stringify((coachOpen && coachOpen.coach.error || '').slice(0, 120))} retry=${coachRetryPresent}` : `state=${coachState}`,
);
addCheck(
  'no_auto_annotation_on_selection',
  (() => {
    if (!beforeClick) return false;
    const m = String(beforeClick.reader.status || '').match(/(\d+)\s*处标注/);
    const count = m ? Number(m[1]) : 0;
    return beforeClick.reader.annotationRects === 0 && count === 0;
  })(),
  beforeClick ? `annotationRects=${beforeClick.reader.annotationRects} status=${JSON.stringify(beforeClick.reader.status)} notesCount=${JSON.stringify(beforeClick.reader.notesCount)}` : 'no pre-click snapshot',
);
addCheck(
  'annotation_buttons_present',
  !!beforeClick && !!beforeClick.coach.annotate.underline && !!beforeClick.coach.annotate.highlight && !!beforeClick.coach.annotate.note,
  beforeClick ? `underline=${JSON.stringify(beforeClick.coach.annotate.underline)} highlight=${JSON.stringify(beforeClick.coach.annotate.highlight)} note=${JSON.stringify(beforeClick.coach.annotate.note)}` : 'no pre-click snapshot',
);
addCheck('annotation_anchor_ready', anchorReady === true, `anchorWait=${anchorWait}`);
addCheck(
  'annotation_underline_saved',
  !!afterUnderline && afterUnderline.reader.underlineRects >= 1 && afterUnderline.reader.annotationRects >= 1 && afterUnderline.coach.annotate.underline && afterUnderline.coach.annotate.underline.pressed === 'true',
  afterUnderline ? `underlineRects=${afterUnderline.reader.underlineRects} annotationRects=${afterUnderline.reader.annotationRects} pressed=${afterUnderline.coach.annotate.underline && afterUnderline.coach.annotate.underline.pressed} status=${JSON.stringify(afterUnderline.reader.status)} error=${annotationClickError}` : `no after-underline snapshot (error=${annotationClickError || 'none'})`,
);
addCheck(
  'annotation_underline_counted',
  !!afterUnderline && /1\s*处标注/.test(afterUnderline.reader.status || '') && String(afterUnderline.reader.notesCount || '') === '1',
  afterUnderline ? `status=${JSON.stringify(afterUnderline.reader.status)} notesCount=${JSON.stringify(afterUnderline.reader.notesCount)}` : 'no after-underline snapshot',
);
addCheck(
  'annotation_highlight_saved',
  !!afterHighlight && afterHighlight.reader.highlightRects >= 1 && afterHighlight.reader.annotationRects >= 2 && afterHighlight.coach.annotate.highlight && afterHighlight.coach.annotate.highlight.pressed === 'true',
  afterHighlight ? `highlightRects=${afterHighlight.reader.highlightRects} annotationRects=${afterHighlight.reader.annotationRects} pressed=${afterHighlight.coach.annotate.highlight && afterHighlight.coach.annotate.highlight.pressed} status=${JSON.stringify(afterHighlight.reader.status)} error=${annotationClickError}` : `no after-highlight snapshot (error=${annotationClickError || 'none'})`,
);
addCheck(
  'annotation_highlight_counted',
  !!afterHighlight && /2\s*处标注/.test(afterHighlight.reader.status || '') && String(afterHighlight.reader.notesCount || '') === '2',
  afterHighlight ? `status=${JSON.stringify(afterHighlight.reader.status)} notesCount=${JSON.stringify(afterHighlight.reader.notesCount)}` : 'no after-highlight snapshot',
);
addCheck(
  'annotation_panel_rows',
  !!annotationsPanel && annotationsPanel.reader.panelTabActive === 'annotations' && annotationsPanel.reader.annotationRows >= 2,
  annotationsPanel ? `panelTabActive=${annotationsPanel.reader.panelTabActive} annotationRows=${annotationsPanel.reader.annotationRows} error=${annotationsPanelError}` : `no annotations panel snapshot (error=${annotationsPanelError || 'none'})`,
);
addCheck('panel_closed_after_escape', panelClosed === true, `panelClosed=${panelClosed}`);
addCheck(
  'annotations_persisted_after_reload',
  persistedRects >= 2 && persistedUnderlineRects >= 1 && persistedHighlightRects >= 1 && !!finalView && finalView.reader.annotationRects >= 2 && /2\s*处标注/.test(finalView.reader.status || ''),
  `persistedRects=${persistedRects} underline=${persistedUnderlineRects} highlight=${persistedHighlightRects} rows=${persistedRows} finalStatus=${JSON.stringify(finalView && finalView.reader.status)} readerError=${reloadError}`,
);

const themeSnap = initial || afterReload || null;
const themeInfo = (themeSnap && themeSnap.theme) || {};
const themeTokenValues = ['cobalt', 'accent', 'cobaltStrong', 'cobaltDeep', 'cobaltSoft', 'cobaltLine', 'canvas'];
const expectedTokens = [expectCobalt, expectCobalt, expectCobaltStrong, expectCobaltDeep, expectCobaltSoft, expectCobaltLine, expectCanvas];
const tokensMatch =
  !!themeSnap && themeTokenValues.every((key, i) => String(themeInfo[key] || '').toLowerCase() === expectedTokens[i]);
addCheck(
  'theme_blue_tokens',
  tokensMatch,
  themeSnap
    ? `--v7-cobalt=${JSON.stringify(themeInfo.cobalt)} --v5-accent=${JSON.stringify(themeInfo.accent)} strong=${JSON.stringify(themeInfo.cobaltStrong)} deep=${JSON.stringify(themeInfo.cobaltDeep)} soft=${JSON.stringify(themeInfo.cobaltSoft)} line=${JSON.stringify(themeInfo.cobaltLine)} bg=${JSON.stringify(themeInfo.canvas)} expect=[${expectedTokens.join(', ')}]`
    : 'no snapshot for theme read',
);
addCheck(
  'theme_yellow_token',
  !!themeSnap && String(themeInfo.yellow || '').toLowerCase() === expectYellow,
  themeSnap ? `--v7-yellow=${JSON.stringify(themeInfo.yellow)} expect=${expectYellow}` : 'no snapshot for theme read',
);
const navContrast = contrastRatio(themeInfo.activeNavColor, themeInfo.activeNavBg);
addCheck(
  'blue_primary_nav_and_contrast',
  !!themeSnap && sameRgb(themeInfo.activeNavBg, expectCobalt) && navContrast !== null && navContrast >= 4.5,
  themeSnap
    ? `active nav background=${JSON.stringify(themeInfo.activeNavBg)} color=${JSON.stringify(themeInfo.activeNavColor)} contrast=${navContrast === null ? 'n/a' : navContrast.toFixed(2)} (expect background ${expectCobalt}, contrast >= 4.5)`
    : 'no snapshot for theme read',
);
const aiSaveBg = aiSub ? aiSub.settingsDetail.aiSaveBg : null;
const aiSaveColor = aiSub ? aiSub.settingsDetail.aiSaveColor : null;
const aiSaveContrast = contrastRatio(aiSaveColor, aiSaveBg);
addCheck(
  'blue_primary_button_and_contrast',
  !!aiSub && sameRgb(aiSaveBg, expectCobalt) && aiSaveContrast !== null && aiSaveContrast >= 4.5,
  aiSub
    ? `#ai-save background=${JSON.stringify(aiSaveBg)} color=${JSON.stringify(aiSaveColor)} contrast=${aiSaveContrast === null ? 'n/a' : aiSaveContrast.toFixed(2)} (expect background ${expectCobalt}, contrast >= 4.5)`
    : 'no ai subview snapshot',
);

const overflowOffenders = overflowSnaps.filter((s) => s.overflowX > 1);
addCheck(
  'no_horizontal_overflow',
  overflowOffenders.length === 0,
  overflowOffenders.length === 0
    ? `all ${overflowSnaps.length} snapshots fit (max overflowX=${Math.max(...overflowSnaps.map((s) => s.overflowX))})`
    : `overflow: ${JSON.stringify(overflowOffenders)}`,
);
if (doNarrow) {
  addCheck(
    'narrow_reader_no_horizontal_overflow',
    !!narrow && narrow.reader.overflowX <= 1 && narrow.reader.innerWidth === narrowWidth,
    narrow ? `innerWidth=${narrow.reader.innerWidth} overflowX=${narrow.reader.overflowX} error=${narrowError}` : `narrow check error=${narrowError}`,
  );
  addCheck(
    'narrow_library_no_horizontal_overflow',
    !!narrow && narrow.library.overflowX <= 1 && narrow.library.activeNav === 'library',
    narrow ? `innerWidth=${narrow.library.innerWidth} overflowX=${narrow.library.overflowX} activeNav=${narrow.library.activeNav}` : `narrow check error=${narrowError}`,
  );
  addCheck(
    'narrow_emulation_cleared',
    !!narrow && narrow.clearedInnerWidth === expectWidth && narrow.clearedInnerHeight === expectHeight,
    narrow ? `clearedInnerWidth=${narrow.clearedInnerWidth} clearedInnerHeight=${narrow.clearedInnerHeight}` : `narrow check error=${narrowError}`,
  );
}
addCheck('no_uncaught_exceptions', exceptions.length === 0, `${exceptions.length} uncaught exception(s)`);
addCheck(
  'no_console_or_log_errors',
  consoleErrors.length === 0 && logErrors.length === 0,
  `${consoleErrors.length} console error(s), ${logErrors.length} log error(s)`,
);

// ---- write evidence ------------------------------------------------------
const result = {
  generated_at: new Date().toISOString(),
  probe: 'app/scripts/release/v06-runtime-probe.mjs',
  cdp_port: port,
  target: { id: target.id, title: target.title, url: target.url, type: target.type },
  expected: {
    titles: expectTitles,
    version: expectVersion,
    cobalt: expectCobalt,
    cobaltStrong: expectCobaltStrong,
    cobaltDeep: expectCobaltDeep,
    cobaltSoft: expectCobaltSoft,
    cobaltLine: expectCobaltLine,
    canvas: expectCanvas,
    yellow: expectYellow,
    width: expectWidth,
    height: expectHeight,
    narrowWidth,
    narrowHeight,
  },
  fixture: { path: fixture, filename: path.basename(fixture), bytes: fixtureStat.size },
  checks,
  all_checks_passed: checks.every((c) => c.passed),
  errors: { exceptions, consoleErrors, logErrors },
  firstBoot,
  firstBootError,
  bypassError,
  initial,
  settingsView,
  settingsViewError,
  settingsSubviews,
  libraryAfterSettings,
  libraryReturnError,
  learnWords,
  learnSentences,
  learnError,
  libraryAfterLearn,
  libraryAfterLearnError,
  afterImport,
  importError,
  readerView,
  readerError,
  selectionInfo,
  coachOpen,
  coachState,
  coachRetryPresent,
  coachError,
  anchorWait,
  anchorReady,
  beforeClick,
  afterUnderline,
  afterHighlight,
  annotationClickError,
  annotationsPanel,
  annotationsPanelError,
  panelClosed,
  afterReload,
  finalView,
  reloadError,
  persistedRects,
  persistedUnderlineRects,
  persistedHighlightRects,
  persistedRows,
  narrow,
  narrowError,
  overflowSnaps,
  blueTheme: {
    tokens: themeInfo,
    activeNavBg: themeInfo.activeNavBg || null,
    activeNavColor: themeInfo.activeNavColor || null,
    activeNavContrast: navContrast,
    aiSaveBg: aiSaveBg || null,
    aiSaveColor: aiSaveColor || null,
    aiSaveContrast,
  },
  screenshots,
};
const resultPath = path.join(outDir, 'runtime-probe.json');
fs.writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

for (const c of checks) {
  console.log(`${c.passed ? 'PASS' : 'FAIL'} ${c.id}: ${c.detail}`);
}
console.log('');
console.log(`screenshots: ${screenshots.length}; evidence: ${resultPath}`);
if (exceptions.length) console.log('exceptions:', JSON.stringify(exceptions).slice(0, 2000));
if (consoleErrors.length) console.log('consoleErrors:', JSON.stringify(consoleErrors).slice(0, 2000));
if (logErrors.length) console.log('logErrors:', JSON.stringify(logErrors).slice(0, 2000));
console.log(`V06 RUNTIME PROBE: ${result.all_checks_passed ? 'PASS' : 'FAIL'} (${checks.filter((c) => c.passed).length}/${checks.length} checks)`);
ws.close();
process.exit(result.all_checks_passed ? 0 : 1);
