import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import path from 'node:path';
import {waitUntil} from './process-budget.mjs';

export async function assertStopped(core,status){
 const gone=pid=>{try{process.kill(pid,0);return false;}catch(e){return e.code==='ESRCH';}};
 assert.ok(await waitUntil(()=>gone(status.hostPid)&&gone(status.workerPid),{timeoutMs:4000}),'core or worker still alive');
 assert.equal(existsSync(core.socket),false,'stop spawned a replacement host');
 assert.equal(existsSync(path.dirname(core.socket)),false,'fixture log or socket directory remains');
}

// Use only the original socket. Cleanup must not run connect() on a failed fixture.
export function cleanupCore(t,core,client,dir){
 t.after(async()=>{
  try{await client.close();}
  finally{
   try{await core.request('/control',{action:'stop'},2500).catch(()=>{});}
   finally{await rm(dir,{recursive:true,force:true});}
  }
 });
}
