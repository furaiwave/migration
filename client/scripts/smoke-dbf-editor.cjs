const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const cache = path.join(root, 'node_modules', '.cache');
fs.mkdirSync(cache, { recursive: true });
const profile = fs.mkdtempSync(path.join(cache, 'dbf-editor-browser-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser, socket;
const errors = [], requests = [];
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
    browser = spawn(process.env.I18N_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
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
      const timeout = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 15000);
      pending.set(id, { resolve, reject, timeout }); socket.send(JSON.stringify({ id, method, params }));
    });
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const task = pending.get(message.id); if (!task) return;
        pending.delete(message.id); clearTimeout(task.timeout);
        if (message.error) task.reject(new Error(JSON.stringify(message.error))); else task.resolve(message.result);
      }
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
      if (message.method === 'Network.requestWillBeSent' && message.params.request.method === 'POST') requests.push(message.params.request.url);
    });
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const waitFor = async expression => {
      for (let i = 0; i < 100; i++) { if (await evaluate(expression)) return; await sleep(100); }
      throw new Error('Not found: ' + expression);
    };
    const captureUI = async (name, width = 1440, height = 1000) => {
      if (!process.env.UI_REVIEW) return;
      await send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor:1, mobile:false});
      await evaluate("document.fonts.ready.then(()=>window.scrollTo(0,0))");
      await sleep(150);
      const screenshot = await send('Page.captureScreenshot', {format:'png', captureBeyondViewport:false});
      fs.writeFileSync(path.join(cache, name + '.png'), Buffer.from(screenshot.data, 'base64'));
    };
    const token = 'dbf-' + 'a'.repeat(32);
    const bodies = [];
    let conflictNext = false, rowsServed = 0, folderMissing = false, slowFailTable = null, slowOpenTable = null;
    const shopToken = 'dbfdir-' + 'c'.repeat(32), stockToken = 'dbfdir-' + 'd'.repeat(32);
    const folderTables = [
      { name: 'CLIENTS.DBF', size: 4096, modified: '2026-12-20T09:00:00.000Z', records: 40, memo: true },
      { name: 'ORDERS.DBF', size: 2048, modified: '2026-12-20T09:00:00.000Z', records: 2, memo: false },
    ];
    const fields = [
      { name: 'NAME', type: 'C', length: 20, decimals: 0, editable: true, reason: null },
      { name: 'AMOUNT', type: 'N', length: 8, decimals: 2, editable: true, reason: null },
      { name: 'CODE', type: 'C', length: 6, decimals: 0, editable: false, reason: 'Used by index BYCODE' },
    ];
    const table = { name: 'ORDERS.DBF', encoding: 'cp866', recordCount: 2, fields, indexFiles: ['ORDERS.CDX'], memoFile: null, canAppend: false, appendReason: 'Records cannot be added to a table with an index: the index would miss them', canDelete: true, deleteReason: null, notice: null };
    let rows = [
      { recno: 1, deleted: false, version: 'v1', values: { NAME: 'Tea', AMOUNT: '3.50', CODE: 'T1' } },
      { recno: 2, deleted: true, version: 'v2', values: { NAME: 'Old', AMOUNT: '', CODE: 'O1' } },
    ];
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data); if (message.method !== 'Fetch.requestPaused') return;
      const { requestId, request } = message.params, route = new URL(request.url).pathname;
      let status = 200, data = {};
      const body = request.postData ? JSON.parse(request.postData) : null;
      if (body) bodies.push({ route, body });
      if (request.method === 'OPTIONS') data = {};
      else if (route === '/dbf/edit/folder') {
        if (folderMissing) { status = 400; data = { statusCode: 400, message: 'The DBF folder is missing: shop' }; }
        else data = { name: body.folder === stockToken ? 'stock' : 'shop', tables: body.folder === stockToken ? [] : folderTables };
      }
      else if (route === '/dbf/edit/open' && slowOpenTable && body.table === slowOpenTable) {
        setTimeout(() => void send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }], body: Buffer.from(JSON.stringify(table)).toString('base64') }).catch(() => {}), 1800);
        return;
      }
      else if (route === '/dbf/edit/open') data = table;
      else if (route === '/dbf/edit/rows' && slowFailTable && body.table === slowFailTable) {
        // An answer for the previous table that arrives late, and fails.
        setTimeout(() => void send('Fetch.fulfillRequest', { requestId, responseCode: 500, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }], body: Buffer.from(JSON.stringify({ statusCode: 500, message: 'Late failure of the previous table' })).toString('base64') }).catch(() => {}), 500);
        return;
      }
      else if (route === '/dbf/edit/rows') { rowsServed++; data = { total: rows.length, rows }; }
      else if (route === '/dbf/edit/update') {
        if (conflictNext) { status = 409; data = { statusCode: 409, message: 'The record was changed by another program. Reload it.' }; }
        else { const row = { ...rows[0], version: 'v1b', values: { ...rows[0].values, ...body.values } }; rows = [row, rows[1]]; data = row; }
      } else if (route === '/dbf/edit/delete') { const row = { ...rows[0], version: 'v1c', deleted: body.deleted }; rows = [row, rows[1]]; data = row; }
      else data = {};
      void send('Fetch.fulfillRequest', { requestId, responseCode: status, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }, { name: 'Access-Control-Allow-Headers', value: '*' }, { name: 'Access-Control-Allow-Methods', value: 'GET,POST,DELETE,OPTIONS' }], body: Buffer.from(JSON.stringify(data)).toString('base64') }).catch(error => errors.push(error.message));
    });
    await send('Runtime.enable'); await send('Network.enable'); await send('Page.enable');
    await send('Fetch.enable', { patterns: [{ urlPattern: '*/dbf/*', requestStage: 'Request' }] });
    const base = 'http://127.0.0.1:' + server.address().port;
    const english = "localStorage.setItem('dbf-inspector:language:v2','en');";
    await send('Page.addScriptToEvaluateOnNewDocument', { source: english });

    // A browser has no files to open: no entry, and the page says where editing works.
    await send('Page.navigate', { url: base + '/?view=home' });
    await waitFor("!!document.querySelector('[data-tool=editor]')");
    assert.equal(await evaluate("!!document.querySelector('[data-tool=dbf]') || !!document.querySelector('[data-workspace-link=dbf]')"), false, 'no DBF editor entry in a browser');
    await send('Page.navigate', { url: base + '/?view=dbf' });
    await waitFor("document.querySelector('[data-dbf-editor]')?.textContent.includes('DBF editing is available in the desktop app')");
    console.log('PASS: a browser offers no DBF editing and says it is in the desktop app.');

    // Desktop: open a table through the bridge; only its token reaches the API.
    const state = "async()=>({status:'unsupported',current:'0'})";
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "window.__dbfOpened=0;window.dataMigratorDesktop={updates:{get:" + state + ",check:" + state + ",download:" + state + ",install:" + state + ",onChange:()=>()=>{}},files:{openSqlite:async()=>null,createSqlite:async()=>null,openDbf:async()=>{window.__dbfOpened++;return{token:'" + token + "',name:'ORDERS.DBF'}},showDbfBackups:async()=>{window.__backups=true}}};" });
    await send('Page.navigate', { url: base + '/?view=home' });
    await waitFor("!!document.querySelector('[data-tool=dbf]') && !!document.querySelector('[data-workspace-link=dbf]')");
    await evaluate("document.querySelector('[data-workspace-link=dbf]').click()");
    await waitFor("[...document.querySelectorAll('[data-dbf-editor] button')].some(b => b.textContent.includes('Open DBF'))");
    await evaluate("[...document.querySelectorAll('[data-dbf-editor] button')].find(b => b.textContent.includes('Open DBF')).click()");
    await waitFor("document.querySelectorAll('[data-dbf-row]').length === 2");
    assert.equal(await evaluate("document.querySelector('[data-dbf-file]').textContent"), 'ORDERS.DBF');
    assert.ok(await evaluate("document.querySelector('[data-dbf-row=\"2\"]').hasAttribute('data-deleted')"), 'deleted record marked');
    assert.ok(bodies.every(({ body }) => body.file === token && Object.keys(body).every(k => ['file', 'encoding', 'offset', 'limit', 'search', 'deleted', 'recno', 'version', 'values', 'column'].includes(k))), 'only the token and record data are sent');
    const add = "[...document.querySelectorAll('[data-dbf-editor] button')].find(b => b.textContent.trim() === 'Add record')";
    assert.equal(await evaluate(add + '.disabled'), true, 'appending is refused for an indexed table');
    assert.ok(await evaluate("document.querySelector('[data-dbf-editor]').textContent.includes('Records cannot be added to a table with an index')"));
    assert.ok(await evaluate("document.querySelector('[data-dbf-editor]').textContent.includes('its save will overwrite your change')"), 'the editor warns about records open in the legacy program');
    console.log('PASS: the desktop app opens a table by token and shows records, deleted ones marked.');

    // Searching and paging read records again, but never reopen the table: each opening starts a
    // new editing session, so the next save would make yet another backup.
    const opens = () => bodies.filter(b => b.route === '/dbf/edit/open').length;
    const openedOnce = opens(), rowsBefore = rowsServed;
    await evaluate("(() => { const input = document.querySelector('[data-dbf-editor] input[type=search]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Tea'); input.dispatchEvent(new Event('input', { bubbles: true })); })()");
    for (let i = 0; i < 50 && rowsServed === rowsBefore; i++) await sleep(100);
    assert.ok(rowsServed > rowsBefore, 'search reads records again');
    assert.equal(bodies.filter(b => b.route === '/dbf/edit/rows').at(-1).body.search, 'Tea');
    await evaluate("(() => { const input = document.querySelector('[data-dbf-editor] input[type=search]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ''); input.dispatchEvent(new Event('input', { bubbles: true })); })()");
    await waitFor("document.querySelectorAll('[data-dbf-row]').length === 2");
    await sleep(400);
    assert.equal(opens(), openedOnce, 'search does not reopen the table');
    console.log('PASS: searching reads records again without reopening the table.');

    // Edit a record: read-only fields say why; only changed values are sent.
    await evaluate("document.querySelector('[data-dbf-row=\"1\"]').click()");
    await waitFor("!!document.querySelector('[data-dbf-form]')");
    assert.equal(await evaluate("document.querySelector('[data-dbf-field=CODE] input').disabled"), true);
    assert.ok(await evaluate("document.querySelector('[data-dbf-field=CODE]').textContent.includes('Used by index BYCODE')"));
    const type = (field, value) => evaluate("(() => { const input = document.querySelector('[data-dbf-field=" + field + "] input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, " + JSON.stringify(value) + "); input.dispatchEvent(new Event('input', { bubbles: true })); })()");
    await captureUI('dbf-editor');
    await type('AMOUNT', '9.00');
    await evaluate("document.querySelector('[data-dbf-form]').requestSubmit()");
    await waitFor("document.querySelector('[data-dbf-form] [role=status]')?.textContent === 'Saved to the file'");
    assert.deepEqual(bodies.filter(b => b.route === '/dbf/edit/update').at(-1).body, { file: token, recno: 1, version: 'v1', values: { AMOUNT: '9.00' } });
    assert.equal(await evaluate("document.querySelector('[data-dbf-row=\"1\"]').textContent.includes('9.00')"), true);
    console.log('PASS: saving sends only the changed value with the record version, and the grid shows the result.');

    // Another program changed the record: the conflict is shown with a way to reload it.
    conflictNext = true;
    await type('NAME', 'Green tea');
    await evaluate("document.querySelector('[data-dbf-form]').requestSubmit()");
    await waitFor("document.querySelector('[data-dbf-form] [role=alert]')?.textContent === 'The record was changed by another program. Reload it.'");
    conflictNext = false;
    const before = rowsServed;
    await evaluate("[...document.querySelectorAll('[data-dbf-form] button')].find(b => b.textContent.includes('Reload record')).click()");
    for (let i = 0; i < 50 && rowsServed === before; i++) await sleep(100);
    assert.ok(rowsServed > before, 'reload reads the records again');
    await waitFor("!document.querySelector('[data-dbf-form] [role=alert]')");
    console.log('PASS: a record changed by another program is refused with a reload button.');

    // Mark deleted, and the backup folder button reaches the bridge.
    await evaluate("[...document.querySelectorAll('[data-dbf-form] button')].find(b => b.textContent.includes('Mark deleted')).click()");
    await waitFor("document.querySelector('[data-dbf-form] [role=status]')?.textContent === 'Record marked deleted'");
    assert.deepEqual(bodies.filter(b => b.route === '/dbf/edit/delete').at(-1).body, { file: token, recno: 1, version: 'v1b', deleted: true });
    await evaluate("[...document.querySelectorAll('[data-dbf-editor] button')].find(b => b.textContent.includes('Show backups')).click()");
    await waitFor('window.__backups === true');
    assert.deepEqual(errors, []);
    console.log('PASS: marking deleted sends the version, and backups open through the desktop app.');

    // A table of a database container: deleting is refused with the reason, and the notice says why.
    Object.assign(table, { canDelete: false, deleteReason: 'This table belongs to a database container: delete records in the program that owns it', notice: 'This table belongs to a database container: its field rules and triggers are not run here' });
    await evaluate("[...document.querySelectorAll('[data-dbf-editor] button')].find(b => b.textContent.includes('Open DBF')).click()");
    await waitFor("document.querySelector('[data-dbf-editor]').textContent.includes('its field rules and triggers are not run here')");
    await evaluate("document.querySelector('[data-dbf-row=\"1\"]').click()");
    await waitFor("!!document.querySelector('[data-dbf-form]')");
    const mark = "[...document.querySelectorAll('[data-dbf-form] button')].find(b => /Mark deleted|Restore/.test(b.textContent))";
    assert.equal(await evaluate(mark + '.disabled'), true, 'delete is refused');
    assert.ok(await evaluate("document.querySelector('[data-dbf-form]').textContent.includes('delete records in the program that owns it')"));
    assert.deepEqual(errors, []);
    console.log('PASS: a table whose records cannot be deleted here says why and keeps the button off.');

    // Folders work like connections: saved in the desktop app, listed with their tables, opened by name.
    Object.assign(table, { canDelete: true, deleteReason: null, notice: null });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "window.__folders=[{token:'" + shopToken + "',name:'shop'}];window.__shown=[];window.dataMigratorDesktop={updates:{get:" + state + ",check:" + state + ",download:" + state + ",install:" + state + ",onChange:()=>()=>{}},files:{openSqlite:async()=>null,createSqlite:async()=>null,openDbf:async()=>null,showDbfBackups:async()=>{},listDbfFolders:async()=>window.__folders.slice(),addDbfFolder:async()=>{const f={token:'" + stockToken + "',name:'stock'};window.__folders.push(f);return f},showDbfFolder:async(t)=>{window.__shown.push(t)},forgetDbfFolder:async(t)=>{window.__folders=window.__folders.filter(f=>f.token!==t);return true}}};" });
    bodies.length = 0;
    await send('Page.navigate', { url: base + '/?view=dbf' });
    await waitFor("!!document.querySelector('[data-dbf-folder=\"" + shopToken + "\"]')");
    await evaluate("document.querySelector('[data-dbf-folder=\"" + shopToken + "\"]').click()");
    await waitFor("document.querySelectorAll('[data-dbf-table]').length === 2");
    assert.ok(await evaluate("document.querySelector('[data-dbf-table=\"CLIENTS.DBF\"]').textContent.includes('40')"), 'record counts are listed');
    await evaluate("document.querySelector('[data-dbf-table=\"ORDERS.DBF\"]').click()");
    await waitFor("document.querySelectorAll('[data-dbf-row]').length === 2");
    assert.deepEqual(bodies.find(b => b.route === '/dbf/edit/open').body, { folder: shopToken, table: 'ORDERS.DBF' });
    assert.ok(bodies.filter(b => b.route.startsWith('/dbf/edit/') && b.route !== '/dbf/edit/folder').every(b => b.body.folder === shopToken && b.body.table === 'ORDERS.DBF' && !('file' in b.body)), 'tables of a folder are named by folder token and table name');
    assert.equal(await evaluate("document.querySelector('[data-dbf-file]').textContent"), 'shop / ORDERS.DBF');
    assert.equal(await evaluate("document.querySelector('[data-dbf-table=\"ORDERS.DBF\"]').getAttribute('aria-current')"), 'true');
    await captureUI('dbf-editor-folder');
    console.log('PASS: a saved folder lists its tables, and a table opens by folder token and name.');

    // New tables saved into the folder show after Refresh; the folder opens in the file manager.
    folderTables.push({ name: 'GOODS.DBF', size: 1024, modified: '2026-12-20T10:00:00.000Z', records: 0, memo: false });
    await evaluate("[...document.querySelectorAll('[data-dbf-sources] button')].find(b => b.getAttribute('aria-label') === 'Refresh tables').click()");
    await waitFor("document.querySelectorAll('[data-dbf-table]').length === 3");
    await evaluate("[...document.querySelectorAll('[data-dbf-sources] button')].find(b => b.getAttribute('aria-label') === 'Show folder').click()");
    await waitFor("window.__shown.length === 1 && window.__shown[0] === '" + shopToken + "'");
    console.log('PASS: Refresh lists tables saved into the folder, and the folder opens in the file manager.');

    // Adding a folder selects it; an empty one says how to fill it; removing it keeps the files.
    await evaluate("[...document.querySelectorAll('[data-dbf-sources] button')].find(b => b.textContent.includes('Add folder')).click()");
    await waitFor("!!document.querySelector('[data-dbf-folder=\"" + stockToken + "\"][aria-current=true]')");
    await waitFor("document.querySelector('[data-dbf-sources]').textContent.includes('No .dbf tables in this folder yet')");
    await evaluate("[...document.querySelectorAll('[data-dbf-sources] button')].find(b => b.getAttribute('aria-label') === 'Remove folder from the list').click()");
    await waitFor("!document.querySelector('[data-dbf-folder=\"" + stockToken + "\"]')");
    assert.deepEqual(await evaluate('window.__folders.map(f => f.name)'), ['shop']);
    console.log('PASS: an added folder is selected, an empty one explains itself, and it can be removed from the list.');

    // A late, failing answer for the previous table never reaches the table opened after it.
    slowFailTable = 'GOODS.DBF';
    await evaluate("document.querySelector('[data-dbf-folder=\"" + shopToken + "\"]').click()");
    await waitFor("!!document.querySelector('[data-dbf-table=\"GOODS.DBF\"]')");
    await evaluate("document.querySelector('[data-dbf-table=\"GOODS.DBF\"]').click()");
    await sleep(150);
    // CLIENTS opens slowly: GOODS's failure arrives while it is still opening.
    slowOpenTable = 'CLIENTS.DBF';
    await evaluate("document.querySelector('[data-dbf-table=\"CLIENTS.DBF\"]').click()");
    for (let i = 0; i < 12; i++) {
      await sleep(100);
      assert.equal(await evaluate("document.querySelector('[data-dbf-editor]').textContent.includes('Late failure of the previous table')"), false, 'a stale error is not shown on the next table');
    }
    await waitFor("document.querySelector('[data-dbf-file]')?.textContent === 'shop / CLIENTS.DBF' && document.querySelectorAll('[data-dbf-row]').length === 2");
    slowFailTable = null;
    slowOpenTable = null;
    console.log('PASS: a late failure for the previous table is dropped.');

    // The table filter applies only while its box is shown: a shorter list hides nothing.
    for (let i = 1; i <= 8; i++) folderTables.push({ name: 'T' + i + '.DBF', size: 100, modified: '2026-12-20T10:00:00.000Z', records: i, memo: false });
    await evaluate("[...document.querySelectorAll('[data-dbf-sources] button')].find(b => b.getAttribute('aria-label') === 'Refresh tables').click()");
    await waitFor("!!document.querySelector('[data-dbf-sources] input[type=search]')");
    await evaluate("(() => { const input = document.querySelector('[data-dbf-sources] input[type=search]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'T1'); input.dispatchEvent(new Event('input', { bubbles: true })); })()");
    await waitFor("document.querySelectorAll('[data-dbf-table]').length === 1");
    folderTables.splice(3);
    await evaluate("[...document.querySelectorAll('[data-dbf-sources] button')].find(b => b.getAttribute('aria-label') === 'Refresh tables').click()");
    await waitFor("!document.querySelector('[data-dbf-sources] input[type=search]')");
    await waitFor("document.querySelectorAll('[data-dbf-table]').length === 3");
    console.log('PASS: a hidden table filter hides nothing.');

    // A folder that was moved or deleted says so.
    folderMissing = true;
    await evaluate("document.querySelector('[data-dbf-folder=\"" + shopToken + "\"]').click()");
    await waitFor("document.querySelector('[data-dbf-sources] [role=alert]')?.textContent.includes('The DBF folder is missing: shop')");
    assert.deepEqual(errors, []);
    console.log('PASS: a missing folder is reported by name.');
  } finally {
    if (socket) socket.close();
    if (browser) browser.kill();
    server.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
