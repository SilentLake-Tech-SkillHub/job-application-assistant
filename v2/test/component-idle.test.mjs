import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import http from 'node:http';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {waitUntil,PROCESS_TEST_TIMEOUT} from './fixtures/process-budget.mjs';

const dead=pid=>{try{process.kill(pid,0);return false;}catch(e){return e.code==='ESRCH';}};
async function fixture(t,kind,idle=800){
 const root=await mkdtemp('/tmp/idle-check-'),socket=root+'/test.sock';
 await mkdir(root+'/产品管理');
 await writeFile(root+'/产品管理/网申个人信息主档.json',JSON.stringify({schemaVersion:1,facts:{},sources:{},entities:{}}));
 const child=spawn(process.execPath,['shared/'+kind+'-host.mjs',socket,'application'],{
  env:{PATH:process.env.PATH,RECRUITING_WORKSPACE_ROOT:root,RECRUITING_HOST_ROLE:'maintainer',
    RECRUITING_CORE_IDLE_MS:String(idle),RECRUITING_BROWSER_MODE:'cdp',RECRUITING_CDP_URL:'http://127.0.0.1:9'},stdio:'ignore'});
 let worker;
 t.after(async()=>{
  if(child.exitCode===null&&!child.signalCode){child.kill('SIGKILL');await once(child,'exit');}
  if(worker&&!dead(worker))process.kill(worker,'SIGKILL');
  await rm(root,{force:true,recursive:true});
 });
 const request=(path,body)=>new Promise((resolve,reject)=>{
  const req=http.request({socketPath:socket,path,method:body?'POST':'GET',agent:false},res=>{
   let text='';res.on('data',d=>text+=d);res.on('end',()=>resolve(JSON.parse(text)));
  });req.on('error',reject);req.end(JSON.stringify(body));
 });
 const health=()=>request(kind==='core'?'/status':'/health');
 const ready=await waitUntil(()=>{assert.equal(child.exitCode,null);return health().catch(()=>null);});
 assert.ok(ready);worker=ready.workerPid;
 return {child,worker,health,request,ready,socket,exited:()=>child.exitCode!==null||!!child.signalCode};
}

for(const kind of ['core','browser']){
 test(kind+': polling health cannot extend idle lifetime',{timeout:PROCESS_TEST_TIMEOUT},async t=>{
  const f=await fixture(t,kind);
  const stopped=await waitUntil(async()=>{
   if(f.exited())return true;
   await f.health().catch(()=>{});
   if(kind==='core')await f.request('/control',{action:'status'}).catch(()=>{});
   return false;
  },{timeoutMs:2400,intervalMs:80});
  assert.ok(stopped,'health probes kept the component alive');
  assert.equal(f.child.exitCode,0);
 });
 test(kind+': idle expiry still reaps an unresponsive host and its worker',{timeout:PROCESS_TEST_TIMEOUT},async t=>{
  const f=await fixture(t,kind);
  if(f.worker)process.kill(f.worker,'SIGSTOP');
  f.child.kill('SIGSTOP');
  assert.ok(await waitUntil(f.exited,{timeoutMs:6500}),'stalled event loop kept the host alive');
  assert.equal(f.child.signalCode,'SIGKILL');
  if(f.worker)assert.ok(await waitUntil(()=>dead(f.worker),{timeoutMs:1800}));
  assert.ok(await waitUntil(()=>!existsSync(f.socket),{timeoutMs:1500}));
 });
}
test('a second component call restarts the idle window',{timeout:PROCESS_TEST_TIMEOUT},async t=>{
 const f=await fixture(t,'core',1500);
 const execute=()=>f.request('/execute',{expected:f.ready,operation:'runtime_info',args:{}});
 const first=await execute();
 assert.equal(first.runtime.processId,f.worker);
 await delay(950);
 assert.equal((await execute()).runtime.processId,f.worker);
 await delay(900);
 assert.equal(f.exited(),false);
 assert.ok(await waitUntil(f.exited,{timeoutMs:2300}));
 assert.equal(f.child.exitCode,0);
});

test('guard exits with its parent and does not stop a live call, even past the hard deadline',
 {timeout:PROCESS_TEST_TIMEOUT},async t=>{
 const f=await fixture(t,'core',900);
 const guard=f.ready.idleGuardPid;
 assert.ok(guard>1);
 process.kill(f.worker,'SIGSTOP');
 const result=f.request('/execute',{expected:f.ready,operation:'runtime_info',args:{}});
 result.catch(()=>{});
 assert.ok(await waitUntil(async()=>(await f.health()).active===1,{timeoutMs:1200}));
 await delay(3900);
 assert.equal(f.exited(),false);
 process.kill(f.worker,'SIGCONT');
 assert.equal((await result).runtime.processId,f.worker);
 await delay(350);
 assert.equal(f.exited(),false);
 assert.ok(await waitUntil(f.exited,{timeoutMs:3000}));
 assert.ok(await waitUntil(()=>dead(guard),{timeoutMs:1500}));
});

test('idle browser guard leaves a replacement socket untouched',{timeout:PROCESS_TEST_TIMEOUT},async t=>{
 const f=await fixture(t,'browser');
 const {unlink}=await import('node:fs/promises');
 f.child.kill('SIGSTOP');
 await unlink(f.socket);
 const replacement=http.createServer((_,res)=>res.end('{"replacement":true}'));
 t.after(()=>replacement.close());
 replacement.listen(f.socket);
 await once(replacement,'listening');
 assert.ok(await waitUntil(f.exited,{timeoutMs:6500}));
 assert.equal((await f.health()).replacement,true);
});

