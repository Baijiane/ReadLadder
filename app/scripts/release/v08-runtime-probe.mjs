// v0.8 UI final runtime probe.
//
// Connects to the already-running production executable over WebView2's CDP
// endpoint (the launcher sets --remote-debugging-port), reloads the webview,
// and walks the final v0.8 experience:
//
//   fresh profile onboarding ("先连接你的 AI 服务", default model deepseek-flash)
//   -> set localStorage bypass + reload -> empty library
//      (sidebar main nav: 文献库 / 积累 only; 设置 gear at the bottom-left)
//   -> Settings (AI / 阅读 / 数据 / 关于) incl. 讲解显示方式 step <-> all toggle
//   -> 积累 (词汇本 / 句式本 empty states)
//   -> import app/fixtures/single-column.pdf via the hidden file input
//   -> reader (no sidebar) -> real mouse drag over the text layer
//   -> floating #selection-toolbar (#sel-underline / #sel-highlight / #sel-note)
//      with toggle on/off for underline + highlight and a note popover
//   -> 精读助手 panel in step mode: words only (no automatic sentence request;
//      fresh profile -> graceful "no provider configured" error)
//   -> Escape closes panel -> reload -> annotations still painted
//   -> all mode: selecting auto-requests sentence too
//   -> 全文翻译: reminder dialog -> "选择要翻译的页面" page picker (default none,
//      全选 / 清空 / 只译正文（跳过参考文献）), cost estimate, cancel = no partial
//      translation view; no bilingual mode / 查看原文
//   -> 900x650 narrow viewport overflow checks
//   -> v0.8 cobalt-blue theme checks: tokens, blue active nav, CTA contrast
//
// It also takes screenshots and writes runtime-probe.json.
//
// Usage (normally invoked by run-v08-runtime-probe.ps1):
//   node app/scripts/release/v08-runtime-probe.mjs --port 9342 \
//     --out-dir docs/evidence/v0.8-ui/package/runtime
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
  arg('out-dir', path.join(repoRoot, 'docs', 'evidence', 'v0.8-ui', 'package', 'runtime')),
);
const fixture = path.resolve(arg('fixture', path.join(repoRoot, 'app', 'fixtures', 'single-column.pdf')));
const expectTitles = arg('expect-titles', 'ReadLadder · 文献阅读与写作学习|ReadLadder')
  .split('|')
  .map((s) => s.trim())
  .filter(Boolean);
