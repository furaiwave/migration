const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(os.tmpdir(),'data-tools-http-'));
process.env.DBF_SESSION_DIR = root;
process.env.DBF_CONNECTOR_BIN = path.resolve(__dirname,'../../native/db-connector/target/release',process.platform==='win32'?'db-connector.exe':'db-connector');
const {startServer} = require('../dist/server');
const {MigrationConnectors} = require('../dist/migration/connectors');
const columns = [{name:'id',kind:'integer',nullable:false},{name:'amount',kind:'decimal',nullable:true},{name:'raw',kind:'binary',nullable:true}];
const object = {id:'one',name:'items',schema:'public',format:'rows',columns};
const connection = database=>({engine:'postgres',host:'127.0.0.1',port:5432,user:'operator',password:'http-only-secret',database});
let app;
async function main(){
 try{
  app=await startServer({host:'127.0.0.1',port:0,origins:[],logger:[]});
  app.get(MigrationConnectors).source=async input=>({
   version:async()=>({family:'postgres',version:'17'}),objects:async()=>[object],
   read:async function*(){yield{id:'9007199254740993',amount:input.database==='target'?'1.23':'1.2300',raw:Buffer.from([0,255])};yield{id:input.database==='target'?'3':'2',amount:'0',raw:null};},close:async()=>{}
  });
  const base=await app.getUrl();
  const call=async(route,options)=>{
   const response=await fetch(base+route,options);
   if(!response.ok)throw Error('HTTP '+response.status+' '+await response.text());
   return response.json();
  };
  const submit=async request=>{
   const started=await call('/dbf/tools/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({request})});
   for(let i=0;i<200;i++){const state=await call('/dbf/tools/jobs/'+started.id);if(state.state!=='running'){assert.equal(state.state,'done',JSON.stringify(state));return state;}await new Promise(r=>setTimeout(r,20));}
   throw Error('HTTP tool job timed out');
  };
  const source={connection:connection('source'),objectId:'one'},target={connection:connection('target'),objectId:'one'};
  const reconciliation=await submit({operation:'reconcile',source,target,keys:['id']});
  assert.equal(reconciliation.result.connector,'rust');assert.equal(reconciliation.result.matched,1);assert.equal(reconciliation.result.missing,1);assert.equal(reconciliation.result.extra,1);
  const quality=await submit({operation:'quality',source,keys:['id'],rules:[{column:'id',max:'9007199254740992'}]});
  assert.equal(quality.result.issues,1);assert.equal(quality.result.passed,false);
  for(const format of ['csv','parquet']){
   const job=await submit({operation:'export',source,format});
   const response=await fetch(base+'/dbf/tools/jobs/'+job.id+'/export');assert.equal(response.status,200);
   const bytes=Buffer.from(await response.arrayBuffer());
   if(format==='csv'){assert.ok(bytes.toString().includes('"9007199254740993"'));assert.ok(bytes.toString().includes('"0x00ff"'));}
   else{assert.equal(bytes.subarray(0,4).toString(),'PAR1');assert.equal(bytes.subarray(-4).toString(),'PAR1');}
  }
  const dbf=Buffer.alloc(75);dbf[0]=3;dbf.writeUInt32LE(2,4);dbf.writeUInt16LE(65,8);dbf.writeUInt16LE(9,10);dbf.write('ID',32);dbf[43]=78;dbf[48]=8;dbf[64]=13;dbf.write(' 00000001',65);dbf[74]=26;
  const form=new FormData();form.append('files',new Blob([dbf]),'broken.dbf');
  const integrity=await call('/dbf/tools/integrity',{method:'POST',body:form});assert.equal(integrity.connector,'rust');assert.equal(integrity.passed,false);assert.ok(integrity.issues.some(i=>i.code==='recordsTruncated'&&i.record===2));
  const invalid=await fetch(base+'/dbf/tools/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({request:{operation:'reconcile',source,target,keys:[]}})});assert.equal(invalid.status,400);
  const statuses=JSON.stringify([reconciliation,quality]);assert.equal(statuses.includes('http-only-secret'),false);
  console.log('PASS: real HTTP API -> Rust integrity, exact reconciliation, quality constraints, CSV and Parquet downloads; invalid requests rejected and credentials omitted. Database readers use deterministic fixtures.');
 }finally{await app?.close();fs.rmSync(root,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
