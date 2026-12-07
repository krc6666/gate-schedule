import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
const bundle=await build({entryPoints:[fileURLToPath(new URL('../src/template-edits.ts',import.meta.url))],bundle:true,write:false,format:'esm',target:'es2022'});
const {TemplateEdits}=await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const state=()=>({revision:1,flightLibrary:['CX937','FD573'].map(flightNo=>({flightNo,roles:[{roleName:'督导',requiredCount:1,exclusiveSameFlight:false,supportRole:false,qualifiedMemberIds:['甲']}]}))});
const deferred=()=>{let release;const promise=new Promise(r=>release=r);return {promise,release};};

test('跨星期连续勾选共用保存队列，回执不覆盖后续取消及空星期',async()=>{
  let current={...state(),weeklyFlightPresets:{}};const gate=deferred(),requests=[];
  const monday=[{flightNo:'CX937'}],tuesday=[{flightNo:'FD573'}];
  const edits=new TemplateEdits({current:()=>current,changed:()=>{},adopted:s=>{current=s;},
    save:async(flight,revision)=>({...current,revision:revision+1,flightLibrary:current.flightLibrary.map(f=>f.flightNo===flight.flightNo?flight:f)}),
    saveWeekly:async(edit,revision)=>{
      requests.push({edit,revision});await gate.promise;assert.equal(revision,current.revision);
      const presets={...current.weeklyFlightPresets};if(edit.remove)delete presets[edit.weekday];else presets[edit.weekday]=edit.flights;
      return {...current,revision:revision+1,weeklyFlightPresets:presets};
    }});
  edits.addWeekly('1',monday);edits.addWeekly('2',tuesday);edits.addWeekly('1',[]);
  edits.add('CX937',{roleName:'督导',requiredCount:2});
  assert.deepEqual(edits.view(current).weeklyFlightPresets,{'1':[],'2':tuesday});
  assert.deepEqual(current.weeklyFlightPresets,{});
  gate.release();assert.equal(await edits.flush(),true);
  assert.deepEqual(current.weeklyFlightPresets,{'1':[],'2':tuesday});
  assert.equal(current.flightLibrary[0].roles[0].requiredCount,2);
  assert.deepEqual(requests.map(r=>r.revision),[1,2,3]);
  edits.addWeekly('1',[],true);await edits.flush();assert.equal('1' in current.weeklyFlightPresets,false);
});

test('星期保存失败保留各天选择，重试后全部保存且不影响其他星期',async()=>{
  let current={...state(),weeklyFlightPresets:{'0':[{flightNo:'OLD'}]}},fail=true,calls=0;
  const edits=new TemplateEdits({current:()=>current,changed:()=>{},adopted:s=>{current=s;},save:()=>assert.fail(),
    saveWeekly:async(edit,revision)=>{calls++;if(fail)throw Error('模拟星期保存失败');return {...current,revision:revision+1,weeklyFlightPresets:{...current.weeklyFlightPresets,[edit.weekday]:edit.flights}};}});
  edits.addWeekly('1',[{flightNo:'MON'}]);edits.addWeekly('2',[{flightNo:'TUE'}]);
  assert.equal(await edits.flush(),false);assert.equal(calls,1);assert.equal(edits.pending,true);
  assert.deepEqual(Object.keys(edits.view(current).weeklyFlightPresets),['0','1','2']);
  assert.match(edits.error,/模拟星期保存失败/);fail=false;
  assert.equal(await edits.flush(),true);assert.equal(calls,3);assert.equal(edits.pending,false);
  assert.deepEqual(current.weeklyFlightPresets,{'0':[{flightNo:'OLD'}],'1':[{flightNo:'MON'}],'2':[{flightNo:'TUE'}]});
});

test('保存挂起仍可连续修改，回执按最新版本合并全部字段而不覆盖资质及其他航班',async()=>{
  let current=state();const requests=[],gate=deferred();
  const edits=new TemplateEdits({saveWeekly:()=>assert.fail(),current:()=>current,changed:()=>{},adopted:s=>{current=s;},save:async(flight,revision)=>{
    requests.push({flight,revision});await gate.promise;
    assert.equal(revision,current.revision);
    return {...current,revision:revision+1,flightLibrary:current.flightLibrary.map(f=>f.flightNo===flight.flightNo?flight:f)};
  }});
  edits.add('CX937',{roleName:'督导',requiredCount:2});
  edits.add('CX937',{roleName:'督导',exclusiveSameFlight:true});
  edits.add('CX937',{roleName:'督导',supportRole:true});
  edits.add('CX937',{roleName:'督导',requiredCount:3});
  edits.add('FD573',{roleName:'督导',requiredCount:0});
  assert.equal(requests.length,1);assert.equal(edits.pending,true);
  const pending=edits.view(current);
  assert.equal(pending.flightLibrary[0].roles[0].requiredCount,3);
  assert.equal(pending.flightLibrary[0].roles[0].supportRole,true);
  assert.equal(current.flightLibrary[0].roles[0].requiredCount,1,'待保存视图不得伪装为已保存数据');
  gate.release();assert.equal(await edits.flush(),true);
  assert.deepEqual(requests.map(r=>r.revision),[1,2,3]);
  assert.deepEqual(current.flightLibrary[0].roles[0],{roleName:'督导',requiredCount:3,exclusiveSameFlight:true,supportRole:true,qualifiedMemberIds:['甲']});
  assert.equal(current.flightLibrary[1].roles[0].requiredCount,0);assert.equal(edits.pending,false);
});

test('失败保留输入并停止自动重试，显式重试先保存失败项和后续输入',async()=>{
  let current=state(),fail=true,calls=0;
  const edits=new TemplateEdits({saveWeekly:()=>assert.fail(),current:()=>current,changed:()=>{},adopted:s=>{current=s;},save:async(flight,revision)=>{
    calls++;if(fail)throw Error('保存失败');
    return {...current,revision:revision+1,flightLibrary:current.flightLibrary.map(f=>f.flightNo===flight.flightNo?flight:f)};
  }});
  edits.add('CX937',{roleName:'督导',requiredCount:2});
  edits.add('CX937',{roleName:'督导',supportRole:true});
  assert.equal(await edits.flush(),false);assert.equal(calls,1);assert.equal(current.revision,1);
  assert.equal(edits.pending,true);assert.match(edits.error,/保存失败/);
  fail=false;assert.equal(await edits.flush(),true);assert.equal(calls,2);
  assert.equal(current.flightLibrary[0].roles[0].requiredCount,2);assert.equal(current.flightLibrary[0].roles[0].supportRole,true);
});

test('未知航班不丢弃待保存输入，不发送无来源的模板',async()=>{
  const edits=new TemplateEdits({saveWeekly:()=>assert.fail(),current:state,changed:()=>{},adopted:()=>assert.fail(),save:()=>assert.fail()});
  edits.add('不存在',{roleName:'督导',requiredCount:2});
  assert.equal(await edits.flush(),false);assert.equal(edits.pending,true);assert.match(edits.error,/航班已改变/);
});
