import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fstatSync,lstatSync,rmdirSync,unlinkSync} from 'node:fs';
import {stat} from 'node:fs/promises';
import path from 'node:path';

function sameFile(file,owner){
 const current=lstatSync(file,{throwIfNoEntry:false});
 return current?.dev===owner.dev&&current.ino===owner.ino;
}

// A private child of this host can enforce the same deadline even when the
// Node event loop (including its SIGTERM handler) cannot run. Use the system
// interpreter and an internal cwd so the guard does not need the workspace.
function armGuard(socket,idleMs,workers){
 const owner=lstatSync(socket,{bigint:true});
 const file=fileURLToPath(new URL('./idle-guard.py',import.meta.url));
 const guard=spawn('/usr/bin/python3',['-I','-B','-S',file,String(process.pid),String(idleMs),
   socket,String(owner.dev),String(owner.ino)],{cwd:'/',env:{PATH:'/usr/bin:/bin'},stdio:['pipe','ignore','inherit']});
 guard.unref();
 guard.stdin.unref();
 guard.stdin.on('error',()=>{}); // EPIPE during exit
 guard.on('error',e=>console.error('IDLE_GUARD_UNAVAILABLE',e.code));
 guard.on('exit',(code,signal)=>{if(code||signal)console.error('IDLE_GUARD_EXITED',code,signal);});
 const send=line=>{if(guard.stdin.writable)guard.stdin.write(line+'\n');};
 const track=child=>{
  if(!child.pid)return;
  send('+'+child.pid);
  child.once('exit',()=>send('-'+child.pid));
 };
 for(const worker of workers||[])track(worker);
 return {track,touch:()=>send('use'),pid:()=>guard.exitCode===null&&!guard.signalCode?guard.pid:null};
}

// Detached hosts outlive individual MCP clients. Keep the grace period tied to
// completed requests and never interpret a slow operation as an idle host.
export function manageHost({server,socket,busy,workers,onStop}){
 const owner=lstatSync(socket);
 const log=workers&&fstatSync(2);
 const configured=Number(process.env.RECRUITING_CORE_IDLE_MS);
 const idleMs=Number.isFinite(configured)&&configured>0?configured:30*60*1000;
 const workspace=process.env.RECRUITING_WORKSPACE_ROOT;
 const guard=armGuard(socket,idleMs,workers);
 let last=performance.now(),requests=0,stopping=false,checking=false;
 const active=new Set();
 const touch=()=>{last=performance.now();guard.touch();};
 server.prependListener('request',(_req,res)=>{
  requests++;
  res.once('close',()=>{
   requests--;
   if(active.delete(res))touch();
  });
 });
 function used(res){
  if(!res.destroyed)active.add(res);
  touch();
 }
 // Only an actual pending operation can renew the guard during a long call.
 const renewal=setInterval(()=>{if(active.size)guard.touch();},Math.min(30000,Math.max(50,idleMs/3))).unref();

 function shutdown(res,body){
  if(stopping)return;
  stopping=true;
  clearInterval(watch);
  clearInterval(renewal);
  onStop?.();
  setTimeout(()=>{
   for(const child of workers||[])child.kill('SIGKILL');
   process.exit(0);
  },2000).unref();

  function close(){
   // Node unlinks the pathname on close. A replacement may already own it.
   const current=lstatSync(socket,{throwIfNoEntry:false});
   if(!current||sameFile(socket,owner)){
    if(log&&sameFile(socket+'.log',log))unlinkSync(socket+'.log');
    server.close();
    if(sameFile(socket,owner))unlinkSync(socket);
    if(log){
     try{rmdirSync(path.dirname(socket));}catch{} // shared by login and application
    }
   }
   server.closeIdleConnections?.();
   server.closeAllConnections?.();
   const exits=Array.from(workers||[],child=>new Promise(resolve=>{
    child.once('exit',resolve);
    if(child.connected)child.disconnect();
   }));
   Promise.all(exits).then(()=>process.exit(0));
  }
  if(res){
   res.setHeader('Connection','close');
   res.once('close',close);
   res.end(JSON.stringify(body));
  }else close();
 }

 const watch=setInterval(async()=>{
  if(checking||stopping)return;
  checking=true;
  try{
   const missing=workspace&&await stat(workspace).then(()=>false,e=>['ENOENT','ENOTDIR'].includes(e.code));
   if(stopping)return;
   const idle=!requests&&!busy();
   if((idle||workers)&&(missing||!sameFile(socket,owner)))shutdown();
   else if(idle&&performance.now()-last>=idleMs)shutdown();
  }finally{checking=false;}
 },Math.min(1000,Math.max(50,idleMs/4))).unref();
 for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>shutdown());
 return {shutdown,used,track:guard.track,info:()=>({idleGuardPid:guard.pid(),idleTimeoutMs:idleMs})};
}
