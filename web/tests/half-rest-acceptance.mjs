import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readFileSync,writeFileSync} from 'node:fs';
const repo=fileURLToPath(new URL('../../',import.meta.url));
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label,ms=90000){const end=Date.now()+ms;while(Date.now()<end){const result=await fn();if(result)return result;await delay(100)}throw Error('Timed out: '+label)}

export async function verifyFlightHalfRest({command,state,evaluate,reload}) {
  const python=process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe');
  const config=JSON.parse(execFileSync(python,['-c',`import json
from tests.test_balance_workflow import small_configuration
c=small_configuration(None)
c['day']['serviceDate']='2062-02-02'
c['day']['memberAvailability'][0].update(halfRest='selected-flights',workFlightNos=['F1'])
c['day']['memberAvailability'][1].update(halfRest='selected-flights',workFlightNos=['F0'])
c['peopleTeamLeaders']={'甲':False,'乙':False}
print(json.dumps(c))`],{cwd:repo,encoding:'utf8'}));
  let current=await command('B','import-complete-configuration',config);
  for(const role of current.configuration.roleConfigs)if(role.roleName!=='接机1')await command('B','save-role',{roleName:role.roleName,requiredCount:0});
  current=await state('B');const pid=current.selectedPlanId;
  const run=await evaluate(`fetch('/api/groups/B/workspace/runs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify({expectedRevision:current.revision,action:'solve',planId:pid})})}).then(r=>r.json())`);
  const done=await until(async()=>{const result=await evaluate(`fetch('/api/groups/B/workspace/runs/${run.id}').then(r=>r.json())`);return result.status!=='running'?result:false},'WASM按航班半休');
  assert.equal(done.status,'completed',JSON.stringify(done));
  const plan=(await state('B')).plans[pid];assert.equal(plan.valid,true,JSON.stringify(plan.issues));
  const members=Object.fromEntries(plan.schedule.members.map(m=>[m.id,m]));
  const tasks=Object.fromEntries(plan.schedule.tasks.map(t=>[t.id,t]));
  assert.equal(plan.draft.length,2);
  for(const a of plan.draft)assert.equal(tasks[a.taskId].flightId,members[a.memberId].name==='甲'?'f1':'f0');
  await command('B','adopt',{},pid);await reload();
  assert.deepEqual((await state('B')).plans[pid].day.memberAvailability.map(a=>a.workFlightNos),[['F1'],['F0']]);
  const broken=await command('B','edit-cell',{cellId:'c0',text:'甲'},pid);
  assert.ok(broken.plans[pid].issues.some(i=>i.code==='half_rest_period'),'WASM手调越界标红');
  assert.ok(broken.plans[pid].issues.some(i=>i.code==='member_without_flight'),'WASM必须检出普通人员零班');
  assert.ok(broken.plans[pid].issues.some(i=>i.code==='selected_flight_missing'),'WASM必须检出勾选航班漏排');
  const leader=broken.people.find(p=>p.name==='乙');
  await command('B','save-person',{...leader,teamLeader:true});
  const leaderDay=structuredClone(broken.plans[pid].day);
  leaderDay.memberAvailability[0].workFlightNos=['F0','F1'];leaderDay.memberAvailability[1].workFlightNos=[];
  current=await command('B','save-input',{day:leaderDay},pid);
  const leaderRun=await evaluate(`fetch('/api/groups/B/workspace/runs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify({expectedRevision:current.revision,action:'solve',planId:pid})})}).then(r=>r.json())`);
  const leaderDone=await until(async()=>{const result=await evaluate(`fetch('/api/groups/B/workspace/runs/${leaderRun.id}').then(r=>r.json())`);return result.status!=='running'?result:false},'WASM分队长允许零班');
  assert.equal(leaderDone.status,'completed',JSON.stringify(leaderDone));
  const leaderPlan=(await state('B')).plans[pid];assert.equal(leaderPlan.valid,true);assert.ok(leaderPlan.draft.every(a=>a.memberId!==leader.id));
  const legacy=structuredClone(broken.plans[pid].day);
  legacy.memberAvailability[0].halfRest='late-start';delete legacy.memberAvailability[0].workFlightNos;
  current=await command('B','save-input',{day:legacy},pid);
  const retiredRun=await evaluate(`fetch('/api/groups/B/workspace/runs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify({expectedRevision:current.revision,action:'solve',planId:pid})})}).then(r=>r.json())`);
  const retired=await until(async()=>{const result=await evaluate(`fetch('/api/groups/B/workspace/runs/${retiredRun.id}').then(r=>r.json())`);return result.status!=='running'?result:false},'WASM拒绝旧半休方式');
  assert.equal(retired.status,'failed');assert.match(retired.message,/重新勾选/);
  assert.deepEqual((await state('B')).plans[pid].adopted,broken.plans[pid].adopted);

  // Two people, one allowed flight each, two places per flight: produce the
  // two real assignments and leave two places empty, rather than reject.
  const shortDay=structuredClone(plan.day);
  shortDay.roleConfigs.find(r=>r.roleName==='接机1').requiredCount=2;
  for(const cell of shortDay.cells)if(cell.roleName==='接机1')cell.requiredCountOverride=2;
  current=await command('B','save-input',{day:shortDay},pid);
  assert.ok(current.plans[pid].day.cells.filter(c=>c.roleName==='接机1').every(c=>c.requiredCountOverride===2),'半休缺岗场景明确各航班人数');
  const shortRun=await evaluate(`fetch('/api/groups/B/workspace/runs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify({expectedRevision:current.revision,action:'solve',planId:pid})})}).then(r=>r.json())`);
  const shortDone=await until(async()=>{const result=await evaluate(`fetch('/api/groups/B/workspace/runs/${shortRun.id}').then(r=>r.json())`);return result.status!=='running'?result:false},'半休缺岗仍生成草稿');
  assert.equal(shortDone.status,'completed',JSON.stringify(shortDone));
  const shortPlan=(await state('B')).plans[pid];
  assert.equal(shortPlan.draft.length,2);assert.equal(shortPlan.valid,false);
  assert.equal(shortPlan.issues.filter(i=>i.code==='coverage_shortfall').length,2,JSON.stringify(shortPlan.issues));
  assert.ok(shortPlan.issues.every(i=>i.code==='coverage_shortfall'),JSON.stringify(shortPlan.issues));
  for(const a of shortPlan.draft)assert.equal(tasks[a.taskId].flightId,members[a.memberId].name==='甲'?'f1':'f0');

  // Use the visible preparation controls to check an extra flight. Existing
  // participants and demand stay unchanged, so the new checked flight must
  // become an actual assignment rather than another permission.
  await evaluate(`(async()=>{let group=document.querySelector('#active-group');const other=group.value==='A'?'B':'A';for(const name of [other,'B']){group=document.querySelector('#active-group');group.value=name;await group.onchange({target:group})}})()`);
  await until(()=>evaluate(`!!document.querySelector('[data-view="schedule"]')`),'排班导航');
  await evaluate(`document.querySelector('[data-view="schedule"]').click()`);
  await until(()=>evaluate(`!!document.querySelector('#configure-half-rest')`),'半休入口');
  await evaluate(`document.querySelector('#configure-half-rest').click()`);
  await until(()=>evaluate(`!!document.querySelector('[data-work-flight-all="甲"]')`),'半休选择窗口');
  // Previous integration examples may retain other qualified staff. This
  // two-person scenario explicitly selects its attendees in the real dialog.
  await evaluate(`(()=>{for(const input of document.querySelectorAll('[data-prepare-person][data-field="participating"]')){input.checked=['甲','乙'].includes(input.dataset.preparePerson);input.dispatchEvent(new Event('change',{bubbles:true}));}})()`);
  assert.match(await evaluate(`document.querySelector('#half-rest-selector').textContent`),/每个勾选航班都必须安排至少一个岗位/);
  await evaluate(`document.querySelector('[data-work-flight-all="甲"]').click()`);
  await evaluate(`document.querySelector('#prepare-keep-day-counts').click()`);
  await evaluate(`document.querySelector('#confirm-prepare').click()`);
  await until(async()=>{const s=await state('B');const p=s.plans[s.selectedPlanId];return p.day.memberAvailability.find(a=>a.memberName==='甲')?.workFlightNos?.length===2&&p.draft.length>=3},'页面逐班勾选实际排到两班');
  const clicked=await state('B'),clickedPlan=clicked.plans[clicked.selectedPlanId];
  const halfId=clickedPlan.schedule.members.find(m=>m.name==='甲').id;
  assert.equal(clickedPlan.schedule.memberFlights.find(m=>m.memberId===halfId).count,2);
  assert.ok(!clickedPlan.issues.some(i=>i.code==='selected_flight_missing'));
  // Remove the only F0 assignment after a valid calculation: still working
  // F1 must not hide the newly missing checked flight.
  await until(()=>evaluate(`!document.querySelector('#confirm-prepare')`),'完成重排关闭窗口');
  const manual=await command('B','edit-cell',{cellId:'c0',text:'乙'},clicked.selectedPlanId);
  assert.ok(manual.plans[clicked.selectedPlanId].issues.some(i=>i.code==='selected_flight_missing'&&i.memberId===halfId&&i.message.includes('F0')));

  if(process.env.GATE_TEST_CONFIGURATION){
    const source=JSON.parse(execFileSync(python,['-X','utf8','-B','-c',
      'import sys,json;from pathlib import Path;from gate_schedule.excel_io import import_complete_configuration;print(json.dumps(import_complete_configuration(Path(sys.argv[1]).read_bytes())))',
      process.env.GATE_TEST_CONFIGURATION],{cwd:repo,encoding:'utf8',maxBuffer:64*1024*1024}));
    const file=readFileSync(process.env.GATE_TEST_CONFIGURATION).toString('base64');
    const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(file)}),c=>c.charCodeAt(0))}).then(async r=>({status:r.status,value:await r.json()}))`);
    assert.equal(preview.status,200,JSON.stringify(preview.value));
    let owner=await command('A','import-complete-configuration',preview.value.payload);
    const originalFormals=Object.fromEntries(Object.entries(owner.plans).map(([id,p])=>[id,p.adopted]));
    const ownerId=owner.selectedPlanId;
    const ownerRun=await evaluate(`fetch('/api/groups/A/workspace/runs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify({expectedRevision:owner.revision,action:'solve',planId:ownerId})})}).then(r=>r.json())`);
    const ownerDone=await until(async()=>{const result=await evaluate(`fetch('/api/groups/A/workspace/runs/${ownerRun.id}').then(r=>r.json())`);return result.status!=='running'?result:false},'原配置每个勾选航班均须实排');
    assert.equal(ownerDone.status,'completed',JSON.stringify(ownerDone));
    owner=await state('A');const ownerPlan=owner.plans[ownerId];
    for(const [id,formal] of Object.entries(originalFormals))assert.deepEqual(owner.plans[id].adopted,formal,'重排不得改变原正式历史');
    const required=source.day.memberAvailability.filter(a=>a.participating&&a.halfRest==='selected-flights');
    assert.ok(required.length>0);
    for(const a of required){
      const person=ownerPlan.schedule.members.find(m=>m.name===a.memberName);
      // The domain's actual participation includes all flights covered by
      // shared tasks; the display task's primary flightId is incomplete.
      const assigned=new Set(ownerPlan.schedule.memberFlights.find(m=>m.memberId===person.id).flightNos);
      assert.deepEqual([...assigned].sort(),[...a.workFlightNos].sort(),a.memberName+'必须且只能参加勾选航班');
      console.log('实际配置WASM：'+source.day.serviceDate+' '+a.memberName+' '+[...assigned].sort().join('、'));
    }
    assert.ok(ownerPlan.issues.every(i=>i.code==='coverage_shortfall'||i.severity==='warning'),JSON.stringify(ownerPlan.issues));
    writeFileSync(join(repo,'.tmp',process.env.GATE_TEST_CLOUD_DEV?'selected-flight-dev-result.json':'selected-flight-wasm-result.json'),JSON.stringify(ownerPlan));
  }
}
