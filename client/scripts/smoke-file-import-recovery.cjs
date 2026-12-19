const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {spawn} = require('node:child_process');
const root = path.resolve(__dirname,'..');
const dist = path.join(root,'dist');
const cache = path.join(root,'node_modules','.cache');
const executable = process.env.I18N_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
if(!fs.existsSync(executable))throw new Error('Set I18N_TEST_BROWSER to a Chromium browser executable');
fs.mkdirSync(cache,{recursive:true});
const profile = fs.mkdtempSync(path.join(cache,'file-import-recovery-browser-'));
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
const KEY = 'dbf-inspector:file-import-jobs';
const sessionId = 'resume-session';
const graph = {relationships:[],stats:{autoName:0,autoFk:0,manual:0,total:0,disabled:0}};
const session = {sessionId, graph, files:[{fileName:'CLIENTS.DBF',fieldsNames:['ID'],totalRecords:2,encoding:'utf-8',encodingSource:'manual',memoFile:null,index:null,
  header:{typeByte:3,typeName:'dBASE III',hasMemo:false,lastUpdate:{year:2026,month:11,day:20},recordCount:2,firstRecordOffset:65,recordLength:7,
    tableFlags:{hasStructuralCdx:false,hasMemoField:false,isDatabase:false},codePage:0,fields:[{name:'ID',type:'C',length:6,decimalCount:0,offset:1}]},preview:[{ID:'001'}]}]};
