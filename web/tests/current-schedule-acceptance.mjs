import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

export async function currentScheduleAcceptance({state,command,evaluate,reload,call}) {
  const until=async(fn,label)=>{const end=Date.now()+60000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error('当前班表等待超时：'+label);};
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺控件：'+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const input=(selector,value,event='input')=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event(${JSON.stringify(event)},{bubbles:true}))})()`);
  const refresh=()=>evaluate("(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()");
  const current=async()=>{const s=await state('A');return s.plans[s.selectedPlanId];};
  const mutate=async(fn)=>{const rev=(await state('A')).revision;await fn();await until(async()=> (await state('A')).revision>rev,'保存');await until(()=>evaluate('!document.querySelector("#solve-draft")?.disabled&&!document.querySelector("#save-flight-template")?.disabled'),'保存完成');};
  const backup=()=>evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const blank=await backup();
  await evaluate('window.confirm=()=>true');
  // The exact workbook reported by the owner, imported through the real adapter.
  const original=await readFile('D:/浏览器下载/登机口排班工具配置 (16).xlsx');
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(original.toString('base64'))}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  await command('A','import-complete-configuration',preview.payload);await refresh();
  let p=await current();
  assert.equal(p.day.serviceDate,'2026-08-26');
  assert.equal(p.draft.length,61,'原文件全部人员安排保留');
  assert.ok(p.day.flights.some(f=>f.flightNo==='AE218'));
  assert.ok(!p.day.flights.some(f=>f.flightNo==='AE'));
  const assignments=structuredClone(p.draft),id=p.id;
  await click('[data-view=schedule]');
  assert.ok(await evaluate('document.querySelector(".schedule-sheet").textContent.includes("AE218")'));
  assert.ok(await evaluate('!!document.querySelector("#acknowledge-template-sync")'));
  await mutate(()=>click('#acknowledge-template-sync'));
  await click('#solve-draft');await until(()=>evaluate('!!document.querySelector("#confirm-prepare")'),'原文件默认重排准备');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('[data-prepare-flight]')].filter(e=>e.closest('tr').textContent.includes('AE')).map(e=>({text:e.closest('tr').cells[1].textContent,checked:e.checked}))"),[{text:'AE218',checked:true}]);
  await click('[data-close-dialog]');
  assert.deepEqual((await current()).draft,assignments,'取消准备不改变当前人员');
  await reload();await evaluate('window.confirm=()=>true');
  p=await current();assert.equal(p.id,id);assert.equal(p.draft.length,61);
  await click('[data-view=schedule]');
  const shot=await call('Page.captureScreenshot',{format:'png'});
  await writeFile(fileURLToPath(new URL('../../.tmp/current-real-file.png',import.meta.url)),Buffer.from(shot.data,'base64'));
  console.log('Current schedule: original AE218 file, all 61 assignments and default selection survived reopen');

  // A small feasible day allows exact task, personnel, failure and roundtrip checks.
  const restoreBlank=async()=>{
    const s=await state('A'),root=await backup();
    assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${root.revision}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  };
  await restoreBlank();
  const role='核验',names=['甲','乙'],flights=[{id:'ae',flightNo:'AE',windowStart:'10:00',windowEnd:'11:00'},{id:'b',flightNo:'B200',windowStart:'12:00',windowEnd:'13:00'}];
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
    day:{serviceDate:'2063-08-24',title:'唯一当前班表验收',flights,roleNames:[role],roster:names,remarks:[],remarksReviewed:true,extraOccupancies:[],releasePolicy:'task',attendanceMode:'duty',
      roleConfigs:[{roleName:role,requiredCount:1,workMode:'timed'}],memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:[role]})),memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:flights.map(f=>({id:f.id+'-role',flightId:f.id,flightNo:f.flightNo,roleName:role,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'}))}});
  for(const r of s.configuration.roleConfigs)if(r.roleName!==role)await command('A','save-role',{...r,requiredCount:0});
  const simpleId=s.selectedPlanId;
  await command('A','solve',{},simpleId);await command('A','archive-only',{},simpleId);
  const before=await current(),archive=structuredClone(before.adopted);
  await refresh();await click('[data-view=flights]');
  await click('[data-edit-template=AE]');await input('#template-number','AE218');await input('#template-start','10:30');await input('#template-end','11:30');await mutate(()=>click('#save-flight-template'));
  p=await current();assert.equal(p.id,simpleId);assert.deepEqual(p.draft,before.draft);assert.deepEqual(p.adopted,archive);
  assert.equal(p.day.flights[0].flightNo,'AE218');assert.equal(p.day.flights[0].windowStart,'10:30');
  await click('[data-view=schedule]');
  assert.equal(await evaluate('!!document.querySelector("#cancel-preview")||!!document.querySelector("#view-formal")||!!document.querySelector("#adopt-draft")'),false);
  assert.equal(await evaluate('document.querySelector(".workspace-section, .wb-title").textContent.includes("草稿")'),false);
  const solveCurrent=async()=>{
    await evaluate('window.confirm=()=>true');await click('[data-view=schedule]');await click('#solve-draft');await until(()=>evaluate('!!document.querySelector("#confirm-prepare")'),'同日准备');
    assert.deepEqual(await evaluate("[...document.querySelectorAll('[data-prepare-flight]')].filter(e=>e.closest('tr').textContent.includes('AE')).map(e=>({text:e.closest('tr').cells[1].textContent,checked:e.checked}))"),[{text:'AE218',checked:true}]);
    await mutate(()=>click('#confirm-prepare'));await until(()=>evaluate('!document.querySelector("#confirm-prepare")'),'同日排班结束');
    const p=await current();assert.equal(p.id,simpleId);assert.equal(p.preview,null);assert.equal(p.valid,true,JSON.stringify(p.issues));assert.equal(p.draft.length,2);
    assert.ok(p.schedule.tasks.some(t=>t.start==='10:30'&&t.end==='11:30'));return p;
  };
  await solveCurrent();
  // Deliberately break the valid schedule; independent validation must flag it.
  p=await current();const broken=p.draft.map(a=>({...a,memberId:p.draft[0].memberId}));
  s=await command('A','assign',{assignments:broken},simpleId);p=s.plans[simpleId];
  assert.equal(p.valid,false);assert.ok(p.issues.some(i=>i.code==='member_without_flight'));
  await refresh();await solveCurrent();
  const exportBytes=await evaluate("fetch('/api/groups/A/workspace/configuration/export').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))");
  const count=Object.keys((await state('A')).plans).length;
  const imported=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(exportBytes)})}).then(r=>r.json())`);
  await command('A','import-complete-configuration',imported.payload);
  assert.equal((await current()).id,simpleId);assert.equal(Object.keys((await state('A')).plans).length,count);
  await refresh();await reload();await evaluate('window.confirm=()=>true');await solveCurrent();
  await click('[data-view=history]');assert.equal(await evaluate('document.querySelectorAll("[data-open-plan]").length'),0);
  assert.ok(await evaluate('document.querySelector(".history-day").textContent.includes("AE")'));
  await restoreBlank();
  const emptyPreview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(exportBytes)})}).then(r=>r.json())`);
  await command('A','import-complete-configuration',emptyPreview.payload);await refresh();await reload();await evaluate('window.confirm=()=>true');
  assert.deepEqual((await state('A')).flightLibrary.find(f=>f.flightNo==='AE218').previousFlightNos,['AE']);
  await solveCurrent();
  console.log('Current schedule: same-date rename, direct replan, validator, unique reimport, empty database and cloud reopen passed');
}
