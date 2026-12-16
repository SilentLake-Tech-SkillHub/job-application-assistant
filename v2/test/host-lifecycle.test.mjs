import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import http from 'node:http';
import {connect} from 'node:net';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdtemp,rm,unlink,mkdir,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {PROCESS_TEST_TIMEOUT,waitUntil} from './fixtures/process-budget.mjs';

const gone=pid=>{try{process.kill(pid,0);return false;}catch(e){return e.code==='ESRCH';}};
for(const kind of ['core','browser']){
 for(const trigger of ['stop','SIGTERM','SIGINT','idle','socket','workspace',...(kind==='core'?['unresponsive worker']:[])]){
  test(kind+' host exits on '+trigger+' and releases its socket',{timeout:PROCESS_TEST_TIMEOUT},async t=>{
   const dir=await mkdtemp('/tmp/host-life-'),socket=dir+'/host.sock',workspace=dir+'/workspace';
   await mkdir(workspace+'/产品管理',{recursive:true});await writeFile(workspace+'/产品管理/网申个人信息主档.json',JSON.stringify({schemaVersion:1,facts:{},sources:{},entities:{}}));
   const core=kind==='core',agent=new http.Agent({keepAlive:true});
   const child=spawn(process.execPath,['shared/'+kind+'-host.mjs',socket,'application'],{
    env:{PATH:process.env.PATH,RECRUITING_HOST_ROLE:'maintainer',RECRUITING_WORKSPACE_ROOT:workspace,
     RECRUITING_BROWSER_MODE:'cdp',RECRUITING_CDP_URL:'http://127.0.0.1:9',
     RECRUITING_CORE_IDLE_MS:trigger==='idle'?'500':'30000'},stdio:'ignore'
   });
   let incomplete;
   t.after(async()=>{
    incomplete?.destroy();agent.destroy();
    if(child.exitCode===null&&!child.signalCode){child.kill('SIGKILL');await once(child,'exit');}
    await rm(dir,{force:true,recursive:true});
   });
   const request=(path,body)=>new Promise((resolve,reject)=>{
    const req=http.request({socketPath:socket,path,method:body?'POST':'GET',agent},res=>{
     const chunks=[];res.on('data',chunk=>chunks.push(chunk));
     res.on('end',()=>resolve({body:JSON.parse(Buffer.concat(chunks)),headers:res.headers,reused:req.reusedSocket}));
    });
    req.on('error',reject);req.end(JSON.stringify(body));
   });
   const status=()=>request(core?'/status':'/health');
   const ready=await waitUntil(()=>{
    assert.equal(child.exitCode,null,'host exited before listening');
    return status().catch(()=>null);
   });
   assert.ok(ready);
   assert.equal((await status()).reused,true);
   if(trigger==='unresponsive worker'){
    // Suspend only this fixture's worker so it cannot process IPC disconnect.
    const pid=ready.body.workerPid;
    t.after(()=>{if(!gone(pid))process.kill(pid,'SIGKILL');});
    process.kill(pid,'SIGSTOP');
    const started=performance.now();
    assert.equal((await request('/control',{action:'stop'})).body.stopping,true);
    assert.ok(await waitUntil(()=>child.exitCode!==null,{timeoutMs:4000}));
    assert.ok(performance.now()-started>=1900);
   }else if(trigger==='stop'||trigger.startsWith('SIG')){
    // A second connection with incomplete headers can keep server.close pending.
    incomplete=connect(socket);await once(incomplete,'connect');
    // Linux can reset a connection whose request headers never completed.
    incomplete.once('error',error=>assert.equal(error.code,'ECONNRESET'));
    incomplete.write('GET / HTTP/1.1\r\nHost: localhost\r\n');
    if(trigger==='stop'){
     const reply=core?await request('/control',{action:'stop'}):await request('/rpc',{method:'shutdown'});
     assert.equal((core?reply.body:reply.body.data).stopping,true);
     assert.equal(reply.headers.connection,'close');
    }else child.kill(trigger);
   }else if(trigger==='socket')await unlink(socket);
   else if(trigger==='workspace')await rm(workspace,{recursive:true});
   else{
    // Leave a real request in progress for longer than the idle limit.
    incomplete=connect(socket);await once(incomplete,'connect');
    incomplete.write('POST '+(core?'/control':'/rpc')+' HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\n{');
    await delay(850);
    assert.equal(child.exitCode,null);
    await status();
    incomplete.destroy();
   }
   assert.ok(await waitUntil(()=>child.exitCode!==null||child.signalCode,{timeoutMs:3500}));
   assert.equal(child.exitCode,0);
   if(incomplete)assert.ok(await waitUntil(()=>incomplete.destroyed,{timeoutMs:1000}));
   assert.equal(existsSync(socket),false);
   if(core)assert.ok(await waitUntil(()=>gone(ready.body.workerPid),{timeoutMs:1500}));
  });
 }
}