const expectVersion = arg('expect-version', '0.8.0');
const expectCobalt = String(arg('expect-cobalt', '#2448ff')).toLowerCase();
const expectCobaltStrong = String(arg('expect-cobalt-strong', '#1a37d6')).toLowerCase();
const expectCobaltDeep = String(arg('expect-cobalt-deep', '#1226a8')).toLowerCase();
const expectCobaltSoft = String(arg('expect-cobalt-soft', '#e9eeff')).toLowerCase();
const expectCobaltLine = String(arg('expect-cobalt-line', '#c6d2ff')).toLowerCase();
const expectCanvas = String(arg('expect-canvas', '#f5f7fb')).toLowerCase();
const expectYellow = String(arg('expect-yellow', '#ffd84d')).toLowerCase();
const expectDefaultModel = String(arg('expect-default-model', 'deepseek-flash')).toLowerCase();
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
    return !!document.querySelector('#onboarding-main') || document.querySelectorAll('[data-nav]').length >= 2;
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
  const mainNavEls = Array.from(document.querySelectorAll('nav[aria-label="主导航"] [data-nav]'));
  const mainNavIds = mainNavEls.map((b) => b.getAttribute('data-nav'));
  const gearEl = document.querySelector('#library-settings-button');
  const sideEl = document.querySelector('.v6-side');
  const gearRect = gearEl ? gearEl.getBoundingClientRect() : null;
  const sideRect = sideEl ? sideEl.getBoundingClientRect() : null;
  const gearInfo = gearEl ? {
    id: gearEl.id,
    nav: gearEl.getAttribute('data-nav'),
    label: gearEl.getAttribute('aria-label') || '',
    title: gearEl.getAttribute('title') || '',
    active: gearEl.getAttribute('aria-current') === 'page',
    inSidebar: !!gearEl.closest('.v6-side'),
    inBottom: !!gearEl.closest('.v6-side-bottom'),
    bottomGap: sideRect && gearRect ? Math.round(sideRect.bottom - gearRect.bottom) : null,
    bottomRatio: sideRect && sideRect.height > 0 && gearRect ? Math.round(((gearRect.top - sideRect.top) / sideRect.height) * 1000) / 1000 : null,
  } : null;
  const ctrl = (sel) => { const el = document.querySelector(sel); return el ? { present: true, checked: el.checked === true, pressed: el.getAttribute('aria-pressed'), disabled: el.disabled === true, label: (el.getAttribute('aria-label') || el.getAttribute('title') || norm(el)).slice(0, 60) } : { present: false }; };
  const tbEl = document.querySelector('#selection-toolbar');
  const tbRect = tbEl ? tbEl.getBoundingClientRect() : null;
  const tbBtn = (sel) => { const b = document.querySelector(sel); return b ? { present: true, pressed: b.getAttribute('aria-pressed'), label: b.getAttribute('aria-label') || b.getAttribute('title') || '', title: b.getAttribute('title') || '', disabled: b.disabled === true } : { present: false }; };
  const toolbar = tbEl ? {
    present: true,
    rect: { left: Math.round(tbRect.left), top: Math.round(tbRect.top), right: Math.round(tbRect.right), bottom: Math.round(tbRect.bottom), width: Math.round(tbRect.width), height: Math.round(tbRect.height) },
    inViewport: tbRect.left >= -1 && tbRect.top >= -1 && tbRect.right <= window.innerWidth + 1 && tbRect.bottom <= window.innerHeight + 1,
    underline: tbBtn('#sel-underline'),
    highlight: tbBtn('#sel-highlight'),
    note: tbBtn('#sel-note'),
  } : { present: false };
  const npEl = document.querySelector('#note-popover');
  const npInput = document.querySelector('#note-popover-input');
  const notePopover = npEl ? {
    present: true,
    text: norm(npEl).slice(0, 160),
    hasInput: !!npInput,
    inputValue: npInput ? String(npInput.value || '') : '',
    hasSave: !!document.querySelector('#note-popover-save'),
    hasDelete: !!document.querySelector('#note-popover-delete'),
    hasCancel: !!document.querySelector('#note-popover-cancel'),
  } : { present: false };
  const trDialogEl = document.querySelector('#translation-page-dialog') || Array.from(document.querySelectorAll('[role="dialog"], dialog')).find((d) => norm(d).includes('选择要翻译的页面') && d.querySelector('input[type="checkbox"]')) || null;
  const trChecks = trDialogEl ? Array.from(trDialogEl.querySelectorAll('input[type="checkbox"]')) : [];
  const trBtns = trDialogEl ? Array.from(trDialogEl.querySelectorAll('button')) : [];
  const translationDialog = trDialogEl ? {
    present: true,
    text: norm(trDialogEl).slice(0, 2000),
    checkboxCount: trChecks.length,
    checkedCount: trChecks.filter((c) => c.checked === true).length,
    checkboxes: trChecks.slice(0, 20).map((c) => ({ id: c.id || null, checked: c.checked === true, disabled: c.disabled === true, label: (c.closest('label') ? norm(c.closest('label')) : (c.getAttribute('aria-label') || '')).slice(0, 140) })),
    buttons: trBtns.slice(0, 20).map((b) => ({ id: b.id || null, text: norm(b).slice(0, 60), disabled: b.disabled === true, pressed: b.getAttribute('aria-pressed'), checked: b.getAttribute('aria-checked') })),
  } : { present: false };
  const brandEl = document.querySelector('.v6-side-brand');
  const brandImgEl = brandEl ? brandEl.querySelector('img, svg') : null;
  const brandImgRect = brandImgEl ? brandImgEl.getBoundingClientRect() : null;
  const brand = brandEl ? {
    present: true,
    text: norm(brandEl).slice(0, 80),
    ariaLabel: brandEl.getAttribute('aria-label') || '',
    isButton: brandEl.tagName.toLowerCase() === 'button' || brandEl.getAttribute('role') === 'button' || !!brandEl.closest('button, a, [role="button"]'),
    logoPresent: !!brandImgEl,
    logoTags: brandEl.querySelectorAll('img, svg').length,
    logoTag: brandImgEl ? brandImgEl.tagName.toLowerCase() : null,
    logoWidth: brandImgRect ? Math.round(brandImgRect.width) : null,
    logoHeight: brandImgRect ? Math.round(brandImgRect.height) : null,
    logoNaturalWidth: brandImgEl && brandImgEl.tagName.toLowerCase() === 'img' ? brandImgEl.naturalWidth : null,
    logoComplete: brandImgEl && brandImgEl.tagName.toLowerCase() === 'img' ? brandImgEl.complete === true : null,
  } : { present: false };
  const folderNewEl = document.querySelector('#folder-new-button');
  const folderNewButton = folderNewEl ? { present: true, text: norm(folderNewEl), ariaLabel: folderNewEl.getAttribute('aria-label') || '', title: folderNewEl.getAttribute('title') || '' } : { present: false };
  const heroEl = document.querySelector('#library-featured');
  const hero = heroEl ? {
    present: true,
    source: heroEl.getAttribute('data-hero-source') || null,
    text: norm(heroEl).slice(0, 300),
    title: norm(document.querySelector('#library-featured-title')),
    hasOpen: !!document.querySelector('#library-featured-open'),
    hasMeta: !!heroEl.querySelector('.v5-doc-meta, .v6-doc-meta, [data-doc-meta]'),
    hasKicker: /最近阅读|最新导入/.test(norm(heroEl)),
  } : { present: false };
  const trViewEl = document.querySelector('#translation-doc');
  const translationView = {
    present: !!trViewEl,
    bar: !!document.querySelector('#translation-bar'),
    barText: norm(document.querySelector('#translation-bar')).slice(0, 200),
    hasRangeButton: !!document.querySelector('#translation-range-button'),
    hasExitButton: !!document.querySelector('#tr-exit-button'),
    pages: document.querySelectorAll('.v8-tr-page').length,
    failedPages: document.querySelectorAll('.v8-tr-page-failed').length,
    blocks: document.querySelectorAll('.v8-tr-block').length,
    titleBlocks: document.querySelectorAll('.v8-tr-block-title').length,
    failedNote: norm(document.querySelector('.v8-tr-failed-note')).slice(0, 200),
    textHead: norm(trViewEl).slice(0, 300),
  };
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
    mainNavIds,
    mainNavCount: mainNavEls.length,
    settingsButton: gearInfo,
    brand,
    folderNewButton,
    hero,
    readingControls: { step: ctrl('#coach-mode-step'), all: ctrl('#coach-mode-all') },
    homeHeroControls: { recent: ctrl('#home-hero-recent'), newest: ctrl('#home-hero-newest') },
    homeHeroStorage: (() => { try { return window.localStorage.getItem('rr.v08.homeHero'); } catch (e) { return null; } })(),
    coachModeStorage: (() => { try { return window.localStorage.getItem('rr.v07.coachMode'); } catch (e) { return null; } })(),
    updatePill: (() => {
      const el = document.querySelector('#update-pill');
      if (!el) return { present: false };
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return {
        present: true,
        phase: el.getAttribute('data-update-phase'),
        label: norm(el),
        title: el.getAttribute('title') || el.getAttribute('aria-label') || '',
        disabled: el.disabled === true,
        inSideBottom: !!el.closest('.v6-side-bottom'),
        bg: st.backgroundColor,
        color: st.color,
        rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) },
      };
    })(),
    updateFeedStorage: (() => { try { return window.localStorage.getItem('rl.update.feedUrl'); } catch (e) { return null; } })(),
    toolbar,
    notePopover,
    translationDialog,
    translationView,
    reminderTitle: norm(document.querySelector('#translation-reminder-title')),
    ocrEstimate: norm(document.querySelector('#translation-ocr-estimate')),
    layoutFailedNote: norm(document.querySelector('#translation-layout-failed-note')),
    hasViewOriginalText: text.includes('查看原文'),
    hasBilingualButton: !!document.querySelector('#reader-mode-bilingual'),
    hasTranslationDoc: !!document.querySelector('#translation-doc'),
    dialogs: Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog')).map((d) => norm(d).slice(0, 160)).slice(0, 6),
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
      modelValue: (() => { const el = document.querySelector('#onboarding-model'); return el ? String(el.value || '') : ''; })(),
      modelPlaceholder: (() => { const el = document.querySelector('#onboarding-model'); return el ? String(el.getAttribute('placeholder') || '') : ''; })(),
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
      flash: norm(document.querySelector('#reader-flash')),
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
      sentenceButton: !!document.querySelector('#coach-sentence-button'),
      sentenceError: !!document.querySelector('#coach-sentence-error'),
      sentenceLoading: !!document.querySelector('#coach-sentence-loading'),
      sentenceRetry: !!document.querySelector('#coach-sentence-retry'),
      sentenceTranslation: norm(document.querySelector('[data-testid="coach-sentence-translation"]')).slice(0, 400),
      sentenceLabels: Array.from(document.querySelectorAll('[data-testid="coach-sentence-translation"] .v8-sentence-label')).map((e) => norm(e)).slice(0, 4),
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
      hasUpdateHeading: !!document.querySelector('#update-settings-heading'),
      updateHeadingText: norm(document.querySelector('#update-settings-heading')),
      hasUpdateFeedUrl: !!document.querySelector('#update-feed-url'),
      updateFeedUrlValue: (() => { const el = document.querySelector('#update-feed-url'); return el && 'value' in el ? String(el.value || '') : null; })(),
      updateFeedPlaceholder: (() => { const el = document.querySelector('#update-feed-url'); return el ? String(el.getAttribute('placeholder') || '') : null; })(),
      hasUpdateFeedSave: !!document.querySelector('#update-feed-save'),
      hasUpdateCheckNow: !!document.querySelector('#update-check-now'),
      hasUpdateCheckStatus: !!document.querySelector('#update-check-status'),
      updateCheckStatus: norm(document.querySelector('#update-check-status')),
      updateCheckStatusClass: (() => { const el = document.querySelector('#update-check-status'); return el ? String(el.className || '') : null; })(),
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
const skippedChecks = [];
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
  await evaluate(`(() => { localStorage.setItem('rr.v06.onboarding.done', '1'); localStorage.setItem('rr.v08.onboarding.done', '1'); localStorage.setItem('rl.update.feedUrl', 'http://127.0.0.1:9/readladder-update-feed.json'); return true; })()`);
  await cdp('Page.reload', { ignoreCache: false });
  await sleep(600);
  await waitFor(
    `(() => {
      const root = document.getElementById('root');
      return !!root && root.children.length > 0 && document.querySelectorAll('[data-nav]').length >= 2 && !!document.querySelector('#library-settings-button') && !!document.querySelector('#library-heading');
    })()`,
    40000,
    'library after onboarding bypass reload',
  );
  // The library starts in a loading state ("正在读取文献库…") while documents
  // and folders are fetched.  The v0.8 auto update-check runs concurrently, so
  // wait for the loading placeholder to clear and the empty state (or rows) to
  // render before taking the initial snapshot.
  await waitFor(
    `(() => {
      if (document.querySelector('.v5-library-loading')) return false;
      return !!document.querySelector('.v5-library-empty') || document.querySelectorAll('.v5-doc-row').length > 0;
    })()`,
    40000,
    'library data loaded (empty state or document rows)',
  );
  await sleep(600);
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
let readingMode = null;
let readingModeError = null;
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

// ---- About → 立即检查 (unreachable probe feed: graceful error, no pill) -----
let updateCheckNowSnap = null;
let updateCheckNowError = null;
try {
  const clickedCheck = await evaluate(`(() => { const b = document.querySelector('#update-check-now'); if (!b) return false; b.click(); return true; })()`);
  if (!clickedCheck) throw new Error('update-check-now button not found');
  await waitFor(
    `(() => { const s = document.querySelector('#update-check-status'); const t = s ? (s.innerText || '').trim() : ''; return t.indexOf('检查失败') === 0 || t.indexOf('已是最新') === 0 || t.indexOf('发现新版本') === 0; })()`,
    30000,
    'update check status after 立即检查 update-check-now',
  );
  await sleep(400);
  updateCheckNowSnap = await snapshot();
  noteOverflow('settings-about-update-check', updateCheckNowSnap);
  await takeShot('20b-settings-about-update-check.png');
} catch (error) {
  updateCheckNowError = String(error);
}

