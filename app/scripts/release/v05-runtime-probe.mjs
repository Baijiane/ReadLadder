// v0.5 UI final runtime probe.
//
// Connects to the already-running production executable over WebView2's CDP
// endpoint (the launcher sets --remote-debugging-port), reloads the webview,
// and walks the final v0.5 experience:
//
//   fresh library (empty state) -> left rail -> Settings (AI / 数据 / 关于)
//   -> import app/fixtures/single-column.pdf via the hidden file input
//   -> reader -> real mouse drag over the text layer -> coach card (expected
//   to show a graceful "no provider configured" error in a fresh profile)
//   -> optional "高亮这句" button -> exactly one highlight saved -> reload ->
//   highlight still painted.
//
// It also takes screenshots and writes runtime-probe.json.
//
// Usage (normally invoked by run-v05-runtime-probe.ps1):
//   node app/scripts/release/v05-runtime-probe.mjs --port 9342 \
//     --out-dir docs/evidence/v0.5-ui/package/runtime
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
const port = Number(arg('port', process.env.CDP_PORT || '9342'));
const outDir = path.resolve(
  arg('out-dir', path.join(repoRoot, 'docs', 'evidence', 'v0.5-ui', 'package', 'runtime')),
);
const fixture = path.resolve(arg('fixture', path.join(repoRoot, 'app', 'fixtures', 'single-column.pdf')));
const expectTitles = arg('expect-titles', '研读 · 本地阅读工作台|ResearchReader')
  .split('|')
  .map((s) => s.trim())
  .filter(Boolean);
const expectWidth = Number(arg('expect-width', '1320'));
const expectHeight = Number(arg('expect-height', '840'));
const narrowWidth = Number(arg('narrow-width', '900'));
const narrowHeight = Number(arg('narrow-height', '650'));
const doNarrow = !args.includes('--no-narrow');
const timeoutMs = Number(arg('timeout-ms', '30000'));
const screens = !args.includes('--no-screens');

fs.mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
// are attached, and so the probe starts from the default view.
await cdp('Page.reload', { ignoreCache: false });
await sleep(500);
await waitFor(
  `(() => {
    const root = document.getElementById('root');
    return !!root && root.children.length > 0 && document.querySelectorAll('[data-nav]').length >= 3;
  })()`,
  40000,
  'app hydration after reload',
);
await sleep(1800);

