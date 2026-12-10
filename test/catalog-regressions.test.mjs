import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import {join,dirname} from 'node:path'
import {homedir,tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import vm from 'node:vm'
import {createModelJobs} from '../lib/model-jobs.mjs'

async function harness(kind='model') {
 const root=fs.mkdtempSync(join(tmpdir(),'qoder-catalog-startup-')),cfg=join(root,'magpie')
 fs.mkdirSync(cfg);fs.mkdirSync(join(root,'page'))
 const at=Date.now(),job={id:'one',requestId:'startup-read',action:'read',at}
 const opts={servers:[{id:'one',name:'Fixture',host:'fixture',user:'fixture'}],deployUrl:'http://127.0.0.1:23425',deployKey:'fixture-key',tunnel:{enabled:true,serverId:'one',remotePort:23425,localPort:3425},modelQueue:[],testQueue:[],deployQueue:[]}
 opts[kind==='model'?'modelQueue':kind==='test'?'testQueue':'deployQueue']=[job]
 const file=join(cfg,'plugins.json'),write=()=>fs.writeFileSync(file,JSON.stringify({plugins:[{spec:'qoder-ssh@fixture',options:opts}]}))
 write()
 const calls=[],handlers={},callbacks=[]
 let ready=false,starting=false,resolveBridge
 const result={ok:true,revision:'r1',configured:[{model:'alpha'}],available:[{model:'alpha'},{model:'beta'}],catalogOk:true,providerExists:true,defaultModel:'alpha',globalDefault:'magpie/alpha',catalogError:'',baseUrl:opts.deployUrl+'/v1'}
 const context=vm.createContext({...fs,join,dirname,homedir,createHash,Buffer,URL,structuredClone,fileURLToPath:()=>join(root,'index.mjs'),process:{env:{XDG_CONFIG_HOME:root},cwd:()=>root,once:(e,fn)=>{handlers[e]=fn},exit(){}},console:{log(){},error(){}},createModelJobs,
 readRemoteModels:async()=>{calls.push('models');return ready?result:{...result,catalogOk:false,available:[]}},applyRemoteModels:async()=>{calls.push('apply');return result},initializeRemoteModels:async()=>{calls.push('initialize');return result},
 readSecrets:()=>({one:{password:'fixture-secret'}}),secretPresence:()=>({one:true}),setSecret(){},removeSecret(){},probeServer:async()=>({ok:true}),
 runRemote:async(_srv,cmd)=>{calls.push('ssh');return {ok:true,out:cmd.includes('echo OS:')?'OS:linux CURL:/bin/curl WGET:/bin/wget PY:/bin/python3':cmd.includes('###OS:')?'###OS:Linux\n###ARCH:x86_64\n###WGET:yes\n###QODER:/bin/qoderclicn\n###VER:1\n###SETTINGS:yes\n###BASEURL:http://127.0.0.1:23425/v1':'OK',err:'',ms:1}},
 startBridge:()=>{calls.push('bridge');starting=true;return new Promise(r=>{resolveBridge=r})},bridgeState:()=>({running:ready,starting,remotePort:23425,localPort:3425}),stopAllBridges:()=>{ready=false;starting=false},setInterval:fn=>{callbacks.push(fn);return 1},clearInterval(){}})
 const source=fs.readFileSync(new URL('../index.mjs',import.meta.url),'utf8').replace(/^import .*$/gm,'').replaceAll('import.meta.url','"fixture"').replace('export const QoderSsh','const QoderSsh')
 vm.runInContext(source,context);await vm.runInContext(`QoderSsh({client:{directory:${JSON.stringify(cfg)}}})`,context)
 return {calls,job,opts,write,context,cfg,tick:()=>callbacks[0](),state:()=>JSON.parse(fs.readFileSync(join(root,'page/snapshot.js'),'utf8').replace(/^.*?=\s*/,'').replace(/;\s*$/,'')),ready:async()=>{assert.equal(typeof resolveBridge,'function');ready=true;starting=false;resolveBridge({running:true});await new Promise(r=>setImmediate(r))},fail:async()=>{assert.equal(typeof resolveBridge,'function');starting=false;resolveBridge({running:false,error:'fixture startup failed'});await new Promise(r=>setImmediate(r))},cleanup:()=>{handlers.exit?.();resolveBridge?.({running:false});fs.rmSync(root,{recursive:true,force:true})}}
}

for(const kind of ['model','test','deploy'])test(`${kind} waits for its enabled gateway bridge after host reload`,async()=>{
 const h=await harness(kind)
 try {
  await h.tick()
  assert.ok(h.calls.includes('bridge'),'the bridge must start before a dependent operation')
  assert.ok(!h.calls.some(x=>['models','ssh','initialize'].includes(x)),'no gateway-dependent operation is consumed before READY')
  assert.equal(h.state().tunnel.starting,true)
  await h.ready();await h.tick()
  if(kind==='model') {assert.equal(h.state().modelStates.one.catalogOk,true);assert.equal(h.state().modelStates.one.available.length,2)}
  else assert.equal(h.state()[kind==='test'?'testResults':'deployResults'].one.requestAt,h.job.at)
  const count=h.calls.length;await h.tick();assert.equal(h.calls.length,count,'completed operation stays consumed')
 }finally{h.cleanup()}
})

test('bridge startup failure produces a correlated model error without remote access',async()=>{
 const h=await harness()
 try{await h.tick();await h.fail();await h.tick();assert.equal(h.state().modelStates.one.status,'error');assert.match(h.state().modelStates.one.error,/桥接/);assert.ok(!h.calls.includes('models'))}finally{h.cleanup()}
})

test('disable remains responsive while a dependent model read waits',async()=>{
 const h=await harness()
 try{await h.tick();h.opts.tunnel.enabled=false;h.write();await h.tick();assert.equal(h.state().tunnel,null);assert.equal(h.calls.filter(x=>x==='bridge').length,1)}finally{h.cleanup()}
})

test('waiting model requests remain unconsumed until readiness',async()=>{
 const h=await harness()
 try {
  await h.tick();await h.tick()
  const file=join(h.cfg,'qoder-ssh-models.json')
  const ledger=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{seen:[]}
  assert.equal(ledger.seen.length,0)
  await h.ready();await h.tick()
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).seen.length,1)
 }finally{h.cleanup()}
})

test('expired readiness wait ends with a correlated error and does not apply remotely',async()=>{
 const h=await harness()
 try {
  h.opts.modelQueue[0]={...h.job,action:'apply',at:Date.now()-76000,selectedIds:['alpha'],defaultModel:'alpha',expectedRevision:'r1'}
  h.write();await h.tick()
  assert.equal(h.state().modelStates.one.requestId,h.job.requestId)
  assert.equal(h.state().modelStates.one.status,'error')
  assert.match(h.state().modelStates.one.error,/桥接/)
  assert.ok(!h.calls.includes('apply'))
  await h.ready();await h.tick();assert.ok(!h.calls.includes('apply'),'failed writes are not replayed after bridge recovery')
 }finally{h.cleanup()}
})

test('an unrelated server model read does not wait for another bridge',async()=>{
 const h=await harness()
 try{h.opts.tunnel.serverId='another';h.opts.servers.push({id:'another',host:'other',user:'fixture'});h.write();await h.tick();assert.ok(h.calls.includes('models'))}finally{h.cleanup()}
})
