const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const cache = path.join(root, 'node_modules', '.cache');
fs.mkdirSync(cache, { recursive: true });
const profile = fs.mkdtempSync(path.join(cache, 'data-tools-browser-'));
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


    const jobs = new Map(), starts = [];
    let cancelled = false, slow = false;
    const object = {id:'table-one',name:'items',schema:'public',format:'rows',columns:[{name:'id',kind:'integer',nullable:false},{name:'amount',kind:'decimal',nullable:true}]};
    socket.addEventListener('message',event=>{
      const message=JSON.parse(event.data);if(message.method!=='Fetch.requestPaused')return;
      const {requestId,request}=message.params, route=new URL(request.url).pathname;
      let data={};
      if(request.method==='OPTIONS')data={};
      else if(route==='/dbf/tools/integrity')data={connector:'rust',operation:'integrity',passed:false,errors:1,warnings:0,issues:[{file:'broken.dbf',code:'recordsTruncated',record:2,offset:74}],tables:[]};
      else if(route==='/dbf/migration/catalog')data={objects:[object]};
      else if(route==='/dbf/tools/jobs' && request.method==='POST'){
        const input=JSON.parse(request.postData).request;starts.push(input);
        const id='browser-tool-'+starts.length;
        const result=input.operation==='schemaCompare'?{connector:'rust',operation:'schemaCompare',equal:false,manualChanges:0,sql:'CREATE TABLE "public"."items" ("id" bigint);',changes:[{kind:'tableMissing',table:'items'}]}:input.operation==='reconcile'?{connector:'rust',operation:'reconcile',equal:false,missing:1,extra:0,changed:0,samples:[{kind:'missing',row:2,columns:['id']}]}:input.operation==='export'?{connector:'rust',operation:'export',format:input.format,rows:2}: {connector:'rust',operation:'quality',issues:1,duplicateKeys:1,orphans:0,samples:[{kind:'duplicateKey',row:2,columns:['id']}]};
        const status={id,operation:input.operation,state:'running',phase:'analyzing',rowsRead:2,bytesRead:100,startedAt:new Date().toISOString()};
        jobs.set(id,{...status,state:slow?'running':'done',result,download:input.operation==='export'});data=status;
      }else if(route.startsWith('/dbf/tools/jobs/')){
        const id=route.split('/')[4];data=jobs.get(id);
        if(request.method==='DELETE'){cancelled=true;data={...data,state:'cancelled'};jobs.set(id,data);}
      }
      void send('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:'application/json'},{name:'Access-Control-Allow-Origin',value:'*'},{name:'Access-Control-Allow-Headers',value:'*'},{name:'Access-Control-Allow-Methods',value:'GET,POST,DELETE,OPTIONS'}],body:Buffer.from(JSON.stringify(data)).toString('base64')}).catch(error=>errors.push(error.message));
    });
    await send('Runtime.enable');await send('Network.enable');await send('Page.enable');
    await send('Fetch.enable',{patterns:[{urlPattern:'*/dbf/*',requestStage:'Request'}]});
    await send('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/?view=tools'});
    const panel='section[aria-label="Data tools"]';
    await waitFor('!!document.querySelector('+JSON.stringify(panel)+')');
    const selectOperation=async value=>{
      await evaluate("(()=>{const s=document.querySelector('section[aria-label=\"Data tools\"] > label select');s.value="+JSON.stringify(value)+";s.dispatchEvent(new Event('change',{bubbles:true}));})()");
    };
    const click=async text=>evaluate("Array.from(document.querySelectorAll('section[aria-label=\"Data tools\"] button')).find(b=>b.textContent.trim()==="+JSON.stringify(text)+").click()");
    await evaluate("(()=>{const i=document.querySelector('section[aria-label=\"Data tools\"] input[type=file]'),d=new DataTransfer();d.items.add(new File(['broken'],'broken.dbf'));i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await click('Check integrity');await waitFor("document.querySelector('section[aria-label=\"Findings\"]')?.textContent.includes('recordsTruncated')");
    assert.equal(await evaluate("document.querySelector('section[aria-label=\"Findings\"]').textContent.includes('74')"),true);
    await selectOperation('quality');
    await click('Load tables');await waitFor("!!document.querySelector('section[aria-label=\"Data tools\"] input[type=checkbox]')");
    await evaluate("Array.from(document.querySelectorAll('fieldset legend')).find(l=>l.textContent==='Primary key columns').parentElement.querySelector('input').click()");
    await click('Run check');await waitFor("document.querySelector('section[aria-label=\"Findings\"]')?.textContent.includes('duplicateKey')");
    assert.deepEqual(starts[0].keys,['id']);assert.equal(starts[0].operation,'quality');
    await selectOperation('schemaCompare');await click('Run check');
    await waitFor("document.querySelector('section[aria-label=\"Findings\"] pre')?.textContent.includes('CREATE TABLE')");
    assert.equal(starts[1].operation,'schemaCompare');
    await selectOperation('reconcile');await click('Run check');
    await waitFor("document.querySelector('section[aria-label=\"Findings\"]')?.textContent.includes('missing')");
    assert.equal(starts[2].operation,'reconcile');
    await selectOperation('export');await click('Export data');
    await waitFor("!!document.querySelector('section[aria-label=\"Data tools\"] a[download]')");
    assert.equal(await evaluate("document.querySelector('section[aria-label=\"Data tools\"] a[download]').href.endsWith('/export')"),true);
    assert.equal(starts[3].format,'parquet');
    slow=true;await selectOperation('quality');await click('Run check');
    await waitFor("Array.from(document.querySelectorAll('section[aria-label=\"Data tools\"] button')).some(b=>b.textContent==='Stop')");
    await click('Stop');await waitFor("document.querySelector('section[aria-label=\"Data tools\"]').textContent.includes('Request stopped')");
    assert.equal(cancelled,true);
    for(const width of [1440,390]){
      await send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      await sleep(100);
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),true,'data tools fit '+width);
    }
    // Nothing survives F5: no workspace, files, results or job references in any browser store.
    await send('Page.reload',{ignoreCache:true});
    await waitFor("!!document.querySelector('[data-session-save=memory]')");
    assert.deepEqual(await evaluate("indexedDB.databases().then(list=>list.map(d=>d.name))"),[],'no IndexedDB database');
    assert.equal(await evaluate('sessionStorage.length'),0,'sessionStorage is empty');
    assert.deepEqual(await evaluate('Object.keys(localStorage).filter(k=>![\'dbf-inspector:language:v2\',\'dbf-inspector:theme\',\'dbf-inspector:database-workspace-mode\',\'dbf-inspector:export-target\',\'data-migrator:sql-connections\'].includes(k))'),[],'localStorage holds preferences only');
    const count=starts.length;
    await waitFor("!!document.querySelector('section[aria-label=\"Data tools\"]')");await sleep(300);
    assert.equal(await evaluate("!!document.querySelector('section[aria-label=\"Data tools\"] a[download]')"),false,'F5 forgets the finished export');
    assert.equal(starts.length,count,'F5 never starts a job');
    assert.deepEqual(errors,[]);
    console.log('PASS: five data tools flows, integrity coordinates, key selection, schema SQL preview, reconciliation, direct export download, cancellation; F5 starts clean without replay; desktop/mobile fit.');

  } finally {
    if (socket) socket.close();
    if (browser) browser.kill();
    await new Promise(resolve=>server.close(resolve));
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
