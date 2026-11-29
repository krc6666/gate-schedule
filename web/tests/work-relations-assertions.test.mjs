import assert from 'node:assert/strict';
import {test} from 'node:test';
import {assertWorkRelationsDraft} from './work-relations-assertions.mjs';

function plan(earlyBaggageMember='b') {
  const tasks=[
    {id:'declaration',flightId:'A',roleId:'入境申报',start:'08:00',end:'11:00'},
    {id:'boarding-a',flightId:'A',roleId:'登机1',start:'08:00',end:'11:00'},
    {id:'boarding-b',flightId:'B',roleId:'登机2',start:'09:00',end:'12:00'},
    {id:'bag-1',flightId:'A',roleId:'大件行李拦截',start:'08:00',end:'09:00'},
    {id:'bag-2',flightId:'A',roleId:'大件行李拦截',start:'09:00',end:'10:00'},
    {id:'bag-3',flightId:'A',roleId:'大件行李拦截',start:'10:00',end:'11:00'},
  ];
  const members=['a','b','c',earlyBaggageMember,'a','a'];
  return {valid:true,issues:[],schedule:{tasks,flights:[{id:'A',flightNo:'A100'},{id:'B',flightNo:'B200'}]},draft:tasks.map((task,i)=>({taskId:task.id,memberId:members[i]})),taskHandoffOptions:[]};
}

test('浏览器验收接受不跨班及早段大件结束后跨班两种合法排法',()=>{
  assertWorkRelationsDraft(plan());
  assertWorkRelationsDraft(plan('c'));
});

test('浏览器验收仍拒绝重叠普通岗位、晚段大件及漏排',()=>{
  const ordinary=plan();ordinary.draft.find(a=>a.taskId==='boarding-b').memberId='b';
  assert.throws(()=>assertWorkRelationsDraft(ordinary));
  const lateBaggage=plan();lateBaggage.draft.find(a=>a.taskId==='bag-3').memberId='c';
  assert.throws(()=>assertWorkRelationsDraft(lateBaggage));
  const missing=plan();missing.draft.pop();
  assert.throws(()=>assertWorkRelationsDraft(missing));
  const duplicate=plan();duplicate.draft[5]={...duplicate.draft[4]};
  assert.throws(()=>assertWorkRelationsDraft(duplicate));
});

test('配置迁移重建内部航班编号后仍检查实际岗位和冲突',()=>{
  const migrated=plan('c');
  for(const flight of migrated.schedule.flights)flight.id='imported-'+flight.id;
  for(const task of migrated.schedule.tasks)task.flightId='imported-'+task.flightId;
  assertWorkRelationsDraft(migrated);
  migrated.draft.find(a=>a.taskId==='boarding-b').memberId='b';
  assert.throws(()=>assertWorkRelationsDraft(migrated));
});
