// v0.4 UI preview runtime probe.
//
// Connects to the already-running production executable over WebView2's CDP
// endpoint (the launcher sets --remote-debugging-port), reloads the webview,
// confirms the redesigned UI hydrates, and walks the five primary navigation
// items plus the settings subviews. It records DOM summaries + screenshots and
// a machine-readable runtime-probe.json.
//
// Usage (normally invoked by run-v04-runtime-probe.ps1):
//   node app/scripts/release/v04-runtime-probe.mjs --port 9340 \
//     --out-dir docs/evidence/v0.4-ui-redesign/package/runtime
//
// No model call is made and no application data is written by the probe
// itself; the launcher supplies a fresh isolated RESEARCH_READER_DATA_DIR and
// a fresh WEBVIEW2_USER_DATA_FOLDER.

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
const port = Number(arg('port', process.env.CDP_PORT || '9340'));
const outDir = path.resolve(
  arg('out-dir', path.join(repoRoot, 'docs', 'evidence', 'v0.4-ui-redesign', 'package', 'runtime')),
);
// The document title is localized (app/index.html); the native Tauri window
// title (ResearchReader) is checked separately by the PowerShell launcher via
// Process.MainWindowTitle. Accept the localized title, and keep the legacy
// literal as a fallback for older builds.
const expectTitles = arg('expect-titles', '研读 · 本地阅读工作台|ResearchReader')
  .split('|')
  .map((s) => s.trim())
  .filter(Boolean);
const expectWidth = Number(arg('expect-width', '1320'));
const expectHeight = Number(arg('expect-height', '840'));
const timeoutMs = Number(arg('timeout-ms', '30000'));
const screens = !args.includes('--no-screens');

fs.mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

// Reload so load-time exceptions/console errors are captured after listeners
// are attached, and so the probe starts from the default view.
await cdp('Page.reload', { ignoreCache: false });
await sleep(500);
await waitFor(
  `(() => {
    const root = document.getElementById('root');
    return !!root && root.children.length > 0 && document.querySelectorAll('.v4-rail-item[data-nav]').length >= 5;
  })()`,
  40000,
  'app hydration after reload',
);
await sleep(1500);