test('a second broker never waits forever for a hung owner or replaces its socket',
 {timeout:PROCESS_TEST_TIMEOUT},async t=>{
 const f=await fixture(t,'browser',30000);
 f.child.kill('SIGSTOP');
 const contender=spawn(process.execPath,['shared/browser-host.mjs',f.socket],{stdio:'ignore'});
 t.after(()=>{if(contender.exitCode===null&&!contender.signalCode)contender.kill('SIGKILL');});
 assert.ok(await waitUntil(()=>contender.exitCode!==null,{timeoutMs:6500}));
 f.child.kill('SIGCONT');
 assert.equal((await f.health()).brokerPid,f.child.pid);
});

test('expired component starts again on a new call from the same client',{timeout:PROCESS_TEST_TIMEOUT},async t=>{
 const {CoreClient}=await import('../shared/core-client.mjs');
 const root=await mkdtemp('/tmp/idle-reuse-');
 await mkdir(root+'/产品管理');
 await writeFile(root+'/产品管理/网申个人信息主档.json',JSON.stringify({schemaVersion:1,facts:{},sources:{},entities:{}}));
 const client=new CoreClient('login',{workspace:root,env:{PATH:process.env.PATH,RECRUITING_CORE_IDLE_MS:'1300',RECRUITING_HOST_ROLE:'maintainer'}});
 t.after(async()=>{await client.control('stop').catch(()=>{});await rm(root,{recursive:true,force:true});});
 const before=await client.execute('runtime_info');
 const original=await client.control('status');
 assert.equal(before.runtime.processId,original.workerPid);
 assert.ok(await waitUntil(()=>dead(original.hostPid)&&dead(original.workerPid)&&dead(original.idleGuardPid),{timeoutMs:5500}));
 const next=await client.execute('runtime_info');
 assert.notEqual(next.runtime.processId,original.workerPid);
 assert.equal(next.runtime.sourceFingerprint,before.runtime.sourceFingerprint);
});

test('a stalled host uses its latest call deadline after worker reload',{timeout:PROCESS_TEST_TIMEOUT},async t=>{
 const f=await fixture(t,'core',1900);
 const reloaded=await f.request('/control',{action:'reload'});
 const worker=reloaded.workerPid;
 assert.notEqual(worker,f.worker);
 t.after(()=>{if(!dead(worker))process.kill(worker,'SIGKILL');});
 await delay(950);
 assert.equal((await f.request('/execute',{expected:reloaded,operation:'runtime_info',args:{}})).runtime.processId,worker);
 process.kill(worker,'SIGSTOP');
 f.child.kill('SIGSTOP');
 await delay(3800);
 assert.equal(f.exited(),false,'stale deadline after use');
 assert.ok(await waitUntil(f.exited,{timeoutMs:4000}));
 assert.ok(await waitUntil(()=>dead(worker)&&dead(reloaded.idleGuardPid),{timeoutMs:2000}));
});

test('default is 30 minutes and manual shutdown leaves no guard',{timeout:PROCESS_TEST_TIMEOUT},async t=>{
 const f=await fixture(t,'browser',0);
 assert.equal(f.ready.idleTimeoutMs,30*60*1000);
 assert.ok(f.ready.idleGuardPid>1);
 const reply=await f.request('/rpc',{method:'shutdown'});
 assert.equal(reply.data.stopping,true);
 assert.ok(await waitUntil(()=>f.exited()&&dead(f.ready.idleGuardPid),{timeoutMs:2500}));
});

test('a still active core can use its dormant broker again after broker idle expiry',
 {timeout:PROCESS_TEST_TIMEOUT},async t=>{
 const {CoreClient}=await import('../shared/core-client.mjs');
 const root=await mkdtemp('/tmp/idle-broker-'),socket=root+'/browser.sock';
 await mkdir(root+'/产品管理');
 await writeFile(root+'/产品管理/网申个人信息主档.json',JSON.stringify({schemaVersion:1,facts:{},sources:{},entities:{}}));
 const client=new CoreClient('application',{workspace:root,env:{PATH:process.env.PATH,RECRUITING_CORE_IDLE_MS:'2200',RECRUITING_HOST_ROLE:'executor',RECRUITING_BROWSER_SOCKET:socket,RECRUITING_BROWSER_MODE:'managed'}});
 t.after(async()=>{
  await client.control('stop').catch(()=>{});
  await rm(root,{recursive:true,force:true});
 });
 const before=await client.execute('runtime_info');
 assert.ok(before.runtime?.processId);
 assert.ok(existsSync(socket));
 assert.ok(await waitUntil(async()=>{
  if(!existsSync(socket))return true;
  await delay(400);
  await client.execute('profile_status',{});
  assert.equal((await client.control('status')).workerPid,before.runtime.processId);
  return false;
 },{timeoutMs:6500,intervalMs:30}));
 const status=await client.execute('browser_status');
 assert.equal((await client.control('status')).workerPid,before.runtime.processId);
 assert.ok(existsSync(socket),'broker was not restored');
 assert.equal(status.isError,undefined);
});
