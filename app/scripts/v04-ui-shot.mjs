// Lead smoke/probe helper for the UI redesign: connect to the local dev
// WebView2 CDP endpoint, optionally evaluate JS, then save a screenshot.
// Usage:
//   node app/scripts/v04-ui-shot.mjs --out path.png [--js "expr"] [--wait 800]
//        [--width 1280 --height 860] [--port 9339]
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}
const port = arg('port', process.env.CDP_PORT || '9339');
const width = Number(arg('width', '1280'));
const height = Number(arg('height', '860'));
const out = arg('out', path.resolve('build', 'v04-shot.png'));
const js = arg('js', '');
const jsFile = arg('js-file', '');
const expression = jsFile ? fs.readFileSync(jsFile, 'utf8') : js;
const waitMs = Number(arg('wait', '800'));
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target = targets.find((t) => t.type === 'page' && /localhost:1420|tauri\.localhost/.test(t.url || '')) || targets.find((t) => t.type === 'page');
if (!target) {
  console.error('No page target. targets:', targets.map((t) => ({ type: t.type, url: t.url })));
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
await cdp('Page.enable');
await cdp('Runtime.enable');
await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
if (expression) {
  const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) console.error('evaluate error:', r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  else if (r.result?.value !== undefined) console.log('eval:', JSON.stringify(r.result.value).slice(0, 2000));
}
await new Promise((r) => setTimeout(r, waitMs));
const shot = await cdp('Page.captureScreenshot', { format: 'png', fromSurface: true });
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
console.log(`saved ${out} (${fs.statSync(out).size} bytes) ${width}x${height}`);
ws.close();