// ---- Settings 阅读 tab: 讲解显示方式 step <-> all -------------------------
try {
  if (settingsView && !settingsViewError) {
    const openedReading = await clickSettingsTab('reading');
    if (!openedReading) throw new Error('settings-tab-reading not found');
    await waitFor(
      `(() => { const t = document.querySelector('[data-settings-tab][aria-selected="true"]'); return !!t && t.getAttribute('data-settings-tab') === 'reading'; })()`,
      8000,
      'reading settings tab',
    );
    await sleep(500);
    const before = await snapshot();
    await takeShot('21-settings-reading-step.png');
    await evaluate(`(() => { const el = document.querySelector('#coach-mode-all'); if (!el) return false; el.click(); return true; })()`);
    await sleep(700);
    const afterAll = await snapshot();
    await takeShot('22-settings-reading-all.png');
    await evaluate(`(() => { const el = document.querySelector('#coach-mode-step'); if (!el) return false; el.click(); return true; })()`);
    await sleep(700);
    const afterStep = await snapshot();
    readingMode = { before, afterAll, afterStep };
  }
} catch (error) {
  readingModeError = String(error);
}

// ---- Settings 阅读 tab: 首页展示 hero source (最近阅读 / 最新导入) ----------
let heroMode = null;
let heroModeError = null;
try {
  if (settingsView && !settingsViewError) {
    const openedReading = await clickSettingsTab('reading');
    if (!openedReading) throw new Error('settings-tab-reading not found for home hero');
    await waitFor(
      `(() => { const t = document.querySelector('[data-settings-tab][aria-selected="true"]'); return !!t && t.getAttribute('data-settings-tab') === 'reading'; })()`,
      8000,
      'reading tab for home hero',
    );
    await sleep(500);
    const hBefore = await snapshot();
    const clickedNewest = await evaluate(`(() => { const el = document.querySelector('#home-hero-newest'); if (!el) return false; el.click(); return true; })()`);
    if (!clickedNewest) throw new Error('home-hero-newest not found');
    await sleep(600);
    const hNewest = await snapshot();
    await takeShot('23-settings-hero-newest.png');
    const clickedRecent = await evaluate(`(() => { const el = document.querySelector('#home-hero-recent'); if (!el) return false; el.click(); return true; })()`);
    if (!clickedRecent) throw new Error('home-hero-recent not found');
    await sleep(600);
    const hRecent = await snapshot();
    await takeShot('24-settings-hero-recent.png');
    const clickedNewestAgain = await evaluate(`(() => { const el = document.querySelector('#home-hero-newest'); if (!el) return false; el.click(); return true; })()`);
    if (!clickedNewestAgain) throw new Error('home-hero-newest second click not found');
    await sleep(600);
    const hNewestAgain = await snapshot();
    heroMode = { before: hBefore, afterNewest: hNewest, afterRecent: hRecent, afterNewestAgain: hNewestAgain };
  }
} catch (error) {
  heroModeError = String(error);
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

// ---- drag selection over the text layer -> floating toolbar + 精读助手 -----
let selectionInfo = null;
let stepOpen = null;
let stepReady = null;
let stepError = null;
let stepState = 'not-attempted';
let stepRetryPresent = null;
let underlineOn = null;
let underlineOff = null;
let highlightOn = null;
let highlightOff = null;
let highlightOn2 = null;
let noteOpen = null;
let noteSaved = null;
let noteError = null;
let toggleError = null;
let annotationsPanel = null;
let annotationsPanelError = null;
let panelClosed = false;
let afterReload = null;
let finalView = null;
let reloadError = null;
let persistedRects = 0;
let persistedUnderlineRects = 0;
let persistedHighlightRects = 0;
let persistedNoteRects = 0;
let persistedRows = 0;
let allModeSetup = null;
let allModeReady = null;
let allModeError = null;
let libraryAfterAllModeSetup = null;
let allModeState = 'not-attempted';
let translationBefore = null;
let translationReminder = null;
let translationReminderShown = null;
let pageDialog = null;
let pageDialogError = null;
let translationPlanBlocked = false;
let translationPlanError = null;
let pageDialogAfterAll = null;
let pageDialogAfterClear = null;
let pageDialogAfterBody = null;
let pageDialogAfterOne = null;
let translationCancel = null;
let translationCancelError = null;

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

async function dragSelectPassage() {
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
  if (coords.error) return coords;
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
  return coords;
}

async function waitToolbarAndCoach() {
  let seen = false;
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    seen = await evaluate(`!!document.querySelector('#selection-toolbar') && !!document.querySelector('#reader-panel') && !!document.querySelector('.v6-coach')`);
    if (seen) break;
  }
  return seen;
}

async function waitCoachState() {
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
    if (st !== 'loading' && st !== 'other') return st;
    await sleep(500);
  }
  return 'timeout';
}

async function clickSelBtn(id) {
  return evaluate(`(() => { const b = document.querySelector('#${id}'); if (!b || b.disabled) return false; b.click(); return true; })()`);
}

async function waitClassCount(cls, min) {
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    const n = await evaluate(`document.querySelectorAll('.annotation-rect.${cls}').length`);
    if (n >= min) return n;
  }
  return await evaluate(`document.querySelectorAll('.annotation-rect.${cls}').length`);
}

async function waitClassZero(cls) {
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    const n = await evaluate(`document.querySelectorAll('.annotation-rect.${cls}').length`);
    if (n === 0) return true;
  }
  return false;
}

async function clickTranslationDialogButton(pattern) {
  return evaluate(`(() => {
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const d = document.querySelector('#translation-page-dialog') || Array.from(document.querySelectorAll('[role="dialog"], dialog')).find((x) => norm(x.innerText).includes('选择要翻译的页面') && x.querySelector('input[type="checkbox"]'));
    if (!d) return 'no-dialog';
    const re = new RegExp(${JSON.stringify(pattern)});
    const b = Array.from(d.querySelectorAll('button')).find((x) => re.test(norm(x.innerText)) || re.test(x.getAttribute('aria-label') || '') || re.test(x.id || ''));
    if (!b) return 'no-button';
    if (b.disabled) return 'disabled';
    b.click();
    return 'clicked:' + (norm(b.innerText) || b.id || '');
  })()`);
}

// ---- Phase A: first selection, step mode (default) -------------------------
try {
  if (readerView && !readerError) {
    selectionInfo = await dragSelectPassage();
    if (selectionInfo.error) throw new Error(selectionInfo.error);
    const seen = await waitToolbarAndCoach();
    await sleep(400);
    stepOpen = await snapshot();
    noteOverflow('selection-toolbar-open', stepOpen);
    await takeShot('50-selection-toolbar.png');
    if (!seen) throw new Error('floating toolbar / coach panel did not appear after selection');
    stepState = await waitCoachState();
    stepRetryPresent = await evaluate(`!!document.querySelector('#coach-retry')`);
    await sleep(400);
    stepReady = await snapshot();
    noteOverflow('coach-step-ready', stepReady);
    await takeShot('51-coach-step.png');
  }
} catch (error) {
  stepError = String(error);
}

