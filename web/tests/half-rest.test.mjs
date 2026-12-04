import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const bundle=await build({entryPoints:[fileURLToPath(new URL('../src/half-rest.ts',import.meta.url))],bundle:true,write:false,format:'esm',target:'es2022'});
const {halfRestSelector,workFlightSelector}=await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('准备窗口可直接展开核对半休，空名单明确显示无人',()=>{
  const day={roster:['甲'],memberAvailability:[{memberName:'甲',participating:true,halfRest:null}],flights:[]};
  const text=halfRestSelector(day,[{name:'甲',active:true}],undefined,true);
  assert.match(text,/<details[^>]* open/);
  assert.match(text,/data-half-rest-summary[^>]*>无半休人员/);
});
test('半休直接勾选航班，无上午/下午切换；旧方式要求重新勾选而不默认全选',()=>{
  const entry={memberName:'甲',participating:true,halfRest:'late-start',availableFrom:null,availableUntil:null};
  const day={roster:['甲'],memberAvailability:[entry],flights:[{id:'f',flightNo:'F1',windowStart:'10:00',windowEnd:'11:00'}]};
  const before=structuredClone(day);
  const text=halfRestSelector(day,[{name:'甲',active:true}]);
  assert.doesNotMatch(text,/<select|<option|data-half-rest-mode/);
  const choices=workFlightSelector(day,entry);
  assert.match(choices,/旧半休方式已取消/);
  assert.match(choices,/重新勾选/);
  assert.doesNotMatch(choices,/<input[^>]*checked/);
  assert.deepEqual(day,before);
});

test('普通空选明确要求一班，分队长空选说明豁免',()=>{
  const entry={memberName:'甲',participating:true,halfRest:'selected-flights',workFlightNos:[]};
  const day={flights:[]};
  assert.match(workFlightSelector(day,entry),/至少勾选一个航班/);
  assert.match(workFlightSelector(day,entry,undefined,true),/分队长允许零航班/);
});

test('半休勾选明确每班必排，不能描述为仅允许或不保证',()=>{
  const entry={memberName:'甲',participating:true,halfRest:'selected-flights',workFlightNos:['F1']};
  const day={roster:['甲'],memberAvailability:[entry],flights:[{id:'f',flightNo:'F1',windowStart:'10:00',windowEnd:'11:00'}]};
  const text=halfRestSelector(day,[{name:'甲',active:true}]);
  assert.match(text,/每个勾选航班都必须安排至少一个岗位/);
  assert.doesNotMatch(text,/不保证每个|只允许排/);
});
