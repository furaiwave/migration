const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const cache = path.join(root, 'node_modules', '.cache');
fs.mkdirSync(cache, { recursive: true });
const profile = fs.mkdtempSync(path.join(cache, 'session-graphql-browser-'));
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

﻿    let responseMode='success', held;
    const graphqlCalls=[], otherWrites=[];
    const fulfill=(id,data,status=200,type='application/graphql-response+json')=>send('Fetch.fulfillRequest',{requestId:id,responseCode:status,responseHeaders:[{name:'Content-Type',value:type},{name:'Access-Control-Allow-Origin',value:'*'},{name:'Access-Control-Allow-Headers',value:'*'},{name:'Access-Control-Allow-Methods',value:'GET,POST,OPTIONS'}],body:Buffer.from(typeof data==='string'?data:JSON.stringify(data)).toString('base64')});
    socket.addEventListener('message',event=>{
      const message=JSON.parse(event.data);if(message.method!=='Fetch.requestPaused')return;
      const {requestId,request}=message.params;const route=new URL(request.url).pathname;
      let data={},status=200,type='application/json';
      if(request.method!=='OPTIONS'){
        if(route==='/dbf/graphql' && request.method==='POST'){
          graphqlCalls.push(JSON.parse(request.postData));
          if(responseMode==='slow'){held=()=>fulfill(requestId,{data:{late:'stale-response'}}).catch(()=>{});return;}
          if(responseMode==='partial')data={data:{databaseConnection:null},errors:[{message:'Connection rejected',path:['databaseConnection']}]};
          else if(responseMode==='bad'){data={errors:[{message:'Unknown field'}]};status=400;}
          else data={data:{databaseConnection:{serverVersion:'8.0-browser'}}};
          type='application/graphql-response+json';
        }else if(route==='/dbf/graphql/schema'){data='type Query { ping: String }';type='text/plain; charset=utf-8';}
        else if(route==='/dbf/parse-multiple'){otherWrites.push(route);status=400;data={message:'Test upload received'};}
        else if(request.method==='POST'){otherWrites.push(route);status=400;data={message:'Unexpected write in browser test'};}
      }
      void fulfill(requestId,data,status,type).catch(error=>errors.push(error.message));
    });
    await send('Runtime.enable');await send('Network.enable');await send('Page.enable');
    await send('Fetch.enable',{patterns:[{urlPattern:'http://127.0.0.1:*/dbf/*',requestStage:'Request'}]});
    await send('Page.addScriptToEvaluateOnNewDocument',{source: String.raw`
      localStorage.setItem('dbf-inspector:language:v2','en');
      const realFetch=window.fetch;window.fetch=async function(url,options){
        if(String(url).includes('/dbf/parse-multiple') && options?.body instanceof FormData){
          window.__uploads=await Promise.all(Array.from(options.body.entries(),async([key,value])=>value instanceof File?{key,name:value.name,bytes:Array.from(new Uint8Array(await value.arrayBuffer()))}:{key,value}));
        }
        return realFetch.apply(this,arguments);
      };
    `});
    const base='http://127.0.0.1:'+server.address().port;
    const go=async page=>{await evaluate("document.querySelector('[data-workspace-link="+page+"]').click()");await waitFor("document.querySelector('[data-workspace-link="+page+"]')?.getAttribute('aria-current')==='page'");};
    const change=async(selector,value)=>evaluate("(()=>{const i=document.querySelector("+JSON.stringify(selector)+");const proto=i.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(i,"+JSON.stringify(value)+");i.dispatchEvent(new Event('input',{bubbles:true}));})()");
    const click=async(selector,text)=>evaluate("Array.from(document.querySelectorAll("+JSON.stringify(selector)+")).find(b=>b.textContent.trim()==="+JSON.stringify(text)+").click()");
    // Nothing is kept in the browser: every F5 starts clean, and no store holds work or secrets.
    const PREFERENCES=['dbf-inspector:language:v2','dbf-inspector:theme','dbf-inspector:database-workspace-mode','dbf-inspector:export-target','data-migrator:sql-connections'];
    const storesAreClean=async()=>{
      assert.deepEqual(await evaluate("indexedDB.databases().then(list=>list.map(d=>d.name))"),[],'no IndexedDB database');
      assert.equal(await evaluate('sessionStorage.length'),0,'sessionStorage is empty');
      assert.deepEqual(await evaluate('Object.keys(localStorage).filter(k=>!'+JSON.stringify(PREFERENCES)+'.includes(k))'),[],'localStorage holds preferences only');
      const everything=await evaluate("JSON.stringify(Object.entries(localStorage))");
      for(const secret of ['browser-source-secret','browser-gql-secret','browser-sql-secret','legacy.dbf','restored.example.test','reload_marker'])assert.equal(everything.includes(secret),false,'localStorage holds no '+secret);
      assert.equal(await evaluate("caches.keys().then(k=>k.length)"),0,'Cache API is empty');
    };
    const reload=async selector=>{await send('Page.reload',{ignoreCache:true});await waitFor("!!document.querySelector('[data-session-save=memory]')");await waitFor(selector);await storesAreClean();};
    await send('Page.navigate',{url:base+'/?view=files'});
    await waitFor("!!document.querySelector('input[accept*=dbf]')");
    await evaluate("(()=>{const d=new DataTransfer();for(const [name,bytes] of [['legacy.dbf',[0,255,13,10,0]],['legacy.fpt',[3,0,254]],['legacy.cdx',[1,2,128]]]){const f=new File([new Uint8Array(bytes)],name,{lastModified:123});Object.defineProperty(f,'webkitRelativePath',{value:'folder/'+name});d.items.add(f);}const i=document.querySelector('input[accept*=dbf]');i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await waitFor("document.body.innerText.includes('legacy.cdx')");
    await go('home');await go('files');
    await reload("!!document.querySelector('input[accept*=dbf]')");
    assert.equal(await evaluate("document.body.innerText.includes('legacy.cdx')"),false,'F5 forgets selected files');
    await evaluate("(()=>{const d=new DataTransfer();for(const [name,bytes] of [['legacy.dbf',[0,255,13,10,0]],['legacy.fpt',[3,0,254]],['legacy.cdx',[1,2,128]]]){const f=new File([new Uint8Array(bytes)],name,{lastModified:123});Object.defineProperty(f,'webkitRelativePath',{value:'folder/'+name});d.items.add(f);}const i=document.querySelector('input[accept*=dbf]');i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await waitFor("document.body.innerText.includes('legacy.cdx')");
    assert.equal(await evaluate("document.body.innerText.includes('folder')"),true);
    await evaluate("document.querySelector('.workspace-upload-actions button').click()");
    await waitFor("window.__uploads?.filter(v=>v.name).length===3");
    const uploads=await evaluate('window.__uploads');
    assert.deepEqual(uploads.find(v=>v.name==='legacy.dbf').bytes,[0,255,13,10,0]);
    assert.deepEqual(uploads.find(v=>v.name==='legacy.fpt').bytes,[3,0,254]);
    assert.deepEqual(uploads.find(v=>v.name==='legacy.cdx').bytes,[1,2,128]);
    // The data grid pages through tables itself; the upload no longer asks for preview rows.
    assert.equal(uploads.some(v=>v.key==='previewRows'),false);
    await waitFor("document.body.innerText.includes('Test upload received')");
    await click('button','Clear');await reload("!!document.querySelector('input[accept*=dbf]')");
    assert.equal(await evaluate("document.body.innerText.includes('legacy.dbf')"),false,'cleared files stay cleared');
    await go('upgrade');await waitFor("!!document.querySelector('#database-migration')");
    await change('#database-migration fieldset:first-child input','old.example.test');
    await change('#database-migration fieldset:first-child input[type=password]','browser-source-secret');
    await change('#database-migration fieldset:last-child input','new.example.test');
    await reload("!!document.querySelector('#database-migration fieldset:first-child input')");
    assert.notEqual(await evaluate("document.querySelector('#database-migration fieldset:first-child input').value"),'old.example.test','F5 forgets the source host');
    assert.notEqual(await evaluate("document.querySelector('#database-migration fieldset:last-child input').value"),'new.example.test','F5 forgets the target host');
    assert.equal(await evaluate("document.querySelector('#database-migration input[type=password]').value"),'');
    assert.deepEqual(otherWrites,['/dbf/parse-multiple'],'reload does not prepare or start a migration');
    await go('graphql');await waitFor("!!document.querySelector('#graphql-document')");
    const query='query Session($connection:DatabaseConnectionInput!){databaseConnection(connection:$connection){serverVersion}}';
    const variables={connection:{engine:'mysql',host:'restored.example.test',port:3306,user:'operator',password:'browser-gql-secret',database:'legacy'}};
    await change('#graphql-document',query);await change('#graphql-variables',JSON.stringify(variables));
    await change('.graphql-toolbar input','Session');await click('.graphql-editor button','Format');
    assert.equal(await evaluate("document.querySelector('#graphql-document').value.includes('  databaseConnection')"),true);
    await evaluate("document.querySelector('#graphql-document').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}))");
    await waitFor("document.querySelector('.graphql-output pre')?.textContent.includes('8.0-browser')");
    assert.equal(graphqlCalls.length,1);assert.equal(graphqlCalls[0].operationName,'Session');assert.equal(graphqlCalls[0].variables.connection.password,'browser-gql-secret');
    await go('home');await go('graphql');
    assert.equal(await evaluate("JSON.parse(document.querySelector('#graphql-variables').value).connection.password"),'browser-gql-secret');
    await reload("!!document.querySelector('#graphql-document')");
    assert.notEqual(await evaluate("document.querySelector('.graphql-toolbar input').value"),'Session','F5 forgets the operation');
    assert.equal(await evaluate("document.querySelector('#graphql-variables').value.includes('restored.example.test')"),false,'F5 forgets variables');
    assert.equal(await evaluate("document.querySelector('.graphql-output')?.textContent.includes('8.0-browser') ?? false"),false,'F5 forgets the response');
    assert.equal(graphqlCalls.length,1,'F5 never replays the operation');
    await change('#graphql-document',query);
    await change('#graphql-variables','{bad');await click('.graphql-editor button','Send request');
    await waitFor("!!document.querySelector('.graphql-output [role=alert]')");
    assert.equal(graphqlCalls.length,1,'invalid JSON cannot execute');
    await change('#graphql-variables','{}');responseMode='partial';await click('.graphql-editor button','Send request');
    await waitFor("document.querySelector('.graphql-output pre')?.textContent.includes('Connection rejected')");
    assert.equal(await evaluate("document.querySelector('.graphql-output pre').textContent.includes('databaseConnection')"),true);
    responseMode='bad';await click('.graphql-editor button','Send request');
    await waitFor("document.querySelector('.graphql-response-meta')?.textContent.includes('HTTP 400')");
    assert.equal(await evaluate("document.querySelector('.graphql-output pre').textContent.includes('Unknown field')"),true);
    await click('.graphql-examples button','Load schema');
    await waitFor("document.querySelector('.graphql-output pre')?.textContent.includes('type Query')");
    await reload("!!document.querySelector('#graphql-document')");
    assert.equal(await evaluate("document.querySelector('.graphql-output')?.textContent.includes('type Query') ?? false"),false,'F5 forgets the loaded schema');
    await change('#graphql-document',query);
    responseMode='slow';await click('.graphql-editor button','Send request');
    await waitFor("Array.from(document.querySelectorAll('.graphql-editor button')).some(b=>b.textContent==='Stop')");
    await click('.graphql-editor button','Stop');await waitFor("document.querySelector('.graphql-output')?.textContent.includes('Request stopped')");
    responseMode='success';await click('.graphql-editor button','Send request');
    await waitFor("document.querySelector('.graphql-output pre')?.textContent.includes('8.0-browser')");
    await held();await sleep(100);
    assert.equal(await evaluate("document.querySelector('.graphql-output pre').textContent.includes('stale-response')"),false);
    for(const width of [1440,390]){
      await send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),true,'GraphQL fits '+width);
      const shot=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});fs.writeFileSync(path.join(cache,'graphql-'+width+'.png'),Buffer.from(shot.data,'base64'));
    }
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await go('editor');await waitFor("!!document.querySelector('.sql-connection-form')");
    await change('.sql-host-fields input','sql.example.test');await change('.sql-connection-form input[type=password]','browser-sql-secret');
    await evaluate("(()=>{const d=new DataTransfer();d.items.add(new File([\"SELECT 'reload_marker';\"],'reload.sql'));const i=document.querySelector('.sql-query-toolbar input[type=file]');i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await waitFor("document.querySelector('.cm-content')?.innerText.includes('reload_marker')");
    await reload("!!document.querySelector('.sql-host-fields input')");
    assert.notEqual(await evaluate("document.querySelector('.sql-host-fields input').value"),'sql.example.test','F5 forgets the SQL host');
    assert.equal(await evaluate("document.querySelector('.sql-connection-form input[type=password]').value"),'');
    assert.equal(await evaluate("document.querySelector('.cm-content')?.innerText.includes('reload_marker') ?? false"),false,'F5 forgets SQL tabs');
    assert.deepEqual(otherWrites,['/dbf/parse-multiple'],'a reload executes no query');
    assert.deepEqual(errors,[]);
    console.log('PASS: F5 starts clean: no files, drafts, SQL tabs, GraphQL request/response or SDL are kept, and IndexedDB, sessionStorage, Cache API and localStorage (beyond preferences) stay empty; mutations are never replayed, errors/cancellation and narrow layouts work.');
  } finally {
    if (socket) socket.close();
    if (browser) browser.kill();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
