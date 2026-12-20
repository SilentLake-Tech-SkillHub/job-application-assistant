import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveProfile} from '../shared/profile.mjs';
const pageUrl='https://example.test/apply';
test('a workspace-relative attachment resolves only to the uniquely registered exact file',()=>{
 const source='attachment.reference',value='materials/current.pdf';
 const template={evidence:{sourceUrl:pageUrl},pages:[{fields:[{id:'document',source,kind:'file'}]}]};
 const asset=path=>({paths:[path],displayNames:['current.pdf']});
 const profile={schemaVersion:1,entities:{},sources:{approved:{kind:'user_reply'}},facts:{[source]:{status:'known',value,sourceIds:['approved']}},
  files:{current:asset('/workspace/materials/current.pdf'),other:asset('/elsewhere/materials/current.pdf')}};
 const resolve=()=>resolveProfile(profile,template,{},undefined,undefined,{workspace:'/workspace'}).values[source];
 assert.equal(resolve(),'current');
 delete profile.files.current;
 assert.equal(resolve(),value);
 assert.equal(profile.facts[source].value,value);
});
