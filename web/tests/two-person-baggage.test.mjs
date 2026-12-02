import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
const bundled=await build({entryPoints:[fileURLToPath(new URL('../src/baggage-window.ts',import.meta.url))],bundle:true,write:false,format:'esm',target:'es2022'});
const {baggageWindowHtml,bindBaggageWindow}=await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
const windowRule={startBeforeMinutes:180,endBeforeMinutes:60,rotationMinutes:60,timeBasis:'flight-window',handoffMode:'flexible'};
test('两人时第2人接续设置可选大件2或3，旧字段默认2，显示不写入',()=>{
  for(const choice of [undefined,'大件2','大件3']){
    const rules={pairs:[],baggage:[],baggageWindow:{...windowRule,...(choice?{twoPersonSecondRole:choice}:{})}};
    const before=structuredClone(rules),markup=baggageWindowHtml({baggageWindowDefaults:windowRule},rules);
    assert.match(markup,/data-baggage-two-person-role/);
    assert.match(markup,new RegExp(`value="${choice??'大件2'}" selected`));
    assert.match(markup,/3人时仍按大件1、2、3/);
    assert.deepEqual(rules,before);
  }
});
test('切换只修改统一大件设置，不复制接续规则',()=>{
  const controls=new Map(['[data-baggage-window-enabled]','[data-baggage-time-basis]','[data-baggage-handoff-mode]','[data-baggage-two-person-role]'].map(k=>[k,{}]));
  const rules={pairs:[],baggage:[],baggageWindow:{...windowRule}};
  bindBaggageWindow({querySelector:q=>controls.get(q),querySelectorAll:()=>[]},{baggageWindowDefaults:windowRule},fn=>fn(rules));
  assert.equal(typeof controls.get('[data-baggage-two-person-role]').onchange,'function');
  controls.get('[data-baggage-two-person-role]').onchange({target:{value:'大件3'}});
  assert.equal(rules.baggageWindow.twoPersonSecondRole,'大件3');
  controls.get('[data-baggage-two-person-role]').onchange({target:{value:'大件2'}});
  assert.equal(rules.baggageWindow.twoPersonSecondRole,'大件2');
});

test('大件总开关默认开启，关闭保留轮换设置且允许手填计轮次',()=>{
  const rules={pairs:[],baggage:[],baggageWindow:{...windowRule}};
  assert.match(baggageWindowHtml({baggageWindowDefaults:windowRule},rules),/data-baggage-enabled checked/);
  const controls=new Map(['[data-baggage-enabled]','[data-baggage-window-enabled]','[data-baggage-time-basis]'].map(k=>[k,{}]));
  bindBaggageWindow({querySelector:q=>controls.get(q),querySelectorAll:()=>[]},{baggageWindowDefaults:windowRule},fn=>fn(rules));
  controls.get('[data-baggage-enabled]').checked=false;
  controls.get('[data-baggage-enabled]').onchange();
  assert.equal(rules.baggageEnabled,false);
  assert.deepEqual(rules.baggageWindow,windowRule);
  const markup=baggageWindowHtml({baggageWindowDefaults:windowRule},rules);
  assert.match(markup,/空岗不报警/);
  assert.match(markup,/手动填人、保存并正常计轮次/);
});
