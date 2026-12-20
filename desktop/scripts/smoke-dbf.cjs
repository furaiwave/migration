// End to end through the desktop build: edit a DBF table in place with the bundled server and the real page.
//   npm run build && node scripts/smoke-dbf.cjs
// The desktop file dialog is replaced by a fake bridge that hands out one token for a fixture table.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

const app = path.join(__dirname, '..', 'app')
const browserPath = process.env.I18N_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-migrator-dbf-e2e-'))
const backups = path.join(dir, 'backups')
const tablePath = path.join(dir, 'ORDERS.DBF')
const token = 'dbf-' + '3'.repeat(32)
// A folder of tables kept like a connection: GOODS.DBF is opened from it by name.
const shop = path.join(dir, 'shop')
const folderToken = 'dbfdir-' + '4'.repeat(32)
const cp866 = (text) => Buffer.from([...text].map((c) => { const code = c.codePointAt(0); return code < 0x80 ? code : code >= 0x410 && code <= 0x43f ? 0x80 + code - 0x410 : 0xe0 + code - 0x440 }))
const FIELDS = [['NAME', 'C', 12, 0], ['AMOUNT', 'N', 8, 2], ['PAID', 'L', 1, 0]]
const HEADER = 32 + FIELDS.length * 32 + 1, RECORD = 1 + 12 + 8 + 1
function table(records) {
  const out = Buffer.alloc(HEADER + records.length * RECORD + 1, 0x20)
  out.fill(0, 0, HEADER)
  out[0] = 0x03; out[1] = 99; out[2] = 1; out[3] = 1; out[29] = 0x65
  out.writeUInt32LE(records.length, 4); out.writeUInt16LE(HEADER, 8); out.writeUInt16LE(RECORD, 10)
  FIELDS.forEach(([name, type, length, decimals], i) => { out.write(name, 32 + i * 32, 'ascii'); out[32 + i * 32 + 11] = type.charCodeAt(0); out[32 + i * 32 + 16] = length; out[32 + i * 32 + 17] = decimals })
  out[HEADER - 1] = 0x0d
  records.forEach((cells, r) => { let at = HEADER + r * RECORD + 1; cells.forEach((cell, i) => { cell.copy(out, at); at += FIELDS[i][2] }) })
  out[out.length - 1] = 0x1a
  return out
}
const original = table([[cp866('Чай'), Buffer.from('    3.50'), Buffer.from('T')], [cp866('Кава'), Buffer.from('   12.00'), Buffer.from('F')]])
fs.writeFileSync(tablePath, original)
fs.mkdirSync(shop)
fs.writeFileSync(path.join(shop, 'GOODS.DBF'), original)
fs.writeFileSync(path.join(shop, 'README.TXT'), 'not a table')
const record = (file, recno) => file.subarray(HEADER + (recno - 1) * RECORD, HEADER + recno * RECORD)

