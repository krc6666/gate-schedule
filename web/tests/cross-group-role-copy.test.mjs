import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const bundle = await build({entryPoints:[fileURLToPath(new URL('../src/cross-group-role-copy.ts',import.meta.url))],bundle:true,write:false,format:'esm',target:'es2022'});
const {crossGroupCopyBody,bindCrossGroupCopy} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const copy = {targetGroup:'B',sources:[{id:'A',name:'A组',revision:12,flights:[{flightNo:'CX937',roleNames:['核验','接机']}]}]};
const state = {flightLibrary:[{flightNo:'CX937'}]};
function controls() {
  const elements = Object.fromEntries(['source-group','source-flight','target-flight'].map(name=>['#cross-copy-'+name,{value:name==='source-group'?'A':'CX937'}]));
  elements['#confirm-cross-group-copy']={disabled:true,isConnected:true};
  elements['#cross-copy-summary']={textContent:''};
  return {root:{querySelector:s=>elements[s]},elements};
}

test('cross-group copy names the fixed target and keeps source/target IDs separate',()=>{
  const html = crossGroupCopyBody(copy,state);
  assert.match(html,/B组（当前组）/);
  assert.match(html,/新加入本航班的岗位需重新勾选资质/);
  assert.doesNotMatch(html,/id="copy-source-flight"|id="copy-target-flight"/);
  assert.match(crossGroupCopyBody({...copy,sources:[]},state),/没有可读取的其他班组/);
});

test('same flight number across groups is allowed; cancellation sends nothing',async()=>{
  const {root,elements} = controls();let calls=0;
  globalThis.confirm=()=>false;
  bindCrossGroupCopy(root,copy,async()=>{calls++;});
  const button=elements['#confirm-cross-group-copy'];assert.equal(button.disabled,false);
  await button.onclick();assert.equal(calls,0);
});

test('uses a separate action and source revision, blocks double submit and allows retry',async()=>{
  const {root,elements} = controls();const calls=[];let release;
  globalThis.confirm=()=>true;
  bindCrossGroupCopy(root,copy,(...args)=>{calls.push(args);return new Promise(r=>{release=r;});});
  const button=elements['#confirm-cross-group-copy'];const pending=button.onclick();
  await button.onclick();assert.equal(calls.length,1);assert.equal(button.disabled,true);
  assert.deepEqual(calls[0],['copy-other-group-flight-roles',{sourceGroup:'A',sourceNo:'CX937',targetNo:'CX937',expectedSourceRevision:12}]);
  release(false);await pending;assert.equal(button.disabled,false);
  assert.equal(elements['#cross-copy-target-flight'].value,'CX937');
});
