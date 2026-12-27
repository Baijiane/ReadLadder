// v0.4 UI redesign runtime audit (CDP, local dev app only, isolated profiles).
// Two phases:
//   --phase docs   isolated profile with 3 local PDFs (onboarding, library, knowledge, reader, trio, settings, responsive)
//   --phase empty  isolated profile with no documents (first-run onboarding + welcome + knowledge)
// No real model call, no knowledge-pack update, no destructive data action.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const PHASE = arg('phase', 'docs');
const PORT = arg('cdp-port', process.env.CDP_PORT || '9339');
const OUT_DIR = arg('out-dir', path.join(ROOT, 'docs', 'evidence', 'v0.4-ui-redesign', 'ui', 'runtime'));
const EXPECTED_DOCS = Number(arg('docs', '3'));
const W = 1320;
const H = 840;
fs.mkdirSync(OUT_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const screenshots = [];
const phaseErrors = [];
const exceptions = [];
const consoleErrors = [];
const results = { phase: PHASE, generatedAt: new Date().toISOString(), checks: [], screenshots: [], phaseErrors: [], exceptions: [], consoleErrors: [] };
function check(id, passed, detail) {
  checks.push({ id, passed: Boolean(passed), detail: detail === undefined ? '' : detail });
  console.log(`${passed ? 'PASS' : 'FAIL'} ${id}${detail ? ' — ' + String(detail).slice(0, 260) : ''}`);
}
function js(value) { return JSON.stringify(value); }
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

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
    await sleep(150);
  }
  throw new Error(`waitFor timeout (${label || expression.slice(0, 100)}): last=${JSON.stringify(last)} err=${lastErr || ''}`);
}
await cdp('Page.enable');
await cdp('Runtime.enable');
await cdp('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
await sleep(300);

async function capture(name) {
  await sleep(300);
  const shot = await cdp('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const file = path.join(OUT_DIR, name);
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  screenshots.push({ file: path.relative(ROOT, file).replaceAll('\\', '/'), bytes: fs.statSync(file).size });
  return file;
}
async function reload() {
  await ev('window.__v04AuditOld = 1').catch(() => undefined);
  await cdp('Page.reload', { ignoreCache: true });
  await waitFor("document.readyState === 'complete' && window.__v04AuditOld === undefined && !!document.querySelector('[data-view]')", 30000, 'page reload complete');
  await sleep(300);
}
async function clickSel(selector) {
  const ok = await ev(`(() => { const el = document.querySelector(${js(selector)}); if (!el) return false; el.scrollIntoView({ block: 'center', inline: 'nearest' }); el.click(); return true; })()`);
  if (!ok) throw new Error(`clickSel: not found ${selector}`);
  return true;
}
async function clickText(selector, text) {
  const res = await ev(`(() => {
    const list = [...document.querySelectorAll(${js(selector)})];
    const el = list.find((x) => (x.innerText || '').replace(/\\s+/g, ' ').includes(${js(text)}));
    if (!el) return { ok: false, found: list.map((x) => (x.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80)) };
    if (el.disabled) return { ok: false, reason: 'disabled' };
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    el.click();
    return { ok: true };
  })()`);
  if (!res?.ok) throw new Error(`clickText(${selector}, ${text}): ${JSON.stringify(res)}`);
  return res;
}
async function setNative(selector, value) {
  const res = await ev(`(() => {
    const el = document.querySelector(${js(selector)});
    if (!el) return { ok: false, reason: 'missing' };
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${js(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: el.value };
  })()`);
  if (!res?.ok) throw new Error(`setNative(${selector}): ${JSON.stringify(res)}`);
  return res.value;
}
async function readText(selector) {
  return norm(await ev(`(() => { const e = document.querySelector(${js(selector)}); return e ? (e.innerText || '') : ''; })()`));
}
async function clickNav(view) {
  await clickSel(`.v4-rail-item[data-nav=${js(view)}]`);
  await waitFor(`document.querySelector('[data-view]')?.getAttribute('data-view') === ${js(view)}`, 12000, `view ${view}`);
  await sleep(250);
}
async function assertBaseShell() {
  const info = await ev(`(() => {
    const rap = (s) => { const e = document.querySelector(s); return e ? (e.innerText || '').replace(/\\s+/g, ' ').trim() : ''; };
    return {
      title: document.title,
      lang: document.documentElement.lang,
      h: window.innerHeight, w: window.innerWidth,
      view: document.querySelector('[data-view]')?.getAttribute('data-view') || '',
      v4app: !!document.querySelector('.v4-app'),
      topbar: !!document.querySelector('.v4-topbar'),
      topbarH: document.querySelector('.v4-topbar')?.getBoundingClientRect().height || 0,
      topbarText: rap('.v4-topbar'),
      navLabels: [...document.querySelectorAll('.v4-rail-item[data-nav]')].map((e) => e.getAttribute('data-nav')),
      navNames: [...document.querySelectorAll('.v4-rail-item[data-nav]')].map((e) => (e.innerText || '').replace(/\\s+/g, ' ').trim()),
      navIconCount: [...document.querySelectorAll('.v4-rail-item[data-nav]')].filter((e) => e.querySelector('svg')).length,
      navCurrent: document.querySelector('.v4-rail-item[aria-current="page"]')?.getAttribute('data-nav') || '',
      docSW: document.documentElement.scrollWidth,
      bodySW: document.body.scrollWidth,
      hOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  })()`);
  results.shell = info;
  check('document_title_is_localized_yanjiu', /研读/.test(info.title) && info.lang.startsWith('zh'), `${info.title} / lang=${info.lang}`);
  check('mature_shell_rendered', info.v4app && info.topbar && info.topbarH <= 76 && info.view === 'library' && !info.hOverflow, JSON.stringify({ view: info.view, topbarH: Math.round(info.topbarH), docSW: info.docSW, bodySW: info.bodySW }));
  check('main_navigation_five_icon_items', JSON.stringify(info.navLabels) === JSON.stringify(['library', 'reader', 'knowledge', 'references', 'settings']) && info.navIconCount === 5 && info.navCurrent === 'library', `labels=${info.navNames.join(' / ')}`);
  check('topbar_is_quiet_no_legacy_status_pills', !/FTS-only|翻译默认关闭|受限版/.test(info.topbarText) && !/Research Reading Workbench/.test(info.topbarText), info.topbarText.slice(0, 140));
  return info;
}
async function checkOnboarding(label) {
  await waitFor("!!document.querySelector('[data-onboarding=\"true\"]')", 10000, 'onboarding present');
  const ob = await ev(`(() => {
    const root = document.querySelector('[data-onboarding=\"true\"]');
    const r = root.getBoundingClientRect();
    return {
      text: (root.innerText || '').replace(/\\s+/g, ' ').trim(),
      len: (root.innerText || '').replace(/\\s+/g, ' ').trim().length,
      h: Math.round(r.height), w: Math.round(r.width),
      tiles: [...root.querySelectorAll('.v4-onboarding-tile')].map((e) => ({ text: (e.innerText || '').replace(/\\s+/g, ' ').trim(), icon: !!e.querySelector('svg') })),
      heading: root.querySelector('#onboarding-heading')?.innerText || '',
      skip: root.querySelector('.v4-link-button')?.innerText || '',
      sessionClose: root.querySelector('[aria-label^=\"先收起来\"]')?.getAttribute('aria-label') || '',
      hasDetails: !!root.querySelector('details'),
      pCount: root.querySelectorAll('p').length,
    };
  })()`);
  results.onboarding = ob;
  check(`${label}_onboarding_compact_first_run`, ob.tiles.length === 3 && ob.tiles.every((t) => t.icon) && ob.len <= 260 && ob.h <= 190 && ob.tiles[0].text.includes('导入 PDF') && ob.tiles[1].text.includes('知识库') && ob.tiles[2].text.includes('配置模型') && !ob.hasDetails, `len=${ob.len} h=${ob.h} tiles=${ob.tiles.map((t) => t.text).join(' | ')}`);
  check(`${label}_onboarding_no_api_key_required_message`, /无需先配置 API Key/.test(ob.text) && ob.tiles[2].text.includes('可选'), 'key-free entry + optional model tile');
  return ob;
}

// ======================= EMPTY PROFILE PHASE =======================
async function phaseEmpty() {
  await ev("localStorage.removeItem('rr.v03.onboarding.done')").catch(() => undefined);
  await reload();
  await waitFor("!!document.querySelector('[data-view=\"library\"]') && !document.querySelector('.v4-lib-skeleton')", 20000, 'empty library ready');
  await assertBaseShell();
  check('empty_profile_no_documents', (await ev("document.querySelectorAll('.v4-doc').length")) === 0, '0 docs in isolated empty profile');
  await checkOnboarding('empty');
  await capture('01-empty-onboarding.png');

  // Session-only hide: the strip comes back after reload.
  await clickSel('[data-onboarding="true"] [aria-label^="先收起来"]');
  await waitFor("!document.querySelector('[data-onboarding=\"true\"]')", 5000, 'session dismissed onboarding');
  await waitFor("!!document.querySelector('#library-welcome-heading')", 5000, 'empty welcome after session dismiss');
  const lsAfterSession = await ev("localStorage.getItem('rr.v03.onboarding.done')");
  check('empty_session_dismiss_shows_welcome_without_persisting', lsAfterSession === null && (await readText('.v4-welcome')).includes('从一篇 PDF 开始'), `localStorage=${JSON.stringify(lsAfterSession)}`);
  await capture('02-empty-welcome.png');
  await reload();
  await waitFor("!!document.querySelector('[data-view=\"library\"]')", 20000, 'library after reload');
  check('empty_onboarding_returns_after_session_only_dismiss', !!(await ev("!!document.querySelector('[data-onboarding=\"true\"]')")), 'strip returns on next load');

  // Tile → provider settings, then back to library keeps onboarding.
  await clickText('.v4-onboarding-tile', '配置模型');
  await waitFor("document.querySelector('[data-view]')?.getAttribute('data-view') === 'settings' && !!document.querySelector('#settings-panel-provider')", 10000, 'settings provider from onboarding tile');
  const st = await ev("({ active: document.querySelector('.v4-settings-navitem[aria-current=\"page\"]')?.getAttribute('data-settings-nav') || '', panel: !!document.querySelector('#settings-panel-provider') })");
  check('empty_onboarding_model_tile_opens_provider_settings', st.active === 'provider' && st.panel, JSON.stringify(st));
  await clickNav('library');
  await waitFor("!!document.querySelector('[data-onboarding=\"true\"]')", 8000, 'onboarding still available after provider detour');

  // Tile → knowledge browse (96 items in bundled pack), back to library.
  await clickText('.v4-onboarding-tile', '知识库');
  await waitFor("document.querySelector('[data-view]')?.getAttribute('data-view') === 'knowledge' && document.querySelectorAll('.v4-kb-hit').length >= 80", 20000, 'knowledge from onboarding tile');
  const hits = await ev("document.querySelectorAll('.v4-kb-hit').length");
  check('empty_onboarding_knowledge_tile_opens_bundled_kb', hits === 96 && !(await ev("!!document.querySelector('.view-knowledge [data-kb-admin=\"true\"]')")), `${hits} hits visible on browse`);
  await capture('03-empty-knowledge.png');
  await clickNav('library');

  // Skip persists; welcome remains after reload.
  await clickText('[data-onboarding="true"] .v4-link-button', '跳过');
  await waitFor("!document.querySelector('[data-onboarding=\"true\"]')", 5000, 'skip onboarding');
  const lsAfterSkip = await ev("localStorage.getItem('rr.v03.onboarding.done')");
  check('empty_skip_persists_choice', lsAfterSkip === '1', `localStorage=${JSON.stringify(lsAfterSkip)}`);
  await reload();
  await waitFor("!!document.querySelector('[data-view=\"library\"]')", 20000, 'library after skip reload');
  await waitFor("!!document.querySelector('#library-welcome-heading')", 8000, 'welcome after skip reload');
  check('empty_skip_is_remembered_after_reload', !(await ev("!!document.querySelector('[data-onboarding=\"true\"]')")) && (await readText('.v4-welcome')).includes('从一篇 PDF 开始'), 'onboarding hidden, welcome visible');
  await capture('04-empty-library-after-skip.png');

  // All nav views open without error in an empty profile.
  for (const [view, ready] of [
    ['references', "!!document.querySelector('#references-panel-library') || !!document.querySelector('#references-panel-curation')"],
    ['settings', "!!document.querySelector('#settings-panel-provider')"],
    ['knowledge', "document.querySelectorAll('.v4-kb-hit').length === 96"],
    ['reader', "!!document.querySelector('.v4-reader-empty-page, .v4-reader')"],
  ]) {
    try {
      await clickNav(view);
      await waitFor(ready, 12000, `empty view ${view}`);
      check(`empty_view_${view}_opens`, true, 'nav view ready');
    } catch (e) {
      check(`empty_view_${view}_opens`, false, String(e));
    }
  }
  await clickNav('library');
}

// ======================= DOCS PROFILE PHASE =======================
const TRIO = {
  claim: 'm6A 修饰通过 YTHDC1 影响卵母细胞中靶转录本的选择性加工。',
  evidence: '原文写到 YTHDC1 缺失导致广泛的 alternative polyadenylation 与异常 3′ UTR 长度。',
  reasoning: '作者由此把 m6A 读取蛋白与转录后加工联系起来，并据此提出后续机制问题。',
};

async function phaseDocs() {
  await ev("localStorage.removeItem('rr.v03.onboarding.done')").catch(() => undefined);
  await reload();
  await waitFor("!!document.querySelector('[data-view=\"library\"]') && !document.querySelector('.v4-lib-skeleton')", 20000, 'docs library ready');
  await waitFor("document.querySelectorAll('.v4-doc').length > 0", 15000, 'docs listed');
  await assertBaseShell();
  const docs = await ev(`([...document.querySelectorAll('.v4-doc')].map((e) => ({ id: e.getAttribute('data-doc-id') || '', title: e.querySelector('.v4-doc-title')?.innerText || '', text: (e.innerText || '').replace(/\\s+/g, ' ').trim() })))`);
  results.docs = docs;
  check('docs_profile_lists_local_documents', docs.length === EXPECTED_DOCS && docs.some((d) => d.title === 'ligature-hyphenation') && docs.some((d) => d.title === 'two-column') && docs.some((d) => d.title === 'single-column'), docs.map((d) => d.title).join(' | '));
  check('doc_rows_are_compact_icon_rows', docs.every((d) => d.title && d.text.includes('页')) && (await ev("document.querySelectorAll('.v4-doc svg').length >= 3")), 'icon rows with title + meta only');
  await checkOnboarding('docs');
  await capture('01-library-onboarding.png');

  // Onboarding → provider tile, then back; onboarding remains.
  await clickText('.v4-onboarding-tile', '配置模型');
  await waitFor("document.querySelector('[data-view]')?.getAttribute('data-view') === 'settings' && !!document.querySelector('#settings-panel-provider')", 10000, 'settings provider from tile');
  await clickNav('library');
  await waitFor("!!document.querySelector('[data-onboarding=\"true\"]')", 8000, 'onboarding after provider detour');

  // Dismiss with persisted skip; reload keeps it hidden.
  await clickText('[data-onboarding="true"] .v4-link-button', '跳过');
  await waitFor("!document.querySelector('[data-onboarding=\"true\"]')", 5000, 'onboarding skipped');
  const ls = await ev("localStorage.getItem('rr.v03.onboarding.done')");
  await reload();
  await waitFor("!!document.querySelector('[data-view=\"library\"]') && document.querySelectorAll('.v4-doc').length > 0", 20000, 'docs after reload');
  check('onboarding_skip_is_remembered_after_reload', ls === '1' && !(await ev("!!document.querySelector('[data-onboarding=\"true\"]')")), `localStorage=${JSON.stringify(ls)}`);
  await capture('02-library-docs.png');

  // Search + sort.
  await setNative('.v4-lib-search input', 'two');
  await waitFor("document.querySelectorAll('.v4-doc').length === 1", 5000, 'doc search filtered');
  const searchState = await ev("({ count: document.querySelectorAll('.v4-doc').length, label: document.querySelector('.v4-lib-count')?.innerText || '', title: document.querySelector('.v4-doc-title')?.innerText || '' })");
  check('library_search_filters_documents', searchState.count === 1 && /1 \/ 3/.test(searchState.label) && searchState.title.includes('two-column'), JSON.stringify(searchState));
  await clickSel('.v4-lib-search .v4-search-clear');
  await waitFor("document.querySelectorAll('.v4-doc').length === 3", 5000, 'doc search cleared');
  await setNative('.v4-lib-sort select', 'title');
  await waitFor("document.querySelector('.v4-doc .v4-doc-title')?.innerText === 'ligature-hyphenation'", 5000, 'sort by title');
  const order = await ev("[...document.querySelectorAll('.v4-doc-title')].map(e => e.innerText)");
  check('library_sort_menu_orders_docs', JSON.stringify(order) === JSON.stringify(['ligature-hyphenation', 'single-column', 'two-column']), order.join(' | '));
  await setNative('.v4-lib-sort select', 'recent');

  // ---- Knowledge browse ----
  await clickNav('knowledge');
  await waitFor("document.querySelectorAll('.v4-kb-hit').length >= 80", 20000, 'knowledge hits');
  const kb = await ev(`(() => {
    const t = (s) => { const e = document.querySelector(s); return e ? (e.innerText || '').replace(/\\s+/g, ' ').trim() : ''; };
    const hits = [...document.querySelectorAll('.v4-kb-hit')];
    return {
      hits: hits.length,
      sub: t('.v4-kb-sub'),
      result: t('.v4-kb-resultcount'),
      firstQuote: hits[0]?.querySelector('.v4-kb-hit-quote')?.innerText?.trim() || '',
      firstId: hits[0]?.getAttribute('data-kb-item-id') || '',
      hasAdmin: !!document.querySelector('[data-view=\"knowledge\"] [data-kb-admin=\"true\"]'),
      hasOldHero: !!document.querySelector('.kb-hero-metrics, .kb-policy'),
      detail: !!document.querySelector('.v4-kb-detail .kb-item-compact'),
      chipLabels: [...document.querySelectorAll('.v4-chiprow .v4-chip')].map(e => (e.innerText || '').replace(/\\s+/g, ' ').trim()),
      manage: !!document.querySelector('.v4-kb-manage'),
      detailAnalysisRows: document.querySelectorAll('.v4-kb-detail .kb-analysis-row').length,
      detailQuoteLang: document.querySelector('.v4-kb-detail .kb-quote')?.getAttribute('lang') || '',
      detailText: t('.v4-kb-detail').slice(0, 160),
    };
  })()`);
  results.knowledge = kb;
  check('knowledge_browse_is_master_detail_with_96_items', kb.hits === 96 && kb.detail && kb.firstQuote.length > 10 && kb.detailQuoteLang === 'en', `hits=${kb.hits} first=${kb.firstQuote.slice(0, 60)}`);
  check('knowledge_browse_has_no_admin_panels_or_legacy_hero', !kb.hasAdmin && !kb.hasOldHero && kb.manage, JSON.stringify({ hasAdmin: kb.hasAdmin, hasOldHero: kb.hasOldHero, manage: kb.manage }));
  check('knowledge_browse_sub_is_concise', kb.sub.length > 0 && kb.sub.length <= 120, kb.sub);
  await capture('03-knowledge-browse.png');

  // Search then discipline chip then more-filters reset.
  const uniqueNeedle = kb.firstQuote.split(/\s+/).slice(0, 2).join(' ');
  await setNative('#kb-browse-search', uniqueNeedle);
  await waitFor("document.querySelectorAll('.v4-kb-hit').length < 96 && document.querySelectorAll('.v4-kb-hit').length > 0", 5000, 'knowledge search filtered');
  const activeAfterSearch = await ev("document.querySelectorAll('.v4-kb-hit').length");
  check('knowledge_search_filters_locally', activeAfterSearch > 0 && activeAfterSearch < 96, `query=${JSON.stringify(uniqueNeedle)} → ${activeAfterSearch} hits`);
  await clickSel('#kb-browse-search ~ .v4-search-clear, .v4-kb-search .v4-search-clear');
  await waitFor("document.querySelectorAll('.v4-kb-hit').length === 96", 5000, 'knowledge search cleared');

  await clickSel('.v4-chip[data-discipline]');
  await waitFor("document.querySelectorAll('.v4-kb-hit').length === 24", 5000, 'discipline chip filtered');
  const disc = await ev("({ count: document.querySelectorAll('.v4-kb-hit').length, result: document.querySelector('.v4-kb-resultcount')?.innerText || '', activeCode: document.querySelector('.v4-chip.active')?.getAttribute('data-discipline') || '' })");
  check('knowledge_discipline_chip_filters', disc.count === 24 && /24 \/ 96/.test(disc.result) && !!disc.activeCode, JSON.stringify(disc));
  await clickSel('.v4-kb-more-toggle');
  await waitFor("!!document.querySelector('#kb-more-filters')", 5000, 'more filters open');
  await setNative('#kb-more-filters select[aria-label="按句型类型筛选"]', 'sentence_template');
  await waitFor("document.querySelectorAll('.v4-kb-hit').length > 0 && document.querySelectorAll('.v4-kb-hit').length < 24", 5000, 'pattern + discipline filtered');
  const filtered = await ev("({ count: document.querySelectorAll('.v4-kb-hit').length, result: document.querySelector('.v4-kb-resultcount')?.innerText || '', badge: document.querySelector('.v4-kb-filter-badge')?.innerText || '' })");
  check('knowledge_more_filters_pattern_and_badge', filtered.count === 12 && filtered.badge === '1', JSON.stringify(filtered));
  await capture('04-knowledge-filtered.png');
  await clickSel('.v4-kb-more-reset');
  await clickSel('.v4-chip[data-discipline]');
  await waitFor("document.querySelectorAll('.v4-kb-hit').length === 96", 5000, 'knowledge filters reset');
  await clickSel('.v4-kb-more-toggle');

  // Select second hit; detail updates, then disable/re-enable via compact card.
  const secondHit = await ev(`(() => { const h = document.querySelectorAll('.v4-kb-hit')[1]; h.click(); return { id: h.getAttribute('data-kb-item-id') || '', quote: h.querySelector('.v4-kb-hit-quote')?.innerText?.trim() || '' }; })()`);
  await sleep(250);
  const selected = await ev("({ quote: document.querySelector('.v4-kb-detail .kb-quote')?.innerText?.trim() || '', pressed: document.querySelectorAll('.v4-kb-hit')[1]?.getAttribute('aria-pressed') || '', detailText: (document.querySelector('.v4-kb-detail')?.innerText || '').slice(0, 200) })");
  check('knowledge_hit_selection_updates_detail', selected.pressed === 'true' && selected.quote.length > 10 && secondHit.quote.length > 5, selected.quote.slice(0, 70));
  const toggleBtn = await ev("(() => { const b = document.querySelector('.v4-kb-detail .kb-toggle-button'); return { text: (b?.innerText || '').trim(), title: b?.getAttribute('title') || '', id: b?.getAttribute('aria-label') || '' }; })()");
  await clickSel('.v4-kb-detail .kb-toggle-button');
  await waitFor("(document.querySelector('.v4-kb-actionmsg')?.innerText || '').includes('已禁用')", 12000, 'disable notice in browser');
  const disabled = await ev("({ notice: document.querySelector('.v4-kb-actionmsg')?.innerText || '', off: !!document.querySelector('.v4-kb-detail .kb-item-disabled'), offChip: document.querySelector('.v4-kb-detail .v4-kb-off')?.innerText || '', button: document.querySelector('.v4-kb-detail .kb-toggle-button')?.innerText || '' })");
  check('knowledge_disable_from_browse_keeps_item_visible_as_disabled', disabled.notice.includes('已禁用') && disabled.off && disabled.button.length > 0, JSON.stringify({ before: toggleBtn, after: disabled.button, off: disabled.off, notice: disabled.notice }));
  await capture('05-knowledge-compact-detail-disabled.png');
  await clickSel('.v4-kb-detail .kb-toggle-button');
  await waitFor("(document.querySelector('.v4-kb-actionmsg')?.innerText || '').includes('已启用')", 12000, 'enable notice in browser');
  check('knowledge_reenable_from_browse', (await readText('.v4-kb-actionmsg')).includes('已启用') && !(await ev("!!document.querySelector('.v4-kb-detail .kb-item-disabled')")), 're-enabled from same compact card');

  // "知识包管理" opens the admin page inside settings.
  await clickSel('.v4-kb-manage');
  await waitFor("document.querySelector('[data-view]')?.getAttribute('data-view') === 'settings' && document.querySelector('.v4-settings-navitem[aria-current=\"page\"]')?.getAttribute('data-settings-nav') === 'knowledge' && !!document.querySelector('#settings-panel-knowledge [data-kb-admin=\"true\"]') && !!document.querySelector('.kb-version-row[data-version=\"biomed-open-v1.0.0\"]') && !!document.querySelector('#kb-manifest-url')", 20000, 'KB admin loaded from manage button');
  const admin = await ev("({ text: (document.querySelector('#settings-panel-knowledge')?.innerText || '').replace(/\\s+/g, ' ').trim(), manifestUrl: !!document.querySelector('#kb-manifest-url'), version: document.querySelector('.kb-version-row')?.getAttribute('data-version') || '', base: !!document.querySelector('.kb-version-row[data-version=\"biomed-open-v1.0.0\"]') })");
  check('knowledge_manage_opens_admin_in_settings', admin.manifestUrl === true && admin.base === true, JSON.stringify({ manifestUrl: admin.manifestUrl, base: admin.base }));
  check('knowledge_admin_shows_active_builtin_pack', admin.base && admin.manifestUrl && admin.text.includes('biomed-open-v1.0.0'), `base row=${admin.base}, manifest input=${admin.manifestUrl}`);
  results.adminHead = admin.text.slice(0, 600);

  // ---- Reader workspace ----
  await clickNav('library');
  await waitFor("document.querySelectorAll('.v4-doc').length === 3", 10000, 'library before reader');
  await clickText('.v4-doc', 'ligature-hyphenation');
  await waitFor("!!document.querySelector('[data-view=\"reader\"] .v4-reader')", 15000, 'reader opened');
  await waitFor("document.querySelectorAll('.v4-pdf-scroll canvas').length >= 1", 20000, 'PDF canvas rendered');
  await waitFor("!!document.querySelector('#reader-dock') && !!document.querySelector('#reader-assistant')", 10000, 'dock and assistant mounted');
  await sleep(500);
  const reader = await ev(`(() => {
    const q = (s) => document.querySelector(s);
    const vis = (s) => { const e = q(s); return !!e && !e.hidden && e.getClientRects().length > 0; };
    const rr = (s) => { const e = q(s); if (!e) return { w: 0, x: 0 }; const r = e.getBoundingClientRect(); return { w: Math.round(r.width), x: Math.round(r.x) }; };
    const tab = (id) => { const e = q('#reader-tab-' + id); return { exists: !!e, active: e?.getAttribute('aria-selected') === 'true' || e?.getAttribute('aria-current') === 'page' || e?.classList.contains('active') || e?.classList.contains('is-active') || e?.getAttribute('aria-pressed') === 'true' }; };
    return {
      title: q('#reader-heading')?.innerText || '',
      zoom: q('.v4-zoom-value')?.innerText?.trim() || '',
      canvas: document.querySelectorAll('.v4-pdf-scroll canvas').length,
      pdf: rr('.v4-pdf-pane'), dock: rr('#reader-dock'), assistant: rr('#reader-assistant'),
      pdfScrollW: q('.v4-pdf-scroll')?.clientWidth || 0,
      dockVisible: vis('#reader-dock'), assistantVisible: vis('#reader-assistant'),
      hlCount: document.querySelectorAll('.v4-hl-item').length,
      hlQuote: q('.v4-hl-item .v4-hl-quote')?.innerText?.trim().slice(0, 60) || '',
      tabs: { scaffold: tab('scaffold'), postread: tab('postread'), translation: tab('translation') },
      panelsVisible: { scaffold: vis('#reader-panel-scaffold'), postread: vis('#reader-panel-postread'), translation: vis('#reader-panel-translation') },
      trio: !!q('.argument-trio'), claim: !!q('#argument-claim'),
      sessionGoal: !!q('#session-goal-edit'),
      toolbarButtons: [...document.querySelectorAll('.v4-reader-tools button')].map((b) => b.getAttribute('aria-label') || b.getAttribute('title') || (b.innerText || '').trim()).filter(Boolean).slice(0, 14),
      readerW: Math.round(q('.v4-reader')?.getBoundingClientRect().width || 0),
      docSW: document.documentElement.scrollWidth,
    };
  })()`);
  results.reader = reader;
  check('reader_opens_with_pdf_canvas_and_title', reader.title === 'ligature-hyphenation' && reader.canvas >= 1 && reader.zoom.length > 0, JSON.stringify({ title: reader.title, zoom: reader.zoom, canvas: reader.canvas }));
  check('reader_three_pane_toolbar_icons', reader.dockVisible && reader.assistantVisible && reader.pdf.w >= 300 && reader.assistant.w >= 260 && reader.dock.w >= 180 && reader.toolbarButtons.length >= 4, JSON.stringify({ pdf: reader.pdf, dock: reader.dock, assistant: reader.assistant, buttons: reader.toolbarButtons }));
  check('reader_highlighter_dock_lists_saved_highlights', reader.hlCount === 11 && reader.hlQuote.length > 5, `count=${reader.hlCount} first=${reader.hlQuote}`);
  check('reader_default_tab_is_scaffold_and_trio_present', reader.tabs.scaffold.active && reader.panelsVisible.scaffold && !reader.panelsVisible.postread && reader.trio && reader.claim, JSON.stringify(reader.tabs));
  await capture('06-reader-workspace.png');

  // Toolbar toggles: dock off/on, assistant off/on.
  await clickSel('.v4-tool-button[aria-controls="reader-dock"]');
  await waitFor("document.querySelector('.v4-tool-button[aria-controls=\"reader-dock\"]')?.getAttribute('aria-expanded') === 'false' && document.querySelector('#reader-dock')?.hidden === true", 5000, 'dock collapsed');
  await clickSel('.v4-tool-button[aria-controls="reader-dock"]');
  await waitFor("document.querySelector('.v4-tool-button[aria-controls=\"reader-dock\"]')?.getAttribute('aria-expanded') === 'true' && document.querySelector('#reader-dock')?.hidden === false", 5000, 'dock expanded');
  await clickSel('.v4-tool-button[aria-controls="reader-assistant"]');
  await waitFor("document.querySelector('.v4-tool-button[aria-controls=\"reader-assistant\"]')?.getAttribute('aria-expanded') === 'false' && document.querySelector('#reader-assistant')?.hidden === true", 5000, 'assistant collapsed');
  await clickSel('.v4-tool-button[aria-controls="reader-assistant"]');
  await waitFor("document.querySelector('.v4-tool-button[aria-controls=\"reader-assistant\"]')?.getAttribute('aria-expanded') === 'true' && document.querySelector('#reader-assistant')?.hidden === false", 5000, 'assistant expanded');
  check('reader_toolbar_toggles_dock_and_assistant', true, 'both collapse and restore');

  // Assistant tabs switch without dropping the PDF canvas.
  await clickSel('#reader-tab-postread');
  await waitFor("!!document.querySelector('#reader-panel-postread')?.getClientRects().length && !document.querySelector('#reader-panel-scaffold')?.getClientRects().length", 8000, 'postread tab shown');
  const tabs1 = await ev("({ visible: !!document.querySelector('#reader-panel-postread')?.getClientRects().length, canvas: document.querySelectorAll('.v4-pdf-scroll canvas').length, title: document.querySelector('#reader-heading')?.innerText || '' })");
  check('reader_postread_tab_keeps_pdf_mounted', tabs1.visible && tabs1.canvas >= 1 && tabs1.title === 'ligature-hyphenation', JSON.stringify(tabs1));
  await clickSel('#reader-tab-translation');
  await waitFor("!!document.querySelector('#reader-panel-translation')?.getClientRects().length", 8000, 'translation tab shown');
  const tabs2 = await ev("({ visible: !!document.querySelector('#reader-panel-translation')?.getClientRects().length, canvas: document.querySelectorAll('.v4-pdf-scroll canvas').length, title: document.querySelector('#reader-heading')?.innerText || '', body: (document.querySelector('#reader-panel-translation')?.innerText || '').slice(0, 100) })");
  check('reader_translation_tab_keeps_pdf_mounted', tabs2.visible && tabs2.canvas >= 1 && tabs2.title === 'ligature-hyphenation', JSON.stringify(tabs2));
  await capture('07-reader-translation-tab.png');
  await clickSel('#reader-tab-scaffold');
  await waitFor("!!document.querySelector('#reader-panel-scaffold')?.getClientRects().length", 8000, 'scaffold tab back');
  check('reader_assistant_tabs_switch_in_place', true, 'postread → translation → scaffold, PDF stayed mounted');

  // Argument trio: write, save, reload, reopen, verify values and local hints.
  await waitFor("!!document.querySelector('#argument-claim') && !document.querySelector('.argument-trio-state')", 12000, 'trio loaded');
  const wasOpen = await ev("document.querySelector('.argument-trio')?.open === true");
  if (!wasOpen) await clickSel('.argument-trio > summary');
  await setNative('#argument-claim', TRIO.claim);
  await setNative('#argument-evidence', TRIO.evidence);
  await setNative('#argument-reasoning', TRIO.reasoning);
  await clickText('.argument-trio button', '检查我的论证');
  await waitFor("!!document.querySelector('.argument-hints') && (document.querySelector('.argument-hints-questions')?.innerText || '').includes('请再核对')", 10000, 'local hints for filled trio');
  const hints = await ev("({ questions: [...document.querySelectorAll('.argument-hints-questions li')].map(e => (e.innerText || '').trim()), missing: [...document.querySelectorAll('.argument-hints-missing li')].map(e => (e.innerText || '').trim()) })");
  check('argument_trio_local_hints_no_model_for_filled_trio', hints.questions.length >= 1 && hints.questions.some((q) => q.includes('请再核对')) && hints.missing.length === 0, JSON.stringify(hints));
  await clickText('.argument-trio button', '保存论证三栏');
  await waitFor("(document.querySelector('.argument-trio-status')?.innerText || '').includes('已保存')", 12000, 'trio saved status');
  const saved = await ev("({ notice: document.querySelector('.argument-trio-message')?.innerText || '', status: document.querySelector('.argument-trio-status')?.innerText || '', claim: document.querySelector('#argument-claim')?.value || '', evidence: document.querySelector('#argument-evidence')?.value || '', reasoning: document.querySelector('#argument-reasoning')?.value || '' })");
  results.trio = { saved, hints };
  check('argument_trio_saves_to_local_profile', saved.claim === TRIO.claim && saved.evidence === TRIO.evidence && saved.reasoning === TRIO.reasoning && /已保存/.test(saved.notice + saved.status), JSON.stringify({ notice: saved.notice, status: saved.status }));
  await capture('08-argument-trio-saved.png');

  await reload();
  await waitFor("!!document.querySelector('[data-view=\"library\"]') && document.querySelectorAll('.v4-doc').length > 0", 20000, 'library after full reload');
  await clickText('.v4-doc', 'ligature-hyphenation');
  await waitFor("!!document.querySelector('[data-view=\"reader\"] .v4-reader') && document.querySelectorAll('.v4-pdf-scroll canvas').length >= 1", 20000, 'reader reopened after reload');
  await waitFor("!!document.querySelector('#argument-claim') && !document.querySelector('.argument-trio-state')", 15000, 'trio loaded after reload');
  await waitFor(`document.querySelector('#argument-claim')?.value === ${js(TRIO.claim)} && document.querySelector('#argument-evidence')?.value === ${js(TRIO.evidence)} && document.querySelector('#argument-reasoning')?.value === ${js(TRIO.reasoning)}`, 10000, 'trio values restored');
  const restored = await ev("({ claim: document.querySelector('#argument-claim')?.value || '', evidence: document.querySelector('#argument-evidence')?.value || '', reasoning: document.querySelector('#argument-reasoning')?.value || '', status: document.querySelector('.argument-trio-status')?.innerText || '' })");
  check('argument_trio_persists_after_reload', restored.claim === TRIO.claim && restored.evidence === TRIO.evidence && restored.reasoning === TRIO.reasoning, JSON.stringify({ status: restored.status, claimLen: restored.claim.length }));
  await capture('09-reader-reloaded.png');

  // Back button returns to library.
  await clickSel('.v4-reader-back');
  await waitFor("document.querySelector('[data-view]')?.getAttribute('data-view') === 'library'", 10000, 'reader back to library');
  check('reader_back_returns_to_library', (await ev("document.querySelectorAll('.v4-doc').length")) === 3, 'back arrow works');

  // ---- Settings: five icon sections ----
  await clickNav('settings');
  await waitFor("!!document.querySelector('#settings-panel-provider')", 10000, 'settings provider ready');
  const snav = await ev(`([...document.querySelectorAll('.v4-settings-navitem')].map((e) => ({ id: e.getAttribute('data-settings-nav') || '', text: (e.innerText || '').replace(/\\s+/g, ' ').trim(), icon: !!e.querySelector('svg') })))`);
  check('settings_has_five_icon_nav_sections', JSON.stringify(snav.map((s) => s.id)) === JSON.stringify(['provider', 'reading', 'knowledge', 'data', 'about']) && snav.every((s) => s.icon && s.text), snav.map((s) => s.text).join(' / '));
  const prov = await ev(`(() => { const p = document.querySelector('#settings-panel-provider'); const d = p?.querySelector('details.v4-provider-advanced'); return { visibleText: (p?.innerText || '').replace(/\\s+/g, ' ').trim(), hasCard: !!p?.querySelector('.v4-provider-card'), labels: [...p.querySelectorAll('label')].filter(l => l.getClientRects().length).map(l => (l.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40)), details: !!d, detailsOpen: !!d?.open, detailsText: d?.textContent || '', inputCount: p?.querySelectorAll('input').length || 0, save: !!([...p.querySelectorAll('button')].find(b => (b.innerText || '').trim() === '保存')), test: !!([...p.querySelectorAll('button')].find(b => (b.innerText || '').includes('测试连接'))) }; })()`);
  results.provider = { visibleText: prov.visibleText, detailsTextLen: prov.detailsText.length };
  check('settings_provider_main_card_is_simple', prov.hasCard && prov.visibleText.includes('API 地址') && prov.visibleText.includes('模型名称') && prov.visibleText.includes('API Key') && prov.visibleText.includes('保存') && prov.visibleText.includes('测试连接') && prov.save && prov.test, `main text len=${prov.visibleText.length}`);
  check('settings_provider_advanced_is_collapsed_by_default', prov.details && !prov.detailsOpen && /embedding/i.test(prov.detailsText) && !/embedding/i.test(prov.visibleText), JSON.stringify({ details: prov.details, open: prov.detailsOpen, mainLen: prov.visibleText.length }));
  await capture('10-settings-provider.png');
  await clickSel('details.v4-provider-advanced > summary');
  await waitFor("document.querySelector('details.v4-provider-advanced')?.open === true", 5000, 'provider advanced opened');
  await capture('11-settings-provider-advanced.png');
  await clickSel('details.v4-provider-advanced > summary');

  // Reading → reopen onboarding → library → session-dismiss; skip stays remembered.
  await clickSel('.v4-settings-navitem[data-settings-nav="reading"]');
  await waitFor("!!document.querySelector('#settings-panel-reading #welcome-reopen-heading')", 10000, 'reading panel ready');
  check('settings_reading_panel_available', !!(await ev("!!document.querySelector('#reading-defaults-heading')")) && (await readText('#settings-panel-reading')).includes('阅读与欢迎'), 'defaults + reopen onboarding');
  await capture('12-settings-reading.png');
  await clickText('#settings-panel-reading button', '重新查看欢迎引导');
  await waitFor("document.querySelector('[data-view]')?.getAttribute('data-view') === 'library' && !!document.querySelector('[data-onboarding=\"true\"]')", 10000, 'onboarding reopened from settings');
  check('onboarding_reopens_from_settings_reading', true, 'settings → reading → 重新查看欢迎引导 → library strip');
  await clickSel('[data-onboarding="true"] [aria-label^="先收起来"]');
  await waitFor("!document.querySelector('[data-onboarding=\"true\"]')", 5000, 'onboarding hidden again');
  await reload();
  await waitFor("!!document.querySelector('[data-view=\"library\"]')", 20000, 'library after reopen reload');
  check('onboarding_remains_skipped_after_reopen_and_session_dismiss', !(await ev("!!document.querySelector('[data-onboarding=\"true\"]')")), 'skip preference survives');
  await clickNav('settings');

  // Knowledge admin, data, about panels.
  await clickSel('.v4-settings-navitem[data-settings-nav="knowledge"]');
  await waitFor("!!document.querySelector('#settings-panel-knowledge [data-kb-admin=\"true\"]') && !!document.querySelector('#settings-panel-knowledge .kb-version-row[data-version=\"biomed-open-v1.0.0\"]') && !!document.querySelector('#settings-panel-knowledge #kb-manifest-url')", 20000, 'knowledge admin loaded');
  const kbAdmin = await ev("(() => { const p = document.querySelector('#settings-panel-knowledge'); const t = (p?.innerText || '').replace(/\\s+/g, ' ').trim(); return { version: p?.querySelector('.kb-version-row')?.getAttribute('data-version') || '', manifestUrl: !!p?.querySelector('#kb-manifest-url'), hasUpdateDetails: !!p?.querySelector('#kb-update'), text: t.slice(0, 200), len: t.length }; })()");
  check('settings_knowledge_contains_pack_admin', kbAdmin.version === 'biomed-open-v1.0.0' && kbAdmin.manifestUrl && kbAdmin.hasUpdateDetails, JSON.stringify({ version: kbAdmin.version, len: kbAdmin.len }));
  await capture('13-settings-knowledge.png');

  await clickSel('.v4-settings-navitem[data-settings-nav="data"]');
  await waitFor("!!document.querySelector('[data-settings-panel=\"data\"]')", 12000, 'data panel ready');
  const dataText = await readText('#settings-panel-data');
  check('settings_data_panel_lists_export_and_clear', /导出/.test(dataText) && /清除|删除|重置/.test(dataText) && dataText.length > 30, `len=${dataText.length}`);
  await capture('14-settings-data.png');

  await clickSel('.v4-settings-navitem[data-settings-nav="about"]');
  await waitFor("!!document.querySelector('#settings-panel-about')", 10000, 'about panel ready');
  const aboutText = await readText('#settings-panel-about');
  check('settings_about_panel_available', aboutText.length > 20 && /研读|ResearchReader|版本|限制|关于/.test(aboutText), `len=${aboutText.length}`);
  await capture('15-settings-about.png');

  // ---- References ----
  await clickNav('references');
  await waitFor("!!document.querySelector('#references-tab-library') && !!document.querySelector('#references-panel-library')", 12000, 'references library ready');
  const refs = await ev(`(() => { const t = (s) => { const e = document.querySelector(s); return e ? (e.innerText || '').replace(/\\s+/g, ' ').trim() : ''; }; return { tabs: [...document.querySelectorAll('.v4-tabs [role=\"tab\"]')].map(e => (e.innerText || '').trim()), h1: t('[data-view=\"references\"] h1'), bodyLen: t('#references-panel-library').length, body: t('#references-panel-library').slice(0, 140) }; })()`);
  check('references_view_has_two_tabs_and_content', refs.tabs.length === 2 && refs.tabs[0].includes('参考库') && refs.tabs[1].includes('检索') && refs.bodyLen > 20, `tabs=${refs.tabs.join(' / ')} bodyLen=${refs.bodyLen}`);
  await capture('16-references-library.png');
  await clickSel('#references-tab-curation');
  await waitFor("!!document.querySelector('#references-panel-curation') && (document.querySelector('#references-panel-curation')?.innerText || '').length > 20", 12000, 'curation tab ready');
  check('references_curation_tab_switches', (await readText('#references-panel-curation')).length > 20 && !!(await ev("!!document.querySelector('#references-panel-curation')")), 'curation panel shown');
  await capture('17-references-curation.png');

  // ---- Responsive 1100x720 ----
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  await clickNav('library');
  await waitFor("document.querySelectorAll('.v4-doc').length === 3", 8000, 'library 1100');
  const lib1100 = await ev("({ w: innerWidth, sw: document.documentElement.scrollWidth, bodySW: document.body.scrollWidth, overflow: document.documentElement.scrollWidth > innerWidth + 1, railW: Math.round(document.querySelector('.v4-rail')?.getBoundingClientRect().width || 0), docW: Math.round(document.querySelector('.v4-doc')?.getBoundingClientRect().width || 0) })");
  check('responsive_1100_library_no_overflow', lib1100.w === 1100 && !lib1100.overflow && lib1100.docW >= 600, JSON.stringify(lib1100));
  await capture('18-library-1100.png');
  await clickNav('knowledge');
  await waitFor("document.querySelectorAll('.v4-kb-hit').length === 96", 12000, 'knowledge 1100');
  const kb1100 = await ev("({ overflow: document.documentElement.scrollWidth > innerWidth + 1, sw: document.documentElement.scrollWidth, listW: Math.round(document.querySelector('.v4-kb-list')?.getBoundingClientRect().width || 0), detailW: Math.round(document.querySelector('.v4-kb-detail')?.getBoundingClientRect().width || 0) })");
  check('responsive_1100_knowledge_no_overflow', !kb1100.overflow && kb1100.listW > 200 && kb1100.detailW > 300, JSON.stringify(kb1100));
  await capture('19-knowledge-1100.png');
  await clickNav('library');
  await waitFor("document.querySelectorAll('.v4-doc').length === 3", 8000, 'library before 1100 reader');
  await clickText('.v4-doc', 'ligature-hyphenation');
  await waitFor("!!document.querySelector('[data-view=\"reader\"] .v4-reader') && document.querySelectorAll('.v4-pdf-scroll canvas').length >= 1", 20000, 'reader 1100');
  await sleep(700);
  const r1100 = await ev(`(() => { const q = (s) => document.querySelector(s); const rr = (s) => { const e = q(s); if (!e) return { w: 0 }; return { w: Math.round(e.getBoundingClientRect().width) }; }; return { w: innerWidth, overflow: document.documentElement.scrollWidth > innerWidth + 1, sw: document.documentElement.scrollWidth, dockHidden: q('#reader-dock')?.hidden === true, assistantVisible: !!q('#reader-assistant')?.getClientRects().length, pdf: rr('.v4-pdf-pane'), assistant: rr('#reader-assistant'), pdfScrollW: q('.v4-pdf-scroll')?.clientWidth || 0, zoom: q('.v4-zoom-value')?.innerText || '' }; })()`);
  check('responsive_1100_reader_auto_collapses_dock_pdf_usable', r1100.w === 1100 && !r1100.overflow && r1100.dockHidden && r1100.assistantVisible && r1100.pdf.w >= 420, JSON.stringify(r1100));
  await capture('20-reader-1100.png');

  // Small native window (the app's real desktop window can be ~853 CSS px on a
  // 150%-scaled screen): opening a document must start with a readable PDF,
  // not an assistant panel that squeezes it. The assistant is opt-in there.
  await cdp('Emulation.setDeviceMetricsOverride', { width: 900, height: 650, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  await clickNav('library');
  await waitFor("document.querySelectorAll('.v4-doc').length === 3", 8000, 'library narrow');
  await clickText('.v4-doc', 'ligature-hyphenation');
  await waitFor("!!document.querySelector('[data-view=\"reader\"] .v4-reader') && document.querySelectorAll('.v4-pdf-scroll canvas').length >= 1", 20000, 'reader narrow');
  await sleep(900);
  const rNarrow = await ev(`(() => { const q = (s) => document.querySelector(s); const rr = (s) => { const e = q(s); if (!e) return { w: 0 }; return { w: Math.round(e.getBoundingClientRect().width) }; }; return { w: innerWidth, overflow: document.documentElement.scrollWidth > innerWidth + 1, dockHidden: q('#reader-dock')?.hidden === true, assistantHidden: q('#reader-assistant')?.hidden === true, pdf: rr('.v4-pdf-pane'), zoom: q('.v4-zoom-value')?.innerText || '' }; })()`);
  results.narrowReader = rNarrow;
  check('narrow_reader_opens_document_first_full_pdf', rNarrow.w === 900 && !rNarrow.overflow && rNarrow.dockHidden && rNarrow.assistantHidden && rNarrow.pdf.w >= 600, JSON.stringify(rNarrow));
  await capture('21-reader-narrow-document-first.png');
  await clickSel('.v4-tool-button[aria-controls="reader-assistant"]');
  await waitFor("document.querySelector('.v4-tool-button[aria-controls=\"reader-assistant\"]')?.getAttribute('aria-expanded') === 'true' && document.querySelector('#reader-assistant')?.hidden === false", 5000, 'narrow assistant opened on demand');
  await sleep(800);
  const rNarrowOpen = await ev(`(() => { const q = (s) => document.querySelector(s); const rr = (s) => { const e = q(s); if (!e) return { w: 0 }; return { w: Math.round(e.getBoundingClientRect().width) }; }; return { overflow: document.documentElement.scrollWidth > innerWidth + 1, dockHidden: q('#reader-dock')?.hidden === true, assistantVisible: !!q('#reader-assistant')?.getClientRects().length, pdf: rr('.v4-pdf-pane'), assistant: rr('#reader-assistant'), zoom: q('.v4-zoom-value')?.innerText || '' }; })()`);
  results.narrowReaderWithAssistant = rNarrowOpen;
  check('narrow_reader_assistant_opens_on_demand', !rNarrowOpen.overflow && rNarrowOpen.assistantVisible && rNarrowOpen.pdf.w >= 350 && rNarrowOpen.dockHidden, JSON.stringify(rNarrowOpen));
  await capture('22-reader-narrow-assistant.png');
  await clickSel('.v4-tool-button[aria-controls="reader-assistant"]');
  await sleep(250);

  await cdp('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  await sleep(400);

  // The audit itself must not have installed an update, disabled a builtin item, or removed a doc.
  const finalKb = await ev(`(async () => {
    const inv = window.__TAURI_INTERNALS__?.invoke;
    if (!inv) return { noInvoke: true };
    const st = await inv('knowledge_pack_status_cmd');
    return { activeVersion: st.activeVersion || '', enabled: st.activeCounts?.enabled ?? -1, items: st.activeCounts?.items ?? -1, versions: (st.versions || []).map((v) => v.version), importLog: (st.importLog || []).map((l) => l.action) };
  })()`);
  results.finalKb = finalKb;
  check('docs_phase_final_backend_state_untouched', finalKb.activeVersion === 'biomed-open-v1.0.0' && finalKb.items === 96 && finalKb.enabled === 96 && JSON.stringify(finalKb.versions) === JSON.stringify(['biomed-open-v1.0.0']) && finalKb.importLog.includes('seed_bundled'), JSON.stringify(finalKb));
}

// ======================= RUN =======================
let before;
try {
  before = await ev("({ view: document.querySelector('[data-view]')?.getAttribute('data-view') || '', docs: document.querySelectorAll('.v4-doc').length, title: document.title })");
  results.before = before;
  if (PHASE === 'empty') await phaseEmpty();
  else await phaseDocs();
} catch (error) {
  phaseErrors.push({ phase: PHASE, error: String(error && error.stack ? error.stack : error) });
  check(`${PHASE}_phase_completed`, false, String(error).slice(0, 500));
  try { await capture('zz-failure.png'); } catch { /* ignore */ }
}

// ======================= FINAL =======================
check('no_uncaught_page_exceptions', exceptions.length === 0, JSON.stringify(exceptions.slice(0, 5)));
check('no_console_error_messages', consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 8)));
check('no_phase_errors', phaseErrors.length === 0, JSON.stringify(phaseErrors).slice(0, 500));
results.checks = checks;
results.screenshots = screenshots;
results.phaseErrors = phaseErrors;
results.exceptions = exceptions;
results.consoleErrors = consoleErrors;
results.summary = { total: checks.length, passed: checks.filter((c) => c.passed).length, failed: checks.filter((c) => !c.passed).length, allChecksPass: checks.every((c) => c.passed) };
results.finishedAt = new Date().toISOString();

const name = PHASE === 'empty' ? 'empty' : 'docs';
fs.writeFileSync(path.join(OUT_DIR, `runtime-audit-${name}.json`), JSON.stringify(results, null, 2));
const lines = [
  `ResearchReader v0.4 UI runtime audit — phase=${PHASE} (CDP ${PORT}, isolated profile, no real model call)`,
  `generated: ${results.generatedAt} -> finished: ${results.finishedAt}`,
  `checks: ${results.summary.passed}/${results.summary.total} passed; allChecksPass=${results.summary.allChecksPass}`,
  `page: ${target.url} title=${target.title || ''}`,
  `viewport: ${W}x${H} (responsive 1100x720 tested in docs phase)`,
  '',
  ...checks.map((c) => `${c.passed ? 'PASS' : 'FAIL'} ${c.id}${c.detail ? ' — ' + String(c.detail).slice(0, 400) : ''}`),
  '',
  `phaseErrors: ${JSON.stringify(phaseErrors)}`,
  `exceptions: ${JSON.stringify(exceptions.slice(0, 5))}`,
  `consoleErrors: ${JSON.stringify(consoleErrors.slice(0, 8))}`,
  `screenshots: ${screenshots.map((s) => s.file).join(', ')}`,
];
fs.writeFileSync(path.join(OUT_DIR, `runtime-audit-${name}.txt`), lines.join('\n') + '\n');
console.log(`\nSUMMARY ${results.summary.passed}/${results.summary.total} passed; allChecksPass=${results.summary.allChecksPass}`);
if (!results.summary.allChecksPass) process.exitCode = 1;
ws.close();