// ---- DOM snapshot ---------------------------------------------------------
const SNAPSHOT_EXPR = `(() => {
  const text = ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').trim();
  const norm = (el) => ((el && (el.innerText || el.textContent)) || '').replace(/\\s+/g, ' ').trim();
  const navEls = Array.from(document.querySelectorAll('[data-nav]')).filter((el) =>
    ['library', 'reader', 'settings'].includes(el.getAttribute('data-nav')));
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
  const root = document.getElementById('root');
  const coachEl = document.querySelector('#coach-card');
  const hl = document.querySelector('#coach-highlight');
  const settingsEl = document.querySelector('#settings-heading');
  const libEl = document.querySelector('#library-heading');
  const readerEl = document.querySelector('#reader-heading');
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
    hasLibraryHeading: !!libEl,
    hasSettingsHeading: !!settingsEl,
    hasReaderHeading: !!readerEl,
    tabIds: Array.from(document.querySelectorAll('[data-settings-tab]')).map((b) => b.getAttribute('data-settings-tab')),
    activeSettingsTab: activeTabEl ? activeTabEl.getAttribute('data-settings-tab') : null,
    activeSettingsPanel: activePanelEl ? activePanelEl.getAttribute('data-settings-panel') : null,
    library: {
      heading: norm(libEl),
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
    reader: {
      heading: norm(readerEl),
      pages: document.querySelectorAll('.pdf-page').length,
      textSpans: document.querySelectorAll('.textLayer span').length,
      highlightRects: document.querySelectorAll('.highlight-rect').length,
      zoom: norm(document.querySelector('#reader-zoom-value')),
      status: norm(document.querySelector('.v5-reader-status')),
      hasScroll: !!document.querySelector('#reader-scroll'),
      error: norm(document.querySelector('.v5-reader-error')),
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
      quote: norm(document.querySelector('.v5-coach-quote')).slice(0, 200),
      textHead: norm(coachEl).slice(0, 320),
      highlightState: hl ? hl.getAttribute('data-highlight-state') : null,
      highlightPressed: hl ? hl.getAttribute('aria-pressed') : null,
      highlightDisabled: hl ? hl.disabled === true : null,
      highlightLabel: hl ? (hl.getAttribute('aria-label') || hl.getAttribute('title') || '') : null,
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
      mentionsVersion: text.includes('0.5.0'),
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

// ---- fresh profile: initial view -----------------------------------------
const initial = await snapshot();
noteOverflow('initial', initial);
await takeShot('00-fresh-library.png');

const navIds = (initial.nav || []).map((n) => n.nav);
const readerNavInitial = (initial.nav || []).find((n) => n.nav === 'reader');
const settingsNavInitial = (initial.nav || []).find((n) => n.nav === 'settings');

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

// ---- import the fixture through the hidden file input (CDP) --------------
let importError = null;
let afterImport = null;
try {
  await cdp('DOM.getDocument', { depth: 0 });
  const found = await cdp('DOM.querySelector', { nodeId: 0, selector: '#library-file-input' }).catch(() => null);
  let nodeId = found && found.nodeId;
  if (!nodeId) {
    // DOM.querySelector needs the root nodeId from getDocument; resolve it.
    const doc = await cdp('DOM.getDocument', { depth: 0 });
    const q = await cdp('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#library-file-input' });
    nodeId = q.nodeId;
  }
  if (!nodeId) throw new Error('library-file-input node not found');
  await cdp('DOM.setFileInputFiles', { nodeId, files: [fixture] });
  // Either the app stays on library with a new row, or it auto-opens reader.
  await waitFor(
    `(() => document.querySelectorAll('.v5-doc-row').length >= 1 || !!document.querySelector('#reader-heading'))()`,
    45000,
    'document to appear after import',
  );
  await sleep(800);
  afterImport = await snapshot();
  noteOverflow('after-import', afterImport);
  await takeShot('30-after-import.png');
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
  await takeShot('40-reader.png');
} catch (error) {
  readerError = String(error);
}

// ---- drag selection over the text layer -> coach card --------------------
let selectionInfo = null;
let coachOpen = null;
let coachState = 'not-attempted';
let coachRetryPresent = null;
let coachError = null;
let highlightStateAfterSelection = null;
let beforeClick = null;
let afterClick = null;
let highlightSaveError = null;
let coachClosed = false;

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
    // If the sentence sits outside the visible scroll viewport, center it in
    // the reader scroller and recompute the coordinates.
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

      let cardSeen = false;
      for (let i = 0; i < 80; i++) {
        await sleep(250);
        cardSeen = await evaluate(`!!document.querySelector('#coach-card')`);
        if (cardSeen) break;
      }
      await sleep(400);
      coachOpen = await snapshot();
      noteOverflow('coach-open', coachOpen);
      await takeShot('50-coach-card.png');

      // Wait for words loading to resolve into a rendered state. In a fresh
      // profile with no AI provider configured we expect the graceful error
      // state; words / no-words are accepted too (a provider may be preset).
      if (cardSeen) {
        for (let i = 0; i < 60; i++) {
          const st = await evaluate(`(() => {
            const c = document.querySelector('#coach-card');
            if (!c) return 'gone';
            if (c.querySelector('#coach-words')) return 'words';
            if (c.querySelector('#coach-error')) return 'error';
            if (c.querySelector('#coach-no-words')) return 'no-words';
            if (c.querySelector('#coach-too-long')) return 'too-long';
            if (c.querySelector('#coach-loading')) return 'loading';
            return 'other';
          })()`);
          if (st !== 'loading') {
            coachState = st;
            break;
          }
          await sleep(500);
        }
        coachRetryPresent = await evaluate(`!!document.querySelector('#coach-retry')`);

        // Wait for optional highlight anchor capture to settle.
        for (let i = 0; i < 60; i++) {
          highlightStateAfterSelection = await evaluate(
            `document.querySelector('#coach-highlight')?.getAttribute('data-highlight-state') || null`,
          );
          if (highlightStateAfterSelection && highlightStateAfterSelection !== 'capturing') break;
          await sleep(250);
        }
        beforeClick = await snapshot();

        if (highlightStateAfterSelection === 'idle') {
          const clicked = await evaluate(
            `(() => { const b = document.querySelector('#coach-highlight'); if (!b || b.disabled) return false; b.click(); return true; })()`,
          );
          if (!clicked) {
            highlightSaveError = 'highlight button could not be clicked';
          } else {
            for (let i = 0; i < 80; i++) {
              await sleep(250);
              const st = await evaluate(
                `document.querySelector('#coach-highlight')?.getAttribute('data-highlight-state') || null`,
              );
              if (st === 'saved' || st === 'unavailable') break;
            }
            await sleep(600);
            afterClick = await snapshot();
            noteOverflow('coach-highlight-saved', afterClick);
            await takeShot('51-coach-highlight-saved.png');
          }
        }
      }

      // Close the coach card with Escape (same path as a user would use).
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
      await sleep(500);
      coachClosed = !(await evaluate(`!!document.querySelector('#coach-card')`));
      if (!coachClosed) {
        await evaluate(`document.querySelector('#coach-close')?.click()`);
        await sleep(500);
        coachClosed = !(await evaluate(`!!document.querySelector('#coach-card')`));
      }
      await takeShot('60-reader-after-coach.png');
    }
  }
} catch (error) {
  coachError = String(error);
}

// ---- reload: saved highlight must still be painted ------------------------
let afterReload = null;
let finalView = null;
let reloadError = null;
let persistedHighlightRects = 0;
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
  noteOverflow('after-reload', afterReload);
  await takeShot('70-after-reload.png');
  if (!afterReload.hasReaderHeading) {
    await waitFor(`document.querySelectorAll('.v5-doc-row').length >= 1`, 15000, 'saved document row after reload');
    await evaluate(`document.querySelector('.v5-doc-row')?.click()`);
    await waitFor(`!!document.querySelector('#reader-heading')`, 30000, 'reader view after reload');
    await waitFor(`document.querySelectorAll('.pdf-page').length >= 1`, 30000, 'pdf pages after reload');
    await waitFor(`document.querySelectorAll('.textLayer span').length >= 1`, 40000, 'pdf text layer after reload');
  }
  for (let i = 0; i < 60; i++) {
    persistedHighlightRects = await evaluate(`document.querySelectorAll('.highlight-rect').length`);
    if (persistedHighlightRects > 0) break;
    await sleep(300);
  }
  await sleep(500);
  finalView = await snapshot();
  noteOverflow('final-after-reload', finalView);
  await takeShot('71-after-reload-reader.png');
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
    await clickNav('library');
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
addCheck('document_title', expectTitles.includes(initial.title), `document.title=${JSON.stringify(initial.title)} accepted=${JSON.stringify(expectTitles)}`);
addCheck(
  'window_size',
  initial.innerWidth === expectWidth && initial.innerHeight === expectHeight,
  `innerWidth=${initial.innerWidth} innerHeight=${initial.innerHeight} expect=${expectWidth}x${expectHeight} dpr=${initial.dpr}`,
);
addCheck('app_hydrated', initial.navCount === 3 && initial.rootChildren > 0, `navCount=${initial.navCount} rootChildren=${initial.rootChildren}`);
addCheck(
  'left_rail_nav_ids',
  navIds.length === 3 && ['library', 'reader', 'settings'].every((id) => navIds.includes(id)),
  `nav ids=${JSON.stringify(navIds)}`,
);
addCheck(
  'initial_library_view',
  initial.activeNav === 'library' && initial.hasLibraryHeading === true && initial.bodyTextLength > 80,
  `activeNav=${initial.activeNav} hasLibraryHeading=${initial.hasLibraryHeading} bodyTextLength=${initial.bodyTextLength} headings=${JSON.stringify(initial.headings.slice(0, 4))}`,
);
addCheck(
  'empty_state_visible',
  initial.library.empty === true &&
    initial.library.emptyHeading.length > 0 &&
    initial.library.hasImportButton === true &&
    initial.library.hasFileInput === true,
  `empty=${initial.library.empty} emptyHeading=${JSON.stringify(initial.library.emptyHeading)} importButton=${initial.library.hasImportButton} fileInput=${initial.library.hasFileInput} docRows=${initial.library.docRows}`,
);
addCheck(
  'rail_has_chinese_labels_and_icons',
  (initial.nav || []).every((n) => (n.label || n.title || '').trim().length > 0),
  `nav labels=${JSON.stringify((initial.nav || []).map((n) => n.label || n.title || n.text))}`,
);
addCheck(
  'reader_nav_disabled_without_document',
  !!readerNavInitial && readerNavInitial.disabled === true,
  readerNavInitial ? `disabled=${readerNavInitial.disabled} label=${JSON.stringify(readerNavInitial.label || readerNavInitial.text)}` : 'reader nav missing',
);
addCheck(
  'settings_nav_present',
  !!settingsNavInitial && settingsNavInitial.disabled !== true,
  settingsNavInitial ? `disabled=${settingsNavInitial.disabled} label=${JSON.stringify(settingsNavInitial.label || settingsNavInitial.text)}` : 'settings nav missing',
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
  aboutSub ? `about mentions 0.5.0=${aboutSub.settingsDetail.mentionsVersion} bodyTextLength=${aboutSub.bodyTextLength}` : 'no about subview',
);
addCheck(
  'settings_back_to_library',
  !!libraryAfterSettings && libraryAfterSettings.activeNav === 'library' && libraryAfterSettings.hasLibraryHeading === true && libraryReturnError === null,
  libraryAfterSettings ? `activeNav=${libraryAfterSettings.activeNav} hasLibraryHeading=${libraryAfterSettings.hasLibraryHeading} error=${libraryReturnError}` : `no snapshot (${libraryReturnError})`,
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
  'reader_nav_active_in_reader',
  !!readerView && readerView.activeNav === 'reader',
  readerView ? `activeNav=${readerView.activeNav} nav=${JSON.stringify((readerView.nav || []).map((n) => `${n.nav}:${n.active ? 'active' : n.disabled ? 'disabled' : 'idle'}`))}` : 'no reader snapshot',
);
addCheck(
  'reader_text_layer_rendered',
  !!readerView && readerView.reader.textSpans > 0,
  readerView ? `textSpans=${readerView.reader.textSpans} pages=${readerView.reader.pages}` : 'no reader snapshot',
);
addCheck(
  'left_rail_present_in_all_views',
  [settingsView, readerView, afterReload, finalView, narrow && narrow.reader, narrow && narrow.library]
    .filter(Boolean)
    .every((s) => s.navCount === 3),
  `navCounts=${JSON.stringify({ settings: settingsView && settingsView.navCount, reader: readerView && readerView.navCount, afterReload: afterReload && afterReload.navCount, final: finalView && finalView.navCount })}`,
);

addCheck(
  'selection_coords_found',
  !!selectionInfo && !selectionInfo.error && selectionInfo.selected.length > 0,
  selectionInfo ? `error=${selectionInfo.error || 'none'} selected=${JSON.stringify(selectionInfo.selected || '')} rectCount=${selectionInfo.rectCount}` : 'not attempted',
);
addCheck(
  'coach_card_appears_on_selection',
  !!coachOpen && coachOpen.coach.present === true,
  coachOpen ? `present=${coachOpen.coach.present} stage=${coachOpen.coach.stage} quote=${JSON.stringify(coachOpen.coach.quote)} error=${coachError}` : `no coach snapshot (${coachError})`,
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
  'no_auto_highlight_before_click',
  (() => {
    if (!beforeClick) return false;
    // v0.5 renders a status like "共 2 页 · 0 处高亮" even when nothing is
    // highlighted, so assert that the reported count is zero rather than
    // looking for the mere presence of the 处高亮 wording.
    const countMatch = String(beforeClick.reader.status || '').match(/(\d+)\s*处高亮/);
    const reportedCount = countMatch ? Number(countMatch[1]) : 0;
    return beforeClick.reader.highlightRects === 0 && reportedCount === 0;
  })(),
  beforeClick ? `highlightRects=${beforeClick.reader.highlightRects} status=${JSON.stringify(beforeClick.reader.status)} highlightState=${beforeClick.coach.highlightState}` : 'no pre-click snapshot',
);
addCheck(
  'highlight_button_available_after_selection',
  ['idle', 'saved'].includes(highlightStateAfterSelection || ''),
  `highlightState=${highlightStateAfterSelection} label=${beforeClick ? JSON.stringify(beforeClick.coach.highlightLabel) : 'n/a'}`,
);
addCheck(
  'highlight_saved_on_click',
  !!afterClick && afterClick.coach.highlightState === 'saved' && afterClick.coach.highlightPressed === 'true' && afterClick.reader.highlightRects >= 1,
  afterClick ? `state=${afterClick.coach.highlightState} ariaPressed=${afterClick.coach.highlightPressed} highlightRects=${afterClick.reader.highlightRects} status=${JSON.stringify(afterClick.reader.status)} error=${highlightSaveError}` : `no post-click snapshot (state=${highlightStateAfterSelection}, error=${highlightSaveError})`,
);
addCheck(
  'highlight_counted_once',
  !!afterClick && /1\s*处高亮/.test(afterClick.reader.status || ''),
  afterClick ? `status=${JSON.stringify(afterClick.reader.status)}` : 'no post-click snapshot',
);
addCheck(
  'coach_card_closes',
  coachClosed === true,
  `coachClosed=${coachClosed}`,
);
addCheck(
  'highlight_persisted_after_reload',
  persistedHighlightRects >= 1 && !!finalView && finalView.reader.highlightRects >= 1,
  `persistedHighlightRects=${persistedHighlightRects} finalRects=${finalView ? finalView.reader.highlightRects : 'n/a'} readerError=${reloadError}`,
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
  probe: 'app/scripts/release/v05-runtime-probe.mjs',
  cdp_port: port,
  target: { id: target.id, title: target.title, url: target.url, type: target.type },
  expected: { titles: expectTitles, width: expectWidth, height: expectHeight, narrowWidth, narrowHeight },
  fixture: { path: fixture, filename: path.basename(fixture), bytes: fixtureStat.size },
  checks,
  all_checks_passed: checks.every((c) => c.passed),
  errors: { exceptions, consoleErrors, logErrors },
  initial,
  settingsView,
  settingsSubviews,
  settingsViewError,
  libraryAfterSettings,
  libraryReturnError,
  afterImport,
  importError,
  readerView,
  readerError,
  selectionInfo,
  coachOpen,
  coachState,
  coachError,
  highlightStateAfterSelection,
  beforeClick,
  afterClick,
  highlightSaveError,
  coachClosed,
  afterReload,
  finalView,
  reloadError,
  persistedHighlightRects,
  narrow,
  narrowError,
  overflowSnaps,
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
console.log(`V05 RUNTIME PROBE: ${result.all_checks_passed ? 'PASS' : 'FAIL'} (${checks.filter((c) => c.passed).length}/${checks.length} checks)`);
ws.close();
process.exit(result.all_checks_passed ? 0 : 1);
