import test from 'node:test';import assert from 'node:assert/strict';
import {openSamplingBridge,delegatedVisionReviewer,withHostCapabilities} from '../shared/sampling-bridge.mjs';
test('host sampling availability remains per-call across independent core boundary',async()=>{
 const bridge=await openSamplingBridge({getClientCapabilities:()=>({sampling:{}})}),reviewer=delegatedVisionReviewer();
 try{assert.equal(await reviewer.isAvailable(),false);assert.equal(await withHostCapabilities({visionSocket:bridge.socket},()=>reviewer.isAvailable()),true);assert.equal(await reviewer.isAvailable(),false);}finally{await bridge.close();}
});

import {existsSync} from 'node:fs';
import {dirname} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {connect} from 'node:net';
import {waitUntil} from './fixtures/process-budget.mjs';
test('sampling bridge closes unfinished connections and removes its directory',async t=>{
 const bridge=await openSamplingBridge({});
 const socket=connect(bridge.socket);
 t.after(async()=>{socket.destroy();await bridge.close();});
 await once(socket,'connect');
 socket.once('error',error=>assert.equal(error.code,'ECONNRESET'));
 socket.write('GET /status HTTP/1.1\r\n');
 const closing=Promise.all([bridge.close(),bridge.close()]);
 assert.ok(await waitUntil(()=>!existsSync(dirname(bridge.socket)),{timeoutMs:2500}));
 await closing;
 assert.ok(await waitUntil(()=>socket.destroyed,{timeoutMs:1000}));
});
test('sampling bridge cleans its socket on unexpected process exit',async()=>{
 const child=spawn(process.execPath,['--input-type=module','-e',`
  import {openSamplingBridge} from './shared/sampling-bridge.mjs';
  const bridge=await openSamplingBridge({});
  process.stdout.write(bridge.socket,()=>process.exit(1));
 `]);
 let socket='';child.stdout.on('data',c=>socket+=c);
 const [code]=await once(child,'close');
 assert.equal(code,1);assert.match(socket,/host\.sock$/);
 assert.equal(existsSync(dirname(socket)),false);
});
