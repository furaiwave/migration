const assert=require('node:assert/strict');
const {test}=require('node:test');
const {IDBFactory}=require('fake-indexeddb');
const environment=require('./session-test-loader.cjs');
function setup(){const env=environment({indexedDB:new IDBFactory()});return {env,...env.load('state/workspaceStore.ts'),...env.load('state/sessionFiles.ts'),...env.load('state/sessionPersistence.ts'),...env.load('state/sessionPrivacy.ts')};}
const data=(drafts={},files={})=>({drafts:Object.fromEntries(Object.entries(drafts).map(([key,value])=>[key,{value}])),files});
test('session references are Redux-serializable and original file bytes stay outside actions and state',async()=>{
 const x=setup(),store=x.createWorkspaceStore(),vault=new x.SessionFiles();const file=new File([Uint8Array.of(0,255,13)],'source.dbf',{lastModified:123});
 const ref=vault.register(file);store.dispatch(x.filesChanged({key:'files.upload',files:[ref]}));
 assert.deepEqual(JSON.parse(JSON.stringify(store.getState().workspace.files)),JSON.parse(JSON.stringify({'files.upload':[ref]})));
 assert.equal(vault.get(ref.id),file);assert.equal(store.getState().workspace.files['files.upload'][0] instanceof File,false);
 store.dispatch(x.importActivityChanged({id:'one',active:true}));store.dispatch(x.importActivityChanged({id:'two',active:true}));store.dispatch(x.importActivityChanged({id:'one',active:false}));
 assert.deepEqual(Object.keys(store.getState().activity.imports),['two']);
});
test('drafts and binary/Unicode files survive a new store and file registry',async()=>{
 const x=setup(),db=await x.openWorkspaceDatabase(x.env.globals.indexedDB),vault=new x.SessionFiles();
 try{
  const bytes=Uint8Array.of(0,255,0,13);const file=new File([bytes],'source-\u65e5.dbf',{type:'application/octet-stream',lastModified:125});
  Object.defineProperty(file,'webkitRelativePath',{value:'folder/source-\u65e5.dbf'});
  const ref=vault.register(file);const state=data({'migration.source':{host:'old.example.test',database:'legacy'},'editor.tabs':[{id:'tab',number:1,sql:'SELECT 9007199254740993;'}]},{'files.upload':[ref]});
  await x.saveWorkspace(db,'session-a',state,vault,new Set());
  const restoredVault=new x.SessionFiles();const restored=await x.restoreWorkspace(db,'session-a',restoredVault);
  const store=x.createWorkspaceStore();store.dispatch(x.workspaceRestored(restored));
  assert.equal(store.getState().workspace.drafts['migration.source'].value.host,'old.example.test');
  assert.equal(store.getState().workspace.drafts['editor.tabs'].value[0].sql,'SELECT 9007199254740993;');
  const restoredFile=restoredVault.get(ref.id);assert.equal(restoredFile.name,file.name);assert.equal(restoredFile.webkitRelativePath,file.webkitRelativePath);assert.equal(restoredFile.lastModified,125);
  assert.deepEqual(new Uint8Array(await restoredFile.arrayBuffer()),bytes);
 }finally{db.close();}
});
test('tab sessions do not read or delete each other\'s selected files',async()=>{
 const x=setup(),db=await x.openWorkspaceDatabase(x.env.globals.indexedDB),vault=new x.SessionFiles();
 try{
  const first=vault.register(new File(['first'],'a.sql')),second=vault.register(new File(['second'],'b.sql'));
  await x.saveWorkspace(db,'one',data({}, {'dump.source':[first]}),vault,new Set());
  await x.saveWorkspace(db,'two',data({}, {'dump.source':[second]}),vault,new Set());
  await x.saveWorkspace(db,'one',data(),vault,new Set([first.id]));
  assert.deepEqual(Object.keys((await x.restoreWorkspace(db,'one',new x.SessionFiles())).files),[]);
  const other=new x.SessionFiles();await x.restoreWorkspace(db,'two',other);assert.equal(await other.get(second.id).text(),'second');
 }finally{db.close();}
});
test('a failed checkpoint transaction preserves its previous file and snapshot',async()=>{
 const x=setup(),db=await x.openWorkspaceDatabase(x.env.globals.indexedDB),vault=new x.SessionFiles();
 try{
  const ref=vault.register(new File(['original'],'original.dbf'));
  await x.saveWorkspace(db,'one',data({'files.previewRows':20},{'files.upload':[ref]}),vault,new Set());
  await assert.rejects(x.saveWorkspace(db,'one',data({bad:()=>{}}),vault,new Set([ref.id])));
  const recovered=new x.SessionFiles();const restored=await x.restoreWorkspace(db,'one',recovered);
  assert.equal(restored.drafts['files.previewRows'].value,20);assert.equal(await recovered.get(ref.id).text(),'original');
 }finally{db.close();}
});
test('checkpoint privacy omits connection secrets, transient work and SQL results without changing memory',()=>{
 const x=setup();
 const current=data({'editor.form':{host:'localhost',user:'operator',password:'private-password'},'files.import.one.mongo.uri':'mongodb://operator:uri-password@db1:27017,db2:27017/legacy?replicaSet=rs0&authMechanismProperties=AWS_SESSION_TOKEN:private-token',
   'runtime.migration.status':{state:'running'},'editor.tabs':[{id:'tab',sql:'SELECT 1;',report:{rows:['private-result']}}],
   'graphql.variables':'{"connection":{"engine":"mysql","password":"gql-password","host":"localhost"}}',
   'graphql.document':'query { databaseConnection(connection: { engine: mysql, host: "localhost", password: "inline-password" }) { serverVersion } }',
 });
 const saved=x.checkpointWorkspace(current);const text=JSON.stringify(saved);
 for(const secret of ['private-password','uri-password','private-token','private-result','gql-password','inline-password'])assert.equal(text.includes(secret),false,secret);
 assert.ok(text.includes('localhost'));assert.ok(text.includes('db1:27017,db2:27017'));assert.ok(text.includes('rs0'));
 assert.equal(saved.drafts['runtime.migration.status'],undefined);assert.equal(current.drafts['editor.form'].value.password,'private-password');
});
test('invalid GraphQL drafts containing credentials are not written verbatim',()=>{
 const x=setup();const saved=x.checkpointWorkspace(data({'graphql.document':'query { password: "private-query"','graphql.variables':'{"password":"private-variable"'}));
 assert.equal(JSON.stringify(saved).includes('private-'),false);
});
test('autosave flush includes edits that arrive while a file transaction is running',async()=>{
 const x=setup(),store=x.createWorkspaceStore(),vault=new x.SessionFiles();const persistence=await x.initializeWorkspace(store,vault);
 try{
  store.dispatch(x.draftChanged({key:'editor.search',value:'first'}));
  const saving=persistence.flush();store.dispatch(x.draftChanged({key:'editor.search',value:'latest'}));await saving;
  assert.equal(store.getState().persistence.phase,'saved');
  const db=await x.openWorkspaceDatabase(x.env.globals.indexedDB);
  try{const id=x.env.storage.get('dbf-inspector:active-workspace');const restored=await x.restoreWorkspace(db,id,new x.SessionFiles());assert.equal(restored.drafts['editor.search'].value,'latest');}
  finally{db.close();}
 }finally{persistence.dispose();}
});
test('a new workspace clears only file drafts and retains SQL/GraphQL edits',()=>{
 const x=setup(),store=x.createWorkspaceStore();
 for(const key of ['files.previewRows','files.import.one.options','editor.tabs','graphql.document'])store.dispatch(x.draftChanged({key,value:'draft'}));
 store.dispatch(x.scopeCleared('files'));
 assert.deepEqual(Object.keys(store.getState().workspace.drafts).sort(),['editor.tabs','graphql.document']);
});
test('blocked IndexedDB leaves a usable Redux session and an explicit save error',async()=>{
 const env=environment({indexedDB:undefined});const {createWorkspaceStore,draftChanged}=env.load('state/workspaceStore.ts');const {initializeWorkspace}=env.load('state/sessionPersistence.ts');const store=createWorkspaceStore();
 const persistence=await initializeWorkspace(store);store.dispatch(draftChanged({key:'editor.search',value:'still here'}));
 assert.equal(store.getState().persistence.phase,'error');assert.equal(store.getState().workspace.drafts['editor.search'].value,'still here');persistence.dispose();
});

test('GraphQL password variable aliases and defaults are scrubbed while references remain editable',()=>{
 const x=setup();const {parse}=require('graphql');
 const current=data({'graphql.document':'query Alias($p:String="default-secret"){databaseConnection(connection:{engine:mysql,password:$p}){serverVersion}}','graphql.variables':'{"p":"variable-secret","label":"keep"}','migration.source':{uri:' mongodb://operator:uri-secret@localhost/legacy '}});
 const saved=x.checkpointWorkspace(current),text=JSON.stringify(saved);
 for(const value of ['default-secret','variable-secret','uri-secret'])assert.equal(text.includes(value),false);
 const query=saved.drafts['graphql.document'].value;assert.ok(query.includes('password: $p'));parse(query);
 assert.equal(JSON.parse(saved.drafts['graphql.variables'].value).label,'keep');
});
