// End to end through the desktop build: the ER diagram of a real SQLite file, read by the Rust
// connector, drawn by the shipped page, and exported as SVG.
//   npm run build && node scripts/smoke-er.cjs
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
const sourcePath = path.join(dir, 'orders.sqlite')
const downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'data-migrator-er-downloads-'))
const source = new DatabaseSync(sourcePath)
source.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE orders (id INTEGER, region TEXT, customer INTEGER REFERENCES customers(id) ON DELETE CASCADE, PRIMARY KEY (region, id));
  CREATE TABLE lines (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES lines(id), order_region TEXT, order_id INTEGER,
    FOREIGN KEY (order_region, order_id) REFERENCES orders(region, id));
  CREATE TABLE "заказы_архив" (id INTEGER PRIMARY KEY, note TEXT);
  CREATE VIEW big_orders AS SELECT * FROM orders;`)
source.close()
const sourceToken = 'sqlite-' + '1'.repeat(32)
const grants = new Map([[sourceToken, { path: sourcePath, create: false }]])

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
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('dbf-inspector:language:v2','en');window.dataMigratorDesktop={updates:{get:" + state + ',check:' + state + ',download:' + state + ',install:' + state + ",onChange:()=>()=>{}},files:{openSqlite:async()=>({token:'" + sourceToken + "',name:'orders.sqlite'}),createSqlite:async()=>null}};" })

    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads })
    await send('Page.navigate', { url: host.url + '/?view=editor' })
    await waitFor("!!document.querySelector('.cm-content')")
    await evaluate("document.querySelector('.sql-connection-status').click()")
    await waitFor("!!document.querySelector('.sql-connection-dialog[open]')")
    await evaluate("Array.from(document.querySelectorAll('.sql-engine-choice label')).find(l => l.textContent.includes('SQLite')).querySelector('input').click()")
    await waitFor("!!document.querySelector('.sql-sqlite-file button')")
    await evaluate("document.querySelector('.sql-sqlite-file button').click()")
    await waitFor("document.querySelector('.sql-sqlite-file input').value === 'orders.sqlite'")
    await evaluate("document.querySelector('.sql-connection-form form').requestSubmit()")
    await waitFor("document.querySelector('.sql-connection-status').textContent.includes('SQLite · orders.sqlite')")
    await evaluate("document.querySelector('.sql-schema-heading [aria-label=\"Diagram\"]').click()")
    await waitFor("document.querySelectorAll('.er-diagram .react-flow__node').length === 5 && document.querySelectorAll('.er-diagram .react-flow__edge').length === 3")
    const names = await evaluate("Array.from(document.querySelectorAll('.er-diagram .react-flow__node .er-table-head strong')).map(n => n.textContent).sort()")
    assert.deepEqual(names, ['big_orders', 'customers', 'lines', 'orders', 'заказы_архив'])
    assert.ok(await evaluate("document.querySelector('.er-diagram').textContent.includes('5 tables, 3 relations')"))
    // The composite key is one relation listing both column pairs.
    await evaluate("(()=>{const input=document.querySelector('[data-er-search]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'lines');input.dispatchEvent(new Event('input',{bubbles:true}));input.form.requestSubmit();})()")
    await waitFor("document.querySelector('[data-er-details]')?.textContent.includes('order_region → region, order_id → id')")
    assert.ok(await evaluate("document.querySelector('[data-er-details]').textContent.includes('parent → id')"), 'the self-reference is listed')
    console.log('PASS: the desktop build draws a SQLite file\'s tables, keys and relations through the Rust connector.')

    await evaluate("document.querySelector('[data-er-export=svg]').click()")
    let file
    for (let i = 0; i < 100 && !file; i++) { file = fs.readdirSync(downloads).find((f) => f.endsWith('.svg')); if (!file) await sleep(100) }
    assert.ok(file, 'an SVG is saved')
    const svg = fs.readFileSync(path.join(downloads, file), 'utf8')
    for (const name of ['customers', 'orders', 'lines', 'big_orders', 'заказы_архив']) assert.ok(svg.includes('>' + name + '<'), name)
    assert.deepEqual(errors, [])
    console.log('PASS: the diagram exports as SVG naming every table.')
  } finally {
    if (socket) socket.close()
    browser.kill()
    await host.close()
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })
