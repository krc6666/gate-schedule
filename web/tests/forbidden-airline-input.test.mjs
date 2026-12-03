import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const bundle=await build({entryPoints:[fileURLToPath(new URL('../src/forbidden-handoffs.ts',import.meta.url))],bundle:true,write:false,format:'esm'});
const {bindForbiddenHandoffs,forbiddenHandoffsHtml}=await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

// Exercise both actual event handlers. Rendering and focus are immaterial to
// the saved source scope, so this small DOM seam exposes just those controls.
function editor(rows, flight='ke', editing=false){
  const rules={forbiddenHandoffs:structuredClone(rows)};
  const fields=new Map();
  const field=selector=>{if(!fields.has(selector))fields.set(selector,{value:'',focus(){}});return fields.get(selector);};
  field('[data-forbidden-exception-flight]').value=flight;
  field('[data-forbidden-exception-source]').value='督导';
  const scope=field('[data-forbidden-scope]');scope.value=flight;
  const card={dataset:{forbiddenRule:'0'},querySelector:selector=>field(selector),querySelectorAll:()=>[]};
  const root={querySelector:()=>null};
  const container={dataset:{workEditor:'base'},querySelector:selector=>field(selector),
    querySelectorAll:selector=>selector==='[data-forbidden-rule]'&&editing?[card]:[]};
  const state={flowRuleRoles:['督导','接机2','登机核验'],configuration:{roleConfigs:[]},workRules:rules};
  bindForbiddenHandoffs(container,state,fn=>fn(rules),root);
  return {rules,fields,scope};
}

test('禁止衔接新增航司代码规范为系列，完整号及显式系列保持',()=>{
  for(const [input,expected] of [['ke','KE*'],['k e','KE*'],['KE0166','KE0166'],['ke*','KE*']]){
    const form=editor([],input);
    form.fields.get('[data-forbidden-add-exception]').onclick();
    assert.equal(form.rules.forbiddenHandoffs[0].flightNo,expected);
  }
});

test('禁止衔接已有特例显式修改才规范旧裸航司，保留目标与启停',()=>{
  const original={flightNo:'KE',sourceRole:'督导',enabled:true,targets:[{role:'登机核验',flightScope:'same-flight'}]};
  const form=editor([original],'k e',true);
  assert.deepEqual(form.rules.forbiddenHandoffs,[original],'只打开不重写旧快照');
  form.scope.onchange({target:form.scope});
  assert.deepEqual(form.rules.forbiddenHandoffs,[{...original,flightNo:'KE*'}]);
});

test('裸航司和显式系列重复不能创建第二条禁止特例',()=>{
  const row={flightNo:'KE*',sourceRole:'督导',enabled:false,targets:[]};
  const form=editor([row],'ke');
  form.fields.get('[data-forbidden-add-exception]').onclick();
  assert.deepEqual(form.rules.forbiddenHandoffs,[row]);
  assert.match(form.fields.get('[data-forbidden-exception-error]').textContent,/已有/);
});

test('已有特例改成重复航司别名时保留原范围，编辑自身同值不会误判重复',()=>{
  const exact={flightNo:'KE0166',sourceRole:'督导',enabled:true,targets:[{role:'登机核验',flightScope:'same-flight'}]};
  const series={...exact,flightNo:'KE*'};
  const form=editor([exact,series],'ke',true);
  const previous=globalThis.alert,alerts=[];
  globalThis.alert=message=>alerts.push(message);
  try{
    form.scope.onchange({target:form.scope});
    assert.deepEqual(form.rules.forbiddenHandoffs,[exact,series]);
    assert.match(alerts[0],/已有特例/);
    const self=editor([series],'ke',true);
    self.scope.onchange({target:self.scope});
    assert.deepEqual(self.rules.forbiddenHandoffs,[series]);
    assert.equal(alerts.length,1);
  }finally{
    if(previous===undefined)delete globalThis.alert;else globalThis.alert=previous;
  }
});

test('旧裸航司提示当前只按原编号匹配，打开页面不悄悄改写',()=>{
  const row={flightNo:'KE',sourceRole:'督导',enabled:true,targets:[{role:'登机核验',flightScope:'same-flight'}]};
  const before=structuredClone(row);
  const markup=forbiddenHandoffsHtml({flowRuleRoles:['督导','接机2','登机核验'],configuration:{roleConfigs:[]}}, {forbiddenHandoffs:[row]});
  assert.match(markup,/data-forbidden-old-scope/);
  assert.match(markup,/旧值“KE”只按原编号匹配/);
  assert.match(markup,/来源航班改为“KE\*”/);
  assert.deepEqual(row,before);
});
