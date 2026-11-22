const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const ts=require('typescript');
const root=path.resolve(__dirname,'../src');
module.exports=function environment(extra={}){
 const cache=new Map();const storage=new Map();
 const globals={console,setTimeout,clearTimeout,queueMicrotask,URL,URLSearchParams,TextEncoder,TextDecoder,File,Blob,AbortController,crypto:globalThis.crypto,structuredClone,
   window:new EventTarget(),document:new EventTarget(),
   sessionStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)},...extra};
 function load(file){
  const resolved=path.resolve(file);if(cache.has(resolved))return cache.get(resolved).exports;
  const module={exports:{}};cache.set(resolved,module);
  const source=fs.readFileSync(resolved,'utf8');
  const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2023,esModuleInterop:true}}).outputText;
  const context={...globals,module,exports:module.exports,require:id=>{
    if(id.startsWith('@/'))return load(path.join(root,id.slice(2)+'.ts'));
    if(id.startsWith('.'))return load(path.resolve(path.dirname(resolved),id)+'.ts');
    return require(id);
  }};
  vm.runInNewContext(compiled,context,{filename:resolved});return module.exports;
 }
 return {load:file=>load(path.join(root,file)),globals,storage};
};