// ---- DOM snapshot ---------------------------------------------------------
const SNAPSHOT_EXPR = `(() => {
  const text = ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').trim();
  const nav = Array.from(document.querySelectorAll('.v4-rail-item[data-nav]')).map((b) => ({
    nav: b.getAttribute('data-nav'),
    label: b.getAttribute('aria-label'),
    text: (b.innerText || '').trim(),
    active: b.getAttribute('aria-current') === 'page',
  }));
  const active = document.querySelector('.v4-rail-item[data-nav][aria-current="page"]');
  const settingsNav = Array.from(document.querySelectorAll('[data-settings-nav]')).map((b) => b.getAttribute('data-settings-nav'));
  const activeSettingsNavEl = document.querySelector('[data-settings-nav][aria-current="page"]');
  const activeTab = document.querySelector('[data-tab-id][aria-selected="true"]');
  const headings = Array.from(document.querySelectorAll('h1, h2'))
    .map((h) => (h.innerText || '').trim())
    .filter(Boolean)
    .slice(0, 14);
  const tabIds = Array.from(document.querySelectorAll('[data-tab-id]')).map((b) => b.getAttribute('data-tab-id'));
  const onboarding = document.querySelector('[data-onboarding="true"]');
  const root = document.getElementById('root');
  return {
    title: document.title,
    url: location.href,
    readyState: document.readyState,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    dpr: window.devicePixelRatio,
    rootChildren: root ? root.children.length : -1,
    nav,
    activeNav: active ? active.getAttribute('data-nav') : null,
    navCount: nav.length,
    settingsNav,
    activeSettingsNav: activeSettingsNavEl ? activeSettingsNavEl.getAttribute('data-settings-nav') : null,
    tabIds,
    activeTabId: activeTab ? activeTab.getAttribute('data-tab-id') : null,
    kbHits: document.querySelectorAll('.v4-kb-hit').length,
    kbAdmin: document.querySelectorAll('[data-kb-admin="true"]').length,
    readerWorkspace: document.querySelectorAll('.v4-reader').length,
    assistantPanels: document.querySelectorAll('.v4-assistant').length,
    viewEls: Array.from(document.querySelectorAll('[data-view]')).map((e) => e.getAttribute('data-view')),
    headings,
    onboarding: !!onboarding,
    onboardingHeading: onboarding ? (onboarding.querySelector('h2, h3')?.innerText || '').trim() : null,
    bodyTextLength: text.length,
    bodyTextHead: text.slice(0, 600),
    hasBrandText: text.includes('研读'),
    hasStatusFailure: text.includes('应用状态读取失败'),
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

// ---- fresh profile: initial view -----------------------------------------
const initial = await snapshot();
await takeShot('00-fresh-library.png');

// ---- walk the five primary views ----------------------------------------
const navSequence = ['knowledge', 'references', 'settings', 'reader', 'library'];
const views = {};
for (const nav of navSequence) {
  let clickError = null;
  try {
    const clicked = await evaluate(
      `(() => { const b = document.querySelector('.v4-rail-item[data-nav="${nav}"]'); if (!b) return false; b.click(); return true; })()`,
    );
    if (!clicked) clickError = 'nav button not found';
    await sleep(nav === 'knowledge' ? 1800 : 700);
    if (nav === 'settings') {
      await waitFor(
        `(() => !!document.querySelector('[data-view="settings"]') || document.querySelectorAll('[data-settings-nav]').length > 0)()`,
        8000,
        'settings view',
      );
    }
    if (nav === 'knowledge') {
      try {
        await waitFor(`document.querySelectorAll('.v4-kb-hit').length > 0`, 15000, 'knowledge hits');
      } catch (error) {
        clickError = clickError ? `${clickError}; ${error}` : String(error);
      }
    }
  } catch (error) {
    clickError = String(error);
  }
  const snap = await snapshot();
  views[nav] = { ...snap, clickError };
  await takeShot(`10-nav-${nav}.png`);
}

// ---- settings subviews ---------------------------------------------------
let settingsTabs = [];
let settingsSubviews = [];
if (views.settings && Array.isArray(views.settings.settingsNav)) settingsTabs = views.settings.settingsNav;

// The primary-view walk above ends on `library`, so re-open Settings before
// clicking individual settings tabs. Without this the tab buttons are not in
// the DOM (the walk's snapshot is cached in `views.settings`) and every
// subview check would silently record the library snapshot instead.
let settingsReopenError = null;
try {
  await evaluate(`document.querySelector('.v4-rail-item[data-nav="settings"]')?.click()`);
  await sleep(600);
  await waitFor(`document.querySelectorAll('[data-settings-nav]').length > 0`, 8000, 'settings subview navigation');
  const settingsSnap = await snapshot();
  if (settingsSnap.activeNav !== 'settings') settingsReopenError = `activeNav after reopen=${settingsSnap.activeNav}`;
  if (settingsTabs.length === 0) settingsTabs = settingsSnap.settingsNav || [];
} catch (error) {
  settingsReopenError = String(error);
}
for (const tabId of settingsTabs) {
  let clickError = null;
  try {
    const clicked = await evaluate(
      `(() => { const b = document.querySelector('[data-settings-nav="${tabId}"]'); if (!b) return false; b.click(); return true; })()`,
    );
    if (!clicked) clickError = 'settings nav button not found';
    await sleep(750);
    if (tabId === 'knowledge') {
      try {
        await waitFor(`document.querySelectorAll('[data-kb-admin="true"]').length > 0`, 12000, 'knowledge admin');
      } catch (error) {
        clickError = clickError ? `${clickError}; ${error}` : String(error);
      }
    }
  } catch (error) {
    clickError = String(error);
  }
  const snap = await snapshot();
  settingsSubviews.push({ tab: tabId, ...snap, clickError });
  await takeShot(`20-settings-${tabId}.png`);
}

// ---- checks --------------------------------------------------------------
addCheck('document_title', expectTitles.includes(initial.title), `document.title=${JSON.stringify(initial.title)} accepted=${JSON.stringify(expectTitles)}`);
addCheck(
  'window_size',
  initial.innerWidth === expectWidth && initial.innerHeight === expectHeight,
  `innerWidth=${initial.innerWidth} innerHeight=${initial.innerHeight} expect=${expectWidth}x${expectHeight} dpr=${initial.dpr}`,
);
addCheck('app_hydrated', initial.navCount === 5 && initial.rootChildren > 0, `navCount=${initial.navCount} rootChildren=${initial.rootChildren}`);
addCheck('new_ui_brand', initial.hasBrandText === true, `body contains 研读=${initial.hasBrandText}`);
addCheck(
  'onboarding_shown_on_fresh_profile',
  initial.onboarding === true && /欢迎/.test(initial.onboardingHeading || ''),
  `onboarding=${initial.onboarding} heading=${JSON.stringify(initial.onboardingHeading)}`,
);
const navIds = (initial.nav || []).map((n) => n.nav);
addCheck(
  'primary_nav_ids',
  ['library', 'reader', 'knowledge', 'references', 'settings'].every((id) => navIds.includes(id)) && navIds.length === 5,
  `nav ids=${JSON.stringify(navIds)}`,
);

for (const nav of navSequence) {
  const v = views[nav];
  addCheck(`view_${nav}_active`, v.activeNav === nav && v.bodyTextLength > 80, `activeNav=${v.activeNav} bodyTextLength=${v.bodyTextLength} headings=${JSON.stringify(v.headings.slice(0, 4))}`);
}
addCheck(
  'settings_sections',
  settingsTabs.length === 5 && ['provider', 'reading', 'knowledge', 'data', 'about'].every((id, i) => settingsTabs[i] === id),
  `settings nav=${JSON.stringify(settingsTabs)}`,
);
addCheck(
  'settings_view_reopened_for_subviews',
  settingsReopenError === null,
  settingsReopenError === null ? 'settings view active before subview walk' : settingsReopenError,
);
for (const sub of settingsSubviews) {
  addCheck(
    `settings_${sub.tab}_renders`,
    sub.activeSettingsNav === sub.tab && sub.bodyTextLength > 80,
    `activeSettingsNav=${sub.activeSettingsNav} bodyTextLength=${sub.bodyTextLength} headings=${JSON.stringify(sub.headings.slice(0, 3))}`,
  );
}

// v0.4 UI contract checks: knowledge browse lives in the main view, its admin
// panels moved to Settings > 知识库管理; references keeps its two tabbed panels.
addCheck(
  'knowledge_browse_lists_hits',
  views.knowledge.kbHits > 0 && views.knowledge.kbAdmin === 0,
  `kbHits=${views.knowledge.kbHits} kbAdmin=${views.knowledge.kbAdmin}`,
);
const knowledgeSub = settingsSubviews.find((s) => s.tab === 'knowledge');
addCheck(
  'knowledge_admin_in_settings',
  !!knowledgeSub && knowledgeSub.kbAdmin > 0,
  knowledgeSub ? `kbAdmin=${knowledgeSub.kbAdmin}` : 'no knowledge settings subview captured',
);
addCheck(
  'references_tabs_present',
  Array.isArray(views.references.tabIds) &&
    views.references.tabIds.includes('library') &&
    views.references.tabIds.includes('curation'),
  `reference tabIds=${JSON.stringify(views.references.tabIds)}`,
);
addCheck('app_status_not_failed', !initial.hasStatusFailure && navSequence.every((n) => !views[n].hasStatusFailure), 'no "应用状态读取失败" text observed');
addCheck('no_uncaught_exceptions', exceptions.length === 0, `${exceptions.length} uncaught exception(s)`);
addCheck(
  'no_console_or_log_errors',
  consoleErrors.length === 0 && logErrors.length === 0,
  `${consoleErrors.length} console error(s), ${logErrors.length} log error(s)`,
);

// ---- write evidence ------------------------------------------------------
const result = {
  generated_at: new Date().toISOString(),
  probe: 'app/scripts/release/v04-runtime-probe.mjs',
  cdp_port: port,
  target: { id: target.id, title: target.title, url: target.url, type: target.type },
  expected: { titles: expectTitles, width: expectWidth, height: expectHeight },
  checks,
  all_checks_passed: checks.every((c) => c.passed),
  errors: { exceptions, consoleErrors, logErrors },
  initial,
  views,
  settingsTabs,
  settingsSubviews,
  settingsReopenError,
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
console.log(`V04 RUNTIME PROBE: ${result.all_checks_passed ? 'PASS' : 'FAIL'} (${checks.filter((c) => c.passed).length}/${checks.length} checks)`);
ws.close();
process.exit(result.all_checks_passed ? 0 : 1);
