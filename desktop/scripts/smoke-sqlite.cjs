// End to end through the desktop build: the bundled server, the Rust connector and the real page.
//   npm run build && node scripts/smoke-sqlite.cjs
// The desktop file dialogs are replaced by a fake bridge that hands out two tokens: an existing
// fixture file and a new destination. Everything else is the shipped code.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { DatabaseSync } = require('node:sqlite')

const app = path.join(__dirname, '..', 'app')
const browserPath = process.env.I18N_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-migrator-sqlite-e2e-'))
const sourcePath = path.join(dir, 'legacy.sqlite')
const targetPath = path.join(dir, 'copy.sqlite')
const source = new DatabaseSync(sourcePath)
source.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price DECIMAL(10,2), picture BLOB);
  INSERT INTO items VALUES (1, 'тест ✓', '12.50', x'00ff'), (2, 'b', 0.1 + 0.2, NULL), (3, 'c', NULL, NULL);`)
source.close()
const sourceToken = 'sqlite-' + '1'.repeat(32)
const targetToken = 'sqlite-' + '2'.repeat(32)
const grants = new Map([
  [sourceToken, { path: sourcePath, create: false }],
  [targetToken, { path: targetPath, create: true }],
])

async function main() {
  process.env.DBF_CONNECTOR_BIN = path.join(app, 'native', process.platform === 'win32' ? 'db-connector.exe' : 'db-connector')
  const { startApp } = require(path.join(app, 'server.cjs'))
  const host = await startApp({
    clientDir: path.join(app, 'client'),
    preferredPort: 0,
    sqliteFiles: { resolve: (token) => grants.get(token) ?? null },
  })
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'data-migrator-sqlite-browser-'))
  const browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--user-data-dir=' + profile, 'about:blank'],
  { windowsHide: true, stdio: 'ignore' })
  let socket
  const errors = []
  try {
    const portFile = path.join(profile, 'DevToolsActivePort')
    for (let i = 0; !fs.existsSync(portFile) && i < 100; i++) await sleep(100)
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0]
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
    socket = new WebSocket(pages.find((p) => p.type === 'page').webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }) })
    let sequence = 0
    const pending = new Map()
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.id && pending.has(message.id)) {
        const task = pending.get(message.id); pending.delete(message.id)
        if (message.error) task.reject(new Error(JSON.stringify(message.error))); else task.resolve(message.result)
      }
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text)
    })
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
      return result.result.value
    }
    const waitFor = async (expression, attempts = 200) => {
      for (let i = 0; i < attempts; i++) { if (await evaluate(expression)) return; await sleep(100) }
      throw new Error('Timed out: ' + expression + '\n' + (await evaluate('document.body.innerText')).slice(0, 1500))
    }
    const clickText = (scope, text) => evaluate('Array.from(document.querySelectorAll(' + JSON.stringify(scope + ' button') + ')).find(b => b.textContent.trim() === ' + JSON.stringify(text) + ').click()')
    const select = (selector, value) => evaluate('(() => { const s = document.querySelector(' + JSON.stringify(selector) + '); s.value = ' + JSON.stringify(value) + '; s.dispatchEvent(new Event("change", { bubbles: true })); })()')
    const state = "async()=>({status:'unsupported',current:'0'})"
    await send('Runtime.enable'); await send('Page.enable')
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('dbf-inspector:language:v2','en');window.dataMigratorDesktop={updates:{get:" + state + ',check:' + state + ',download:' + state + ',install:' + state + ",onChange:()=>()=>{}},files:{openSqlite:async()=>({token:'" + sourceToken + "',name:'legacy.sqlite'}),createSqlite:async()=>({token:'" + targetToken + "',name:'copy.sqlite'})}};" })

    // SQL editor: open the fixture through the Rust connector and count its rows.
    await send('Page.navigate', { url: host.url + '/?view=editor' })
    await waitFor("!!document.querySelector('.cm-content')")
    await evaluate("document.querySelector('.sql-connection-status').click()")
    await waitFor("!!document.querySelector('.sql-connection-dialog[open]')")
    await evaluate("Array.from(document.querySelectorAll('.sql-engine-choice label')).find(l => l.textContent.includes('SQLite')).querySelector('input').click()")
    await waitFor("!!document.querySelector('.sql-sqlite-file button')")
    await evaluate("document.querySelector('.sql-sqlite-file button').click()")
    await waitFor("document.querySelector('.sql-sqlite-file input').value === 'legacy.sqlite'")
    await evaluate("document.querySelector('.sql-connection-form form').requestSubmit()")
    await waitFor("document.querySelector('.sql-connection-status').textContent.includes('SQLite · legacy.sqlite')")
    await evaluate("document.querySelector('.cm-content').focus()")
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
    await send('Input.insertText', { text: 'SELECT count(*) AS n, sum(length(name)) AS chars FROM items;' })
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2 })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2 })
    await waitFor("Array.from(document.querySelectorAll('.sql-grid-row [role=gridcell]')).map(c => c.textContent).join('|') === '3|8'")
    console.log('PASS: the SQL editor opens a SQLite file through the Rust connector and runs SQL on it.')

    // Migration: copy the fixture into a new file.
    await send('Page.navigate', { url: host.url + '/?view=transfer' })
    const sourceScope = '#database-migration fieldset:first-child', targetScope = '#database-migration fieldset:last-child'
    await waitFor("document.querySelectorAll('#database-migration fieldset').length === 2")
    await select(sourceScope + ' select', 'sqlite')
    await waitFor('!!document.querySelector(' + JSON.stringify(sourceScope + ' [data-sqlite-file]') + ')')
    await clickText(sourceScope, 'Choose file…')
    await select(targetScope + ' select', 'sqlite')
    await waitFor('!!document.querySelector(' + JSON.stringify(targetScope + ' [data-sqlite-file]') + ')')
    await clickText(targetScope, 'New file…')
    await waitFor('document.querySelector(' + JSON.stringify(targetScope + ' [data-sqlite-file]') + ").textContent.includes('copy.sqlite')")
    await clickText('#database-migration', 'Load structure')
    await waitFor("document.querySelector('#database-migration table tbody input[type=checkbox]') !== null")
    await evaluate("document.querySelector('#database-migration table tbody input[type=checkbox]').click()")
    await clickText('#database-migration', 'Build plan')
    await waitFor("document.querySelector('#review input[type=checkbox]') !== null")
    await evaluate("document.querySelector('#review input[type=checkbox]').click()")
    await evaluate("Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Start migration').click()")
    await waitFor("document.body.innerText.includes('Migration completed')", 300)
    const copy = new DatabaseSync(targetPath)
    const rows = copy.prepare('SELECT id, name, price, hex(picture) AS picture FROM items ORDER BY id').all().map((row) => ({ ...row }))
    copy.close()
    assert.deepEqual(rows, [
      { id: 1, name: 'тест ✓', price: '12.5', picture: '00FF' },
      { id: 2, name: 'b', price: '0.30000000000000004', picture: '' },
      { id: 3, name: 'c', price: null, picture: '' },
    ])
    assert.deepEqual(errors, [])
    console.log('PASS: a SQLite → SQLite migration in the desktop build copies every row exactly into a new file.')
  } finally {
    if (socket) socket.close()
    browser.kill()
    await host.close()
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })
