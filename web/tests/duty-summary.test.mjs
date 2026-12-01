import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const bundle=await build({entryPoints:[fileURLToPath(new URL('../src/duty-summary.ts',import.meta.url))],bundle:true,write:false,format:'esm',target:'es2022'});
const {dutySummaryHtml}=await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const date='2064-08-31';
const state={dutyRoster:{enabled:true},people:[{id:'a',name:'旧名'},{id:'b',name:'乙'}]};
const row={date,dutyMemberIds:['a','c'],standbyMemberIds:['b',null],standbyDate:'2064-09-01',adjusted:false,issues:['备勤二待安排']};
const data={rows:[row],people:[{memberId:'a',memberName:'甲'},{memberId:'c',memberName:'丙'}]};

test('消费轮值姓名和次日日期，完整展示缺席位和原警告，不另算轮换',()=>{
  const before=structuredClone({data,state}),markup=dutySummaryHtml(data,state,date);
  assert.match(markup,/data-summary-duty>甲、丙</);
  assert.match(markup,/data-summary-standby>乙、未配置</);
  assert.match(markup,/2064-09-01/);
  assert.match(markup,/role="alert"[\s\S]*备勤二待安排/);
  assert.deepEqual({data,state},before);
});
test('非轮值工作班不借用附近日期的人选',()=>{
  const markup=dutySummaryHtml(data,state,'2064-08-30');
  assert.match(markup,/本日不是轮值工作班/);
  assert.doesNotMatch(markup,/data-summary-duty|甲|乙/);
});
test('停用仍如实显示明确人工覆盖，移出名单的人不伪装成空缺',()=>{
  const markup=dutySummaryHtml({...data,rows:[{...row,dutyMemberIds:['removed',null],adjusted:true}]},{...state,dutyRoster:{enabled:false}},date);
  assert.match(markup,/自动轮换已停用/);
  assert.match(markup,/原人员（已移出名单）/);
  assert.match(markup,/已按人工调整显示/);
});
test('姓名和问题文本按原样安全显示',()=>{
  const markup=dutySummaryHtml({...data,people:[{memberId:'a',memberName:'<甲&乙>'}],rows:[{...row,issues:['<script>坏</script>']}]},state,date);
  assert.match(markup,/&lt;甲&amp;乙&gt;/);
  assert.doesNotMatch(markup,/<script>/);
});
