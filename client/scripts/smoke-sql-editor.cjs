const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const testUrl = process.env.SQL_EDITOR_TEST_URL;
const cache = path.join(root, 'node_modules', '.cache');
fs.mkdirSync(cache, { recursive: true });
const profile = fs.mkdtempSync(path.join(cache, 'sql-editor-browser-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser, socket;
const errors = [], requests = [];

const nativeRequests = [], delayed = new Set();
const columnNames = ['id','name','email','status','created_at','notes',...Array.from({length:10},(_,i)=>'custom_'+(i+1))];
const schema = {engine:'postgres',database:'editor_test',elapsedMs:3,truncated:false,objects:[
 {schema:'public',name:'users',kind:'table',columns:[{name:'id',dataType:'bigint',nullable:false,ordinal:1},{name:'name',dataType:'text',nullable:true,ordinal:2},{name:'email',dataType:'text',nullable:true,ordinal:3}]},
 {schema:'public',name:'events',kind:'table',columns:columnNames.map((name,i)=>({name,dataType:i===0?'bigint':'text',nullable:i>0,ordinal:i+1}))}
]};
const sqliteToken='sqlite-'+'c'.repeat(32);
const sqliteSchema={engine:'sqlite',database:'main',elapsedMs:1,truncated:false,objects:[
 {schema:'main',name:'items',kind:'table',columns:[{name:'id',dataType:'INTEGER',nullable:true,ordinal:1},{name:'label',dataType:'',nullable:true,ordinal:2}]}
]};
const desktopBridge="window.dataMigratorDesktop={updates:{get:async()=>({status:'unsupported',current:'0.1.8'}),check:async()=>({status:'unsupported',current:'0.1.8'}),download:async()=>({status:'unsupported',current:'0.1.8'}),install:async()=>({status:'unsupported',current:'0.1.8'}),onChange:()=>()=>{}},files:{openSqlite:async()=>({token:'"+sqliteToken+"',name:'shop.db'}),createSqlite:async()=>null}};";
const pgPlan=JSON.stringify([{Plan:{'Node Type':'Seq Scan','Relation Name':'users',Schema:'public',Alias:'users','Total Cost':12.5,'Plan Rows':2,Filter:'(id > 0)'}}]);
const eq=(actual,expected,message)=>assert.deepEqual(JSON.parse(JSON.stringify(actual)),expected,message);
const set=(names,rows,affected=null)=>({columns:names.map(name=>({name,dataType:'text'})),rows,affectedRows:affected,rowCount:rows.length,truncated:false,clipped:false});
function report(sql) {
 const readOnly='SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;\n';
 if(sql.startsWith(readOnly)){const inner=report(sql.slice(readOnly.length));return {...inner,sets:[{columns:[],rows:[],affectedRows:null,rowCount:0,truncated:false,clipped:false},...inner.sets]};}
 if(sql.startsWith('EXPLAIN (FORMAT JSON) '))return {connector:'rust',elapsedMs:1,truncated:false,error:null,sets:[set(['QUERY PLAN'],[[pgPlan]])]};
 if(sql.includes('pg_index'))return {connector:'rust',elapsedMs:1,truncated:false,error:null,sets:[set(['attname'],[['id']])]};
 if(sql.startsWith('BEGIN;'))return {connector:'rust',elapsedMs:1,truncated:false,error:null,sets:[{columns:[],rows:[],affectedRows:null,rowCount:0,truncated:false,clipped:false},{columns:[],rows:[],affectedRows:'1',rowCount:0,truncated:false,clipped:false},{columns:[],rows:[],affectedRows:null,rowCount:0,truncated:false,clipped:false}]};
 if(sql.startsWith('SELEC '))return {connector:'rust',elapsedMs:2,truncated:false,error:{message:'SQL syntax error',code:'42601',position:1},sets:[]};
 const large=sql.includes('events'), names=large?columnNames:['id','name','nullable'];
 const rows=Array.from({length:large?5000:2},(_,i)=>large?[
   (9007199254740993n+BigInt(i)).toString(),'Person '+i,'person-'+i+'@example.test',['active','pending','paused'][i%3],
   '2026-11-'+String(i%17+1).padStart(2,'0'),i%7===0?null:'Record '+i,
   ...Array.from({length:10},(_,j)=>'value-'+i+'-'+j)
 ]:[(9007199254740993n+BigInt(i)).toString(),'Person '+i,null]);
 return {connector:'rust',elapsedMs:large?18:3,truncated:false,error:null,sets:[{columns:names.map((name,i)=>({name,dataType:i===0?'bigint':'text'})),rows,affectedRows:String(rows.length),rowCount:rows.length,truncated:false,clipped:false}]};
}

const server = http.createServer((request, response) => {
  const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  let file = path.resolve(dist, '.' + pathname);
  if (file !== dist && !file.startsWith(dist + path.sep)) { response.writeHead(403); response.end(); return; }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html');
  response.setHeader('Content-Type', ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.wasm': 'application/wasm' })[path.extname(file)] || 'application/octet-stream');
  response.end(fs.readFileSync(file));
});
async function main() {
  try {
    if (!testUrl) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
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

      if (message.method === 'Fetch.requestPaused') {
        const {requestId,request}=message.params;
        const pathname=new URL(request.url).pathname;
        const body=request.postData?JSON.parse(request.postData):null;
        if(request.method!=='OPTIONS')nativeRequests.push({pathname,body});
        const data=request.method==='OPTIONS'?{}:pathname.endsWith('/inspect')?(body?.engine==='sqlite'?sqliteSchema:schema):
          pathname.endsWith('/catalog')?{serverVersion:'test',databases:['editor_test'],connector:'rust',elapsedMs:2}:report(body?.sql??'');
        const fulfill=()=>send('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[
          {name:'Content-Type',value:'application/json'},
          {name:'Access-Control-Allow-Origin',value:'*'},
          {name:'Access-Control-Allow-Headers',value:'content-type'},
          {name:'Access-Control-Allow-Methods',value:'POST,GET,OPTIONS'}
        ],body:Buffer.from(JSON.stringify(data)).toString('base64')}).catch(error=>{
          if(!body?.sql?.includes('pg_sleep'))errors.push(String(error));
        });
        if(body?.sql?.includes('pg_sleep')){
          const timer=setTimeout(()=>{delayed.delete(timer);void fulfill();},1500);delayed.add(timer);
        }else void fulfill();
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

    await send('Runtime.enable');await send('Network.enable');await send('Page.enable');
    await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'}]});
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1100,deviceScaleFactor:1,mobile:false});
    await send('Fetch.enable',{patterns:[{urlPattern:'*/dbf/native/*'}]});
    await send('Page.navigate',{url:testUrl ?? 'http://127.0.0.1:'+server.address().port});
    await waitFor("!!document.querySelector('[data-workspace-link=editor]')");
    await evaluate("document.querySelector('[data-workspace-link=editor]').click()");
    await waitFor("!!document.querySelector('.cm-content')");
    assert.equal(await evaluate("document.querySelector('.sql-connection-status').textContent.includes('Not connected')"),true);
    await evaluate("document.querySelector('.sql-connection-status').click()");
    await waitFor("!!document.querySelector('.sql-connection-dialog[open]')");
    assert.equal(await evaluate("Array.from(document.querySelectorAll('.sql-engine-choice label')).some(l=>l.textContent.includes('SQLite'))"),false,'a browser offers no SQLite files');
    const fill=async(label,value)=>evaluate("(()=>{const label=Array.from(document.querySelectorAll('.sql-connection-form label')).find(label=>label.firstChild.textContent==="+JSON.stringify(label)+");const input=label.querySelector('input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,"+JSON.stringify(value)+");input.dispatchEvent(new Event('input',{bubbles:true}));})()");
    await fill('User','test');await fill('Password','editor-password-secret');await fill('Database name','editor_test');
    await evaluate("document.querySelector('.sql-connect-actions [aria-label=\"Save connection\"]').click()");
    assert.equal(await evaluate("JSON.stringify(localStorage).includes('editor-password-secret')"),false);
    await captureUI('sql-editor-connection',1440,1000);
    await evaluate("document.querySelector('.sql-connection-form form').requestSubmit()");
    await waitFor("document.querySelector('.sql-connection-status').textContent.includes('Connected') && !!document.querySelector('.sql-object-tree [role=tree]')");
    assert.equal(await evaluate("!!document.querySelector('.sql-connection-dialog[open]')"),false,'the dialog closes once connected');
    await evaluate("document.querySelector('.sql-object-tree [data-kind=schema][data-name=public]').click()");
    await waitFor("!!document.querySelector('.sql-object-tree [data-kind=table][data-name=users]')");
    assert.equal(nativeRequests.find(r=>r.pathname.endsWith('/inspect')).body.password,'editor-password-secret');
    const key=async(key,code,virtual,modifiers=0)=>{
      await send('Input.dispatchKeyEvent',{type:'keyDown',key,code,windowsVirtualKeyCode:virtual,modifiers});
      await send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode:virtual,modifiers});
    };
    const setSql=async text=>{
      await evaluate("document.querySelector('.cm-content').focus()");
      await key('a','KeyA',65,2);await send('Input.insertText',{text});
      await waitFor("document.querySelector('.cm-content').innerText.includes("+JSON.stringify(text.split('\n')[0])+")");
    };
    const queryCount=()=>nativeRequests.filter(r=>r.pathname.endsWith('/query')).length;
    const runSql=async text=>{
      await setSql(text);const count=queryCount();await key('Enter','Enter',13,2);
      for(let i=0;queryCount()===count && i<100;i++)await sleep(30);
      assert.ok(queryCount()>count,'Ctrl+Enter submits SQL');
      await waitFor("!document.querySelector('.sql-query-toolbar button').disabled");
    };
    await setSql('SELECT 11;\nSELECT 22;');
    await evaluate("(()=>{const line=document.querySelector('.cm-line'),range=document.createRange();range.selectNodeContents(line);const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);document.dispatchEvent(new Event('selectionchange'));})()");
    await waitFor("window.getSelection().toString() === 'SELECT 11;'");
    await sleep(80);
    let count=queryCount();await key('Enter','Enter',13,2);
    await waitFor("!!document.querySelector('.sql-grid-viewport')");
    assert.equal(queryCount(),count+1);
    assert.equal(nativeRequests.filter(r=>r.pathname.endsWith('/query')).at(-1).body.sql,'SELECT 11;');
    assert.equal(await evaluate("document.querySelector('.sql-grid-row [role=gridcell]').textContent"),'9007199254740993');
    assert.equal(await evaluate("document.querySelectorAll('.sql-grid-row .is-null').length > 0"),true);
    await setSql('SELECT 77;\nSELECT 88;');
    count=queryCount();await key('Enter','Enter',13,2);
    for(let i=0;queryCount()===count && i<100;i++)await sleep(30);
    assert.equal(nativeRequests.filter(r=>r.pathname.endsWith('/query')).at(-1).body.sql,'SELECT 88;','Ctrl+Enter runs the statement at the cursor');
    await waitFor("!document.querySelector('.sql-query-toolbar button').disabled");
    count=queryCount();await key('Enter','Enter',13,10);
    for(let i=0;queryCount()===count && i<100;i++)await sleep(30);
    assert.equal(nativeRequests.filter(r=>r.pathname.endsWith('/query')).at(-1).body.sql,'SELECT 77;\nSELECT 88;','Ctrl+Shift+Enter runs the whole script');
    await waitFor("!document.querySelector('.sql-query-toolbar button').disabled");
    await setSql('SELECT 11;\nSELECT 22;');
    await evaluate("(()=>{const line=document.querySelector('.cm-line'),range=document.createRange();range.selectNodeContents(line);const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);document.dispatchEvent(new Event('selectionchange'));})()");
    await waitFor("window.getSelection().toString() === 'SELECT 11;'");
    await sleep(80);
    const firstId=await evaluate("document.querySelector('.sql-tab-bar [role=tab]').id");
    await evaluate("document.querySelector('[aria-label=\"New query\"]').click()");
    await waitFor("document.querySelectorAll('.sql-tab-bar [role=tab]').length === 2");
    await setSql('SELECT 33;');
    await evaluate("document.getElementById("+JSON.stringify(firstId)+").click()");
    await waitFor("document.querySelector('.cm-content').innerText.includes('SELECT 22;')");
    assert.equal(await evaluate("document.querySelector('.cm-content').innerText.includes('SELECT 33;')"),false);
    await key('Enter','Enter',13,2);
    await waitFor("!document.querySelector('.sql-query-toolbar button').disabled");
    assert.equal(nativeRequests.filter(r=>r.pathname.endsWith('/query')).at(-1).body.sql,'SELECT 11;','selection survives a tab switch');

    await setSql('SELECT * FROM us');await key(' ','Space',32,2);
    await waitFor("!!document.querySelector('.cm-tooltip-autocomplete') && document.querySelector('.cm-tooltip-autocomplete').textContent.includes('users')");
    await key('Escape','Escape',27);
    // Suggestions open while typing: snippets with a preview, tables and columns with types, argument hints.
    const popup = "Array.from(document.querySelectorAll('.cm-tooltip-autocomplete li'))";
    const chosen = "document.querySelector('.cm-tooltip-autocomplete li[aria-selected] .cm-completionLabel')?.textContent";
    await setSql('SELECT 1;\n');
    await send('Input.insertText',{text:'sel'});
    await waitFor(popup+".some(li=>li.querySelector('.cm-completionLabel')?.textContent==='sel' && li.querySelector('.cm-completionIcon-snippet'))");
    for(let i=0;i<20 && await evaluate(chosen)!=='sel';i++)await key('ArrowDown','ArrowDown',40);
    await waitFor("document.querySelector('.cm-snippet-info pre')?.textContent === 'SELECT *\\nFROM table\\nWHERE condition;'");
    await captureUI('sql-editor-snippets',1440,1000);
    // CodeMirror ignores an accept key right after the list changes (interactionDelay, 75 ms).
    await sleep(150);
    await key('Tab','Tab',9);
    await waitFor("document.querySelector('.cm-content').innerText.endsWith('SELECT *\\nFROM table\\nWHERE condition;')");
    await key('Tab','Tab',9);
    await send('Input.insertText',{text:'use'});
    await waitFor(popup+".some(li=>li.querySelector('.cm-completionLabel')?.textContent==='users' && li.querySelector('.cm-completionDetail')?.textContent.startsWith('Table'))");
    await key('Escape','Escape',27);
    await setSql('SELECT users.');
    await waitFor(popup+".some(li=>li.querySelector('.cm-completionLabel')?.textContent==='id' && li.querySelector('.cm-completionDetail')?.textContent==='bigint · NOT NULL')");
    await key('Escape','Escape',27);
    await setSql('SELECT COALESCE(name, ');
    await waitFor("document.querySelector('.cm-sql-signature.is-hint b')?.textContent === 'fallback'");
    assert.equal(await evaluate("document.querySelector('.cm-sql-signature.is-hint').textContent"),'COALESCE(value, fallback, …)');
    await send('Input.insertText',{text:'x)'});
    await waitFor("!document.querySelector('.cm-sql-signature.is-hint')");
    await setSql('SELECT gen_ran');
    await waitFor(popup+".some(li=>li.querySelector('.cm-completionLabel')?.textContent==='GEN_RANDOM_UUID' && li.querySelector('.cm-completionIcon-function'))");
    await key('Escape','Escape',27);
    await evaluate("(()=>{const s=document.querySelector('.sql-query-toolbar select');s.value='5000';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await runSql('SELECT * FROM public.events LIMIT 5000;');
    await waitFor("document.querySelector('.sql-grid-viewport')?.getAttribute('aria-rowcount') === '5001'");
    const rendered=await evaluate("document.querySelectorAll('.sql-grid-row [role=gridcell]').length");
    assert.ok(rendered<1000,'virtualization renders fewer than 1000 cells for 80000 cells');
    assert.equal(nativeRequests.filter(r=>r.pathname.endsWith('/query')).at(-1).body.maxRows,5000);
    await evaluate("document.querySelector('.sql-grid-row [role=gridcell]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
    await waitFor("!!document.querySelector('.sql-value-dialog[open]')");
    assert.equal(await evaluate("document.querySelector('.sql-value-dialog textarea').value"),'9007199254740993');
    await evaluate("document.querySelector('.sql-value-dialog [aria-label=\"Close\"]').click()");
    await evaluate("document.querySelector('.sql-grid-header [role=columnheader][aria-colindex=\"2\"]').click()");
    await evaluate("document.querySelector('.sql-grid-header [role=columnheader][aria-colindex=\"2\"]').click()");
    await waitFor("document.querySelector('.sql-grid-row [role=gridcell]').textContent === '9007199254745992'");
    const beforeFilter=queryCount();
    await evaluate("(()=>{const i=document.querySelector('.sql-result-tools input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'Person 4999');i.dispatchEvent(new Event('input',{bubbles:true}));})()");
    await waitFor("document.querySelector('.sql-grid-viewport').getAttribute('aria-rowcount') === '2'");
    assert.equal(queryCount(),beforeFilter);
    await evaluate("(()=>{const i=document.querySelector('.sql-result-tools input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'');i.dispatchEvent(new Event('input',{bubbles:true}));})()");
    await waitFor("document.querySelector('.sql-grid-viewport').getAttribute('aria-rowcount') === '5001'");
    // First-letter filter over the loaded rows, on a chosen column.
    await evaluate("Array.from(document.querySelectorAll('.sql-result-tools button')).find(b=>b.getAttribute('aria-pressed')!==null).click()");
    await waitFor("!!document.querySelector('.sql-result-letters select')");
    await evaluate("(()=>{const s=document.querySelector('.sql-result-letters select');s.value='3';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await waitFor("Array.from(document.querySelectorAll('.sql-result-letters button')).map(b=>b.textContent).join(',')==='All,A,P'");
    await evaluate("Array.from(document.querySelectorAll('.sql-result-letters button')).find(b=>b.textContent==='A').click()");
    await waitFor("document.querySelector('.sql-grid-viewport').getAttribute('aria-rowcount') === '1668'");
    await evaluate("Array.from(document.querySelectorAll('.sql-result-letters button')).find(b=>b.textContent==='P').click()");
    await waitFor("document.querySelector('.sql-grid-viewport').getAttribute('aria-rowcount') === '3334'");
    await evaluate("Array.from(document.querySelectorAll('.sql-result-tools button')).find(b=>b.getAttribute('aria-pressed')!==null).click()");
    await waitFor("document.querySelector('.sql-grid-viewport').getAttribute('aria-rowcount') === '5001' && !document.querySelector('.sql-result-letters')");
    await evaluate("(()=>{const e=document.querySelector('.sql-grid-viewport');e.scrollTop=100000;e.scrollLeft=1200;e.dispatchEvent(new Event('scroll'));})()");
    await waitFor("Number(document.querySelector('.sql-grid-row').getAttribute('aria-rowindex')) > 3000");
    assert.ok(await evaluate("document.querySelectorAll('.sql-grid-row [role=gridcell]').length")<1000);
    await evaluate("(()=>{const e=document.querySelector('.sql-grid-viewport');e.scrollTop=0;e.scrollLeft=0;e.dispatchEvent(new Event('scroll'));})()");

    await evaluate("window.__downloads=[];window.__blobs=new Map();const originalUrl=URL.createObjectURL;URL.createObjectURL=blob=>{const url=originalUrl(blob);window.__blobs.set(url,blob);return url;};const originalClick=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){if(this.download)window.__downloads.push({name:this.download,blob:window.__blobs.get(this.href)});else originalClick.call(this);};");
    await evaluate("Array.from(document.querySelectorAll('.sql-result-tools button')).find(b=>b.textContent.includes('CSV')).click()");
    const csv=await evaluate("window.__downloads.find(d=>d.name.endsWith('.csv')).blob.text()");
    assert.ok(csv.startsWith('"id"'));assert.ok(csv.includes('9007199254740993'));
    assert.deepEqual(await evaluate("window.__downloads.find(d=>d.name.endsWith('.csv')).blob.arrayBuffer().then(buffer=>Array.from(new Uint8Array(buffer,0,3)))"),[239,187,191]);
    await evaluate("Array.from(document.querySelectorAll('.sql-result-tools button')).find(b=>b.textContent.includes('JSON')).click()");
    const json=JSON.parse(await evaluate("window.__downloads.find(d=>d.name.endsWith('.json')).blob.text()"));
    assert.equal(json.rows.length,5000);assert.equal(json.rows[0][0],'9007199254740993');

    const beforeLocale=queryCount();
    await evaluate("(()=>{const s=document.querySelector('header select');s.value='uk';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await waitFor("document.documentElement.lang === 'uk'");
    assert.equal(await evaluate("document.querySelector('.sql-workspace-heading h2').textContent"),'SQL-\u0440\u0435\u0434\u0430\u043a\u0442\u043e\u0440');
    assert.equal(await evaluate("document.querySelector('.sql-result-tools label').textContent.includes('\u0424\u0456\u043b\u044c\u0442\u0440')"),true);
    assert.equal(queryCount(),beforeLocale);
    await evaluate("(()=>{const s=document.querySelector('header select');s.value='en';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await waitFor("document.documentElement.lang === 'en'");
    await captureUI('sql-editor-dark',1440,1100);
    await runSql('SELEC nope;');
    await waitFor("Array.from(document.querySelectorAll('[role=alert]')).some(e=>e.textContent.includes('42601'))");
    await setSql('SELECT pg_sleep(10);');
    await key('Enter','Enter',13,2);
    await waitFor("Array.from(document.querySelectorAll('.sql-query-toolbar button')).some(button=>button.textContent==='Stop')");
    await evaluate("Array.from(document.querySelectorAll('.sql-query-toolbar button')).find(button=>button.textContent==='Stop').click()");
    await waitFor("document.querySelector('.sql-editor-main').innerText.includes('Request stopped')");
    await sleep(1600);
    assert.equal(await evaluate("document.querySelectorAll('.sql-grid-row').length"),0,'late aborted responses do not replace stopped results');

    await evaluate("(()=>{const data=new DataTransfer();data.items.add(new File([\"SELECT 'file_editor_marker';\"],'local.sql'));const i=document.querySelector('.sql-query-toolbar input[type=file]');i.files=data.files;i.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await waitFor("document.querySelector('.cm-content').innerText.includes('file_editor_marker')");
    await evaluate("document.querySelector('[aria-label=\"Save SQL file\"]').click()");
    assert.equal(await evaluate("window.__downloads.find(d=>d.name==='local.sql').blob.text()"),"SELECT 'file_editor_marker';");
    assert.equal(await evaluate("JSON.stringify(localStorage).includes('editor-password-secret') || JSON.stringify(localStorage).includes('file_editor_marker') || JSON.stringify(localStorage).includes('SELECT * FROM public.events')"),false);
    await evaluate("document.querySelector('.sql-object-tree [data-kind=table][data-name=users]').click()");
    await waitFor("!!document.querySelector('.sql-object-tree [data-kind=column][data-name=id]')");
    await evaluate("document.querySelector('[aria-label=\"Browse table users\"]').click()");
    await waitFor("Array.from(document.querySelectorAll('.sql-tab-bar [role=tab]')).some(tab=>tab.textContent.includes('users')) && !!document.querySelector('.sql-grid-row')");
    assert.equal(nativeRequests.filter(r=>r.pathname.endsWith('/query')).at(-1).body.sql,'SELECT * FROM "public"."users" LIMIT 5000;');
    const button = text => "Array.from(document.querySelectorAll('.sql-workspace button')).find(b=>b.textContent.trim()==="+JSON.stringify(text)+")";
    await evaluate(button('Edit data')+".click()");
    await waitFor("!!document.querySelector('.sql-edit-tools')");
    assert.match(nativeRequests.filter(r=>r.pathname.endsWith('/query')).at(-1).body.sql,/pg_index/,'editing looks up the primary key');
    assert.equal(await evaluate("!!document.querySelector('.sql-grid-header .is-key')"),true,'the key column is marked');
    await evaluate("document.querySelector('.sql-grid-row [data-cell=\"0:1\"]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
    await waitFor("!!document.querySelector('.sql-grid-input')");
    await evaluate("(()=>{const i=document.querySelector('.sql-grid-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,\"Renamed O'Neil\");i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));})()");
    await waitFor("!!document.querySelector('.sql-grid-row .is-edited')");
    assert.equal(await evaluate("document.querySelector('.sql-grid-row .is-edited').textContent"),"Renamed O'Neil");
    await captureUI('sql-editor-editing',1440,1000);
    await evaluate(button('Review and apply')+".click()");
    await waitFor("!!document.querySelector('.sql-review-dialog[open]')");
    assert.equal(await evaluate("document.querySelector('.sql-review-dialog textarea').value"),'BEGIN;\nUPDATE "public"."users" SET "name" = \'Renamed O\'\'Neil\' WHERE "id" = \'9007199254740993\';\nCOMMIT;');
    count=queryCount();
    await evaluate(button('Apply changes')+".click()");
    for(let i=0;queryCount()===count && i<100;i++)await sleep(30);
    await waitFor("!document.querySelector('.sql-grid-row .is-edited') && Array.from(document.querySelectorAll('.sql-grid-row [role=gridcell]')).some(c=>c.textContent===\"Renamed O'Neil\")");
    assert.ok(nativeRequests.filter(r=>r.pathname.endsWith('/query')).at(-1).body.sql.startsWith('BEGIN;'));
    await evaluate("Array.from(document.querySelectorAll('.sql-result-tabs button')).find(b=>b.textContent.includes('Messages')).click()");
    await waitFor("document.querySelector('.sql-messages').textContent.includes('Changes saved: 1 rows updated.')");
    await setSql('SELECT * FROM users WHERE id > 0;');
    await evaluate(button('Explain')+".click()");
    await waitFor("!!document.querySelector('.sql-plan-table') && document.querySelector('.sql-plan-table').textContent.includes('Seq Scan')");
    assert.equal(nativeRequests.filter(r=>r.pathname.endsWith('/query')).at(-1).body.sql,'EXPLAIN (FORMAT JSON) SELECT * FROM users WHERE id > 0');
    assert.ok(await evaluate("document.querySelector('.sql-plan-table').textContent.includes('public.users')"));
    await captureUI('sql-editor-plan',1440,1000);
    await setSql('select id,name from users where id=1');
    await evaluate(button('Format')+".click()");
    await waitFor("document.querySelector('.cm-content').innerText.includes('SELECT') && document.querySelector('.cm-content').innerText.includes('WHERE')");
    assert.match(await evaluate("document.querySelector('.cm-content').innerText"),/^SELECT\s+id,\s+name\s+FROM\s+users\s+WHERE\s+id = 1$/);
    // Statements that are hard to undo ask first; cancelling sends nothing.
    const lastSql = () => nativeRequests.filter(r=>r.pathname.endsWith('/query')).at(-1).body.sql;
    await evaluate("window.__confirms=[];window.__answer=false;window.confirm=(text)=>{window.__confirms.push(text);return window.__answer;}");
    await setSql('DELETE FROM users;');
    count=queryCount();await key('Enter','Enter',13,2);await sleep(300);
    assert.equal(queryCount(),count,'a cancelled DELETE without WHERE is not sent');
    assert.match(await evaluate("window.__confirms.at(-1)"),/Statement 1 deletes every row: DELETE without WHERE\n   DELETE FROM users;?/);
    await evaluate("window.__answer=true");
    await key('Enter','Enter',13,2);
    for(let i=0;queryCount()===count && i<100;i++)await sleep(30);
    assert.equal(lastSql(),'DELETE FROM users;');
    await waitFor("!document.querySelector('.sql-query-toolbar button').disabled");
    await setSql('DELETE FROM users WHERE id = 1;');
    const asked=await evaluate("window.__confirms.length");
    count=queryCount();await key('Enter','Enter',13,2);
    for(let i=0;queryCount()===count && i<100;i++)await sleep(30);
    assert.equal(await evaluate("window.__confirms.length"),asked,'a bounded DELETE runs without asking');
    await waitFor("!document.querySelector('.sql-query-toolbar button').disabled");
    // Read only: writes are refused here, and PostgreSQL is told to refuse them too.
    await evaluate("document.querySelector('.sql-read-only-toggle').click()");
    await waitFor("document.querySelector('.sql-read-only-toggle').getAttribute('aria-pressed')==='true'");
    await setSql('UPDATE users SET name = 1 WHERE id = 1;');
    count=queryCount();await key('Enter','Enter',13,2);await sleep(300);
    assert.equal(queryCount(),count,'read-only mode refuses UPDATE');
    await waitFor("document.querySelector('.sql-messages')?.textContent.includes('Read-only connection: statement 1 changes data or structure')");
    assert.equal(await evaluate("document.querySelector('.sql-results-panel [aria-label]') !== null"),true);
    await setSql('SELECT * FROM users;');
    count=queryCount();await key('Enter','Enter',13,2);
    for(let i=0;queryCount()===count && i<100;i++)await sleep(30);
    assert.equal(lastSql(),'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;\nSELECT * FROM users;');
    await waitFor("document.querySelectorAll('.sql-result-tabs .sql-result-tab').length === 1 && document.querySelectorAll('.sql-grid-row').length === 2");
    assert.equal(await evaluate("Array.from(document.querySelectorAll('.sql-results button')).find(b=>b.textContent.includes('Edit data')).disabled"),true,'no editing on a read-only connection');
    await evaluate("document.querySelector('.sql-read-only-toggle').click()");
    await waitFor("document.querySelector('.sql-read-only-toggle').getAttribute('aria-pressed')==='false'");
    // The tree's context menu writes SQL into new tabs.
    await evaluate("(()=>{if(!document.querySelector('.sql-object-tree [data-kind=table][data-name=users]'))document.querySelector('.sql-object-tree [data-kind=schema][data-name=public]').click();})()");
    await waitFor("!!document.querySelector('.sql-object-tree [data-kind=table][data-name=users]')");
    const openMenu = "document.querySelector('.sql-object-tree [data-kind=table][data-name=users]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:200,clientY:300}))";
    const menuItem = label => "Array.from(document.querySelectorAll('.sql-tree-menu [role=menuitem]')).find(b=>b.textContent.trim()==="+JSON.stringify(label)+")";
    await evaluate(openMenu);
    await waitFor("!!document.querySelector('.sql-tree-menu') && document.activeElement?.getAttribute('role')==='menuitem'");
    await captureUI('sql-editor-tree-menu',1440,1000);
    eq(await evaluate("Array.from(document.querySelectorAll('.sql-tree-menu [role=menuitem]')).map(b=>b.textContent.trim())"),
      ['Browse rows','Count rows','Show DDL','Generate SELECT','Generate INSERT','Generate UPDATE','Insert name','Copy name']);
    await key('Escape','Escape',27);
    await waitFor("!document.querySelector('.sql-tree-menu')");
    await evaluate(openMenu);await waitFor("!!document.querySelector('.sql-tree-menu')");
    await evaluate(menuItem('Generate INSERT')+".click()");
    await waitFor("document.querySelector('.cm-content').innerText.startsWith('INSERT INTO \"public\".\"users\" (\"id\", \"name\", \"email\")')");
    assert.equal(await evaluate("document.querySelector('.sql-tab-bar [aria-selected=true]').textContent.trim()"),'INSERT · users');
    await evaluate(openMenu);await waitFor("!!document.querySelector('.sql-tree-menu')");
    await evaluate(menuItem('Show DDL')+".click()");
    await waitFor("document.querySelector('.cm-content').innerText.includes('CREATE TABLE \"public\".\"users\"') && document.querySelector('.cm-content').innerText.includes('PRIMARY KEY')===false");
    await evaluate(openMenu);await waitFor("!!document.querySelector('.sql-tree-menu')");
    count=queryCount();
    await evaluate(menuItem('Count rows')+".click()");
    for(let i=0;queryCount()===count && i<100;i++)await sleep(30);
    assert.equal(lastSql(),'SELECT count(*) AS total\nFROM "public"."users";');
    await waitFor("!document.querySelector('.sql-query-toolbar button').disabled");
    await evaluate("Array.from(document.querySelectorAll('.sql-schema-heading button')).find(button=>button.textContent.includes('History')).click()");
    await waitFor("document.querySelectorAll('.sql-history>button').length > 0");
    const sourcePill = async (label) => evaluate("Array.from(document.querySelectorAll('.sql-source-tabs button')).find(b=>b.textContent.trim()==="+JSON.stringify(label)+").click()");
    const attach = async (selector, sql, name) => evaluate("(()=>{const i=document.querySelector("+JSON.stringify(selector)+"),d=new DataTransfer();d.items.add(new File(["+JSON.stringify(sql)+"],"+JSON.stringify(name)+"));i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}));})()");
    const treeRow = async (kind, name) => evaluate("Array.from(document.querySelectorAll('.sql-object-tree [role=treeitem]')).find(row=>row.dataset.kind==="+JSON.stringify(kind)+"&&row.dataset.name==="+JSON.stringify(name)+").click()");
    const selectionAction = async (label) => evaluate("Array.from(document.querySelectorAll('.sql-schema-selection button')).find(b=>b.textContent.trim()==="+JSON.stringify(label)+").click()");
    const expectCell = async value => {
      const result = "Array.from(document.querySelectorAll('.sql-grid-row [role=gridcell]')).some(c=>c.textContent==="+JSON.stringify(value)+")";
      const alert = "document.querySelector('.sql-workspace .sql-error')?.textContent";
      await waitFor(`${result} || !!(${alert})`);
      assert.equal(await evaluate(result), true, await evaluate(alert));
    };

    const beforeDumpRequests = requests.length;
    const beforeDumpQueries = queryCount();
    await evaluate("document.querySelector('[data-workspace-link=dump]').click()");
    await waitFor("!!document.querySelector('.workspace-dump-upload input[type=file]')");
    await attach(".workspace-dump-upload input", [
      '-- PostgreSQL database dump', '\\restrict smoke', 'SET standard_conforming_strings = on;',
      "SELECT pg_catalog.set_config('search_path', '', false);", 'CREATE SCHEMA "Sales.EU";',
      'CREATE TABLE "Sales.EU"."event.logs" ("order.id" bigint PRIMARY KEY, label text, amount numeric(35,10), payload bytea);',
      'ALTER TABLE "Sales.EU"."event.logs" OWNER TO different_server;',
      'COPY "Sales.EU"."event.logs" ("order.id", label, amount, payload) FROM stdin;',
      '9007199254740993\tcopy;value\t12345678901234567890.1234567890\t\\\\x00ff',
      '9007199254740994\t\\N\t0.0000000001\t\\N', '\\.', '\\unrestrict smoke', '',
    ].join('\n'), "backup.sql");
    await waitFor("Array.from(document.querySelectorAll('main button')).some(b=>b.textContent==='Open in SQL editor')");
    await evaluate("Array.from(document.querySelectorAll('main button')).find(b=>b.textContent==='Open in SQL editor').click()");
    await waitFor("document.querySelector('.sql-workspace-heading p').textContent==='backup.sql'");
    // The schema panel replaces the history panel on handoff.
    const tables = await evaluate("!!document.querySelector('.sql-object-tree [role=tree]')");
    assert.equal(tables, true);
    await treeRow("schema", "Sales.EU");
    await treeRow("table", "event.logs");
    await selectionAction("Open query");
    const expectedDraft = 'SELECT * FROM "Sales.EU"."event.logs" LIMIT 5000;';
    await waitFor("document.querySelector('.cm-content').innerText.includes("+JSON.stringify(expectedDraft)+")");
    assert.equal(await evaluate("document.querySelector('.sql-query-toolbar button').disabled"), false);
    await key("Enter", "Enter", 13, 2);
    await expectCell('9007199254740993');
    await expectCell('copy;value');
    await expectCell('12345678901234567890.1234567890');
    await expectCell('\\x00ff');
    assert.equal(queryCount(), beforeDumpQueries);
    await setSql('SELECT COUNT(*) FROM "Sales.EU"."event.logs" WHERE label IS NULL;');
    await key("Enter", "Enter", 13, 2);
    await expectCell('1');
    await treeRow("column", "order.id");
    await selectionAction("Insert column name");
    await waitFor("document.querySelector('.cm-content').innerText.includes("+JSON.stringify('"order.id"')+")");
    await setSql("SELECT * FROM ev");
    await key(" ", "Space", 32, 2);
    await waitFor("document.querySelector('.cm-tooltip-autocomplete')?.textContent.includes('event.logs')");
    await key("Escape", "Escape", 27);
    await sourcePill("Database");
    await waitFor("!document.querySelector('.sql-query-toolbar button').disabled && document.querySelector('.sql-connection-status').textContent.includes('Connected')");
    await sourcePill("SQL dump");
    await attach(".sql-dump-controls input[type=file]", "PRAGMA foreign_keys=ON; BEGIN TRANSACTION; CREATE TABLE local_items(id integer PRIMARY KEY, label text, payload blob); INSERT INTO local_items VALUES (9223372036854775807, 'sqlite;value', X'0100FF'); COMMIT;", "local.sql");
    await waitFor("!!document.querySelector('.sql-object-tree [data-kind=schema][data-name=main]')");
    await treeRow("schema", "main");
    await treeRow("table", "local_items");
    await selectionAction("Browse rows");
    await waitFor("document.querySelector('.cm-content').innerText.includes("+JSON.stringify('SELECT * FROM "main"."local_items"')+")");
    await expectCell('9223372036854775807');
    await expectCell('sqlite;value');
    await expectCell('\\x0100ff');
    await setSql("UPDATE local_items SET label = 'local-only'; SELECT label FROM local_items;");
    await key("Enter", "Enter", 13, 10);
    await waitFor("document.querySelectorAll('.sql-result-tabs .sql-result-tab').length === 2");
    await evaluate("document.querySelectorAll('.sql-result-tabs .sql-result-tab')[1].click()");
    await expectCell('local-only');
    await setSql('WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM n) SELECT sum(x) FROM n;');
    await key("Enter", "Enter", 13, 2);
    await waitFor("Array.from(document.querySelectorAll('.sql-query-toolbar button')).some(b=>b.textContent==='Stop')");
    await evaluate("Array.from(document.querySelectorAll('.sql-query-toolbar button')).find(b=>b.textContent==='Stop').click()");
    await waitFor("document.querySelector('.sql-notice')?.textContent.includes('The dump will reload')");
    await setSql('SELECT label FROM local_items;');
    await key("Enter", "Enter", 13, 2);
    await expectCell('sqlite;value');

    const tick = String.fromCharCode(96);
    const quoted = name => tick + name + tick;
    const orders = quoted('order.lines');
    const mysql = [
      '/*M!999999\\- enable the sandbox mode */', '-- MariaDB dump', 'SET NAMES utf8mb4;',
      'SET @DBF_OLD_SQL_MODE = @@SESSION.sql_mode;',
      "SET SESSION sql_mode = CONCAT_WS(',', 'STRICT_ALL_TABLES', NULLIF(REPLACE(@@SESSION.sql_mode, 'NO_BACKSLASH_ESCAPES', ''), ''));",
      `CREATE DATABASE IF NOT EXISTS ${quoted('Sales.Backup')} CHARACTER SET utf8mb4;`, `USE ${quoted('Sales.Backup')};`,
      `DROP TABLE IF EXISTS ${orders};`,
      `CREATE TABLE ${orders} (${quoted('id')} BIGINT UNSIGNED, amount DECIMAL(32,5), memo TEXT, payload BLOB, PRIMARY KEY(id)) ENGINE=InnoDB;`,
      `LOCK TABLES ${orders} WRITE;`, `/*!40000 ALTER TABLE ${orders} DISABLE KEYS */;`,
      `INSERT INTO ${orders} (amount, id, payload, memo) VALUES (123456789012345678901.12345, 18446744073709551615, X'0a00fe', 'line\\nO\\'Brien'), (0, 2, NULL, NULL);`,
      `/*!40000 ALTER TABLE ${orders} ENABLE KEYS */;`, 'UNLOCK TABLES;', 'SET SESSION sql_mode = @DBF_OLD_SQL_MODE;',
    ].join('\n');
    await attach('.sql-dump-controls input[type=file]', mysql, 'mysql.sql');
    await waitFor("!!document.querySelector('.sql-object-tree [data-kind=schema][data-name=\"Sales.Backup\"]')");
    await treeRow('schema', 'Sales.Backup');
    await treeRow('table', 'order.lines');
    await selectionAction('Browse rows');
    await expectCell('18446744073709551615');
    await expectCell('123456789012345678901.12345');
    await expectCell('line\nO\'Brien');
    await expectCell('\\x0a00fe');
    assert.match(await evaluate("document.querySelector('.sql-editor-footnote').textContent"), /PostgreSQL syntax/);
    await setSql('SELECT count(*) AS total FROM "order.lines";');
    await key('Enter','Enter',13,2);
    await expectCell('2');

    await setSql('SELECT * FROM "order.lines";');
    assert.equal(queryCount(), beforeDumpQueries);
    await evaluate("document.querySelector('.cm-content').focus()");
    await key('Enter','Enter',13,2);
    await expectCell('18446744073709551615');
    await expectCell('123456789012345678901.12345');
    await expectCell('line\nO\'Brien');
    await expectCell('\\x0a00fe');

    await attach('.sql-dump-controls input[type=file]', mysql + `\nUPDATE ${orders} SET amount = 0;`, 'unsupported.sql');
    await waitFor("!document.querySelector('.sql-query-toolbar button').disabled");
    await key('Enter','Enter',13,2);
    await waitFor("document.querySelector('.sql-workspace .sql-error')?.textContent.includes('Could not import the dump at line')");
    assert.equal(await evaluate("!!document.querySelector('.sql-grid-row [role=gridcell]')"), false);
    assert.equal(requests.length,beforeDumpRequests,"the dump and its offline queries stay local");
    await captureUI("sql-editor-dump-tree",1440,1100);
    await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:false});
    await sleep(100);
    assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1"),true,'editor fits a narrow viewport');
    await captureUI('sql-editor-mobile',390,844);
    // Nothing survives F5: no workspace, files, results or job references in any browser store.
    await send('Page.reload',{ignoreCache:true});
    await waitFor("!!document.querySelector('[data-session-save=memory]')");
    assert.deepEqual(await evaluate("indexedDB.databases().then(list=>list.map(d=>d.name))"),[],'no IndexedDB database');
    assert.equal(await evaluate('sessionStorage.length'),0,'sessionStorage is empty');
    assert.deepEqual(await evaluate('Object.keys(localStorage).filter(k=>![\'dbf-inspector:language:v2\',\'dbf-inspector:theme\',\'dbf-inspector:database-workspace-mode\',\'dbf-inspector:export-target\',\'data-migrator:sql-connections\'].includes(k))'),[],'localStorage holds preferences only');
    await waitFor("!!document.querySelector('.cm-content')");
    assert.equal(await evaluate("document.querySelector('.sql-workspace-heading p')?.textContent==='mysql.sql'"),false,'F5 forgets the dump');
    assert.equal(await evaluate("!!document.querySelector('.sql-grid-row [role=gridcell]')"),false,'F5 keeps no SQL results');
    assert.equal(queryCount(), beforeDumpQueries, 'offline dump queries and F5 send no SQL to a server');
    // The desktop app hands the page a token for a chosen file, never a path.
    await send('Page.addScriptToEvaluateOnNewDocument',{source:desktopBridge});
    await send('Page.reload',{ignoreCache:true});
    await waitFor("!!document.querySelector('.cm-content') && !!window.dataMigratorDesktop");
    await evaluate("document.querySelector('.sql-connection-status').click()");
    await waitFor("!!document.querySelector('.sql-connection-dialog[open]')");
    await evaluate("Array.from(document.querySelectorAll('.sql-engine-choice label')).find(l=>l.textContent.includes('SQLite')).querySelector('input').click()");
    await waitFor("!!document.querySelector('.sql-sqlite-file')");
    assert.equal(await evaluate("Array.from(document.querySelectorAll('.sql-connection-form label')).some(l=>['Host','User','Password'].includes(l.firstChild.textContent))"),false,'a file needs no server fields');
    assert.equal(await evaluate("document.querySelector('.sql-connect-actions [type=submit]').disabled"),true,'nothing to connect to before a file is chosen');
    await evaluate("document.querySelector('.sql-sqlite-file button').click()");
    await waitFor("document.querySelector('.sql-sqlite-file input').value==='shop.db'");
    const inspectCount=nativeRequests.filter(r=>r.pathname.endsWith('/inspect')).length;
    await evaluate("document.querySelector('.sql-connection-form form').requestSubmit()");
    await waitFor("document.querySelector('.sql-connection-status').textContent.includes('SQLite · shop.db') && !!document.querySelector('.sql-object-tree [role=tree]')");
    eq(nativeRequests.filter(r=>r.pathname.endsWith('/inspect')).slice(inspectCount).map(r=>r.body),[{engine:'sqlite',file:sqliteToken}],'only the token reaches the gateway');
    await evaluate("document.querySelector('.sql-object-tree [data-kind=schema][data-name=main]')?.click()");
    await waitFor("!!document.querySelector('.sql-object-tree [data-kind=table][data-name=items]')");
    await runSql('SELECT * FROM items;');
    eq(nativeRequests.filter(r=>r.pathname.endsWith('/query')).at(-1).body.connection,{engine:'sqlite',file:sqliteToken});
    assert.deepEqual(errors,[]);
    console.log('PASS: SQLite files through the desktop bridge (token only); F5 starts clean; confirmation before hard-to-undo statements, read-only mode, tree context menu; typing suggestions with snippets, typed columns and argument hints; statement-at-cursor and script runs, table editing with keyed UPDATEs, EXPLAIN plans and formatting without repeating SQL; SQL editor connection and credential privacy; Ctrl+Enter selection, tab state, completion, 5000x16 results with '+rendered+' rendered cells, virtual scrolling, exact exports, Unicode, errors, cancellation, files, live tree browsing and offline PostgreSQL, SQLite and MySQL dump queries.');

  } finally {
    for(const timer of delayed)clearTimeout(timer);
    if (socket) socket.close();
    if (browser) browser.kill();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