const finished = new Set();
const missing = new Set();
const transient = new Map();
const polls = new Map();
let starts = 0;
let allowStart = false;
let stops = 0;
let migrationPolls = 0;
/** What the fake server reports as running: jobs neither finished, cancelled nor missing. */
let serverJobs = [];
let lastStart = null;
let serverMigrationJob = null;
const errors = [];
let browser, socket, send;
function status(engine, state) {
  const done = state !== 'running';
  const progress = {phase:engine==='mongo'?'collections':'tables',table:'clients',tableIndex:1,tableCount:1,tableRowsDone:done?2:1,tableRows:2,rowsDone:done?2:1,rowsTotal:2,foreignKeysDone:0,foreignKeysTotal:0,elapsedMs:10,
    collection:'clients',collectionIndex:1,collectionCount:1,collectionRowsDone:done?2:1,collectionRows:2,indexesDone:0,indexesTotal:0};
  const row = {fileName:'CLIENTS.DBF',table:'clients',collection:'clients',role:'table',expectedRows:2,importedRows:2,skippedRows:0};
  return {jobId:'resume-'+engine,state,database:'restored_database',progress,
    ...(state==='done'?{result:{database:'restored_database',serverVersion:'test',durationMs:20,writeMode:'append',syncDeletes:false,tables:[row],collections:[row],foreignKeysCreated:0,indexesCreated:0,warnings:[]}}:{})};
}
const server = http.createServer((req,res)=>{
  const pathname = decodeURIComponent(new URL(req.url,'http://localhost').pathname);
  let file = path.resolve(dist,'.'+pathname);
  if(file!==dist && !file.startsWith(dist+path.sep)){res.writeHead(403);res.end();return;}
  if(!fs.existsSync(file)||fs.statSync(file).isDirectory())file=path.join(dist,'index.html');
  res.setHeader('Content-Type',({'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.woff2':'font/woff2'})[path.extname(file)]||'application/octet-stream');
  res.end(fs.readFileSync(file));
});
async function main() {
  try {
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const url='http://127.0.0.1:'+server.address().port;
    browser=spawn(executable,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-extensions','--disable-background-networking','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--user-data-dir='+profile,'about:blank'],{windowsHide:true,stdio:'ignore'});
    const portFile=path.join(profile,'DevToolsActivePort');
    for(let i=0;!fs.existsSync(portFile)&&i<100;i++)await sleep(100);
    if(!fs.existsSync(portFile))throw new Error('Browser did not start');
    const port=fs.readFileSync(portFile,'utf8').split('\n')[0];
    const pages=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();
    socket=new WebSocket(pages.find(page=>page.type==='page').webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
    let sequence=0;
    const pending=new Map();
    send=(method,params={})=>new Promise((resolve,reject)=>{
      const id=++sequence;
      const timeout=setTimeout(()=>{pending.delete(id);reject(new Error('CDP timeout: '+method));},15000);
      pending.set(id,{resolve,reject,timeout});socket.send(JSON.stringify({id,method,params}));
    });
    const fulfill=(requestId,data,responseCode=200)=>send('Fetch.fulfillRequest',{requestId,responseCode,responseHeaders:[{name:'Content-Type',value:'application/json'},{name:'Access-Control-Allow-Origin',value:'*'},{name:'Access-Control-Allow-Headers',value:'*'},{name:'Access-Control-Allow-Methods',value:'GET,POST,PATCH,DELETE,OPTIONS'}],body:Buffer.from(JSON.stringify(data)).toString('base64')});
    socket.addEventListener('message',event=>{
      const message=JSON.parse(event.data);
      if(message.id){const task=pending.get(message.id);if(!task)return;pending.delete(message.id);clearTimeout(task.timeout);if(message.error)task.reject(new Error(JSON.stringify(message.error)));else task.resolve(message.result);return;}
      if(message.method==='Runtime.exceptionThrown')errors.push(message.params.exceptionDetails.exception?.description||message.params.exceptionDetails.text);
      if(message.method!=='Fetch.requestPaused')return;
      const {requestId,request}=message.params;
      const route=new URL(request.url).pathname;
      const match=/^\/dbf\/(?:(?:sql\/(postgres|mssql|sqlite))|(mysql|mongo|redis))\/import\/([^/]+)$/.exec(route);
      let data=session,code=200;
      if(request.method==='OPTIONS')data={};
      else if(match){
        const engine=match[1]||match[2];
        if(request.method==='DELETE'){stops++;finished.add(engine);data=status(engine,'cancelled');}
        else {
          polls.set(engine,(polls.get(engine)||0)+1);
          if(missing.has(engine)){code=404;data={message:'Import not found'};}
          else if(transient.get(engine)>0){transient.set(engine,transient.get(engine)-1);code=503;data={message:'Temporary status outage'};}
          else data=status(engine,finished.has(engine)?'done':'running');
        }
      }
      else if(request.method==='POST'&&/\/import$/.test(route)){starts++;lastStart={route,body:JSON.parse(request.postData)};if(allowStart){data=status('mysql','running');code=202;serverJobs=[{sessionId,engine:'mysql',jobId:'resume-mysql'}];}else{code=500;data={message:'Unexpected repeated import'};}}
      else if(route==='/dbf/privacy/running')data={fileImports:serverJobs.filter(ref=>!finished.has(ref.engine)&&!missing.has(ref.engine)),migrationJob:serverMigrationJob};
      else if(route.includes('/mysql/plan'))data={database:null,tables:[],foreignKeys:[],warnings:[],quality:[]};
      else if(route.includes('/mongo/plan'))data={database:null,collections:[],references:[],warnings:[],quality:[]};
      else if(route.includes('/sql/')&&route.endsWith('/plan'))data={database:'',tables:[],foreignKeys:[],warnings:[],quality:[]};
      else if(route.includes('/redis/plan'))data={prefix:'data',tables:[{fileName:'CLIENTS.DBF',table:'clients',deletedTable:null,rowCount:2,deletedRows:0,keyMode:'record',columns:[{name:'id',kind:'text'}]}],warnings:[],quality:[]};
      else if(route.includes('/migration/jobs/')){migrationPolls++;data={id:'completed-database-job',state:'done',phase:'finished',read:1,written:1,skipped:0,startedAt:new Date().toISOString(),finishedAt:new Date().toISOString(),warnings:[]};}
      else if(route.includes('/native/'))data={servers:[],databases:[],schemas:[],warnings:[]};
      void fulfill(requestId,data,code).catch(error=>errors.push(error.message));
    });
    const evaluate=async expression=>{const result=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(result.exceptionDetails)throw new Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);return result.result.value;};
    const waitFor=async(expression,attempts=140)=>{for(let i=0;i<attempts;i++){if(await evaluate(expression))return;await sleep(100);}throw new Error('Timed out: '+expression+'\n'+await evaluate('document.body.innerText'));};
    const resetButton="Array.from(document.querySelectorAll('header button')).find(b=>b.textContent.trim()==='New session')";
    const stopButtons="Array.from(document.querySelectorAll('#transfer button')).filter(b=>b.textContent.trim()==='Stop')";
    await send('Runtime.enable');await send('Page.enable');
    await send('Fetch.enable',{patterns:[{urlPattern:'http://127.0.0.1:*/dbf/*',requestStage:'Request'}]});
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    let navigation=0;
    const open=async(refs,oldDatabaseJob=false,expectTransfer=true)=>{
      // The browser keeps nothing: the page learns about running jobs from the server, as after a real reload.
      serverJobs=refs;serverMigrationJob=oldDatabaseJob?'completed-database-job':null;
      const source="localStorage.clear();localStorage.setItem('dbf-inspector:language:v2','en');localStorage.setItem('dbf-inspector:export-target','redis');";
      const added=await send('Page.addScriptToEvaluateOnNewDocument',{source});
      await send('Page.navigate',{url:url+'/?case='+(++navigation)});
      await waitFor(expectTransfer?"document.querySelector('#transfer') !== null":"!!document.querySelector('input[accept*=dbf]')");
      await send('Page.removeScriptToEvaluateOnNewDocument',{identifier:added.identifier});
    };
    const reference=engine=>({sessionId,engine,jobId:'resume-'+engine});
    for(const engine of ['mysql','mongo','postgres','mssql','redis']){
      finished.delete(engine);missing.delete(engine);
      if(engine==='mongo')transient.set(engine,1);
      const before=polls.get(engine)||0;
      const beforeMigration=migrationPolls;
      await open([reference(engine)],engine==='postgres');
      await waitFor(resetButton+'?.disabled === true');
      assert.equal(await evaluate("document.querySelector('#transfer .workspace-target-heading select').value"),engine,'active job overrides an old native target');
      assert.equal(await evaluate("document.querySelector('[data-workspace-link][aria-current=page]').dataset.workspaceLink"),'files','restored file job remains visible');
      if(engine==='mongo'){
        await waitFor("document.querySelector('#transfer [role=alert]')?.textContent.includes('Temporary status outage')");
        assert.equal(await evaluate(resetButton+'.disabled'),true,'status outage cannot unlock another import');
      }
      await waitFor(stopButtons+'.length === 1');
      assert.ok((polls.get(engine)||0)>before,'restore fetches the existing job');
      if(engine==='postgres')assert.equal(migrationPolls,beforeMigration,'an old database job cannot hide the restored file job');
      const beforeReload=polls.get(engine);
      await send('Page.reload');
      await waitFor(stopButtons+'.length === 1');
      await waitFor(resetButton+'?.disabled === true');
      assert.ok(polls.get(engine)>beforeReload,'reload reconnects to the running job');
      assert.equal(await evaluate("Array.from(document.querySelectorAll('input[type=password]')).every(input=>!input.value.includes('browser-secret'))"),true);
      assert.equal(await evaluate('localStorage.getItem('+JSON.stringify(KEY)+')'),null,'job references never reach browser storage');
      assert.equal(starts,0,'recovery never starts a duplicate import');
      if(engine==='mysql'){
        await evaluate(stopButtons+'[0].click()');
        await waitFor(resetButton+'?.disabled === false');
        assert.equal(stops,1,'a recovered job remains cancellable');
      }else{
        finished.add(engine);
        await waitFor(resetButton+'?.disabled === false');
        await waitFor("document.querySelector('#transfer [role=status]')?.textContent.includes('done') || document.querySelector('#transfer').textContent.includes('completed')");
      }
      assert.equal(await evaluate('localStorage.getItem('+JSON.stringify(KEY)+')'),null);
      const after=polls.get(engine);
      await send('Page.reload');
      // Once the job has finished, nothing ties the page to it: a reload starts clean.
      await waitFor("!!document.querySelector('input[accept*=dbf]')");
      await sleep(150);
      assert.equal(await evaluate("document.querySelector('#transfer')"),null,'a finished session is not reopened');
      assert.equal(polls.get(engine),after,'finished imports are not polled after reload');
      console.log('PASS: '+engine+' reconnects after reload through the server (nothing in browser storage), retains cancellation and starts no duplicate write.');
    }
    // A job the server no longer has is simply not reported: the page starts clean and polls nothing.
    missing.add('redis');
    const redisPolls=polls.get('redis');
    await open([reference('redis')],false,false);
    await sleep(250);assert.equal(polls.get('redis'),redisPolls,'missing jobs are not polled');
    assert.equal(await evaluate("document.querySelector('#transfer')"),null);
    missing.clear();finished.delete('mysql');finished.delete('mongo');
    await open([reference('mysql'),reference('mongo')]);
    await waitFor(stopButtons+'.length === 2');
    finished.add('mysql');
    await waitFor(stopButtons+'.length === 1');
    assert.equal(await evaluate(resetButton+'.disabled'),true,'a hidden running engine keeps the session locked');
    finished.add('mongo');
    await waitFor(resetButton+'?.disabled === false');
    assert.equal(await evaluate('localStorage.getItem('+JSON.stringify(KEY)+')'),null);
    assert.equal(starts,0);
    allowStart=true;finished.delete('mysql');
    await open([],false,false);
    // Nothing running and nothing stored: open the source by uploading, as a user would.
    await evaluate("(() => {const input=document.querySelector('input[accept*=dbf]');const transfer=new DataTransfer();transfer.items.add(new File(['fixture'],'CLIENTS.DBF'));input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await waitFor("Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Open 1 table' && !b.disabled)");
    await evaluate("Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Open 1 table').click()");
    await waitFor("document.querySelector('#transfer') !== null");
    await evaluate("document.querySelector('#transfer').scrollIntoView()");
    await evaluate("(() => {const select=document.querySelector('#transfer .workspace-target-heading select');select.value='mysql';select.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await waitFor("document.querySelector('#mysqlDatabase') !== null");
    const input=async(selector,value)=>evaluate("(() => {const element=document.querySelector("+JSON.stringify(selector)+");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(element,"+JSON.stringify(value)+");element.dispatchEvent(new Event('input',{bubbles:true}));})()");
    await input('#mysqlDatabase','restored_database');
    await input('#mysqlUser','fixture-user');
    await input('#mysqlPassword','browser-secret');
    const startButton="Array.from(document.querySelectorAll('#transfer button')).find(b=>b.textContent.trim()==='Import to restored_database')";
    await waitFor(startButton+'?.disabled === false');
    await evaluate(startButton+'.click()');
    await waitFor(stopButtons+'.length === 1');
    assert.equal(starts,1);
    assert.equal(await evaluate('localStorage.getItem('+JSON.stringify(KEY)+')'),null);
    assert.equal(await evaluate("JSON.stringify({...localStorage}).includes('browser-secret')"),false,'entered credentials never enter browser storage');
    allowStart=false;
    await send('Page.reload');
    await waitFor(stopButtons+'.length === 1');
    assert.equal(starts,1,'reload reattaches through the server and performs no second POST');
    assert.equal(await evaluate("document.querySelector('#mysqlPassword').value"),'','passwords remain empty after reload');
    await evaluate(stopButtons+'[0].click()');
    await waitFor(resetButton+'?.disabled === false');
    // A browser has no SQLite target; the desktop app reattaches a running DBF → SQLite import like the others.
    assert.equal(await evaluate("Array.from(document.querySelector('#transfer .workspace-target-heading select').options).some(o=>o.value==='sqlite')"),false,'a browser offers no SQLite file');
    const token='sqlite-'+'f'.repeat(32), state="async()=>({status:'unsupported',current:'0.1.8'})";
    const bridged=await send('Page.addScriptToEvaluateOnNewDocument',{source:"window.dataMigratorDesktop={updates:{get:"+state+",check:"+state+",download:"+state+",install:"+state+",onChange:()=>()=>{}},files:{openSqlite:async()=>({token:'"+token+"',name:'legacy.sqlite'}),createSqlite:async()=>({token:'"+token+"',name:'new.sqlite'})}};"});
    finished.delete('sqlite');
    await open([reference('sqlite')]);
    await waitFor(stopButtons+'.length === 1');
    assert.equal(await evaluate("document.querySelector('#transfer .workspace-target-heading select').value"),'sqlite','a running SQLite import is restored');
    assert.equal(await evaluate("!!document.querySelector('#transfer [data-sqlite-file]') && !Array.from(document.querySelectorAll('#transfer label')).some(l=>l.offsetParent&&['Host','Port','User','Password'].includes(l.firstChild?.textContent?.trim()))"),true,'the SQLite form asks for a file, not a server');
    finished.add('sqlite');
    await waitFor(resetButton+'?.disabled === false');
    await evaluate("Array.from(document.querySelectorAll('#transfer [data-sqlite-file] button')).find(b=>b.textContent.includes('Choose file')).click()");
    await waitFor("document.querySelector('#transfer [data-sqlite-file]').textContent.includes('legacy.sqlite')");
    const sqliteStart="Array.from(document.querySelectorAll('#transfer button')).find(b=>b.textContent.trim()==='Import → SQLite')";
    await waitFor(sqliteStart+'?.disabled === false');
    lastStart=null;await evaluate(sqliteStart+'.click()');
    await waitFor('true');for(let i=0;!lastStart&&i<50;i++)await sleep(50);
    assert.equal(lastStart?.route.endsWith('/sql/sqlite/import'),true);
    assert.equal(lastStart.body.file,token,'the import names the file by its token');
    assert.equal(['host','port','user','password','database','fileName'].some(k=>k in lastStart.body),false,'no server fields and no file name reach the gateway');
    await send('Page.removeScriptToEvaluateOnNewDocument',{identifier:bridged.identifier});
    console.log('PASS: DBF → SQLite imports reattach through the server; the form takes a file token; browsers offer no SQLite.');
    assert.deepEqual(errors,[]);
    console.log('PASS: starting through the UI stores nothing in the browser; reload reattaches via the server without credentials or repeated POST.');
    console.log('PASS: transient outages retry safely; jobs the server no longer has are not polled; hidden active imports retain the lock.');
  } finally {
    if(socket)socket.close();if(browser)browser.kill();await new Promise(resolve=>server.close(resolve));
    const resolved=path.resolve(profile);
    if(resolved.startsWith(path.resolve(cache)+path.sep)&&path.basename(resolved).startsWith('file-import-recovery-browser-')){
      await sleep(500);try{fs.rmSync(resolved,{recursive:true,force:true,maxRetries:3,retryDelay:200});}catch{}
    }
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
