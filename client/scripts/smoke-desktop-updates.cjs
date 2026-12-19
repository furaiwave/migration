// The desktop update panel against a fake preload bridge: hidden in a browser, then each update state.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const cache = path.join(root, 'node_modules', '.cache');
fs.mkdirSync(cache, { recursive: true });
const profile = fs.mkdtempSync(path.join(cache, 'desktop-updates-browser-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser, socket;

const server = http.createServer((request, response) => {
  const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  let file = path.resolve(dist, '.' + pathname);
  if (file !== dist && !file.startsWith(dist + path.sep)) { response.writeHead(403); response.end(); return; }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html');
  response.setHeader('Content-Type', ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.wasm': 'application/wasm' })[path.extname(file)] ?? 'application/octet-stream');
  response.end(fs.readFileSync(file));
});

// Stands in for desktop/preload.cjs; the test drives its state and records the calls.
const fakeBridge = `(() => {
  const listeners = new Set();
  window.__updates = { calls: [], state: { status: 'idle', current: '0.1.7' } };
  const reply = () => Promise.resolve(window.__updates.state);
  window.__setUpdate = (state) => { window.__updates.state = state; listeners.forEach((l) => l(state)); };
  window.dataMigratorDesktop = { updates: {
    get: reply,
    check: () => { window.__updates.calls.push('check'); return reply(); },
    download: () => { window.__updates.calls.push('download'); return reply(); },
    install: () => { window.__updates.calls.push('install'); return reply(); },
    onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  } };
})();`;

async function main() {
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    browser = spawn(process.env.I18N_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; !fs.existsSync(portFile) && i < 100; i++) await sleep(100);
    if (!fs.existsSync(portFile)) throw new Error('Browser did not start');
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    socket = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
    let sequence = 0;
    const pending = new Map(), errors = [];
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        const task = pending.get(message.id); pending.delete(message.id);
        if (message.error) task.reject(new Error(JSON.stringify(message.error))); else task.resolve(message.result);
      }
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
    });
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    };
    const waitFor = async expression => {
      for (let i = 0; i < 100; i++) { if (await evaluate(expression)) return; await sleep(80); }
      throw new Error('Not found: ' + expression);
    };
    const url = 'http://127.0.0.1:' + server.address().port;
    await send('Runtime.enable'); await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    await send('Page.navigate', { url });
    await waitFor("!!document.querySelector('.app-sidebar-footer')");
    assert.equal(await evaluate("!!document.querySelector('.app-update')"), false, 'a browser shows no desktop update panel');

    await send('Page.addScriptToEvaluateOnNewDocument', { source: fakeBridge });
    await send('Page.navigate', { url });
    await waitFor("!!document.querySelector('.app-update')");
    const panel = "document.querySelector('.app-update')";
    assert.match(await evaluate(panel + ".textContent"), /Version 0\.1\.7/);
    await evaluate(panel + ".querySelector('[aria-label=\"Check for updates\"]').click()");
    await waitFor("window.__updates.calls.includes('check')");
    await evaluate("window.__setUpdate({status:'available',current:'0.1.7',version:'0.1.8'})");
    await waitFor(panel + ".classList.contains('is-offered') && " + panel + ".textContent.includes('Version 0.1.8 is available.')");
    if (process.env.UI_REVIEW) fs.writeFileSync(path.join(cache, 'desktop-update-available.png'), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    await evaluate("Array.from(" + panel + ".querySelectorAll('button')).find(b=>b.textContent.includes('Download update')).click()");
    await waitFor("window.__updates.calls.includes('download')");
    await evaluate("window.__setUpdate({status:'downloading',current:'0.1.7',version:'0.1.8',percent:37})");
    await waitFor(panel + ".querySelector('[role=progressbar]')?.getAttribute('aria-valuenow') === '37'");
    assert.match(await evaluate(panel + ".textContent"), /Downloading version 0\.1\.8: 37%/);
    await evaluate("window.__setUpdate({status:'ready',current:'0.1.7',version:'0.1.8'})");
    await waitFor(panel + ".textContent.includes('Restart and install')");
    await evaluate("Array.from(" + panel + ".querySelectorAll('button')).find(b=>b.textContent.includes('Restart and install')).click()");
    await waitFor("window.__updates.calls.includes('install')");
    await evaluate("window.__setUpdate({status:'error',current:'0.1.7',error:'HttpError: 404'})");
    await waitFor(panel + ".querySelector('.is-error')?.title === 'HttpError: 404'");
    await evaluate("window.__setUpdate({status:'unsupported',current:'0.1.7'})");
    await waitFor(panel + ".querySelector('a')?.href === 'https://github.com/furaiwave/migration/releases/latest'");
    assert.deepEqual(errors, []);
    console.log('PASS: desktop update panel hidden in a browser; check, download with progress, restart and install, errors and portable builds.');
  } finally {
    if (socket) socket.close();
    if (browser) browser.kill();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
