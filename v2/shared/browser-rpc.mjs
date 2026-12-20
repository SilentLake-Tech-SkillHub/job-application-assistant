import {retryBrowserOperation} from './browser-errors.mjs';
import {normalizePhoenixReference} from './control-dom.mjs';
import {safeControlErrorDetails} from './control-error-details.mjs';
import {sharedRecordKey} from './shared-record.mjs';
import http from 'node:http';
import {existsSync} from 'node:fs';
import {canonicalizeInventory,remapSpec} from './feishu-selectors.mjs';
export class BrokerBrowserAdapter {
  constructor(socketPath,{requestTimeoutMs=110000}={}){this.socketPath=socketPath;this.requestTimeoutMs=requestTimeoutMs;}
  async request(method,args={}){
    const normalize=v=>typeof v==='string'&&v.startsWith('phoenixq:')?normalizePhoenixReference(v):Array.isArray(v)?v.map(normalize):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,normalize(x)])):v;
    args=normalize(args);
    // A core that was busy with offline work can outlive its browser broker.
    // Use the normal startup lease before dispatch, never replay a sent action.
    if(process.env.RECRUITING_WORKER_SOURCE_SHA256&&this.socketPath===process.env.RECRUITING_BROWSER_SOCKET&&
       !existsSync(this.socketPath)&&process.env.RECRUITING_BROWSER_MODE!=='host'){
      const {bootstrapRuntime}=await import('./bootstrap.mjs');
      await bootstrapRuntime();
      this.hostCheckedAt=null;
    }
    await this.assertCurrentHost(method);
    const data=JSON.stringify({method,args});
    const result=await retryBrowserOperation(()=>new Promise((resolve,reject)=>{
      const req=http.request({socketPath:this.socketPath,path:'/rpc',method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(data)}},res=>{
        const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks)));}catch{reject(Error('INVALID_BROWSER_HOST_RESPONSE'));}});
      });req.on('error',()=>reject(Error('BROWSER_HOST_NOT_AVAILABLE')));req.setTimeout(this.requestTimeoutMs,()=>req.destroy(Error('BROWSER_HOST_OPERATION_TIMEOUT')));req.end(data);
    }),{retrySafe:['status','tabs','pageIdentity','failureSnapshot','entryInspection','roleEntryInventory','roleEntryLanding','roleSnapshot','inventory','observe','assertLocation','existingPage','openPage'].includes(method)});
    if(result.error){const error=Error(result.error),details=safeControlErrorDetails(result.details);if(details)error.details=details;throw error;}return result.data;
  }
  // 请求前核对浏览器主控的代码指纹（C43）：主控还是旧代码就拒绝，下一步 component_runtime reload（reload 会在主控空闲时换新主控）。
  // 只读状态不拦；短时缓存，不每次都问；主控不带指纹（测试桩、内置浏览器宿主桥）时不核对。
  async assertCurrentHost(method,{expected=process.env.RECRUITING_WORKER_SOURCE_SHA256,now=Date.now}={}){
    if(!expected||method==='status'||this.hostCheckedAt&&now()-this.hostCheckedAt<15000)return;
    const s=await new Promise(resolve=>{const r=http.get({socketPath:this.socketPath,path:'/health'},res=>{const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks)));}catch{resolve(null);}});});r.on('error',()=>resolve(null));r.setTimeout(1000,()=>{r.destroy();resolve(null);});});
    if(s?.sourceFingerprint&&s.sourceFingerprint!==expected){this.hostCheckedAt=null;const e=Error('BROWSER_HOST_VERSION_MISMATCH');e.details={phase:'page_binding',nextTool:null,pageIds:[]};throw e;}
    if(s)this.hostCheckedAt=now();
  }
  status(){return this.request('status');}
  tabs(){return this.request('tabs');}
  async existingPage(pageUrl,{pageId,readOnly=false,roleBinding}={}){if(pageId&&!readOnly&&!roleBinding)throw Error('VERIFIED_ROLE_PAGE_BINDING_REQUIRED');const result=await this.request('existingPage',{pageUrl,...(pageId?{pageId,readOnly,roleBinding}:{})});const id=pageId||result?.pageId,binding=roleBinding||(result?.executor?.verified&&id?{pageId:id,pageUrl,sessionId:result.executor.sessionId,generation:result.generation,kind:'navigation'}:null);return new BrokerPage(this,pageUrl,{pageId:id,readOnly,roleBinding:binding});}
}
class BrokerPage {
  constructor(browser,pageUrl,{pageId,readOnly=false,roleBinding}={}){Object.assign(this,{browser,pageUrl,pageId,readOnly,roleBinding});}
  call(method,args={}){if(this.readOnly&&!['inventory','observe','assertLocation','wait','repeatDiscovery'].includes(method))throw Error('READ_ONLY_PAGE_MUTATION_FORBIDDEN');return this.browser.request(method,{pageUrl:this.pageUrl,...args,...(this.pageId?{pageId:this.pageId,readOnly:this.readOnly,...(this.roleBinding?{roleBinding:this.roleBinding}:{})}:{})});}
  assertLocation(origin,prefix){return this.call('assertLocation',{origin,prefix});}
  async wait(selector){
    // Readiness means a visible match exists. It is not an action locator and
    // may intentionally cover several form roots. Writes still require unique
    // captured control references, and independent role/field checks remain.
    const deadline=Date.now()+10000;
    do{const observed=await this.call('observe',{plan:{fields:[],groups:[{id:'ready',selector}]}});if(observed.groups?.ready>0)return;
      if(Date.now()>=deadline)throw Error('PAGE_NOT_READY');await new Promise(resolve=>setTimeout(resolve,40));
    }while(true);
  }
  async inventory(plan){
    const fields=await this.call('inventory',{plan:{...plan,rawKeys:true}});
    if(plan?.provider!=='feishu')return fields;
    const canonical=canonicalizeInventory(fields);this.rowKeys=canonical.logicalToRuntime;return canonical.fields;
  }
  async observe(plan){
    if(plan.provider==='feishu'){
      if(!this.rowKeys)await this.inventory(plan);
      plan={...remapSpec(plan,this.rowKeys),selectorsResolved:true};
    }
    return this.call('observe',{plan});
  }
  async assertSingleEditor(){const key=sharedRecordKey(this.pageUrl);if(!key)return;const tabs=await this.browser.tabs();if(tabs.some(t=>t.url!==this.pageUrl&&sharedRecordKey(t.url)===key))throw Error('SHARED_RESUME_HAS_OTHER_OPEN_EDITORS');}
  async act(action,value,files){if(!this.pageId||!this.roleBinding)throw Error('BROWSER_BOUND_PAGE_REQUIRED');if(this.readOnly)throw Error('READ_ONLY_PAGE_MUTATION_FORBIDDEN');if(!['capture_wecruit_schema','wait','dropdown_inspect','ant_dropdown_inspect','ud_dropdown_inspect','ant_dropdown_verify','ud_dropdown_verify','dropdown_verify'].includes(action.method))await this.assertSingleEditor();return this.call('act',{action:action.provider==='feishu'?{...remapSpec(action,this.rowKeys||{}),selectorsResolved:true}:action,value,files});}
  async repeatDiscovery(titles){return this.call('repeatDiscovery',{titles});}
  async ensureGroups(groups){if(!this.pageId||!this.roleBinding)throw Error('BROWSER_BOUND_PAGE_REQUIRED');if(this.readOnly)throw Error('READ_ONLY_PAGE_MUTATION_FORBIDDEN');if(groups?.length)await this.assertSingleEditor();return this.call('ensureGroups',{groups});}
}
