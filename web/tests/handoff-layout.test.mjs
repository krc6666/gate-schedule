import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
const bundle=await build({entryPoints:[fileURLToPath(new URL('../src/handoff-layout.ts',import.meta.url))],bundle:true,write:false,format:'esm'});
const {handoffRoutes,handoffContinuation}=await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const row=(source,targets,overrides={})=>({flightNo:'*',arrivalRole:source,boardingRoles:targets,enabled:true,targetFlightScopes:Object.fromEntries(targets.map(t=>[t,'same-flight'])),...overrides});
test('按实际来源连接顺排，不依赖保存数组先后，读取不变更资料',()=>{
  const rows=[row('接机1',['秩序维护']),row('秩序维护',['登机查验']),row('大件1',['接机1'])],before=structuredClone(rows);
  assert.deepEqual(handoffRoutes(rows),[{indices:[2,0,1],flightNo:'*',paths:[[2],[2,0],[2,0,1]]}]);assert.deepEqual(rows,before);
});
test('同范围两个前岗共享后续，两条均能看到原后续，未复制保存对象',()=>{
  const rows=[row('甲',['丙']),row('乙',['丙']),row('丙',['丁']),row('别岗',['末岗'])];
  assert.deepEqual(handoffRoutes(rows).map(r=>r.indices),[[0,2],[1,2],[3]]);
});
test('明确跨班单目标切换范围后保留同一张接续卡，不改保存对象',()=>{
  for(const scope of ['same-flight','later-overlap','earlier-overlap']){
    const rows=[row('大件2',['接机2'],{targetFlightScopes:{'接机2':scope}}),row('接机2',['查验','秩序'])],before=structuredClone(rows);
    assert.deepEqual(handoffRoutes(rows).map(r=>r.indices),[[0,1]]);
    assert.deepEqual(rows,before);
  }
});
test('旧未明确范围与停用不冒充已启用的连接',()=>{
  for(const first of [row('甲',['乙'],{targetFlightScopes:{}}),row('甲',['乙'],{enabled:false})]){
    const rows=[first,row('乙',['丁'])];assert.deepEqual(handoffRoutes(rows).map(r=>r.indices),[[0],[1]]);
  }
});

test('给中间段增加备选保留后续，分支次数按各自路径计算',()=>{
  const rows=[row('甲',['乙','丙']),row('乙',['丙']),row('丙',['丁'])],before=structuredClone(rows);
  assert.deepEqual(handoffRoutes(rows),[{indices:[0,1,2],flightNo:'*',paths:[[0],[0,1],[0,1,2],[0,2]]}]);
  assert.deepEqual(rows,before);
});

test('备选回到前岗不重置路线起点，所有来源仍可维护',()=>{
  const rows=[row('接机1',['查验']),row('查验',['秩序','大件1']),row('大件1',['接机1'])];
  const routes=handoffRoutes(rows);
  assert.equal(routes.length,1);assert.deepEqual(routes[0].indices,[2,0,1]);
});

test('跨航班及系列继承按真实后续来源分组，不复制或改写范围',()=>{
  const rows=[row('甲',['乙'],{flightNo:'CX937'}),row('乙',['丙'],{flightNo:'CX*'})];
  assert.deepEqual(handoffRoutes(rows).map(r=>r.indices),[[0,1],[1]],'继承来源保留在自己的通用/系列分区');
});
test('循环和同岗自接不无限展开，不丢失任何普通来源；旧组仍不进入日常顺序',()=>{
  const rows=[row('甲',['乙']),row('乙',['甲']),row('同岗',['同岗']),row('旧组',['甲'],{mode:'chain',id:'old'})];
  assert.deepEqual(handoffRoutes(rows).map(r=>r.indices).flat().sort(),[0,1,2]);
});

test('设置后续复用准确范围和通用后备，跨班不套用原航班特例，读取不修改',()=>{
  const rows=[row('甲',['乙','丙'],{flightNo:'CX937',targetFlightScopes:{乙:'same-flight',丙:'later-overlap'}}),
    row('乙',['丁'],{flightNo:'CX937',enabled:false}),row('乙',['戊']),row('丙',['己'],{flightNo:'CX937'}),row('丙',['庚'])];
  const before=structuredClone(rows);
  assert.deepEqual(handoffContinuation(rows,0,0),{role:'乙',flightNo:'CX937',index:1});
  assert.deepEqual(handoffContinuation(rows,0,1),{role:'丙',flightNo:'*',index:4});
  assert.deepEqual(handoffContinuation(rows.slice(0,4),0,1),{role:'丙',flightNo:'*',index:-1});
  assert.deepEqual(handoffContinuation([rows[0],rows[2]],0,0),{role:'乙',flightNo:'*',index:1});
  assert.equal(handoffContinuation(rows,0,9),undefined);assert.deepEqual(rows,before);
});

test('同航班设置后续可打开已有系列来源，避免空来源遮住原系列配置',()=>{
  const rows=[row('甲',['乙'],{flightNo:'CX937'}),row('乙',['丙'],{flightNo:'CX*'}),row('乙',['丁'],{flightNo:'CX93*',enabled:false})];
  assert.deepEqual(handoffContinuation(rows,0,0),{role:'乙',flightNo:'CX93*',index:2});
  assert.deepEqual(handoffContinuation([{...rows[0],flightNo:'CX9*'},...rows.slice(1)],0,0),{role:'乙',flightNo:'CX*',index:1});
});
