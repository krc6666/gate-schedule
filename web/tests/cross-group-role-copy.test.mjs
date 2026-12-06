import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const bundle = await build({entryPoints:[fileURLToPath(new URL('../src/cross-group-role-copy.ts',import.meta.url))],bundle:true,write:false,format:'esm',target:'es2022'});
const {crossGroupCopyBody,bindCrossGroupCopy} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const copy = {targetGroup:'B',sources:[{id:'A',name:'A组',revision:12,flights:[{flightNo:'CX937',roleNames:['核验','接机']}]}]};
const state = {flightLibrary:[{flightNo:'CX937',roleNames:['核验','旧岗位']},{flightNo:'FD573',roleNames:['核验']}]};
function controls() {
  const elements = Object.fromEntries(['source-group','source-flight','target-flight'].map(name=>['#cross-copy-'+name,{value:name==='source-group'?'A':'CX937'}]));
  elements['#confirm-cross-group-copy']={disabled:true,isConnected:true};
  elements['#cross-copy-summary']={textContent:'',innerHTML:''};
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
  bindCrossGroupCopy(root,copy,state,async()=>{calls++;});
  const button=elements['#confirm-cross-group-copy'];assert.equal(button.disabled,false);
  await button.onclick();assert.equal(calls,0);
});

test('uses a separate action and source revision, blocks double submit and allows retry',async()=>{
  const {root,elements} = controls();const calls=[];let release;
  globalThis.confirm=()=>true;
  bindCrossGroupCopy(root,copy,state,(...args)=>{calls.push(args);return new Promise(r=>{release=r;});});
  const button=elements['#confirm-cross-group-copy'];const pending=button.onclick();
  await button.onclick();assert.equal(calls.length,1);assert.equal(button.disabled,true);
  assert.deepEqual(calls[0],['copy-other-group-flight-roles',{sourceGroup:'A',sourceNo:'CX937',targetNo:'CX937',expectedSourceRevision:12}]);
  release(false);await pending;assert.equal(button.disabled,false);
  assert.equal(elements['#cross-copy-target-flight'].value,'CX937');
});

test('preview identifies both flights, new qualifications and removed roles before copying',()=>{
  const {root,elements}=controls();
  bindCrossGroupCopy(root,copy,state,()=>assert.fail());
  const preview=elements['#cross-copy-summary'].innerHTML;
  assert.match(preview,/A组 CX937/);assert.match(preview,/B组 CX937/);
  assert.match(preview,/新增.*接机/);assert.match(preview,/需选择资质/);
  assert.match(preview,/移除.*旧岗位/);assert.match(preview,/保留.*核验/);
});

test('choosing a source fills the same-number target only when target is empty',()=>{
  const {root,elements}=controls();elements['#cross-copy-target-flight'].value='';
  bindCrossGroupCopy(root,copy,state,()=>assert.fail());
  elements['#cross-copy-source-flight'].onchange();
  assert.equal(elements['#cross-copy-target-flight'].value,'CX937');
  elements['#cross-copy-target-flight'].value='FD573';
  elements['#cross-copy-source-flight'].onchange();
  assert.equal(elements['#cross-copy-target-flight'].value,'FD573');
});

test('successful copy opens and locates the chosen target for qualification follow-up',async()=>{
  const {root,elements}=controls();let focused=false,scrolled=false,notice='';
  const heading={setAttribute:()=>{},focus:()=>{focused=true;},insertAdjacentHTML:(_,value)=>{notice=value;}};
  elements['#template-CX937']={open:false,querySelector:s=>s==='summary'?heading:null,querySelectorAll:()=>[],scrollIntoView:()=>{scrolled=true;}};
  globalThis.CSS={escape:value=>value};globalThis.confirm=()=>true;
  bindCrossGroupCopy(root,copy,state,async()=>true);
  await elements['#confirm-cross-group-copy'].onclick();
  assert.equal(elements['#template-CX937'].open,true);assert.equal(focused,true);assert.equal(scrolled,true);
  assert.match(notice,/待选择资质/);assert.match(notice,/data-copy-qualify="接机"/);
});

test('empty source makes clearing explicit; preview escapes user-maintained names',()=>{
  const {root,elements}=controls();
  const empty={...copy,sources:[{...copy.sources[0],flights:[{flightNo:'CX937',roleNames:[]}]}]};
  bindCrossGroupCopy(root,empty,state,()=>assert.fail());
  assert.match(elements['#cross-copy-summary'].innerHTML,/清空目标航班/);
  assert.match(elements['#cross-copy-summary'].innerHTML,/移除：核验、旧岗位/);
  const unsafe={...copy,sources:[{...copy.sources[0],flights:[{flightNo:'CX937',roleNames:['<img src=x onerror=alert(1)>']}]}]};
  bindCrossGroupCopy(root,unsafe,state,()=>assert.fail());
  assert.doesNotMatch(elements['#cross-copy-summary'].innerHTML,/<img/);
  assert.match(elements['#cross-copy-summary'].innerHTML,/&lt;img/);
});
