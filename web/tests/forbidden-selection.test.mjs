import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
const bundle=await build({entryPoints:[fileURLToPath(new URL('../src/forbidden-handoffs.ts',import.meta.url))],bundle:true,write:false,format:'esm'});
const {selectForbiddenTargets,forbiddenHandoffsHtml}=await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const roles=['接机1','登机1','核验'];
const row=()=>({flightNo:'*',sourceRole:'接机1',targets:[],enabled:false});

test('目标岗位默认折叠为三行多选摘要，新增入口分别属于通用和航班特例',()=>{
  const r={...row(),targets:[{role:'核验',flightScope:'same-flight'}]};
  const before=structuredClone(r);
  const markup=forbiddenHandoffsHtml({flowRuleRoles:roles,configuration:{roleConfigs:[]}}, {forbiddenHandoffs:[r]});
  const pickers=markup.match(/<details[^>]*data-forbidden-picker="[^"]+"[^>]*>/g)??[];
  assert.equal(pickers.length,3);
  for(const picker of pickers)assert.doesNotMatch(picker,/\sopen(?:\s|>)/);
  assert.match(markup,/选择岗位 · 已选 1 项/);
  const [common,exceptions]=markup.split('class="rule-exceptions"');
  assert.match(common,/data-forbidden-add-rule/);
  assert.doesNotMatch(common,/data-forbidden-exception/);
  assert.match(exceptions,/data-forbidden-exception-source/);
  assert.match(exceptions,/data-forbidden-exception-flight/);
  assert.match(exceptions,/data-forbidden-add-exception/);
  assert.doesNotMatch(exceptions,/data-forbidden-add-rule/);
  assert.deepEqual(r,before,'打开编辑器不改已有规则');
});
test('多选/全选不重复、本航班排除自己、跨班可选同名，清空不影响其他范围',()=>{
  const r=row();selectForbiddenTargets(r,roles,'same-flight','all');
  assert.deepEqual(r.targets,roles.slice(1).map(role=>({role,flightScope:'same-flight'})));assert.equal(r.enabled,true);
  selectForbiddenTargets(r,roles,'same-flight','all');assert.equal(r.targets.length,2);
  selectForbiddenTargets(r,roles,'earlier-overlap','all');assert.equal(r.targets.length,5);
  selectForbiddenTargets(r,roles,'same-flight','clear');assert.equal(r.targets.length,3);
  assert.equal(r.enabled,true);assert.ok(r.targets.some(t=>t.role==='接机1'));
  selectForbiddenTargets(r,roles,'earlier-overlap',{role:'核验',checked:false});assert.equal(r.targets.length,2);
  selectForbiddenTargets(r,roles,'earlier-overlap','clear');assert.deepEqual(r.targets,[]);assert.equal(r.enabled,false);
  selectForbiddenTargets(r,roles,'same-flight',{role:'接机1',checked:true});assert.deepEqual(r.targets,[]);
});
test('已有停用状态及目录外旧引用不被勾选其他岗位或全选误改',()=>{
  const r={...row(),targets:[{role:'旧岗',flightScope:'same-flight'}]};
  selectForbiddenTargets(r,roles,'same-flight','all');assert.equal(r.enabled,false);assert.equal(r.targets[0].role,'旧岗');
  const before=structuredClone(r);
  const html=forbiddenHandoffsHtml({flowRuleRoles:roles,configuration:{roleConfigs:[]}}, {forbiddenHandoffs:[r]});
  assert.match(html,/data-forbidden-role="旧岗"[^>]*checked disabled/);
  assert.match(html,/data-forbidden-select-all="same-flight"/);assert.match(html,/data-forbidden-clear-all/);
  assert.deepEqual(r,before);
});
