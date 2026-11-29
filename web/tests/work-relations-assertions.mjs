import assert from 'node:assert/strict';

// Assertions for tests.test_work_relations.configuration, not production rules.
export function assertWorkRelationsDraft(plan) {
  assert.equal(plan.valid,true,JSON.stringify(plan.issues));
  assert.equal(plan.draft.length,6);
  const tasks=plan.schedule.tasks;
  assert.equal(tasks.length,6);
  assert.deepEqual(plan.draft.map(a=>a.taskId).sort(),tasks.map(t=>t.id).sort(),'六个实际岗位须逐个排齐，不得漏排或重复');
  const owner=task=>plan.draft.find(a=>a.taskId===task.id).memberId;
  // Excel import regenerates internal IDs; identify the fixture's flights by number.
  const flightA=plan.schedule.flights.find(f=>f.flightNo==='A100');
  const flightB=plan.schedule.flights.find(f=>f.flightNo==='B200');
  assert.ok(flightA&&flightB,'迁移后两架航班仍完整存在');
  const target=tasks.find(t=>t.flightId===flightB.id&&t.roleId==='登机2');
  assert.ok(target,'B航班登机岗位必须存在');
  assert.deepEqual([target.start,target.end],['09:00','12:00']);
  const ordinary=tasks.filter(t=>t.flightId===flightA.id&&t.roleId!=='大件行李拦截');
  assert.deepEqual(ordinary.map(t=>t.roleId).sort(),['入境申报','登机1']);
  for(const task of ordinary){
    assert.deepEqual([task.start,task.end],['08:00','11:00']);
    assert.notEqual(owner(task),owner(target),'A航班普通岗位实际重叠，不能借给B航班');
  }
  const baggage=tasks.filter(t=>t.roleId==='大件行李拦截').sort((a,b)=>a.start.localeCompare(b.start));
  assert.deepEqual(baggage.map(t=>[t.start,t.end]),[['08:00','09:00'],['09:00','10:00'],['10:00','11:00']]);
  // The 08:00–09:00 worker may start B at 09:00. Later baggage work overlaps B.
  for(const task of baggage.slice(1))assert.notEqual(owner(task),owner(target),'后两段大件实际重叠，不能同时承担B航班');
  assert.deepEqual(plan.taskHandoffOptions,[],'流程不要求逐项接岗确认');
}
