// v0.3 runtime UI audit (CDP, local dev app only).
// Covers: onboarding, built-in knowledge base (24 articles / 96 items),
// search/filter, disable/re-enable with reload persistence, dismiss/reopen
// onboarding, localhost knowledge-pack update/rollback, and Argument Trio.
// No real model call is made. The isolated profile is never app/.data.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..');
const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const PORT = arg('cdp-port', process.env.CDP_PORT || '9339');
const BASE_VERSION = 'biomed-open-v1.0.0';
const MANIFEST_URL = arg('manifest-url', 'http://127.0.0.1:8765/manifest.json');
const UPDATE_VERSION = arg('update-version', 'biomed-open-v1.0.2');
const OUT_DIR = arg('out-dir', path.join(ROOT, 'docs', 'evidence', 'v0.3-first-delivery', 'ui', 'runtime'));
fs.mkdirSync(OUT_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const screenshots = [];
const phaseErrors = [];
const exceptions = [];
const consoleErrors = [];
function check(id, passed, detail) {
  checks.push({ id, passed: Boolean(passed), detail: detail === undefined ? '' : detail });
  console.log(`${passed ? 'PASS' : 'FAIL'} ${id}${detail ? ' — ' + String(detail).slice(0, 220) : ''}`);
}
function js(value) { return JSON.stringify(value); }

// ---- CDP connection ----
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const target = targets.find((t) => t.type === 'page' && /localhost:1420|tauri\.localhost/.test(t.url || ''));
if (!target) {
  console.error('No Tauri page target found. Targets:', targets.map((t) => ({ type: t.type, url: t.url })));
  process.exit(2);
}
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
    return;
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params?.exceptionDetails || {};
    exceptions.push({ text: d.exception?.description || d.text || 'unknown', url: d.url || '', line: d.lineNumber });
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
    consoleErrors.push((msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 500));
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
async function ev(expression) {
  const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluation exception');
  }
  return r.result?.value;
}
async function waitFor(expression, timeout = 15000, label = '') {
  const started = Date.now();
  let last;
  let lastErr;
  while (Date.now() - started < timeout) {
    try {
      const v = await ev(expression);
      if (v) return v;
      last = v;
    } catch (e) {
      lastErr = String(e).slice(0, 220);
    }
    await sleep(160);
  }
  throw new Error(`waitFor timeout (${label || expression.slice(0, 100)}): last=${JSON.stringify(last)} err=${lastErr || ''}`);
}
await cdp('Page.enable');
await cdp('Runtime.enable');
await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });

async function capture(name) {
  await sleep(250);
  const shot = await cdp('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const file = path.join(OUT_DIR, name);
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  screenshots.push({ file: path.relative(ROOT, file).replaceAll('\\', '/'), bytes: fs.statSync(file).size });
  return file;
}
async function reload() {
  await ev('window.__v03AuditOld = 1').catch(() => undefined);
  await cdp('Page.reload', { ignoreCache: true });
  await waitFor("document.readyState === 'complete' && window.__v03AuditOld === undefined && !!document.querySelector('[data-view]')", 30000, 'page reload complete');
  await sleep(200);
}
async function clickSel(selector) {
  const ok = await ev(`(() => { const el = document.querySelector(${js(selector)}); if (!el) return false; el.scrollIntoView({ block: 'center', inline: 'nearest' }); el.click(); return true; })()`);
  if (!ok) throw new Error(`clickSel: not found ${selector}`);
  return ok;
}
async function clickButtonText(text, scope = 'document') {
  const res = await ev(`(() => {
    const root = ${scope === 'document' ? 'document' : `document.querySelector(${js(scope)})`};
    if (!root) return { ok: false, reason: 'scope missing' };
    const b = [...root.querySelectorAll('button')].find(x => (x.innerText || '').replace(/\\s+/g, ' ').includes(${js(text)}));
    if (!b) return { ok: false, reason: 'button not found', buttons: [...root.querySelectorAll('button')].map(x => (x.innerText || '').replace(/\\s+/g, ' ').trim()).slice(0, 25) };
    if (b.disabled) return { ok: false, reason: 'button disabled', text: (b.innerText || '').trim() };
    b.scrollIntoView({ block: 'center', inline: 'nearest' });
    b.click();
    return { ok: true };
  })()`);
  if (!res?.ok) throw new Error(`clickButtonText(${text}): ${JSON.stringify(res)}`);
  return res;
}
async function setNative(selector, value) {
  const res = await ev(`(() => {
    const el = document.querySelector(${js(selector)});
    if (!el) return { ok: false, reason: 'missing' };
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, ${js(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: el.value };
  })()`);
  if (!res?.ok) throw new Error(`setNative(${selector}): ${JSON.stringify(res)}`);
  return res.value;
}
async function scrollSel(selector, block = 'start') {
  await ev(`(() => { const el = document.querySelector(${js(selector)}); if (!el) return false; el.scrollIntoView({ block: ${js(block)}, inline: 'nearest' }); return true; })()`);
  await sleep(160);
}
async function readText(selector) {
  return await ev(`(() => { const e = document.querySelector(${js(selector)}); return e ? (e.innerText || '').replace(/\\s+/g, ' ').trim() : ''; })()`);
}
async function kbState() {
  return await ev(`(() => {
    const t = (s) => { const e = document.querySelector(s); return e ? (e.innerText || '').replace(/\\s+/g, ' ').trim() : ''; };
    const rows = [...document.querySelectorAll('.kb-version-row')];
    const c = document.querySelector('.kb-item');
    const foot = c ? c.querySelector('.kb-item-foot-meta') : null;
    return {
      view: document.querySelector('[data-view]')?.getAttribute('data-view') || '',
      heading: t('#kb-hero-heading'),
      metricValues: [...document.querySelectorAll('.kb-metric-value')].map(e => (e.innerText || '').trim()),
      metricsText: t('.kb-hero-metrics'),
      policyText: t('.kb-policy'),
      targetText: t('.kb-target-grid'),
      heroMeta: t('.kb-hero-meta'),
      countPills: [...document.querySelectorAll('.kb-explorer .kb-count-pill')].map(e => (e.innerText || '').replace(/\\s+/g, ' ').trim()),
      itemCount: document.querySelectorAll('.kb-item').length,
      disabledCount: document.querySelectorAll('.kb-item-disabled').length,
      quoteEn: document.querySelectorAll('.kb-quote[lang="en"]').length,
      verifyOk: document.querySelectorAll('.kb-verify-ok').length,
      rows: rows.map(r => ({ version: r.getAttribute('data-version'), active: !!r.querySelector('.kb-badge-active'), hasRollback: !!r.querySelector('.kb-rollback-button'), text: (r.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 320) })),
      firstId: foot ? (foot.querySelectorAll('code')[0]?.innerText || '') : '',
      firstPackVersion: foot ? (foot.querySelectorAll('code')[1]?.innerText || '') : '',
      firstQuoteLang: c?.querySelector('.kb-quote')?.getAttribute('lang') || '',
      firstQuoteLen: (c?.querySelector('.kb-quote')?.innerText || '').trim().length,
      firstVerifyOk: !!c?.querySelector('.kb-verify-ok'),
      firstAnalysisRows: c ? c.querySelectorAll('.kb-analysis-row').length : 0,
      firstArgument: !!c?.querySelector('.kb-argument'),
      firstLicenseHref: c?.querySelector('a.kb-license-badge')?.getAttribute('href') || '',
      firstEvidenceHref: c?.querySelector('.kb-license-evidence a')?.getAttribute('href') || '',
      firstDoiHref: c?.querySelector('a.kb-doi')?.getAttribute('href') || '',
      firstHashTitle: c?.querySelector('.kb-evidence-hash')?.getAttribute('title') || '',
      disabledChipTexts: [...document.querySelectorAll('.kb-chip-disabled')].map(e => (e.innerText || '').trim()),
      inlineSuccess: [...document.querySelectorAll('.kb-inline-success')].map(e => (e.innerText || '').replace(/\\s+/g, ' ').trim()),
      inlineError: [...document.querySelectorAll('.kb-inline-error, .kb-banner-error')].map(e => (e.innerText || '').replace(/\\s+/g, ' ').trim()),
      toggleButtons: [...document.querySelectorAll('.kb-toggle-button')].slice(0, 2).map(b => ({ text: (b.innerText || '').trim(), aria: b.getAttribute('aria-label') || '', disabled: b.disabled })),
      emptyText: t('.kb-empty'),
      onboarding: !!document.querySelector('.onboarding-card'),
    };
  })()`);
}
async function onboardingState() {
  return await ev(`(() => {
    const c = document.querySelector('.onboarding-card');
    if (!c) return { present: false, ls: localStorage.getItem('rr.v03.onboarding.done') };
    const t = (e) => (e.innerText || '').replace(/\\s+/g, ' ').trim();
    return {
      present: true,
      heading: t(c.querySelector('h2') || c),
      steps: c.querySelectorAll('.onboarding-step').length,
      buttons: [...c.querySelectorAll('button')].map(b => t(b)),
      text: t(c).slice(0, 1500),
      ls: localStorage.getItem('rr.v03.onboarding.done'),
    };
  })()`);
}
async function reloadUntilLibrary() {
  await reload();
  await waitFor("!!document.querySelector('[data-view=\"library\"]') || !!document.querySelector('.onboarding-card')", 20000, 'library after reload');
}

const results = { generatedAt: new Date().toISOString(), cdpPort: PORT, pageUrl: target.url, baseVersion: BASE_VERSION, updateVersion: UPDATE_VERSION, manifestUrl: MANIFEST_URL, checks, screenshots, exceptions, consoleErrors };

// ---- Phase 0: setup (reset isolated-profile state via real backend commands; never app/.data) ----
let setup = null;
try {
  setup = await ev(`(async () => {
    const inv = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
    if (!inv) return { ok: false, reason: 'no __TAURI_INTERNALS__.invoke' };
    const items = await inv('knowledge_pack_items_cmd', { filter: { includeDisabled: true } });
    const disabled = items.filter(i => i.isEnabled === false);
    for (const it of disabled) await inv('set_reference_enabled_cmd', { id: it.id, enabled: true });
    let st = await inv('knowledge_pack_status_cmd');
    let rolledBack = null;
    if (st.activeVersion !== ${js(BASE_VERSION)}) {
      await inv('knowledge_pack_rollback_cmd', { version: ${js(BASE_VERSION)}, confirmed: true });
      rolledBack = st.activeVersion;
      st = await inv('knowledge_pack_status_cmd');
    }
    return { ok: true, total: items.length, disabledReset: disabled.map(i => i.id), activeVersion: st.activeVersion, versions: (st.versions || []).map(v => v.version), rolledBackFrom: rolledBack };
  })()`);
  results.setup = setup;
  check('setup_backend_reachable', setup?.ok === true, JSON.stringify({ total: setup?.total, disabledReset: setup?.disabledReset?.length, activeVersion: setup?.activeVersion, versions: setup?.versions }));
  check('setup_active_version_is_base', setup?.activeVersion === BASE_VERSION, `active=${setup?.activeVersion}`);
  if (setup?.versions?.includes(UPDATE_VERSION)) {
    check('setup_update_version_not_preinstalled', false, `${UPDATE_VERSION} is already installed in this profile; use a fresh profile or another --update-version before rerunning`);
  }
  await ev("localStorage.removeItem('rr.v03.onboarding.done')");
  await reload();
  await waitFor("document.readyState === 'complete' && !!document.querySelector('[data-view]')", 20000, 'app ready after setup reload');
} catch (error) {
  phaseErrors.push({ phase: 'setup', error: String(error) });
  check('setup_completed', false, String(error));
}

// ---- Phase 1: first-run onboarding (fresh localStorage) ----
try {
  await waitFor("!!document.querySelector('.onboarding-card')", 15000, 'first-run onboarding');
  const onb = await onboardingState();
  results.firstRunOnboarding = onb;
  check('onboarding_first_run_visible', onb.present && onb.steps === 3 && onb.heading.includes('欢迎使用本地阅读工作台'), JSON.stringify({ heading: onb.heading, steps: onb.steps }));
  check('onboarding_has_all_paths', ['先看内置知识库', '跳过引导', '先收起来，下次再说'].every((label) => onb.buttons.some((b) => b.includes(label))), JSON.stringify(onb.buttons));
  check('onboarding_not_yet_persisted', onb.ls === null, `localStorage=${onb.ls}`);
  await capture('01-onboarding.png');

  const clicked = await ev(`(() => { const b = [...document.querySelectorAll('.onboarding-card button')].find(x => (x.innerText || '').includes('先看内置知识库')); if (!b) return false; b.click(); return true; })()`);
  check('onboarding_cta_opens_knowledge', clicked === true, 'clicked 先看内置知识库');
  await waitFor("document.querySelector('[data-view=\"knowledge\"]') && document.querySelectorAll('.kb-item').length === 96", 30000, 'knowledge view after onboarding CTA');
  await waitFor("(document.querySelector('#kb-hero-heading')?.innerText || '').includes('biomed-open-v1.0.0')", 10000, 'knowledge heading loaded');
  check('onboarding_cta_keeps_ls_untouched', (await ev("localStorage.getItem('rr.v03.onboarding.done')")) === null, 'localStorage still empty');
} catch (error) {
  phaseErrors.push({ phase: 'onboarding_first_run', error: String(error) });
  check('onboarding_first_run_completed', false, String(error));
}

// ---- Phase 2: built-in knowledge base, initial state ----
let initialKb = null;
try {
  await waitFor("document.querySelectorAll('.kb-item').length === 96", 30000, '96 kb items');
  await sleep(300);
  initialKb = await kbState();
  results.initialKb = initialKb;
  await scrollSel('#kb-hero-heading', 'start');
  await capture('02-knowledge-top.png');
  check('kb_view_rendered_with_96_items', initialKb.view === 'knowledge' && initialKb.itemCount === 96, JSON.stringify({ view: initialKb.view, items: initialKb.itemCount }));
  check('kb_heading_shows_active_version', initialKb.heading.includes(BASE_VERSION), initialKb.heading);
  check('kb_metrics_show_24_96_96', initialKb.metricValues.join(',') === '24,96,96', JSON.stringify(initialKb.metricValues));
  check('kb_targets_include_60_and_200', initialKb.targetText.includes('60') && initialKb.targetText.includes('200'), initialKb.targetText.slice(0, 260));
  check('kb_license_policy_shows_84_by_and_12_cc0', /CC BY 4\.0/.test(initialKb.policyText) && /84\s*条/.test(initialKb.policyText) && /CC0 1\.0/.test(initialKb.policyText) && /12\s*条/.test(initialKb.policyText), initialKb.policyText.slice(0, 260));
  check('kb_single_version_base_active', initialKb.rows.length === 1 && initialKb.rows[0].version === BASE_VERSION && initialKb.rows[0].active === true, JSON.stringify(initialKb.rows.map((r) => ({ v: r.version, active: r.active }))));
  check('kb_all_quotes_english_and_verified', initialKb.quoteEn === 96 && initialKb.verifyOk === 96, `quoteEn=${initialKb.quoteEn} verifyOk=${initialKb.verifyOk}`);
  check('kb_first_card_has_analysis_argument_and_license', initialKb.firstQuoteLang === 'en' && initialKb.firstVerifyOk && initialKb.firstAnalysisRows >= 3 && initialKb.firstArgument && /^https:\/\/creativecommons\.org\//.test(initialKb.firstLicenseHref) && /^https:\/\/journals\.plos\.org\//.test(initialKb.firstEvidenceHref) && /^https:\/\/doi\.org\/10\.1371\//.test(initialKb.firstDoiHref), JSON.stringify({ rows: initialKb.firstAnalysisRows, argument: initialKb.firstArgument, licenseHref: initialKb.firstLicenseHref, evidenceHref: initialKb.firstEvidenceHref, doiHref: initialKb.firstDoiHref }));
  check('kb_first_card_evidence_hash_has_full_title', /^完整 SHA-256：[0-9a-f]{64}$/.test(initialKb.firstHashTitle), initialKb.firstHashTitle);
  check('kb_first_card_metadata_has_pack_version', initialKb.firstId.startsWith('ref_kb_') && initialKb.firstPackVersion === BASE_VERSION, JSON.stringify({ id: initialKb.firstId, pack: initialKb.firstPackVersion }));
  check('kb_all_cards_show_base_pack_version', await ev(`[...document.querySelectorAll('.kb-item-foot-meta')].every(e => (e.querySelectorAll('code')[1]?.innerText || '') === 'biomed-open-v1.0.0')`) === true, 'all 96 cards');
  check('kb_no_inline_errors_initial', initialKb.inlineError.length === 0, JSON.stringify(initialKb.inlineError));
  await scrollSel('.kb-item', 'start');
  await capture('03-knowledge-first-item.png');
} catch (error) {
  phaseErrors.push({ phase: 'initial_kb', error: String(error) });
  check('initial_kb_completed', false, String(error));
}

// ---- Phase 3: client-side search + filters ----
try {
  await setNative('#kb-search', 'CC0-1.0');
  await waitFor("document.querySelectorAll('.kb-item').length === 12 && (document.querySelector('.kb-explorer .kb-count-pill')?.innerText || '').includes('显示 12 / 共 96')", 8000, 'search CC0-1.0 -> 12 items');
  const searchCc0 = await ev(`(() => ({ items: document.querySelectorAll('.kb-item').length, pill: document.querySelector('.kb-explorer .kb-count-pill')?.innerText || '', allCc0: [...document.querySelectorAll('.kb-item .kb-license-badge')].every(e => (e.innerText || '').includes('CC0')) }))()`);
  results.searchCc0 = searchCc0;
  check('kb_search_cc0_shows_12', searchCc0.items === 12 && searchCc0.pill.includes('显示 12 / 共 96') && searchCc0.allCc0, JSON.stringify(searchCc0));
  await scrollSel('.kb-explorer .kb-section-head', 'start');
  await capture('04-knowledge-search-cc0.png');

  await setNative('#kb-search', 'zzzz-no-such-term-v03');
  await waitFor("document.querySelectorAll('.kb-item').length === 0 && !!document.querySelector('.kb-empty')", 8000, 'search no match -> empty state');
  const emptyText = await readText('.kb-empty');
  check('kb_search_no_match_empty_state', emptyText.includes('没有符合条件'), emptyText.slice(0, 200));
  await clickSel('.kb-empty button');
  await waitFor("document.querySelectorAll('.kb-item').length === 96 && (document.querySelector('#kb-search')?.value || '') === ''", 8000, 'clear empty-state search');

  await setNative('#kb-filter-discipline', 'oncology_immunology');
  await waitFor("document.querySelectorAll('.kb-item').length === 24 && (document.querySelector('.kb-explorer .kb-count-pill')?.innerText || '').includes('显示 24 / 共 96')", 8000, 'discipline filter -> 24');
  await setNative('#kb-filter-pattern', 'sentence_template');
  await waitFor("document.querySelectorAll('.kb-item').length === 12 && (document.querySelector('.kb-explorer .kb-count-pill')?.innerText || '').includes('显示 12 / 共 96')", 8000, 'discipline + pattern filter -> 12');
  const filtered = await ev(`(() => ({
    items: document.querySelectorAll('.kb-item').length,
    pill: document.querySelector('.kb-explorer .kb-count-pill')?.innerText || '',
    allMatch: [...document.querySelectorAll('.kb-item')].every(c => (c.querySelector('.kb-chip-discipline')?.getAttribute('title') || '') === 'oncology_immunology' && (c.querySelector('.kb-chip-pattern')?.getAttribute('title') || '').includes('sentence_template')),
    values: { d: document.querySelector('#kb-filter-discipline')?.value, p: document.querySelector('#kb-filter-pattern')?.value },
    resetVisible: !!document.querySelector('.kb-reset-filters')
  }))()`);
  results.filtered = filtered;
  check('kb_filters_24_then_12_all_match', filtered.items === 12 && filtered.allMatch && filtered.pill.includes('显示 12 / 共 96') && filtered.resetVisible, JSON.stringify(filtered));
  await scrollSel('.kb-explorer .kb-section-head', 'start');
  await capture('05-knowledge-filtered.png');

  await clickSel('.kb-reset-filters');
  await waitFor("document.querySelectorAll('.kb-item').length === 96 && (document.querySelector('#kb-filter-discipline')?.value || '') === '' && (document.querySelector('#kb-filter-pattern')?.value || '') === ''", 8000, 'reset filters -> 96');
  check('kb_reset_filters_restores_96', true, (await kbState()).countPills.join(' | '));
} catch (error) {
  phaseErrors.push({ phase: 'search_filter', error: String(error) });
  check('search_filter_completed', false, String(error));
}

// ---- Phase 4: disable -> reload persistence -> re-enable ----
let disabledItemId = null;
try {
  const before = await kbState();
  disabledItemId = before.firstId;
  check('disable_precondition_all_enabled', before.itemCount === 96 && before.disabledCount === 0 && before.metricValues[2] === '96', JSON.stringify(before.metricValues));
  await clickSel('.kb-item .kb-toggle-button');
  await waitFor("document.querySelectorAll('.kb-item-disabled').length === 1 && (document.querySelectorAll('.kb-metric-value')[2]?.innerText || '').trim() === '95'", 12000, 'disable first item');
  const afterDisable = await kbState();
  results.afterDisable = afterDisable;
  check('kb_disable_updates_dom_to_95_enabled', afterDisable.itemCount === 96 && afterDisable.disabledCount === 1 && afterDisable.metricValues.join(',') === '24,96,95', JSON.stringify(afterDisable.metricValues));
  check('kb_disable_marks_card_and_button', afterDisable.disabledChipTexts.length === 1 && afterDisable.disabledChipTexts[0].includes('已禁用') && afterDisable.toggleButtons[0].text === '重新启用' && afterDisable.toggleButtons[0].aria.includes('重新启用条目') && afterDisable.inlineSuccess.length > 0, JSON.stringify({ chip: afterDisable.disabledChipTexts, toggle: afterDisable.toggleButtons[0], notice: afterDisable.inlineSuccess }));
  await scrollSel('.kb-item-disabled', 'center');
  await capture('06-knowledge-disabled.png');

  await reloadUntilLibrary();
  await waitFor("!!document.querySelector('.onboarding-card')", 15000, 'onboarding reappears after reload (not skipped)');
  check('onboarding_reappears_after_reload_when_not_skipped', (await onboardingState()).present === true, 'session-only CTA did not persist');
  await clickSel('[data-nav="knowledge"]');
  await waitFor("document.querySelectorAll('.kb-item').length === 96", 20000, 'kb reloads via nav after reload');
  await waitFor("document.querySelectorAll('.kb-item-disabled').length === 1", 12000, 'disabled card persists after reload');
  await waitFor("(document.querySelectorAll('.kb-metric-value')[2]?.innerText || '').trim() === '95'", 8000, 'enabled metric 95 after reload');
  const persisted = await kbState();
  results.disabledAfterReload = persisted;
  check('kb_disable_persists_after_reload', persisted.disabledCount === 1 && persisted.metricValues.join(',') === '24,96,95' && persisted.rows[0]?.active === true, JSON.stringify({ metrics: persisted.metricValues, disabled: persisted.disabledCount }));
  check('kb_disabled_item_same_id_after_reload', persisted.firstId === disabledItemId, `before=${disabledItemId} after=${persisted.firstId}`);

  await clickSel('.kb-item-disabled .kb-toggle-button');
  await waitFor("document.querySelectorAll('.kb-item-disabled').length === 0 && (document.querySelectorAll('.kb-metric-value')[2]?.innerText || '').trim() === '96'", 12000, 're-enable first item');
  const afterEnable = await kbState();
  results.afterEnable = afterEnable;
  check('kb_reenable_restores_96_and_enabled', afterEnable.itemCount === 96 && afterEnable.disabledCount === 0 && afterEnable.metricValues.join(',') === '24,96,96' && afterEnable.toggleButtons[0].text.includes('禁用'), JSON.stringify(afterEnable.metricValues));
  check('kb_enable_notice_present', afterEnable.inlineSuccess.length > 0, JSON.stringify(afterEnable.inlineSuccess));
  check('kb_no_errors_after_toggle', afterEnable.inlineError.length === 0, JSON.stringify(afterEnable.inlineError));
} catch (error) {
  phaseErrors.push({ phase: 'disable_persistence', error: String(error) });
  check('disable_persistence_completed', false, String(error));
}

// ---- Phase 5: onboarding dismissal rules + About reopen ----
try {
  await clickSel('[data-nav="library"]');
  await waitFor("!!document.querySelector('.onboarding-card')", 12000, 'onboarding still present when returning to library before dismiss');
  check('onboarding_still_available_before_dismiss', (await onboardingState()).present === true, 'CTA to KB did not suppress onboarding');
  await clickButtonText('先收起来，下次再说', '.onboarding-card');
  await waitFor("!document.querySelector('.onboarding-card')", 8000, 'session dismiss hides onboarding');
  check('onboarding_session_dismiss_does_not_persist', (await ev("localStorage.getItem('rr.v03.onboarding.done')")) === null, 'localStorage empty');
  await reload();
  await waitFor("!!document.querySelector('.onboarding-card')", 15000, 'onboarding returns after reload (session-only dismiss)');
  check('onboarding_returns_after_reload_after_session_dismiss', true, 'onboarding visible again');
  await clickButtonText('跳过引导', '.onboarding-card');
  await waitFor("!document.querySelector('.onboarding-card') && localStorage.getItem('rr.v03.onboarding.done') === '1'", 8000, 'skip onboarding persists');
  check('onboarding_skip_sets_localstorage', true, 'ls=1');
  await reload();
  await waitFor("!!document.querySelector('[data-view=\"library\"]')", 20000, 'library after skip reload');
  await sleep(350);
  check('onboarding_absent_after_skip_reload', (await ev('!document.querySelector(\'.onboarding-card\')')) === true, 'onboarding absent');
  const afterSkip = await onboardingState();
  check('onboarding_skip_persisted', afterSkip.present === false && afterSkip.ls === '1', JSON.stringify({ present: afterSkip.present, ls: afterSkip.ls }));

  await clickSel('[data-nav="settings:about"]');
  await waitFor("[...document.querySelectorAll('button')].some(b => (b.innerText || '').includes('重新查看开始引导'))", 12000, 'About reopen-onboarding button');
  check('about_reopen_button_visible', true, '关于与限制 has 重新查看开始引导');
  await clickButtonText('重新查看开始引导', 'main');
  await waitFor("!!document.querySelector('.onboarding-card') && !!document.querySelector('[data-view=\"library\"]')", 10000, 'onboarding reopened from About');
  const reopened = await onboardingState();
  results.reopened = { present: reopened.present, ls: reopened.ls };
  check('about_reopen_shows_onboarding_in_library', reopened.present === true && reopened.ls === '1', JSON.stringify(results.reopened));
  await capture('07-onboarding-reopened-from-about.png');
  await clickButtonText('跳过引导', '.onboarding-card');
  await waitFor("!document.querySelector('.onboarding-card')", 8000, 'skip again hides onboarding');
  check('onboarding_skip_after_reopen_hides', true, 'hidden');
} catch (error) {
  phaseErrors.push({ phase: 'onboarding_dismissal', error: String(error) });
  check('onboarding_dismissal_completed', false, String(error));
}

// ---- Phase 6: manual update check / install / rollback via localhost synthetic pack ----
try {
  await clickSel('[data-nav="knowledge"]');
  await waitFor("document.querySelectorAll('.kb-item').length === 96", 20000, 'knowledge view for update');
  await waitFor("(document.querySelector('#kb-hero-heading')?.innerText || '').includes('biomed-open-v1.0.0')", 8000, 'base active before update');
  await ev("document.querySelector('#kb-update').open = true");
  await scrollSel('#kb-update', 'start');
  await setNative('#kb-manifest-url', MANIFEST_URL);
  await sleep(200);
  const inputValue = await ev("document.querySelector('#kb-manifest-url')?.value || ''");
  check('kb_update_url_input_set', inputValue === MANIFEST_URL, inputValue);
  await clickButtonText('检查更新', '#kb-update');
  await waitFor("!!document.querySelector('.kb-update-result')", 20000, 'update check result');
  await waitFor("(document.querySelector('.kb-update-result')?.innerText || '').includes('发现可用更新')", 20000, 'update available result');
  const checkInfo = await ev(`(() => { const el = document.querySelector('.kb-update-result'); return { text: (el?.innerText || '').replace(/\\s+/g, ' ').trim(), active: document.querySelector('#kb-hero-heading')?.innerText || '', rows: document.querySelectorAll('.kb-version-row').length, items: document.querySelectorAll('.kb-item').length }; })()`);
  results.updateCheck = checkInfo;
  check('kb_update_check_reports_available', checkInfo.text.includes('发现可用更新') && checkInfo.text.includes(UPDATE_VERSION) && checkInfo.text.includes(BASE_VERSION), checkInfo.text.slice(0, 400));
  check('kb_update_check_reports_counts_and_licenses', checkInfo.text.includes('24 篇文章摘录 / 96 条知识条目') && /CC BY 4\.0/.test(checkInfo.text) && /CC0 1\.0/.test(checkInfo.text), checkInfo.text.slice(0, 500));
  check('kb_update_check_does_not_install', checkInfo.rows === 1 && checkInfo.active.includes(BASE_VERSION) && checkInfo.items === 96, JSON.stringify({ rows: checkInfo.rows, active: checkInfo.active, items: checkInfo.items }));
  await scrollSel('.kb-update-result', 'center');
  await capture('08-update-check.png');

  await ev("(() => { const cb = document.querySelector('.kb-confirm-check input'); if (!cb) return false; cb.click(); return true; })()");
  await waitFor("(() => { const b = [...document.querySelectorAll('.kb-update-result button')].find(x => (x.innerText || '').includes('安装更新')); return !!b && !b.disabled; })()", 8000, 'install button enabled after confirm checkbox');
  check('kb_update_requires_confirm_checkbox', true, '安装更新 enabled only after checkbox click');
  await clickButtonText('安装更新', '.kb-update-result');
  await waitFor("(document.querySelector('#kb-hero-heading')?.innerText || '').includes('biomed-open-v1.0.2')", 35000, 'hero active version becomes update version');
  await waitFor("document.querySelectorAll('.kb-version-row').length === 2", 15000, 'two versions after update');
  await waitFor("document.querySelectorAll('.kb-item').length === 96", 20000, '96 active items after update');
  await waitFor("(document.querySelector('.kb-item-foot-meta')?.querySelectorAll('code')[1]?.innerText || '') === 'biomed-open-v1.0.2'", 12000, 'first item pack version updated');
  const afterUpdate = await kbState();
  results.afterUpdate = afterUpdate;
  check('kb_update_installs_and_activates_new_version', afterUpdate.heading.includes(UPDATE_VERSION) && afterUpdate.rows.length === 2 && afterUpdate.rows.find((r) => r.version === UPDATE_VERSION)?.active === true && afterUpdate.rows.find((r) => r.version === BASE_VERSION)?.active === false, JSON.stringify(afterUpdate.rows.map((r) => ({ v: r.version, active: r.active, rollback: r.hasRollback }))));
  check('kb_update_keeps_old_version_rollback_available', afterUpdate.rows.find((r) => r.version === BASE_VERSION)?.hasRollback === true, 'base row has 回滚到此版本 button');
  check('kb_update_shows_notice_and_full_enabled', afterUpdate.inlineSuccess.some((t) => t.includes('已安装更新')) && afterUpdate.metricValues.join(',') === '24,96,96' && afterUpdate.disabledCount === 0, JSON.stringify({ notices: afterUpdate.inlineSuccess, metrics: afterUpdate.metricValues }));
  check('kb_update_replaces_item_ids_for_active_pack', afterUpdate.firstId !== initialKb?.firstId && afterUpdate.firstId.startsWith('ref_kb_') && afterUpdate.firstPackVersion === UPDATE_VERSION, JSON.stringify({ before: initialKb?.firstId, after: afterUpdate.firstId, pack: afterUpdate.firstPackVersion }));
  check('kb_update_no_inline_errors', afterUpdate.inlineError.length === 0, JSON.stringify(afterUpdate.inlineError));
  await scrollSel('#kb-hero-heading', 'start');
  await capture('09-update-installed.png');

  // rollback: first click shows an explicit confirm panel; then confirm.
  await scrollSel('.kb-version-row[data-version="biomed-open-v1.0.0"]', 'center');
  await clickSel('.kb-version-row[data-version="biomed-open-v1.0.0"] .kb-rollback-button');
  await waitFor("!!document.querySelector('.kb-confirm-panel')", 8000, 'rollback confirm panel');
  const confirmText = await readText('.kb-confirm-panel');
  check('kb_rollback_requires_confirmation_panel', confirmText.includes('确认回滚到 biomed-open-v1.0.0') && confirmText.includes('当前版本仍保留'), confirmText.slice(0, 220));
  await scrollSel('.kb-confirm-panel', 'center');
  await capture('10-rollback-confirm.png');
  await clickButtonText('确认回滚', '.kb-confirm-panel');
  await waitFor("(document.querySelector('#kb-hero-heading')?.innerText || '').includes('biomed-open-v1.0.0')", 30000, 'rollback returns base active');
  await waitFor("document.querySelectorAll('.kb-version-row').length === 2", 12000, 'versions retained after rollback');
  await waitFor("(document.querySelector('.kb-item-foot-meta')?.querySelectorAll('code')[1]?.innerText || '') === 'biomed-open-v1.0.0'", 15000, 'items back to base version');
  await waitFor("document.querySelectorAll('.kb-item').length === 96", 15000, '96 active items after rollback');
  const afterRollback = await kbState();
  results.afterRollback = afterRollback;
  check('kb_rollback_reactivates_base_and_hides_new', afterRollback.heading.includes(BASE_VERSION) && afterRollback.rows.length === 2 && afterRollback.rows.find((r) => r.version === BASE_VERSION)?.active === true && afterRollback.rows.find((r) => r.version === UPDATE_VERSION)?.active === false && afterRollback.itemCount === 96 && afterRollback.firstId === initialKb?.firstId, JSON.stringify({ heading: afterRollback.heading, rows: afterRollback.rows.map((r) => ({ v: r.version, active: r.active, rollback: r.hasRollback })), items: afterRollback.itemCount, firstId: afterRollback.firstId }));
  check('kb_rollback_shows_notice_and_keeps_96_enabled', afterRollback.inlineSuccess.some((t) => t.includes('已回滚')) && afterRollback.metricValues.join(',') === '24,96,96' && afterRollback.disabledCount === 0, JSON.stringify({ notices: afterRollback.inlineSuccess, metrics: afterRollback.metricValues }));
  check('kb_rollback_no_inline_errors', afterRollback.inlineError.length === 0, JSON.stringify(afterRollback.inlineError));
  const logInfo = await ev(`(() => { const d = document.querySelector('.kb-importlog'); if (d) d.open = true; return d ? { summary: (d.querySelector('summary')?.innerText || '').trim(), text: (d.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 900) } : null; })()`);
  results.importLogUi = logInfo;
  check('kb_update_log_shows_seed_update_rollback', !!logInfo && logInfo.text.includes('内置') && logInfo.text.includes('更新') && logInfo.text.includes('回滚') && logInfo.text.includes(UPDATE_VERSION) && logInfo.text.includes(BASE_VERSION), logInfo ? logInfo.text.slice(0, 500) : 'missing');
  await scrollSel('#kb-hero-heading', 'start');
  await capture('11-after-rollback.png');
} catch (error) {
  phaseErrors.push({ phase: 'update_rollback', error: String(error) });
  check('update_rollback_completed', false, String(error));
}

// ---- Phase 7: Argument Trio (user-authored text, local hints, persistence, document + block scopes) ----
const TRIO_DOC = { claim: '作者主张：早期结构化反馈有助于改善高风险患者的结局。', evidence: '原文报告了干预组的改善幅度和置信区间（我用自己的话概括）。', reasoning: '因为改善出现在干预组且与剂量呈梯度，作者推断反馈可能带来收益，但仍需考虑混杂。' };
const TRIO_BLOCK = { claim: '本段主张：该关联在不同亚组中方向一致。', evidence: '本段给出两个亚组的点估计与区间。', reasoning: '两个亚组方向一致支持稳健性，但不能排除残余混杂。' };
let blocksInfo = null;
try {
  await clickSel('[data-nav="library"]');
  await waitFor("document.querySelectorAll('.doc-button').length >= 1", 20000, 'library docs load before reader');
  const docTitle = await ev("document.querySelector('.doc-button')?.getAttribute('title') || ''");
  await clickSel('.doc-button');
  await waitFor("!!document.querySelector('[data-view=\"reader\"]')", 20000, 'reader view');
  await clickSel('[data-nav="reader:scaffold"]');
  await waitFor("!!document.querySelector('#argument-claim') && !document.querySelector('.argument-trio-state')", 20000, 'Argument Trio loaded');
  await waitFor("document.querySelector('#argument-claim')?.value === '' && document.querySelector('#argument-evidence')?.value === '' && document.querySelector('#argument-reasoning')?.value === ''", 10000, 'fresh doc-level argument trio is empty');
  await waitFor("(document.querySelectorAll('#argument-trio-block option').length > 1)", 15000, 'block options loaded');
  blocksInfo = await ev(`(() => ({
    doc: document.querySelector('.doc-button')?.getAttribute('title') || ${js(docTitle)},
    optionValues: [...document.querySelectorAll('#argument-trio-block option')].map(o => o.value),
    bindingNote: document.querySelector('.argument-trio-binding-note')?.innerText || '',
    intro: document.querySelector('.argument-trio-intro')?.innerText || '',
    status: document.querySelector('.argument-trio-status')?.innerText || ''
  }))()`);
  results.trio = { blockCount: blocksInfo.optionValues.length - 1 };
  check('argument_trio_visible_default_document_scope', blocksInfo.optionValues.length > 1 && blocksInfo.optionValues[0] === '' && blocksInfo.status.includes('尚未保存') && blocksInfo.bindingNote.includes('文档级记录'), JSON.stringify({ blocks: blocksInfo.optionValues.length - 1, status: blocksInfo.status, note: blocksInfo.bindingNote }));
  check('argument_trio_states_local_and_no_generation', blocksInfo.intro.includes('不替你写') && blocksInfo.intro.includes('只保存在本机'), blocksInfo.intro.slice(0, 180));
  await scrollSel('.argument-trio', 'start');
  await capture('12-argument-trio-empty.png');

  // Partial: claim only -> local hints name the two missing parts, and never fill them in.
  await setNative('#argument-claim', TRIO_DOC.claim);
  await waitFor("(document.querySelector('.argument-trio-status')?.innerText || '').includes('有未保存的修改')", 5000, 'dirty status after claim');
  await clickButtonText('检查我的论证', '.argument-trio');
  await waitFor("!!document.querySelector('.argument-hints')", 10000, 'hints shown');
  const partialHints = await ev(`(() => ({ missing: [...document.querySelectorAll('.argument-hints-missing li')].map(e => e.innerText.trim()), hints: [...document.querySelectorAll('.argument-hints-questions li')].map(e => e.innerText.trim()), foot: document.querySelector('.argument-hints-foot')?.innerText || '', evidenceVal: document.querySelector('#argument-evidence')?.value || '', reasoningVal: document.querySelector('#argument-reasoning')?.value || '' }))()`);
  results.partialHints = partialHints;
  check('argument_trio_partial_hints_list_missing_evidence_reasoning', partialHints.missing.length === 2 && partialHints.missing.some((t) => t.includes('证据')) && partialHints.missing.some((t) => t.includes('推理')), JSON.stringify(partialHints.missing));
  check('argument_trio_hints_do_not_generate_text', partialHints.evidenceVal === '' && partialHints.reasoningVal === '' && partialHints.hints.length > 0 && partialHints.foot.includes('没有生成任何替代文本'), JSON.stringify({ hints: partialHints.hints.length, foot: partialHints.foot.slice(0, 100) }));
  await scrollSel('.argument-hints', 'center');
  await capture('13-argument-trio-partial-hints.png');

  // Fill all -> no missing; save.
  await setNative('#argument-evidence', TRIO_DOC.evidence);
  await setNative('#argument-reasoning', TRIO_DOC.reasoning);
  await clickButtonText('检查我的论证', '.argument-trio');
  await waitFor("!!document.querySelector('.argument-hints') && document.querySelectorAll('.argument-hints-missing li').length === 0 && document.querySelectorAll('.argument-hints-questions li').length >= 1", 10000, 'all-filled hints no missing fields');
  const fullHints = await ev(`({ missing: [...document.querySelectorAll('.argument-hints-missing li')].map(e => e.innerText.trim()), questions: [...document.querySelectorAll('.argument-hints-questions li')].map(e => e.innerText.trim()) })`);
  check('argument_trio_all_filled_shows_no_missing', fullHints.missing.length === 0 && fullHints.questions.length >= 1 && fullHints.questions[0].includes('请再核对'), JSON.stringify(fullHints));
  await clickButtonText('保存论证三栏', '.argument-trio');
  await waitFor("(document.querySelector('.argument-trio-message')?.innerText || '').includes('已保存你的论证三栏')", 12000, 'saved doc-level trio notice');
  await waitFor("(document.querySelector('.argument-trio-status')?.innerText || '').includes('已保存')", 8000, 'saved status');
  const savedDoc = await ev(`({ status: document.querySelector('.argument-trio-status')?.innerText || '', notice: document.querySelector('.argument-trio-message')?.innerText || '', claim: document.querySelector('#argument-claim')?.value || '' })`);
  results.trio.savedDoc = savedDoc;
  check('argument_trio_document_scope_saved', savedDoc.notice.includes('已保存你的论证三栏') && savedDoc.status.includes('已保存') && savedDoc.claim === TRIO_DOC.claim, JSON.stringify({ status: savedDoc.status, notice: savedDoc.notice }));
  await capture('14-argument-trio-saved.png');

  // Block scope: switch to the first real block, it should start empty; fill, hint, save.
  const blockId = blocksInfo.optionValues.find((v) => v !== '');
  await setNative('#argument-trio-block', blockId);
  await waitFor("(document.querySelector('.argument-trio-binding-note')?.innerText || '').includes('当前记录绑定所选段落') && !document.querySelector('.argument-trio-state')", 10000, 'block binding note');
  await waitFor("document.querySelector('#argument-claim')?.value === '' && (document.querySelector('.argument-trio-status')?.innerText || '').includes('尚未保存')", 10000, 'block record starts empty');
  await setNative('#argument-claim', TRIO_BLOCK.claim);
  await setNative('#argument-evidence', TRIO_BLOCK.evidence);
  await setNative('#argument-reasoning', TRIO_BLOCK.reasoning);
  await clickButtonText('保存论证三栏', '.argument-trio');
  await waitFor("(document.querySelector('.argument-trio-message')?.innerText || '').includes('已保存你的论证三栏')", 12000, 'saved block-level trio notice');
  const savedBlock = await ev(`({ status: document.querySelector('.argument-trio-status')?.innerText || '', notice: document.querySelector('.argument-trio-message')?.innerText || '', blockId: document.querySelector('#argument-trio-block')?.value || '' })`);
  results.trio.savedBlock = savedBlock;
  results.trio.blockId = blockId;
  check('argument_trio_block_scope_saved', savedBlock.blockId === blockId && savedBlock.notice.includes('已保存') && savedBlock.status.includes('已保存'), JSON.stringify({ blockId: blockId.slice(0, 12), status: savedBlock.status }));

  // Switch back to document scope -> doc record restored in UI.
  await setNative('#argument-trio-block', '');
  await waitFor(`document.querySelector('#argument-claim')?.value === ${js(TRIO_DOC.claim)} && !document.querySelector('.argument-trio-state')`, 10000, 'doc scope reloads saved record');
  check('argument_trio_scope_switch_restores_document_record', true, 'doc-level claim restored after switching blocks');
  await capture('15-argument-trio-block-saved.png');

  // Reload -> reopen reader -> both scopes persist from DB.
  await reloadUntilLibrary();
  await waitFor("document.querySelectorAll('.doc-button').length >= 1", 20000, 'docs after reload');
  await clickSel('.doc-button');
  await waitFor("!!document.querySelector('[data-view=\"reader\"]')", 20000, 'reader after reload');
  await clickSel('[data-nav="reader:scaffold"]');
  await waitFor("!!document.querySelector('#argument-claim') && !document.querySelector('.argument-trio-state')", 20000, 'trio loaded after reload');
  await waitFor(`document.querySelector('#argument-claim')?.value === ${js(TRIO_DOC.claim)} && document.querySelector('#argument-evidence')?.value === ${js(TRIO_DOC.evidence)} && document.querySelector('#argument-reasoning')?.value === ${js(TRIO_DOC.reasoning)}`, 12000, 'doc-level values restored after reload');
  const reloadedDoc = await ev(`({ claim: document.querySelector('#argument-claim')?.value || '', evidence: document.querySelector('#argument-evidence')?.value || '', reasoning: document.querySelector('#argument-reasoning')?.value || '', status: document.querySelector('.argument-trio-status')?.innerText || '' })`);
  results.trio.reloadedDoc = reloadedDoc;
  check('argument_trio_document_record_persists_after_reload', reloadedDoc.claim === TRIO_DOC.claim && reloadedDoc.evidence === TRIO_DOC.evidence && reloadedDoc.reasoning === TRIO_DOC.reasoning && reloadedDoc.status.includes('已保存'), JSON.stringify({ status: reloadedDoc.status, claimLen: reloadedDoc.claim.length }));
  await waitFor("document.querySelectorAll('#argument-trio-block option').length > 1", 12000, 'block options loaded after reload');
  await setNative('#argument-trio-block', blockId);
  await waitFor(`document.querySelector('#argument-claim')?.value === ${js(TRIO_BLOCK.claim)} && !document.querySelector('.argument-trio-state')`, 12000, 'block-level values restored after reload');
  const reloadedBlock = await ev(`({ claim: document.querySelector('#argument-claim')?.value || '', evidence: document.querySelector('#argument-evidence')?.value || '', reasoning: document.querySelector('#argument-reasoning')?.value || '', note: document.querySelector('.argument-trio-binding-note')?.innerText || '' })`);
  results.trio.reloadedBlock = reloadedBlock;
  check('argument_trio_block_record_persists_after_reload', reloadedBlock.claim === TRIO_BLOCK.claim && reloadedBlock.evidence === TRIO_BLOCK.evidence && reloadedBlock.reasoning === TRIO_BLOCK.reasoning, JSON.stringify({ claim: reloadedBlock.claim.slice(0, 30) }));
  await scrollSel('.argument-trio', 'start');
  await capture('16-argument-trio-reloaded.png');
} catch (error) {
  phaseErrors.push({ phase: 'argument_trio', error: String(error) });
  check('argument_trio_completed', false, String(error));
}

// ---- Final state / error review ----
try {
  const finalKb = await ev(`(async () => { const inv = window.__TAURI_INTERNALS__?.invoke; const st = await inv('knowledge_pack_status_cmd'); return { activeVersion: st.activeVersion, versions: (st.versions || []).map(v => ({ version: v.version, state: v.state, active: v.active })), importLog: (st.importLog || []).map(x => ({ action: x.action, from: x.fromVersion, to: x.toVersion, status: x.status })), activeCounts: st.activeCounts, target: st.target, normativeCount: st.normativeCount }; })()`);
  results.finalKb = finalKb;
  check('final_backend_state_after_ui_roundtrip', finalKb.activeVersion === BASE_VERSION && finalKb.versions.length === 2 && finalKb.versions.find((v) => v.version === BASE_VERSION)?.active === true && finalKb.activeCounts?.items === 96 && finalKb.activeCounts?.enabled === 96 && finalKb.normativeCount === 6 && finalKb.importLog.some((l) => l.action === 'rollback'), JSON.stringify({ active: finalKb.activeVersion, versions: finalKb.versions, enabled: finalKb.activeCounts?.enabled, imports: finalKb.importLog.map((l) => l.action) }));
} catch (error) {
  phaseErrors.push({ phase: 'final_state', error: String(error) });
  check('final_state_completed', false, String(error));
}
check('no_uncaught_page_exceptions', exceptions.length === 0, JSON.stringify(exceptions.slice(0, 5)));
check('no_console_error_messages', consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 8)));
check('no_phase_errors', phaseErrors.length === 0, JSON.stringify(phaseErrors));
results.phaseErrors = phaseErrors;
results.summary = { total: checks.length, passed: checks.filter((c) => c.passed).length, failed: checks.filter((c) => !c.passed).length, allChecksPass: checks.every((c) => c.passed) };
results.finishedAt = new Date().toISOString();
fs.writeFileSync(path.join(OUT_DIR, 'runtime-audit.json'), JSON.stringify(results, null, 2));
const lines = [
  'ResearchReader v0.3 UI runtime audit (CDP 9339, isolated profile, localhost synthetic update pack)',
  `generated: ${results.generatedAt} -> finished: ${results.finishedAt}`,
  `checks: ${results.summary.passed}/${results.summary.total} passed; allChecksPass=${results.summary.allChecksPass}`,
  `manifest: ${MANIFEST_URL} (update version ${UPDATE_VERSION})`,
  `page: ${target.url}`,
  '',
  ...checks.map((c) => `${c.passed ? 'PASS' : 'FAIL'} ${c.id}${c.detail ? ' — ' + String(c.detail).slice(0, 300) : ''}`),
  '',
  `phaseErrors: ${JSON.stringify(phaseErrors)}`,
  `exceptions: ${JSON.stringify(exceptions.slice(0, 5))}`,
  `consoleErrors: ${JSON.stringify(consoleErrors.slice(0, 8))}`,
  `screenshots: ${screenshots.map((s) => s.file).join(', ')}`,
];
fs.writeFileSync(path.join(OUT_DIR, 'runtime-audit.txt'), lines.join('\n') + '\n');
console.log(`\nSUMMARY ${results.summary.passed}/${results.summary.total} passed; allChecksPass=${results.summary.allChecksPass}`);
if (!results.summary.allChecksPass) process.exitCode = 1;
ws.close();