async function main() {
  process.env.DBF_CONNECTOR_BIN = path.join(app, 'native', process.platform === 'win32' ? 'db-connector.exe' : 'db-connector')
  const { startApp } = require(path.join(app, 'server.cjs'))
  const host = await startApp({
    clientDir: path.join(app, 'client'),
    preferredPort: 0,
    dbfFiles: {
      resolve: (t) => (t === token ? { path: tablePath } : null),
      resolveFolder: (t) => (t === folderToken ? { path: shop } : null),
    },
    dbfBackupRoot: backups,
  })
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'data-migrator-dbf-browser-'))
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
      throw new Error("Timed out: " + expression + "\n" + (await evaluate("document.querySelector(\"[data-dbf-form]\")?.innerText || document.body.innerText")).slice(0, 1500))
    }
    const clickText = (scope, text) => evaluate('Array.from(document.querySelectorAll(' + JSON.stringify(scope + ' button') + ')).find(b => b.textContent.trim() === ' + JSON.stringify(text) + ').click()')
    const select = (selector, value) => evaluate('(() => { const s = document.querySelector(' + JSON.stringify(selector) + '); s.value = ' + JSON.stringify(value) + '; s.dispatchEvent(new Event("change", { bubbles: true })); })()')
    const state = "async()=>({status:'unsupported',current:'0'})"
    await send('Runtime.enable'); await send('Page.enable')
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('dbf-inspector:language:v2','en');window.dataMigratorDesktop={updates:{get:" + state + ',check:' + state + ',download:' + state + ',install:' + state + ",onChange:()=>()=>{}},files:{openSqlite:async()=>null,createSqlite:async()=>null,openDbf:async()=>({token:'" + token + "',name:'ORDERS.DBF'}),showDbfBackups:async()=>{},listDbfFolders:async()=>[{token:'" + folderToken + "',name:'shop'}],addDbfFolder:async()=>null,showDbfFolder:async()=>{},forgetDbfFolder:async()=>true}};" })
    const type = (field, value) => evaluate("(() => { const input = document.querySelector('[data-dbf-field=" + field + "] input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, " + JSON.stringify(value) + "); input.dispatchEvent(new Event('input', { bubbles: true })); })()")
    const status = (text) => waitFor("document.querySelector('[data-dbf-form] [role=status]')?.textContent === " + JSON.stringify(text))

    await send('Page.navigate', { url: host.url + '/?view=dbf' })
    await waitFor("[...document.querySelectorAll('[data-dbf-editor] button')].some(b => b.textContent.includes('Open DBF'))")
    await evaluate("[...document.querySelectorAll('[data-dbf-editor] button')].find(b => b.textContent.includes('Open DBF')).click()")
    await waitFor("document.querySelectorAll('[data-dbf-row]').length === 2 && document.querySelector('[data-dbf-row=\"1\"]').textContent.includes('Чай')")

    // Edit a value.
    await evaluate("document.querySelector('[data-dbf-row=\"1\"]').click()")
    await waitFor("!!document.querySelector('[data-dbf-form]')")
    await type('AMOUNT', '4.25')
    await evaluate("document.querySelector('[data-dbf-form]').requestSubmit()")
    await status('Saved to the file')

    // Searching reads records again; it must not start a new editing session (and a second backup).
    const search = (value) => evaluate("(() => { const input = document.querySelector('[data-dbf-editor] input[type=search]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, " + JSON.stringify(value) + "); input.dispatchEvent(new Event('input', { bubbles: true })); })()")
    await search('Кава')
    await waitFor("document.querySelectorAll('[data-dbf-row]').length === 1")
    await search('')
    await waitFor("document.querySelectorAll('[data-dbf-row]').length === 2")

    // Mark the second record deleted.
    await evaluate("document.querySelector('[data-dbf-row=\"2\"]').click()")
    await waitFor("document.querySelector('[data-dbf-form] h3').textContent.includes('Record 2')")
    await evaluate("[...document.querySelectorAll('[data-dbf-form] button')].find(b => b.textContent.includes('Mark deleted')).click()")
    await status('Record marked deleted')

    // Add a record with Cyrillic text in the table's code page.
    await evaluate("[...document.querySelectorAll('[data-dbf-editor] button')].find(b => b.textContent.trim() === 'Add record').click()")
    await waitFor("document.querySelector('[data-dbf-form] h3').textContent.includes('New record')")
    await type('NAME', 'Сок')
    await type('PAID', 'true')
    await evaluate("document.querySelector('[data-dbf-form]').requestSubmit()")
    await status('Record added')
    await waitFor("document.querySelectorAll('[data-dbf-row]').length === 3")

    const file = fs.readFileSync(tablePath)
    assert.equal(file.readUInt32LE(4), 3)
    assert.equal(file[file.length - 1], 0x1a)
    assert.deepEqual(record(file, 1), Buffer.concat([Buffer.from(' '), record(original, 1).subarray(1, 13), Buffer.from('    4.25T')]))
    assert.deepEqual(record(file, 2), Buffer.concat([Buffer.from('*'), record(original, 2).subarray(1)]))
    assert.deepEqual(record(file, 3), Buffer.concat([Buffer.from(' '), cp866('Сок'), Buffer.alloc(9, 0x20), Buffer.alloc(8, 0x20), Buffer.from('T')]))
    const today = new Date()
    assert.deepEqual([...file.subarray(1, 4)], [today.getFullYear() - 1900, today.getMonth() + 1, today.getDate()])
    assert.deepEqual(file.subarray(8, HEADER), original.subarray(8, HEADER))
    const made = fs.readdirSync(backups)
    assert.equal(made.length, 1, 'one backup for one editing session: ' + made.join(', '))
    const [folder] = made
    assert.match(folder, /^\d{8}-\d{6}-ORDERS\.DBF$/)
    assert.deepEqual(fs.readFileSync(path.join(backups, folder, 'ORDERS.DBF')), original)
    assert.deepEqual(errors, [])
    console.log('PASS: the desktop build edits, deletes and adds DBF records in place, in the table code page, after a backup.')

    // The saved folder lists its tables only; a table opens by name and is edited in place.
    await waitFor("document.querySelectorAll('[data-dbf-table]').length === 1 && !!document.querySelector('[data-dbf-table=\"GOODS.DBF\"]')")
    assert.ok(await evaluate("document.querySelector('[data-dbf-table=\"GOODS.DBF\"]').textContent.includes('2')"), 'record count from the header')
    await evaluate("document.querySelector('[data-dbf-table=\"GOODS.DBF\"]').click()")
    await waitFor("document.querySelector('[data-dbf-file]')?.textContent === 'shop / GOODS.DBF' && document.querySelectorAll('[data-dbf-row]').length === 2")
    await evaluate("document.querySelector('[data-dbf-row=\"2\"]').click()")
    await waitFor("document.querySelector('[data-dbf-form] h3')?.textContent.includes('Record 2')")
    await type('AMOUNT', '15')
    await evaluate("document.querySelector('[data-dbf-form]').requestSubmit()")
    await status('Saved to the file')
    const goods = fs.readFileSync(path.join(shop, 'GOODS.DBF'))
    assert.deepEqual(record(goods, 2), Buffer.concat([record(original, 2).subarray(0, 13), Buffer.from('   15.00F')]))
    assert.deepEqual(record(goods, 1), record(original, 1))
    assert.ok(fs.readdirSync(backups).some((name) => /^\d{8}-\d{6}-GOODS\.DBF$/.test(name)), 'the folder table is backed up first')
    assert.deepEqual(errors, [])
    console.log('PASS: a saved folder lists its tables, and one opened by name is edited in place after a backup.')
  } finally {
    if (socket) socket.close()
    browser.kill()
    await host.close()
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })
