// v0.4 UI — evaluate a JS expression file in the running dev app (read-only helper).
// Usage: node app/scripts/v04-ui-eval.mjs <expr-file> [--port 9339]
import fs from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: node app/scripts/v04-ui-eval.mjs <expr-file> [--port 9339]');
  process.exit(2);
}
const pi = process.argv.indexOf('--port');
const port = pi > 0 ? process.argv[pi + 1] : process.env.CDP_PORT || '9339';
const expression = fs.readFileSync(file, 'utf8');

const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target =
  targets.find((t) => t.type === 'page' && /localhost:1420|tauri\.localhost/.test(t.url || '')) ||
  targets.find((t) => t.type === 'page');
if (!target) {
  console.error('No page target at CDP port ' + port);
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
await cdp('Runtime.enable');
const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
if (r.exceptionDetails) {
  console.error('evaluate error:', r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  process.exitCode = 1;
} else if (r.result?.value !== undefined) {
  console.log(typeof r.result.value === 'string' ? r.result.value : JSON.stringify(r.result.value, null, 2));
}
ws.close();
