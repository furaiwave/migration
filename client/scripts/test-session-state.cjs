const assert=require('node:assert/strict');
const {test}=require('node:test');
const {IDBFactory}=require('fake-indexeddb');
const environment=require('./session-test-loader.cjs');
function setup(){const env=environment();return {env,...env.load('state/workspaceStore.ts'),...env.load('state/sessionFiles.ts')};}

test('session references are Redux-serializable and original file bytes stay outside actions and state',()=>{
 const x=setup(),store=x.createWorkspaceStore(),vault=new x.SessionFiles();const file=new File([Uint8Array.of(0,255,13)],'source.dbf',{lastModified:123});
 const ref=vault.register(file);store.dispatch(x.filesChanged({key:'files.upload',files:[ref]}));
 assert.deepEqual(JSON.parse(JSON.stringify(store.getState().workspace.files)),JSON.parse(JSON.stringify({'files.upload':[ref]})));
 assert.equal(vault.get(ref.id),file);assert.equal(store.getState().workspace.files['files.upload'][0] instanceof File,false);
 store.dispatch(x.importActivityChanged({id:'one',active:true}));store.dispatch(x.importActivityChanged({id:'two',active:true}));store.dispatch(x.importActivityChanged({id:'one',active:false}));
 assert.deepEqual(Object.keys(store.getState().activity.imports),['two']);
});

test('a new workspace clears only file drafts and retains SQL/GraphQL edits',()=>{
 const x=setup(),store=x.createWorkspaceStore();
 for(const key of ['files.import.one.options','editor.tabs','graphql.document'])store.dispatch(x.draftChanged({key,value:'draft'}));
 store.dispatch(x.scopeCleared('files'));
 assert.deepEqual(Object.keys(store.getState().workspace.drafts).sort(),['editor.tabs','graphql.document']);
});

test('the workspace starts ready: nothing is restored from the browser',()=>{
 const x=setup(),store=x.createWorkspaceStore();
 assert.equal(store.getState().persistence.phase,'ready');
});

function browser(){
 const local=new Map(),session=new Map();
 const storage=map=>({get length(){return map.size;},key:i=>[...map.keys()][i]??null,getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,String(v)),removeItem:k=>map.delete(k),clear:()=>map.clear()});
 const indexedDB=new IDBFactory();const deletedCaches=[];
 const env=environment({localStorage:storage(local),sessionStorage:storage(session),indexedDB,caches:{keys:async()=>['api-v1'],delete:async k=>{deletedCaches.push(k);return true;}}});
 return {env,local,session,indexedDB,deletedCaches};
}
const openDb=(factory,name)=>new Promise((resolve,reject)=>{const r=factory.open(name,1);r.onupgradeneeded=()=>r.result.createObjectStore('files',{keyPath:'key'});r.onsuccess=()=>{r.result.close();resolve();};r.onerror=()=>reject(r.error);});
const dbNames=async factory=>(await factory.databases()).map(d=>d.name).sort();

test('startup removes what earlier versions saved (sessions, files, logs, jobs) and keeps preferences and profiles',async()=>{
 const b=browser();
 for(const [k,v] of [['dbf-inspector:language:v2','uk'],['dbf-inspector:theme','dark'],['dbf-inspector:database-workspace-mode','migration'],['dbf-inspector:export-target','mysql'],
   ['data-migrator:sql-connections','[{"id":"a"}]'],['dbf-inspector:last-session','s1'],['dbf-inspector:activity-log','[{"message":"CLIENTS.DBF"}]'],
   ['dbf-inspector:file-import-jobs','[]'],['dbf-inspector:native-target','{"host":"db"}'],['other-app:key','keep']])b.local.set(k,v);
 b.session.set('dbf-inspector:active-workspace','tab-1');
 await openDb(b.indexedDB,'data-migrator:active-workspaces');
 const {purgeBrowserData}=b.env.load('lib/browserStorage.ts');
 await purgeBrowserData({keepProfiles:true});
 assert.deepEqual([...b.local.keys()].sort(),['data-migrator:sql-connections','dbf-inspector:database-workspace-mode','dbf-inspector:export-target','dbf-inspector:language:v2','dbf-inspector:theme','other-app:key']);
 assert.equal(b.session.size,0);
 assert.deepEqual(await dbNames(b.indexedDB),[]);
 assert.deepEqual(b.deletedCaches,['api-v1']);
});

test('"Clear data" also removes saved connection profiles but not display preferences',async()=>{
 const b=browser();
 b.local.set('data-migrator:sql-connections','[{"id":"a"}]');b.local.set('dbf-inspector:language:v2','uk');
 const {purgeBrowserData}=b.env.load('lib/browserStorage.ts');
 await purgeBrowserData({keepProfiles:false});
 assert.deepEqual([...b.local.keys()],['dbf-inspector:language:v2']);
});

test('blocked browser storage does not break clearing',async()=>{
 const blocked={get length(){throw new Error('blocked');},key(){throw new Error('blocked');},clear(){throw new Error('blocked');}};
 const env=environment({localStorage:blocked,sessionStorage:blocked,indexedDB:undefined,caches:undefined});
 const {purgeBrowserData}=env.load('lib/browserStorage.ts');
 await purgeBrowserData({keepProfiles:false});
});

test('page memory forgets everything on clear and never touches localStorage',()=>{
 const env=environment({localStorage:{getItem(){throw new Error('no');},setItem(){throw new Error('no');}}});
 const {pageMemory}=env.load('lib/pageMemory.ts');const {rememberSession,lastSession}=env.load('lib/lastSession.ts');
 pageMemory.setItem('dbf-inspector:file-import-jobs','[1]');rememberSession('session-1');
 assert.equal(pageMemory.getItem('dbf-inspector:file-import-jobs'),'[1]');assert.equal(lastSession(),'session-1');
 pageMemory.clear();assert.equal(pageMemory.getItem('dbf-inspector:file-import-jobs'),null);
});