// ---- Phase B: floating toolbar toggles + note popover ----------------------
try {
  if (stepReady && stepReady.toolbar.present) {
    let clicked = await clickSelBtn('sel-underline');
    if (!clicked) throw new Error('sel-underline not clickable');
    await waitClassCount('annotation-underline', 1);
    await sleep(600);
    underlineOn = await snapshot();
    noteOverflow('underline-on', underlineOn);
    await takeShot('52-underline-on.png');

    clicked = await clickSelBtn('sel-underline');
    if (!clicked) throw new Error('sel-underline second click not possible');
    await waitClassZero('annotation-underline');
    await sleep(600);
    underlineOff = await snapshot();
    await takeShot('53-underline-off.png');

    clicked = await clickSelBtn('sel-highlight');
    if (!clicked) throw new Error('sel-highlight not clickable');
    await waitClassCount('annotation-highlight', 1);
    await sleep(600);
    highlightOn = await snapshot();
    noteOverflow('highlight-on', highlightOn);
    await takeShot('54-highlight-on.png');

    clicked = await clickSelBtn('sel-highlight');
    if (!clicked) throw new Error('sel-highlight second click not possible');
    await waitClassZero('annotation-highlight');
    await sleep(600);
    highlightOff = await snapshot();
    await takeShot('55-highlight-off.png');

    clicked = await clickSelBtn('sel-highlight');
    if (!clicked) throw new Error('sel-highlight third click not possible');
    await waitClassCount('annotation-highlight', 1);
    await sleep(600);
    highlightOn2 = await snapshot();
    noteOverflow('highlight-on-again', highlightOn2);
    await takeShot('56-highlight-on-again.png');

    clicked = await clickSelBtn('sel-note');
    if (!clicked) throw new Error('sel-note not clickable');
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      if (await evaluate(`!!document.querySelector('#note-popover')`)) break;
    }
    await sleep(500);
    noteOpen = await snapshot();
    await takeShot('57-note-popover.png');
    await evaluate(`(() => {
      const ta = document.querySelector('#note-popover-input');
      if (!ta) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'Probe note: key claim worth re-reading.');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(500);
    const noteTyped = await snapshot();
    await evaluate(`(() => { const b = document.querySelector('#note-popover-save'); if (!b || b.disabled) return false; b.click(); return true; })()`);
    for (let i = 0; i < 80; i++) {
      await sleep(250);
      const ok = await evaluate(`(!document.querySelector('#note-popover')) && document.querySelectorAll('.annotation-rect.annotation-note').length >= 1`);
      if (ok) break;
    }
    await sleep(700);
    noteSaved = await snapshot();
    noteSaved.noteTyped = noteTyped.notePopover;
    noteOverflow('note-saved', noteSaved);
    await takeShot('58-note-saved.png');
  }
} catch (error) {
  noteError = String(error);
  toggleError = String(error);
}

// ---- annotations tab lists rows; Escape closes the panel ------------------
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
  await takeShot('59-annotations-panel.png');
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
  await takeShot('60-reader-after-panel.png');
} catch (error) {
  stepError = stepError ? `${stepError}; ${error}` : String(error);
}

// ---- reload: saved annotations must still be painted ---------------------
try {
  await cdp('Page.reload', { ignoreCache: false });
  await sleep(600);
  await waitFor(
    `(() => { const root = document.getElementById('root'); return !!root && root.children.length > 0 && document.querySelectorAll('[data-nav]').length >= 2; })()`,
    40000,
    'app hydration after reload',
  );
  await sleep(1500);
  for (let i = 0; i < 25; i++) {
    if (await evaluate(`!!document.querySelector('#library-featured')`)) break;
    await sleep(300);
  }
  await sleep(200);
  afterReload = await snapshot();
  noteOverflow('after-reload-library', afterReload);
  await takeShot('61-after-reload-library.png');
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
  persistedNoteRects = await evaluate(`document.querySelectorAll('.annotation-rect.annotation-note').length`);
  persistedRows = await evaluate(`document.querySelectorAll('[data-annotation-row]').length`);
  finalView = await snapshot();
  noteOverflow('final-after-reload-reader', finalView);
  await takeShot('62-after-reload-reader.png');
} catch (error) {
  reloadError = String(error);
}

// ---- all mode: selecting auto-requests words + sentence ------------------
try {
  await evaluate(`document.querySelector('#reader-back')?.click()`);
  await waitFor(`!!document.querySelector('#library-heading')`, 10000, 'library before all-mode setup');
  const openedAll = await clickNav('settings');
  if (!openedAll) throw new Error('settings gear not found for all-mode setup');
  await waitFor(`!!document.querySelector('#settings-heading')`, 10000, 'settings for all-mode setup');
  await sleep(400);
  const clickedRead = await clickSettingsTab('reading');
  if (!clickedRead) throw new Error('reading tab not found for all-mode setup');
  await waitFor(`(() => { const t = document.querySelector('[data-settings-tab][aria-selected="true"]'); return !!t && t.getAttribute('data-settings-tab') === 'reading'; })()`, 8000, 'reading tab for all-mode');
  await sleep(500);
  const clickedAll = await evaluate(`(() => { const el = document.querySelector('#coach-mode-all'); if (!el) return false; el.click(); return true; })()`);
  if (!clickedAll) throw new Error('coach-mode-all not found');
  await sleep(500);
  allModeSetup = await snapshot();
  await takeShot('70-settings-all-mode.png');
  const clickedHeroRecent = await evaluate(`(() => { const el = document.querySelector('#home-hero-recent'); if (!el) return false; el.click(); return true; })()`);
  if (!clickedHeroRecent) throw new Error('home-hero-recent not found in all-mode setup');
  await sleep(600);

  await clickNav('library');
  await waitFor(`!!document.querySelector('#library-heading')`, 10000, 'library before all-mode reader');
  await sleep(400);
  libraryAfterAllModeSetup = await snapshot();
  noteOverflow('library-after-all-mode-setup', libraryAfterAllModeSetup);
  await takeShot('70b-library-hero-recent.png');
  const rows = await evaluate(`document.querySelectorAll('.v5-doc-row').length`);
  if (rows < 1) throw new Error('no doc row after all-mode setup');
  await evaluate(`document.querySelector('.v5-doc-row')?.click()`);
  await waitFor(`!!document.querySelector('#reader-heading')`, 30000, 'reader after all-mode setup');
  await waitFor(`document.querySelectorAll('.textLayer span').length >= 1`, 40000, 'text layer after all-mode setup');
  await sleep(800);

  const sel2 = await dragSelectPassage();
  if (sel2.error) throw new Error('all-mode selection: ' + sel2.error);
  await waitToolbarAndCoach();
  for (let i = 0; i < 80; i++) {
    await sleep(500);
    allModeState = await evaluate(`(() => {
      const c = document.querySelector('.v6-coach');
      if (!c) return 'gone';
      if (c.querySelector('#coach-sentence-error')) return 'sentence-error';
      if (c.querySelector('#coach-sentence')) return 'sentence-ready';
      if (c.querySelector('#coach-no-words')) return 'no-words';
      if (c.querySelector('#coach-error')) return 'error';
      if (c.querySelector('#coach-words')) return 'words';
      if (c.querySelector('#coach-sentence-loading')) return 'sentence-loading';
      if (c.querySelector('#coach-loading')) return 'loading';
      return 'other';
    })()`);
    if (['sentence-error', 'sentence-ready', 'no-words'].includes(allModeState)) break;
  }
  await sleep(600);
  allModeReady = await snapshot();
  noteOverflow('all-mode-ready', allModeReady);
  await takeShot('71-all-mode-result.png');
} catch (error) {
  allModeError = String(error);
}

// ---- translation: reminder -> page picker (选择要翻译的页面) -> cancel ----
try {
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(500);
  if (await evaluate(`!!document.querySelector('#reader-panel')`)) {
    await evaluate(`document.querySelector('#reader-panel-close')?.click()`);
    await sleep(400);
  }
  await sleep(300);
  translationBefore = await snapshot();
  await takeShot('72-reader-before-translate.png');

  const clickedTranslate = await evaluate(`(() => { const b = document.querySelector('#reader-translate-button'); if (!b || b.disabled) return false; b.click(); return true; })()`);
  if (!clickedTranslate) throw new Error('reader-translate-button not clickable');
  await sleep(700);
  translationReminder = await snapshot();
  translationReminderShown = translationReminder.dialogs.length >= 1 || translationReminder.translationDialog.present === true;
  await takeShot('73-translation-reminder.png');

  const reminderConfirmClicked = await evaluate(`(() => { const b = document.querySelector('#translation-reminder-confirm'); if (!b || b.disabled) return false; b.click(); return true; })()`);
  if (!reminderConfirmClicked) throw new Error('translation-reminder-confirm not clickable');
  let dialogSeen = false;
  let planErrorSeen = false;
  for (let i = 0; i < 120; i++) {
    await sleep(250);
    const trState = await evaluate(`(() => ({ page: !!document.querySelector('#translation-page-dialog') && !!document.querySelector('#translation-page-dialog input[type="checkbox"]'), error: !!document.querySelector('#translation-error-dialog') || !!document.querySelector('#translation-unsupported-dialog') }))()`);
    if (trState && trState.page) { dialogSeen = true; break; }
    if (trState && trState.error) { planErrorSeen = true; break; }
  }
  await sleep(500);
  pageDialog = await snapshot();
  noteOverflow('translation-page-dialog', pageDialog);
  await takeShot('74-translation-page-dialog.png');
  if (!dialogSeen && planErrorSeen) {
    // A fresh isolated profile has no provider/OCR credentials, so the layout
    // translation plan cannot succeed and the page picker is unreachable.
    // Record the graceful error-dialog path; the page-picker checks are
    // reported as skipped (not passed) below.
    translationPlanBlocked = true;
    translationPlanError = pageDialog;
    await evaluate(`(() => { const b = document.querySelector('#translation-error-cancel') || document.querySelector('#translation-unsupported-close'); if (b) { b.click(); return true; } return false; })()`);
    await sleep(600);
    translationCancel = await snapshot();
    await takeShot('78-translation-cancelled.png');
  } else {
    if (!dialogSeen) throw new Error('translation page dialog did not open');

    await clickTranslationDialogButton('全选');
    await sleep(600);
    pageDialogAfterAll = await snapshot();
    await takeShot('75-translation-page-all.png');

    await clickTranslationDialogButton('清空');
    await sleep(600);
    pageDialogAfterClear = await snapshot();

    await clickTranslationDialogButton('只译正文|跳过参考文献');
    await sleep(600);
    pageDialogAfterBody = await snapshot();
    await takeShot('76-translation-page-body.png');

    await clickTranslationDialogButton('清空');
    await sleep(400);
    await evaluate(`(() => {
      const d = document.querySelector('#translation-page-dialog');
      if (!d) return false;
      const c = d.querySelector('input[type="checkbox"]');
      if (!c) return false;
      c.click();
      return true;
    })()`);
    await sleep(600);
    pageDialogAfterOne = await snapshot();
    await takeShot('77-translation-page-one.png');

    const cancelled = await clickTranslationDialogButton('取消|关闭');
    if (!String(cancelled).startsWith('clicked')) throw new Error('cancel button: ' + cancelled);
    await sleep(800);
    translationCancel = await snapshot();
    await takeShot('78-translation-cancelled.png');
  }
} catch (error) {
  translationCancelError = String(error);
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
addCheck(
  'onboarding_default_model',
  !!firstBoot && (String(firstBoot.onboarding.modelValue || '').toLowerCase() === expectDefaultModel || String(firstBoot.onboarding.modelPlaceholder || '').toLowerCase().includes(expectDefaultModel)),
  firstBoot ? `modelValue=${JSON.stringify(firstBoot.onboarding.modelValue)} placeholder=${JSON.stringify(firstBoot.onboarding.modelPlaceholder)} expect=${expectDefaultModel}` : 'no first boot snapshot',
);
addCheck('document_title', !!initial && expectTitles.includes(initial.title), `document.title=${JSON.stringify(initial && initial.title)} accepted=${JSON.stringify(expectTitles)}`);
addCheck(
  'window_size',
  !!initial && initial.innerWidth === expectWidth && initial.innerHeight === expectHeight,
  initial ? `innerWidth=${initial.innerWidth} innerHeight=${initial.innerHeight} expect=${expectWidth}x${expectHeight} dpr=${initial.dpr}` : 'no initial snapshot',
);
addCheck('app_hydrated', !!initial && initial.rootChildren > 0 && initial.mainNavCount === 2 && !!initial.settingsButton, initial ? `rootChildren=${initial.rootChildren} mainNavCount=${initial.mainNavCount} settingsButton=${!!initial.settingsButton} bypassError=${bypassError}` : `no initial snapshot (${bypassError})`);
const mainNavIds = initial ? initial.mainNavIds || [] : [];
addCheck(
  'sidebar_main_nav_excludes_settings',
  mainNavIds.length === 2 && mainNavIds[0] === 'library' && mainNavIds[1] === 'learn',
  `main nav ids=${JSON.stringify(mainNavIds)} (settings moved out of the main nav)`,
);
addCheck(
  'settings_gear_at_sidebar_bottom',
  !!initial && !!initial.settingsButton && initial.settingsButton.id === 'library-settings-button' && initial.settingsButton.nav === 'settings' &&
    (initial.settingsButton.label || '').includes('设置') && initial.settingsButton.inBottom === true && initial.settingsButton.active === false &&
    initial.settingsButton.bottomGap !== null && initial.settingsButton.bottomGap <= 120 && initial.settingsButton.bottomRatio >= 0.6,
  initial && initial.settingsButton
    ? `id=${initial.settingsButton.id} nav=${initial.settingsButton.nav} label=${JSON.stringify(initial.settingsButton.label)} inBottom=${initial.settingsButton.inBottom} bottomGap=${initial.settingsButton.bottomGap} bottomRatio=${initial.settingsButton.bottomRatio} active=${initial.settingsButton.active}`
    : 'no settings gear snapshot',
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
  !!settingsView && settingsView.activeNav === 'settings' && settingsView.hasSettingsHeading === true && !!settingsView.settingsButton && settingsView.settingsButton.active === true && settingsViewError === null,
  settingsView ? `activeNav=${settingsView.activeNav} hasSettingsHeading=${settingsView.hasSettingsHeading} gearActive=${settingsView.settingsButton && settingsView.settingsButton.active} error=${settingsViewError}` : `no settings snapshot (${settingsViewError})`,
);
const tabIdsSeen = settingsView ? settingsView.tabIds || [] : [];
addCheck(
  'settings_tabs_exact',
  tabIdsSeen.length === 4 && ['ai', 'reading', 'data', 'about'].every((id, i) => tabIdsSeen[i] === id),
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
const updateFeedDefault = 'https://api.github.com/repos/Baijiane/ReadLadder/releases/latest';
const updateFeedProbe = 'http://127.0.0.1:9/readladder-update-feed.json';
addCheck(
  'settings_about_update_controls',
  !!aboutSub && aboutSub.settingsDetail.hasUpdateHeading === true && String(aboutSub.settingsDetail.updateHeadingText || '').indexOf('自动检查更新') >= 0 && aboutSub.settingsDetail.hasUpdateFeedUrl === true && aboutSub.settingsDetail.hasUpdateFeedSave === true && aboutSub.settingsDetail.hasUpdateCheckNow === true && aboutSub.settingsDetail.hasUpdateCheckStatus === true,
  aboutSub ? `heading=${JSON.stringify(aboutSub.settingsDetail.updateHeadingText)} feedUrl=${aboutSub.settingsDetail.hasUpdateFeedUrl} save=${aboutSub.settingsDetail.hasUpdateFeedSave} checkNow=${aboutSub.settingsDetail.hasUpdateCheckNow} status=${aboutSub.settingsDetail.hasUpdateCheckStatus}` : 'no about subview',
);
addCheck(
  'update_feed_default_and_probe_override',
  !!aboutSub && aboutSub.settingsDetail.updateFeedPlaceholder === updateFeedDefault && aboutSub.settingsDetail.updateFeedUrlValue === updateFeedProbe && aboutSub.updateFeedStorage === updateFeedProbe,
  aboutSub ? `placeholder=${JSON.stringify(aboutSub.settingsDetail.updateFeedPlaceholder)} value=${JSON.stringify(aboutSub.settingsDetail.updateFeedUrlValue)} storage=${JSON.stringify(aboutSub.updateFeedStorage)}` : 'no about subview',
);
addCheck(
  'update_check_now_unreachable_feed_is_graceful',
  !!updateCheckNowSnap && typeof updateCheckNowSnap.settingsDetail.updateCheckStatus === 'string' && updateCheckNowSnap.settingsDetail.updateCheckStatus.indexOf('检查失败') === 0 && updateCheckNowSnap.updatePill.present === false,
  updateCheckNowSnap ? `status=${JSON.stringify(updateCheckNowSnap.settingsDetail.updateCheckStatus)} pill=${updateCheckNowSnap.updatePill.present} error=${updateCheckNowError}` : `no update-check snapshot (error=${updateCheckNowError})`,
);
const updatePillSnaps = [firstBoot, initial, settingsView, afterReload, finalView].filter(Boolean);
const updatePillSeen = updatePillSnaps.filter((s) => s.updatePill && s.updatePill.present === true).length;
addCheck(
  'no_update_pill_when_feed_unreachable',
  updatePillSnaps.length >= 3 && updatePillSeen === 0,
  `snapshots=${updatePillSnaps.length} pillSeen=${updatePillSeen} feed=${JSON.stringify(initial ? initial.updateFeedStorage : null)}`,
);
const readingBefore = readingMode ? readingMode.before : null;
const readingAll = readingMode ? readingMode.afterAll : null;
const readingStep = readingMode ? readingMode.afterStep : null;
addCheck(
  'settings_reading_controls_present',
  !!readingBefore && readingBefore.readingControls.step.present === true && readingBefore.readingControls.all.present === true &&
    readingBefore.readingControls.step.checked === true && readingBefore.readingControls.all.checked === false &&
    readingBefore.coachModeStorage !== 'all',
  readingBefore ? `step=${JSON.stringify(readingBefore.readingControls.step)} all=${JSON.stringify(readingBefore.readingControls.all)} storage=${JSON.stringify(readingBefore.coachModeStorage)} error=${readingModeError}` : `no reading snapshot (${readingModeError})`,
);
addCheck(
  'coach_mode_all_toggle',
  !!readingAll && readingAll.readingControls.all.checked === true && readingAll.readingControls.step.checked === false && readingAll.coachModeStorage === 'all',
  readingAll ? `allChecked=${readingAll.readingControls.all.checked} stepChecked=${readingAll.readingControls.step.checked} storage=${JSON.stringify(readingAll.coachModeStorage)}` : 'no after-all snapshot',
);
addCheck(
  'coach_mode_step_toggle',
  !!readingStep && readingStep.readingControls.step.checked === true && readingStep.readingControls.all.checked === false && readingStep.coachModeStorage === 'step',
  readingStep ? `stepChecked=${readingStep.readingControls.step.checked} allChecked=${readingStep.readingControls.all.checked} storage=${JSON.stringify(readingStep.coachModeStorage)}` : 'no after-step snapshot',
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
  'selection_toolbar_appears',
  !!stepOpen && stepOpen.toolbar.present === true && stepError === null,
  stepOpen ? `toolbar=${JSON.stringify(stepOpen.toolbar.rect || null)} present=${stepOpen.toolbar.present} error=${stepError}` : `no step snapshot (${stepError})`,
);
addCheck(
  'selection_toolbar_three_buttons',
  !!stepOpen && stepOpen.toolbar.present === true && stepOpen.toolbar.underline.present === true && stepOpen.toolbar.highlight.present === true && stepOpen.toolbar.note.present === true,
  stepOpen ? `underline=${JSON.stringify(stepOpen.toolbar.underline)} highlight=${JSON.stringify(stepOpen.toolbar.highlight)} note=${JSON.stringify(stepOpen.toolbar.note)}` : 'no step snapshot',
);
addCheck(
  'selection_toolbar_in_viewport',
  !!stepOpen && stepOpen.toolbar.present === true && stepOpen.toolbar.inViewport === true,
  stepOpen ? `inViewport=${stepOpen.toolbar.inViewport} rect=${JSON.stringify(stepOpen.toolbar.rect || null)} viewport=${stepOpen.innerWidth}x${stepOpen.innerHeight}` : 'no step snapshot',
);
addCheck(
  'coach_panel_appears_on_selection',
  !!stepOpen && stepOpen.coach.present === true && stepOpen.reader.panelOpen === true,
  stepOpen ? `present=${stepOpen.coach.present} panelOpen=${stepOpen.reader.panelOpen} stage=${stepOpen.coach.stage} quote=${JSON.stringify(stepOpen.coach.quote)} error=${stepError}` : `no coach snapshot (${stepError})`,
);
const stepSnap = stepReady || stepOpen || null;
addCheck(
  'coach_quote_matches_selection',
  !!stepSnap && /Careful readers distinguish/i.test(stepSnap.coach.quote || stepSnap.coach.textHead || ''),
  stepSnap ? `quote=${JSON.stringify(stepSnap.coach.quote)}` : 'no coach snapshot',
);
addCheck(
  'coach_state_resolved',
  ['error', 'words', 'no-words', 'too-long'].includes(stepState),
  `coachState=${stepState} (fresh profile with no provider configured is expected to be "error")`,
);
addCheck(
  'coach_error_is_graceful',
  stepState !== 'error' || !!(stepSnap && stepSnap.coach.error && stepRetryPresent === true),
  stepState === 'error' ? `error=${JSON.stringify((stepSnap && stepSnap.coach.error || '').slice(0, 120))} retry=${stepRetryPresent}` : `state=${stepState}`,
);
addCheck(
  'step_mode_does_not_auto_request_sentence',
  !!stepReady && stepReady.coach.sentenceError === false && stepReady.coach.sentenceLoading === false && stepReady.coach.sentence === false,
  stepReady ? `sentenceError=${stepReady.coach.sentenceError} sentenceLoading=${stepReady.coach.sentenceLoading} sentence=${stepReady.coach.sentence}` : 'no step-ready snapshot',
);
addCheck(
  'toolbar_initially_unpressed',
  !!stepReady && stepReady.toolbar.underline.pressed !== 'true' && stepReady.toolbar.highlight.pressed !== 'true',
  stepReady ? `underlinePpressed=${JSON.stringify(stepReady.toolbar.underline.pressed)} highlightPressed=${JSON.stringify(stepReady.toolbar.highlight.pressed)}` : 'no step-ready snapshot',
);
addCheck(
  'no_auto_annotation_on_selection',
  (() => {
    if (!stepReady) return false;
    const m = String(stepReady.reader.status || '').match(/(\d+)\s*处标注/);
    const count = m ? Number(m[1]) : 0;
    return stepReady.reader.annotationRects === 0 && count === 0;
  })(),
  stepReady ? `annotationRects=${stepReady.reader.annotationRects} status=${JSON.stringify(stepReady.reader.status)} notesCount=${JSON.stringify(stepReady.reader.notesCount)}` : 'no step-ready snapshot',
);
addCheck(
  'underline_toggle_on',
  !!underlineOn && underlineOn.reader.underlineRects >= 1 && underlineOn.reader.annotationRects === 1 && underlineOn.toolbar.underline.pressed === 'true' && /1\s*处标注/.test(underlineOn.reader.status || ''),
  underlineOn ? `underlineRects=${underlineOn.reader.underlineRects} annotations=${underlineOn.reader.annotationRects} pressed=${JSON.stringify(underlineOn.toolbar.underline.pressed)} status=${JSON.stringify(underlineOn.reader.status)} flash=${JSON.stringify(underlineOn.reader.flash)} error=${noteError}` : `no underline-on snapshot (${noteError})`,
);
addCheck(
  'underline_toggle_off',
  !!underlineOff && underlineOff.reader.underlineRects === 0 && underlineOff.reader.annotationRects === 0 && underlineOff.toolbar.underline.pressed !== 'true' && /0\s*处标注/.test(underlineOff.reader.status || ''),
  underlineOff ? `underlineRects=${underlineOff.reader.underlineRects} annotations=${underlineOff.reader.annotationRects} pressed=${JSON.stringify(underlineOff.toolbar.underline.pressed)} status=${JSON.stringify(underlineOff.reader.status)} flash=${JSON.stringify(underlineOff.reader.flash)}` : 'no underline-off snapshot',
);
addCheck(
  'highlight_toggle_on',
  !!highlightOn && highlightOn.reader.highlightRects >= 1 && highlightOn.reader.annotationRects === 1 && highlightOn.toolbar.highlight.pressed === 'true' && /1\s*处标注/.test(highlightOn.reader.status || ''),
  highlightOn ? `highlightRects=${highlightOn.reader.highlightRects} annotations=${highlightOn.reader.annotationRects} pressed=${JSON.stringify(highlightOn.toolbar.highlight.pressed)} status=${JSON.stringify(highlightOn.reader.status)}` : 'no highlight-on snapshot',
);
addCheck(
  'highlight_toggle_off',
  !!highlightOff && highlightOff.reader.highlightRects === 0 && highlightOff.reader.annotationRects === 0 && highlightOff.toolbar.highlight.pressed !== 'true',
  highlightOff ? `highlightRects=${highlightOff.reader.highlightRects} annotations=${highlightOff.reader.annotationRects} pressed=${JSON.stringify(highlightOff.toolbar.highlight.pressed)} status=${JSON.stringify(highlightOff.reader.status)}` : 'no highlight-off snapshot',
);
addCheck(
  'highlight_toggle_on_again',
  !!highlightOn2 && highlightOn2.reader.highlightRects >= 1 && highlightOn2.reader.annotationRects === 1 && highlightOn2.toolbar.highlight.pressed === 'true',
  highlightOn2 ? `highlightRects=${highlightOn2.reader.highlightRects} annotations=${highlightOn2.reader.annotationRects} pressed=${JSON.stringify(highlightOn2.toolbar.highlight.pressed)} status=${JSON.stringify(highlightOn2.reader.status)}` : 'no highlight-on-again snapshot',
);
addCheck(
  'note_popover_opens',
  !!noteOpen && noteOpen.notePopover.present === true && noteOpen.notePopover.hasInput === true && /Probe note/.test(noteOpen.notePopover.inputValue || '') === false,
  noteOpen ? `present=${noteOpen.notePopover.present} hasInput=${noteOpen.notePopover.hasInput} hasSave=${noteOpen.notePopover.hasSave} text=${JSON.stringify(noteOpen.notePopover.text)}` : 'no note popover snapshot',
);
addCheck(
  'note_saved',
  !!noteSaved && noteSaved.reader.noteRects >= 1 && noteSaved.reader.annotationRects >= 2 && noteSaved.notePopover.present === false && /2\s*处标注/.test(noteSaved.reader.status || ''),
  noteSaved ? `noteRects=${noteSaved.reader.noteRects} annotations=${noteSaved.reader.annotationRects} status=${JSON.stringify(noteSaved.reader.status)} flash=${JSON.stringify(noteSaved.reader.flash)} popover=${noteSaved.notePopover.present} error=${noteError}` : `no note-saved snapshot (${noteError})`,
);
addCheck(
  'annotation_panel_rows',
  !!annotationsPanel && annotationsPanel.reader.panelTabActive === 'annotations' && annotationsPanel.reader.annotationRows >= 2,
  annotationsPanel ? `panelTabActive=${annotationsPanel.reader.panelTabActive} annotationRows=${annotationsPanel.reader.annotationRows} error=${annotationsPanelError}` : `no annotations panel snapshot (error=${annotationsPanelError || 'none'})`,
);
addCheck('panel_closed_after_escape', panelClosed === true, `panelClosed=${panelClosed}`);
addCheck(
  'annotations_persisted_after_reload',
  persistedRects >= 2 && persistedHighlightRects >= 1 && persistedNoteRects >= 1 && persistedUnderlineRects === 0 && !!finalView && finalView.reader.annotationRects >= 2 && /2\s*处标注/.test(finalView.reader.status || ''),
  `persistedRects=${persistedRects} underline=${persistedUnderlineRects} highlight=${persistedHighlightRects} note=${persistedNoteRects} rows=${persistedRows} finalStatus=${JSON.stringify(finalView && finalView.reader.status)} readerError=${reloadError}`,
);
addCheck(
  'all_mode_toggle_before_selection',
  !!allModeSetup && allModeSetup.readingControls.all.checked === true && allModeSetup.coachModeStorage === 'all',
  allModeSetup ? `allChecked=${allModeSetup.readingControls.all.checked} storage=${JSON.stringify(allModeSetup.coachModeStorage)} error=${allModeError}` : `no all-mode setup snapshot (${allModeError})`,
);
addCheck(
  'all_mode_auto_requests_sentence',
  !!allModeReady && ['sentence-error', 'sentence-ready'].includes(allModeState) && (allModeReady.coach.sentenceError === true || allModeReady.coach.sentence === true) && allModeReady.coach.sentenceLoading === false,
  allModeReady ? `state=${allModeState} sentenceError=${allModeReady.coach.sentenceError} sentence=${allModeReady.coach.sentence} sentenceLoading=${allModeReady.coach.sentenceLoading} sentenceButton=${allModeReady.coach.sentenceButton} error=${allModeError}` : `no all-mode snapshot (${allModeError})`,
);
addCheck(
  'translation_reminder_shown',
  translationReminderShown === true && !!translationReminder && translationReminder.translationDialog.present === false,
  translationReminder ? `dialogs=${JSON.stringify(translationReminder.dialogs)} pageDialog=${translationReminder.translationDialog.present}` : `no reminder snapshot (${translationCancelError})`,
);
const trPageReached = !!pageDialog && pageDialog.translationDialog.present === true;
const trSkipReason = translationPlanBlocked === true ? 'not applicable: fresh isolated profile has no provider/OCR; translation plan failed before the page picker (error-dialog path checked separately)' : null;
const pageDialogText = pageDialog && pageDialog.translationDialog && typeof pageDialog.translationDialog.text === 'string' ? pageDialog.translationDialog.text : '';
function addPagePickerCheck(id, passed, detail) {
  if (trSkipReason) { skippedChecks.push({ id, reason: trSkipReason }); return; }
  addCheck(id, passed, detail);
}
if (translationPlanBlocked === true) {
  addCheck(
    'translation_plan_error_graceful',
    !!translationPlanError && translationPlanError.hasReaderHeading === true && translationPlanError.hasTranslationDoc === false && translationPlanError.dialogs.length >= 1,
    translationPlanError ? `dialogs=${JSON.stringify(translationPlanError.dialogs)} hasReaderHeading=${translationPlanError.hasReaderHeading} hasTranslationDoc=${translationPlanError.hasTranslationDoc}` : 'no error snapshot',
  );
  addCheck(
    'translation_error_dialog_dismissed',
    !!translationCancel && translationCancel.hasReaderHeading === true && translationCancel.hasTranslationDoc === false && translationCancel.dialogs.length === 0,
    translationCancel ? `dialogs=${JSON.stringify(translationCancel.dialogs)} hasReaderHeading=${translationCancel.hasReaderHeading} translated=${translationCancel.hasTranslationDoc}` : 'no dismiss snapshot',
  );
}
addPagePickerCheck(
  'translation_page_dialog_shown',
  trPageReached,
  pageDialog ? `present=${pageDialog.translationDialog.present} checkboxCount=${pageDialog.translationDialog.checkboxCount} buttons=${JSON.stringify(pageDialog.translationDialog.buttons)} error=${translationCancelError}` : `no page dialog snapshot (${translationCancelError})`,
);
addPagePickerCheck(
  'translation_page_dialog_checkboxes',
  !!pageDialog && pageDialog.translationDialog.checkboxCount >= 2,
  pageDialog ? `checkboxCount=${pageDialog.translationDialog.checkboxCount} labels=${JSON.stringify(pageDialog.translationDialog.checkboxes)}` : 'no page dialog snapshot',
);
addPagePickerCheck(
  'translation_page_dialog_defaults_none',
  !!pageDialog && pageDialog.translationDialog.checkedCount === 0,
  pageDialog ? `checkedCount=${pageDialog.translationDialog.checkedCount}` : 'no page dialog snapshot',
);
addPagePickerCheck(
  'translation_page_dialog_select_all',
  !!pageDialogAfterAll && pageDialogAfterAll.translationDialog.checkedCount === pageDialogAfterAll.translationDialog.checkboxCount && pageDialogAfterAll.translationDialog.checkedCount >= 1,
  pageDialogAfterAll ? `checked=${pageDialogAfterAll.translationDialog.checkedCount}/${pageDialogAfterAll.translationDialog.checkboxCount}` : 'no after-all snapshot',
);
addPagePickerCheck(
  'translation_page_dialog_clear',
  !!pageDialogAfterClear && pageDialogAfterClear.translationDialog.checkedCount === 0,
  pageDialogAfterClear ? `checked=${pageDialogAfterClear.translationDialog.checkedCount}` : 'no after-clear snapshot',
);
addPagePickerCheck(
  'translation_page_dialog_body_only',
  !!pageDialogAfterBody && pageDialogAfterBody.translationDialog.checkedCount >= 1 && pageDialogAfterBody.translationDialog.checkedCount === pageDialog.translationDialog.checkboxCount,
  pageDialogAfterBody ? `checked=${pageDialogAfterBody.translationDialog.checkedCount}/${pageDialog.translationDialog.checkboxCount} summaryHasSkipped=${pageDialogAfterBody.translationDialog.text.includes('跳过')}` : 'no after-body snapshot',
);
addPagePickerCheck(
  'translation_page_dialog_single_page',
  !!pageDialogAfterOne && pageDialogAfterOne.translationDialog.checkedCount === 1,
  pageDialogAfterOne ? `checked=${pageDialogAfterOne.translationDialog.checkedCount}/${pageDialogAfterOne.translationDialog.checkboxCount}` : 'no after-one snapshot',
);
addPagePickerCheck(
  'translation_cost_estimate_shown',
  !!pageDialog && pageDialogText.includes('预计输入约') && pageDialogText.includes('tokens') && pageDialogText.includes('预估费用') && pageDialogText.includes('¥'),
  pageDialog ? `hasInput=${pageDialogText.includes('预计输入约')} hasCost=${pageDialogText.includes('预估费用')} textTail=${JSON.stringify(pageDialogText.slice(-260))}` : 'no page dialog snapshot',
);
addCheck(
  'translation_dialog_cancelled',
  !!translationCancel && translationCancel.translationDialog.present === false && translationCancel.hasTranslationDoc === false,
  translationCancel ? `dialog=${translationCancel.translationDialog.present} hasTranslationDoc=${translationCancel.hasTranslationDoc}` : `no cancel snapshot (${translationCancelError})`,
);
addCheck(
  'translation_no_bilingual_ui',
  !!readerView && readerView.hasBilingualButton === false && readerView.hasViewOriginalText === false && !!translationBefore && translationBefore.hasBilingualButton === false && translationBefore.hasViewOriginalText === false,
  readerView ? `readerHasBilingual=${readerView.hasBilingualButton} readerHasViewOriginal=${readerView.hasViewOriginalText} beforeHasBilingual=${translationBefore && translationBefore.hasBilingualButton} beforeHasViewOriginal=${translationBefore && translationBefore.hasViewOriginalText}` : 'no reader snapshot',
);
addCheck(
  'no_partial_translation_before_start',
  !!translationBefore && translationBefore.hasTranslationDoc === false && !!pageDialog && pageDialog.hasTranslationDoc === false && !!translationCancel && translationCancel.hasTranslationDoc === false,
  `before=${translationBefore && translationBefore.hasTranslationDoc} pageDialog=${pageDialog && pageDialog.hasTranslationDoc} afterCancel=${translationCancel && translationCancel.hasTranslationDoc}`,
);

// ---- v0.8 checks: ReadLadder brand, home hero, new sentence/translation shell
const brand0 = initial ? initial.brand : null;
addCheck(
  'brand_readladder_text_and_badge',
  !!brand0 && brand0.present === true && /ReadLadder/.test(brand0.text || '') && /阅读阶梯/.test(brand0.text || ''),
  brand0 ? `text=${JSON.stringify(brand0.text)} ariaLabel=${JSON.stringify(brand0.ariaLabel)}` : 'no brand snapshot',
);
addCheck(
  'brand_no_sidebar_logo_not_clickable',
  !!brand0 && brand0.present === true && brand0.logoPresent === false && brand0.logoTags === 0 && brand0.logoTag === null && brand0.isButton === false,
  brand0 ? `logoPresent=${brand0.logoPresent} logoTags=${brand0.logoTags} logoTag=${brand0.logoTag} isButton=${brand0.isButton}` : 'no brand snapshot',
);
addCheck(
  'sidebar_folder_new_is_icon_only',
  !!initial && !!initial.folderNewButton && initial.folderNewButton.present === true && !!initial.folderNewButton.ariaLabel && initial.folderNewButton.text === '',
  initial && initial.folderNewButton ? `text=${JSON.stringify(initial.folderNewButton.text)} ariaLabel=${JSON.stringify(initial.folderNewButton.ariaLabel)} title=${JSON.stringify(initial.folderNewButton.title)}` : 'no folder new button snapshot',
);
const heroBefore = heroMode ? heroMode.before : null;
const heroNewest = heroMode ? heroMode.afterNewest : null;
const heroRecent = heroMode ? heroMode.afterRecent : null;
const heroNewestAgain = heroMode ? heroMode.afterNewestAgain : null;
addCheck(
  'settings_home_hero_controls_present',
  !!heroBefore && heroBefore.homeHeroControls.recent.present === true && heroBefore.homeHeroControls.newest.present === true && heroBefore.homeHeroControls.recent.checked === true && heroBefore.homeHeroControls.newest.checked === false && heroBefore.homeHeroStorage !== 'newest',
  heroBefore ? `recent=${JSON.stringify(heroBefore.homeHeroControls.recent)} newest=${JSON.stringify(heroBefore.homeHeroControls.newest)} storage=${JSON.stringify(heroBefore.homeHeroStorage)} error=${heroModeError}` : `no hero controls snapshot (${heroModeError})`,
);
addCheck(
  'home_hero_toggle_newest',
  !!heroNewest && heroNewest.homeHeroControls.newest.checked === true && heroNewest.homeHeroControls.recent.checked === false && heroNewest.homeHeroStorage === 'newest',
  heroNewest ? `newestChecked=${heroNewest.homeHeroControls.newest.checked} recentChecked=${heroNewest.homeHeroControls.recent.checked} storage=${JSON.stringify(heroNewest.homeHeroStorage)}` : 'no after-newest snapshot',
);
addCheck(
  'home_hero_toggle_recent',
  !!heroRecent && heroRecent.homeHeroControls.recent.checked === true && heroRecent.homeHeroControls.newest.checked === false && heroRecent.homeHeroStorage === 'recent',
  heroRecent ? `recentChecked=${heroRecent.homeHeroControls.recent.checked} newestChecked=${heroRecent.homeHeroControls.newest.checked} storage=${JSON.stringify(heroRecent.homeHeroStorage)}` : 'no after-recent snapshot',
);
addCheck(
  'home_hero_toggle_newest_again',
  !!heroNewestAgain && heroNewestAgain.homeHeroControls.newest.checked === true && heroNewestAgain.homeHeroStorage === 'newest',
  heroNewestAgain ? `newestChecked=${heroNewestAgain.homeHeroControls.newest.checked} storage=${JSON.stringify(heroNewestAgain.homeHeroStorage)}` : 'no after-newest-again snapshot',
);
const reloadHero = afterReload ? afterReload.hero : null;
addCheck(
  'hero_present_after_reload',
  !!reloadHero && reloadHero.present === true && reloadHero.source === 'newest' && reloadHero.hasOpen === true,
  reloadHero ? `present=${reloadHero.present} source=${JSON.stringify(reloadHero.source)} title=${JSON.stringify(reloadHero.title)} hasOpen=${reloadHero.hasOpen} text=${JSON.stringify(reloadHero.text)}` : 'no hero in after-reload snapshot',
);
addCheck(
  'hero_only_title_and_continue',
  !!reloadHero && reloadHero.present === true && reloadHero.hasMeta === false && reloadHero.hasKicker === false && reloadHero.hasOpen === true && /继续阅读/.test(reloadHero.text || '') && (reloadHero.text || '').length <= 200,
  reloadHero ? `hasMeta=${reloadHero.hasMeta} hasKicker=${reloadHero.hasKicker} hasOpen=${reloadHero.hasOpen} text=${JSON.stringify(reloadHero.text)}` : 'no hero in after-reload snapshot',
);
const heroAfterAll = libraryAfterAllModeSetup ? libraryAfterAllModeSetup.hero : null;
addCheck(
  'hero_source_recent_after_restore',
  !!heroAfterAll && heroAfterAll.present === true && heroAfterAll.source === 'recent',
  heroAfterAll ? `source=${JSON.stringify(heroAfterAll.source)} title=${JSON.stringify(heroAfterAll.title)}` : 'no hero in library-after-all-mode snapshot',
);
addCheck(
  'translation_reminder_heading',
  !!translationReminder && /确定要全文翻译吗/.test(translationReminder.reminderTitle || ''),
  translationReminder ? `reminderTitle=${JSON.stringify(translationReminder.reminderTitle)}` : 'no reminder snapshot',
);
addPagePickerCheck(
  'translation_ocr_estimate_shown',
  !!pageDialog && !!pageDialog.translationDialog.present && (pageDialog.ocrEstimate || '').includes('版式识别'),
  pageDialog ? `ocrEstimate=${JSON.stringify(pageDialog.ocrEstimate)} layoutFailedNote=${JSON.stringify(pageDialog.layoutFailedNote)}` : 'no page dialog snapshot',
);
addCheck(
  'translation_shell_absent_before_start',
  !!translationBefore && translationBefore.translationView.present === false && translationBefore.translationView.bar === false && !!translationCancel && translationCancel.translationView.present === false,
  `beforePresent=${translationBefore && translationBefore.translationView.present} beforeBar=${translationBefore && translationBefore.translationView.bar} afterCancelPresent=${translationCancel && translationCancel.translationView.present}`,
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
  probe: 'app/scripts/release/v08-runtime-probe.mjs',
  cdp_port: port,
  target: { id: target.id, title: target.title, url: target.url, type: target.type },
  expected: {
    titles: expectTitles,
    version: expectVersion,
    default_model: expectDefaultModel,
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
  skipped_checks: skippedChecks,
  all_checks_passed: checks.every((c) => c.passed),
  all_checks_passed_without_skips: checks.every((c) => c.passed) && skippedChecks.length === 0,
  errors: { exceptions, consoleErrors, logErrors },
  firstBoot,
  firstBootError,
  bypassError,
  initial,
  settingsView,
  settingsViewError,
  settingsSubviews,
  updateCheckNowSnap,
  updateCheckNowError,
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
  stepOpen,
  stepReady,
  stepError,
  stepState,
  stepRetryPresent,
  underlineOn,
  underlineOff,
  highlightOn,
  highlightOff,
  highlightOn2,
  noteOpen,
  noteSaved,
  noteError,
  toggleError,
  annotationsPanel,
  annotationsPanelError,
  panelClosed,
  afterReload,
  finalView,
  reloadError,
  persistedRects,
  persistedUnderlineRects,
  persistedHighlightRects,
  persistedNoteRects,
  persistedRows,
  allModeSetup,
  allModeReady,
  allModeError,
  allModeState,
  translationBefore,
  translationReminder,
  translationReminderShown,
  pageDialog,
  pageDialogError,
  pageDialogAfterAll,
  pageDialogAfterClear,
  pageDialogAfterBody,
  pageDialogAfterOne,
  translationCancel,
  translationCancelError,
  translationPlanBlocked,
  translationPlanError,
  readingMode,
  readingModeError,
  heroMode,
  heroModeError,
  libraryAfterAllModeSetup,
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
console.log(`V08 RUNTIME PROBE: ${result.all_checks_passed ? 'PASS' : 'FAIL'} (${checks.filter((c) => c.passed).length}/${checks.length} executed checks${skippedChecks.length ? `, ${skippedChecks.length} skipped (provider-dependent page picker)` : ''})`);
ws.close();
process.exit(result.all_checks_passed ? 0 : 1);
