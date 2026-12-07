import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

export async function flightTemplateAcceptance({state,command,evaluate,reload,call}) {
  await evaluate('window.confirm=()=>true');
  const until=async(fn,label)=>{const end=Date.now()+30000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,60));}throw Error('航班模板等待超时：'+label);};
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺控件：'+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const input=(selector,value,event='input')=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event(${JSON.stringify(event)},{bubbles:true}))})()`);
  const refresh=()=>evaluate("(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()");
  const mutate=async(fn)=>{const rev=(await state('A')).revision;await fn();await until(async()=> (await state('A')).revision>rev,'提交');await until(()=>evaluate('!document.querySelector("#save-flight-template")?.disabled'),'保存结束');};
  const fill=async(number,start='15:00',end='16:00')=>{
    await until(()=>evaluate('!!document.querySelector("#template-number")'),'航班弹窗');
    await input('#template-number',number);await input('#template-start',start);await input('#template-end',end);
  };
  const backup=group=>evaluate(`fetch('/api/groups/${group}/workspace/backup').then(r=>r.json())`);
  const blank=await backup('A');
  const names=['甲'],role='核验',flight={id:'old',flightNo:'OLD',windowStart:'10:00',windowEnd:'11:00'};
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
    day:{serviceDate:'2063-08-24',title:'航班编辑验收',flights:[flight],roleNames:[role],roster:names,
      remarks:[],remarksReviewed:true,extraOccupancies:[],releasePolicy:'task',attendanceMode:'duty',
      roleConfigs:[{roleName:role,requiredCount:1,workMode:'timed'}],
      memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:[role]})),
      memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:[{id:'old-role',flightId:'old',flightNo:'OLD',roleName:role,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'}]}});
  for(const r of s.configuration.roleConfigs)if(r.roleName!==role)await command('A','save-role',{...r,requiredCount:0});
  const oldId=s.selectedPlanId;
  await command('A','solve',{},oldId);await command('A','archive-only',{},oldId);
  const oldPlan=structuredClone((await backup('A')).groups.A.plans[oldId]);
  await refresh();await click('[data-view=flights]');
  await click('#new-flight-template');await fill('AE');await mutate(()=>click('#save-flight-template'));
  assert.equal(await evaluate('!!document.querySelector("[data-edit-template=AE]")'),true);
  assert.equal(await evaluate('!!document.querySelector("[data-weekly-flight=AE]")'),true);
  if(await evaluate('document.querySelector("[data-weekly-flight=OLD]").checked'))await click('[data-weekly-flight=OLD]');
  await click('[data-weekly-flight=AE]');await until(()=>evaluate('document.querySelector(".save-state").textContent==="已保存"'),'星期选择自动保存');
  s=await state('A');const weekday=Object.keys(s.weeklyFlightPresets).find(k=>s.weeklyFlightPresets[k].some(f=>f.flightNo==='AE'));
  assert.ok(weekday);
  await command('A','save-flight-template',{flightNo:'AE',roleNames:[role],roles:[{roleName:role,requiredCount:1,exclusiveSameFlight:true,supportRole:true}]});
  await command('B','save-role',{roleName:role,requiredCount:2});
  await command('B','save-flight-template',{flightNo:'AE',roleNames:[role],roles:[{roleName:role,requiredCount:2,exclusiveSameFlight:false}]});
  await command('A','save-role-timings',{roles:[{roleName:role,flightNo:'AE',relativeTiming:{anchor:'arrival',offsetMinutes:5,durationMinutes:25}}]});
  s=await state('A');await command('A','save-duty-settings',{...s.dutyRoster,eveningPreferences:[{flightNo:'AE',roleName:role,enabled:true}]});
  await refresh();await click('[data-view=flights]');
  await click('#apply-weekly-flights');
  await click('[data-edit-template=AE]');await until(()=>evaluate('!!document.querySelector("#leave-stay")'),'未保存保护');
  await click('#leave-stay');
  assert.equal(await evaluate('!!document.querySelector("#template-number")'),false);
  await click('[data-edit-template=AE]');await until(()=>evaluate('!!document.querySelector("#leave-discard")'),'再次处理未保存');
  await click('#leave-discard');await until(()=>evaluate('!!document.querySelector("#template-number")'),'放弃后编辑');await click('[data-close-dialog]');
  const before=await backup('A');
  await click('#new-flight-template');await fill('ae');await click('#save-flight-template');
  await until(()=>evaluate('document.querySelector(".dialog-error")?.textContent.includes("已存在")'),'新增拒绝重号');
  assert.deepEqual(await backup('A'),before);assert.equal(await evaluate('document.querySelector("#template-number").value'),'ae');
  await click('[data-close-dialog]');
  await click('[data-edit-template=AE]');await fill('CANCELLED','17:00','18:00');await click('[data-close-dialog]');
  assert.deepEqual(await backup('A'),before,'取消编辑不写入');
  await click('[data-edit-template=AE]');await fill('OLD');
  assert.equal(await evaluate('document.querySelector("#template-number").readOnly'),false);
  await click('#save-flight-template');await until(()=>evaluate('document.querySelector(".dialog-error")?.textContent.includes("已存在")'),'重复提示');
  assert.equal(await evaluate('document.querySelector("#template-number").value'),'OLD');
  assert.deepEqual(await backup('A'),before);
  await fill('');await click('#save-flight-template');assert.deepEqual(await backup('A'),before);
  await fill('AE123','18:00','17:00');await click('#save-flight-template');await until(()=>evaluate('!!document.querySelector(".dialog-error")'),'时间错误');
  assert.deepEqual(await backup('A'),before);
  await fill('AE123','17:00','18:30');
  await evaluate("window.__flightFetch=window.fetch;window.fetch=(i,o)=>String(o?.body).includes('edit-flight-template')?Promise.resolve(new Response(JSON.stringify({detail:'模拟航班保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.__flightFetch(i,o)");
  await click('#save-flight-template');await until(()=>evaluate('document.querySelector(".dialog-error")?.textContent.includes("模拟航班保存失败")'),'保存失败');
  assert.equal(await evaluate('document.querySelector("#template-number").value'),'AE123');
  assert.equal(await evaluate('document.querySelector("#template-start").value'),'17:00');
  assert.deepEqual(await backup('A'),before);
  await evaluate('window.fetch=window.__flightFetch');await mutate(()=>click('#save-flight-template'));
  assert.equal(await evaluate('!!document.querySelector("#app-dialog")'),false);
  assert.equal(await evaluate('!!document.querySelector("[data-edit-template=AE]")'),false);
  assert.equal(await evaluate('!!document.querySelector("[data-weekly-flight=AE]")'),false);
  assert.equal(await evaluate('document.querySelector("[data-weekly-flight=AE123]").checked'),true);
  s=await state('A');let b=await state('B');
  assert.equal(s.flightLibrary.find(f=>f.flightNo==='AE123').roles[0].requiredCount,1);
  assert.equal(b.flightLibrary.find(f=>f.flightNo==='AE123').roles[0].requiredCount,2);
  assert.equal(s.weeklyFlightPresets[weekday][0].windowStart,'17:00');
  assert.equal(s.dutyRoster.eveningPreferences[0].flightNo,'AE123');
  assert.ok(s.configuration.roleConfigs.find(r=>r.roleName===role).flightTimings.AE123);
  const preserved=(await backup('A')).groups.A.plans[oldId];
  assert.deepEqual(preserved.adopted,oldPlan.adopted,'模板维护不能追改正式快照；当前计划仍按现行合同同步配置基线');
  assert.deepEqual(preserved.day.flights,oldPlan.day.flights,'其他航班模板改名不能改变OLD航班');
  assert.deepEqual(preserved.draft,oldPlan.draft,'原已排人员保持');
  // A second edit changes only time; the durable selection must show the new time.
  await click('[data-edit-template=AE123]');await fill('AE123','18:00','19:30');await mutate(()=>click('#save-flight-template'));
  assert.equal((await state('A')).weeklyFlightPresets[weekday][0].windowStart,'18:00');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<500});
    await click('[data-edit-template=AE123]');
    assert.equal(await evaluate("(()=>{const e=document.querySelector('#template-number'),r=e.getBoundingClientRect();return !e.readOnly&&r.width>0&&r.left>=0&&r.right<=innerWidth+1})()"),true);
    const shot=await call('Page.captureScreenshot',{format:'png'});await writeFile(fileURLToPath(new URL(`../../.tmp/flight-template-${width}.png`,import.meta.url)),Buffer.from(shot.data,'base64'));
    await click('[data-close-dialog]');
  }
  await call('Emulation.clearDeviceMetricsOverride');
  const solvePage=async(date)=>{
    await evaluate('window.confirm=()=>true');
    await mutate(()=>input('#service-date',date,'change'));
    await click('[data-view=flights]');
    await evaluate("for(const e of document.querySelectorAll('[data-weekly-flight]'))e.checked=e.dataset.weeklyFlight==='AE123'");
    await click('#apply-weekly-flights');
    await click('[data-view=schedule]');
    if(await evaluate('!!document.querySelector("#leave-save")')){await click('#leave-save');await until(()=>evaluate('!document.querySelector("#leave-save")'),'保存当天航班');}
    await click('#solve-draft');await until(()=>evaluate('!!document.querySelector("#confirm-prepare")'),'排班准备');
    await click('#prepare-all-people');await mutate(()=>click('#confirm-prepare'));
    await until(()=>evaluate('!document.querySelector("#confirm-prepare")&&!document.querySelector("#solve-draft")?.disabled'),'排班结束');
    const current=await state('A'),p=current.plans[current.selectedPlanId];
    assert.deepEqual(p.day.flights.map(f=>f.flightNo),['AE123']);
    assert.equal(p.day.flights[0].windowStart,'18:00');assert.equal(p.day.flights[0].windowEnd,'19:30');
    assert.equal(p.draft.length,1);assert.equal(p.valid,true);
    assert.equal(p.schedule.tasks.filter(t=>t.requiredCount>0).length,1);
    const task=p.schedule.tasks.find(t=>t.requiredCount>0);
    assert.equal(task.start,'18:05');assert.equal(task.end,'18:30');
    assert.equal(p.draft[0].taskId,task.id);assert.ok(current.people.some(person=>person.id===p.draft[0].memberId));
  };
  await solvePage('2063-08-25');
  console.log('Flight template: create, rename, validation, cancellation and actual scheduling passed');
  // Use the product's explicit cloud save before refresh and signing in again.
  await reload();
  console.log('Flight template: cloud save and reopen passed');
  await click('[data-view=flights]');assert.equal(await evaluate('!!document.querySelector("[data-edit-template=AE123]")'),true);
  const bytes=await evaluate("fetch('/api/groups/A/workspace/configuration/export').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))");
  const current=await state('A'),rootRevision=(await backup('A')).revision;
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${current.revision}&expectedGroupsRevision=${rootRevision}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  await command('A','import-complete-configuration',preview.payload);await refresh();await reload();
  console.log('Flight template: Excel empty database import and reopen passed');
  await click('[data-view=flights]');assert.equal(await evaluate('!!document.querySelector("[data-edit-template=AE123]")'),true);
  assert.equal(await evaluate('!!document.querySelector("[data-edit-template=AE]")'),false);
  b=await state('B');assert.equal(b.flightLibrary.find(f=>f.flightNo==='AE123').roles[0].requiredCount,2);
  await solvePage('2063-08-26');
}
