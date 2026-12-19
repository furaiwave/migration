// The ER diagram in a real browser against a mocked connector: 300 tables, layout off the main
// thread, search, hover highlighting, SVG/PNG export, remembered positions and "Open in editor".
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const cache = path.join(root, 'node_modules', '.cache');
fs.mkdirSync(cache, { recursive: true });
const profile = fs.mkdtempSync(path.join(cache, 'er-diagram-browser-'));
const downloads = fs.mkdtempSync(path.join(cache, 'er-diagram-downloads-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser, socket;
const errors = [], diagramBodies = [];

const name = i => 't' + String(i).padStart(3, '0');
const tables = Array.from({ length: 300 }, (_, i) => ({
  schema: 'public', name: name(i), kind: 'table',
  columns: [
    { name: 'id', dataType: 'integer', nullable: false, ordinal: 1, primaryKey: true },
    { name: 'parent_id', dataType: 'integer', nullable: true, ordinal: 2, primaryKey: false },
    { name: 'label', dataType: 'text', nullable: true, ordinal: 3, primaryKey: false },
  ],
}));
const foreignKeys = tables.slice(1).map((t, i) => ({
  name: t.name + '_parent', schema: 'public', table: t.name, columns: ['parent_id'],
  refSchema: 'public', refTable: name(Math.floor((i + 1) / 3)), refColumns: ['id'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION',
}));
foreignKeys.push({ name: 't001_client', schema: 'public', table: 't001', columns: ['label'], refSchema: 'crm', refTable: 'clients', refColumns: ['name'], onDelete: 'SET NULL', onUpdate: 'NO ACTION' });
const diagram = { engine: 'postgres', database: 'shop', elapsedMs: 12, truncated: false, tables, foreignKeys };
const inspect = { engine: 'postgres', database: 'shop', elapsedMs: 3, truncated: true, objects: tables.slice(0, 200).map(t => ({ schema: t.schema, name: t.name, kind: 'table', columns: t.columns.map(({ primaryKey, ...c }) => (void primaryKey, c)) })) };

const server = http.createServer((request, response) => {
  const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  let file = path.resolve(dist, '.' + pathname);
  if (file !== dist && !file.startsWith(dist + path.sep)) { response.writeHead(403); response.end(); return; }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html');
  response.setHeader('Content-Type', ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' })[path.extname(file)] || 'application/octet-stream');
  response.end(fs.readFileSync(file));
});

async function main() {
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    browser = spawn(process.env.I18N_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; !fs.existsSync(portFile) && i < 100; i++) await sleep(100);
    if (!fs.existsSync(portFile)) throw new Error('Browser did not start');
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    socket = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
    let sequence = 0;
    const pending = new Map();
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timeout = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 30000);
      pending.set(id, { resolve, reject, timeout }); socket.send(JSON.stringify({ id, method, params }));
    });
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const task = pending.get(message.id); if (!task) return;
        pending.delete(message.id); clearTimeout(task.timeout);
        if (message.error) task.reject(new Error(JSON.stringify(message.error))); else task.resolve(message.result);
      }
      if (message.method === 'Fetch.requestPaused') {
        const { requestId, request } = message.params;
        const pathname = new URL(request.url).pathname;
        const body = request.postData ? JSON.parse(request.postData) : null;
        if (pathname.endsWith('/diagram') && request.method === 'POST') diagramBodies.push(body);
        const data = request.method === 'OPTIONS' ? {} : pathname.endsWith('/diagram') ? diagram : pathname.endsWith('/inspect') ? inspect
          : pathname.endsWith('/catalog') ? { serverVersion: 'test', databases: ['shop'], connector: 'rust', elapsedMs: 2 } : {};
        void send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }, { name: 'Access-Control-Allow-Headers', value: 'content-type' }, { name: 'Access-Control-Allow-Methods', value: 'POST,GET,OPTIONS' }], body: Buffer.from(JSON.stringify(data)).toString('base64') }).catch(error => errors.push(String(error)));
      }
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    });
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const waitFor = async (expression, tries = 150) => {
      for (let i = 0; i < tries; i++) { if (await evaluate(expression)) return; await sleep(100); }
      throw new Error('Not found: ' + expression);
    };
    const screenshot = async file => {
      if (!process.env.UI_REVIEW) return;
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(cache, file + '.png'), Buffer.from(shot.data, 'base64'));
    };
    const mouse = (type, x, y) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    const hover = (x, y) => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
    const center = async id => evaluate("(()=>{const r=document.querySelector('.react-flow__node[data-id=\"'+CSS.escape(" + JSON.stringify(id) + ")+'\"]').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+14};})()");
    const transform = id => evaluate("document.querySelector('.react-flow__node[data-id=\"'+CSS.escape(" + JSON.stringify(id) + ")+'\"]')?.style.transform ?? ''");
    const nodeIdOf = table => JSON.stringify(['public', table]);

    await send('Runtime.enable'); await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
    await send('Fetch.enable', { patterns: [{ urlPattern: '*/dbf/native/*' }] });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('dbf-inspector:language:v2','en');" });
    const base = 'http://127.0.0.1:' + server.address().port;

    const connect = async () => {
      await waitFor("!!document.querySelector('[data-workspace-link=editor]')");
      await evaluate("document.querySelector('[data-workspace-link=editor]').click()");
      await waitFor("!!document.querySelector('.cm-content')");
      await evaluate("document.querySelector('.sql-connection-status').click()");
      await waitFor("!!document.querySelector('.sql-connection-dialog[open]')");
      const fill = (label, value) => evaluate("(()=>{const label=Array.from(document.querySelectorAll('.sql-connection-form label')).find(label=>label.firstChild.textContent===" + JSON.stringify(label) + ");const input=label.querySelector('input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input," + JSON.stringify(value) + ");input.dispatchEvent(new Event('input',{bubbles:true}));})()");
      await fill('User', 'test'); await fill('Password', 'diagram-secret'); await fill('Database name', 'shop');
      await evaluate("document.querySelector('.sql-connection-form form').requestSubmit()");
      await waitFor("document.querySelector('.sql-connection-status').textContent.includes('Connected') && !!document.querySelector('.sql-object-tree [role=tree]')");
    };
    const openDiagram = async () => {
      // Count main-thread stalls from the click until the diagram is drawn: layout runs in a worker.
      await evaluate("window.__gap=0;window.__last=performance.now();window.__ticker=setInterval(()=>{const now=performance.now();window.__gap=Math.max(window.__gap,now-window.__last);window.__last=now;},16)");
      await evaluate("document.querySelector('.sql-schema-heading [aria-label=\"Diagram\"]').click()");
      await waitFor("document.querySelectorAll('.er-diagram .react-flow__node').length === 301");
      return evaluate("(clearInterval(window.__ticker), window.__gap)");
    };

    await send('Page.navigate', { url: base });
    await connect();
    const gap = await openDiagram();
    assert.ok(gap < 1500, 'the page keeps responding while 300 tables are laid out (longest stall ' + Math.round(gap) + ' ms)');
    await waitFor("document.querySelectorAll('.er-diagram .react-flow__edge').length === " + foreignKeys.length);
    assert.ok(await evaluate("document.querySelector('.er-diagram').textContent.includes('300 tables, 300 relations')"));
    assert.ok(await evaluate("!!document.querySelector('.react-flow__node[data-id=\"'+CSS.escape('[\"crm\",\"clients\"]')+'\"].is-ghost')"), 'the table outside the diagram is drawn as a ghost');
    assert.deepEqual(Object.keys(diagramBodies[0]).sort(), ['database', 'encrypt', 'engine', 'host', 'password', 'port', 'trustServerCertificate', 'user']);
    await screenshot('er-diagram');
    // A modal dialog: focus moves into it and the editor behind it is out of reach.
    assert.ok(await evaluate("document.querySelector('.er-diagram').contains(document.activeElement)"), 'focus moves into the diagram');
    assert.ok(await evaluate("document.querySelector('.er-diagram').matches(':modal')"), 'the rest of the app is blocked behind a modal dialog');
    console.log('PASS: 300 tables and their relations are drawn without freezing the page.');

    // Search focuses a table and shows its details; hovering another table highlights its relations.
    await evaluate("(()=>{const input=document.querySelector('[data-er-search]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'t150');input.dispatchEvent(new Event('input',{bubbles:true}));input.form.requestSubmit();})()");
    await waitFor("document.querySelector('[data-er-details]')?.textContent.includes('t150')");
    assert.ok(await evaluate("document.querySelector('.react-flow__node[data-id=\"'+CSS.escape('[\"public\",\"t150\"]')+'\"]').classList.contains('selected')"));
    assert.ok(await evaluate("document.querySelector('[data-er-details]').textContent.includes('t050')"), 'details list the referenced table');
    assert.ok(await evaluate("document.querySelector('[data-er-details]').textContent.includes('t150_parent')"), 'details name the constraint');
    await sleep(600);
    await screenshot('er-diagram-focus');
    await evaluate("document.querySelector('.er-diagram [data-er-clear]').click()");
    await waitFor("!document.querySelector('[data-er-details]')");
    assert.equal(await evaluate("document.querySelectorAll('.react-flow__edge.is-related').length"), 0);
    const spot = await center(nodeIdOf('t150'));
    await hover(spot.x, spot.y);
    await waitFor("document.querySelectorAll('.react-flow__edge.is-related').length === 1");
    await waitFor("Array.from(document.querySelectorAll('.react-flow__edge-text')).some(t => t.textContent === 't150_parent')");
    await hover(5, 990);
    console.log('PASS: search focuses a table, and hovering a table highlights its relations.');

    // Exports: an SVG naming every table, and a PNG.
    await evaluate("document.querySelector('[data-er-export=svg]').click()");
    await waitFor("true");
    let svgFile;
    for (let i = 0; i < 100 && !svgFile; i++) { svgFile = fs.readdirSync(downloads).find(f => f.endsWith('.svg')); if (!svgFile) await sleep(100); }
    assert.ok(svgFile, 'an SVG file is downloaded');
    const svg = fs.readFileSync(path.join(downloads, svgFile), 'utf8');
    for (const t of tables) assert.ok(svg.includes('>' + t.name + '<'), t.name);
    assert.ok(svg.includes('>clients<'));
    await evaluate("document.querySelector('[data-er-export=png]').click()");
    let pngFile;
    for (let i = 0; i < 150 && !pngFile; i++) { pngFile = fs.readdirSync(downloads).find(f => f.endsWith('.png')); if (!pngFile) await sleep(100); }
    assert.ok(pngFile, 'a PNG file is downloaded');
    assert.deepEqual([...fs.readFileSync(path.join(downloads, pngFile)).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    console.log('PASS: the diagram exports as SVG with every table, and as PNG.');

    // Drag a table: its place is remembered (without table names) across a reload; Reset layout forgets it.
    const id = nodeIdOf('t150');
    const before = await transform(id);
    const from = await center(id);
    await mouse('mousePressed', from.x, from.y);
    for (let i = 1; i <= 10; i++) await mouse('mouseMoved', from.x + i * 20, from.y + i * 10);
    await mouse('mouseReleased', from.x + 200, from.y + 100);
    await waitFor("document.querySelector('.react-flow__node[data-id=\"'+CSS.escape('[\"public\",\"t150\"]')+'\"]').style.transform !== " + JSON.stringify(before));
    const dragged = await transform(id);
    const stored = await evaluate("Object.keys(localStorage).filter(k=>k.startsWith('dbf-inspector:er-layout:')).map(k=>localStorage.getItem(k))");
    assert.equal(stored.length, 1, 'one remembered layout');
    assert.ok(!stored[0].includes('t150') && !stored[0].includes('public') && !stored[0].includes('diagram-secret'), 'the layout holds no names or credentials');
    await send('Page.reload', { ignoreCache: true });
    await connect();
    await openDiagram();
    const point = text => (text.match(/-?[\d.]+/g) ?? []).map(Number);
    const [ax, ay] = point(await transform(id)), [ex, ey] = point(dragged);
    assert.ok(Math.abs(ax - ex) <= 1 && Math.abs(ay - ey) <= 1, 'the dragged table is back where it was left (whole pixels)');
    await evaluate("document.querySelector('[data-er-reset]').click()");
    await waitFor("document.querySelector('.react-flow__node[data-id=\"'+CSS.escape('[\"public\",\"t150\"]')+'\"]').style.transform !== " + JSON.stringify(dragged));
    assert.equal(await evaluate("Object.keys(localStorage).filter(k=>k.startsWith('dbf-inspector:er-layout:')).length"), 0, 'reset forgets the layout');
    console.log('PASS: dragged tables keep their place across a reload, and Reset layout lays them out again.');

    // Escape closes the diagram and gives focus back to the button that opened it.
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitFor("!document.querySelector('.er-diagram')");
    assert.equal(await evaluate("document.activeElement.getAttribute('aria-label')"), 'Diagram');
    console.log('PASS: the diagram is a modal dialog: focus inside, Escape closes it and returns focus.');
    await openDiagram();

    // Open in editor: the diagram closes and a new tab selects from the table.
    await evaluate("(()=>{const input=document.querySelector('[data-er-search]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'t042');input.dispatchEvent(new Event('input',{bubbles:true}));input.form.requestSubmit();})()");
    await waitFor("document.querySelector('[data-er-details]')?.textContent.includes('t042')");
    await evaluate("document.querySelector('[data-er-open]').click()");
    await waitFor("!document.querySelector('.er-diagram') && document.querySelector('.cm-content').textContent.includes('\"public\".\"t042\"')");
    assert.deepEqual(errors, []);
    console.log('PASS: Open in editor starts a new tab that selects from the table.');
  } finally {
    if (socket) socket.close();
    if (browser) browser.kill();
    server.close();
    await sleep(300);
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(downloads, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
