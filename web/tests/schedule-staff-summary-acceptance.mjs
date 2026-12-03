import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function scheduleStaffSummaryAcceptance({state,command,evaluate,reload,call,directory}) {
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const until=async(fn,label)=>{const end=Date.now()+25000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error(label);};
  const click=selector=>evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const refresh=async()=>{await evaluate("(async()=>{for(const v of ['B','A']){const e=document.querySelector('#active-group');e.value=v;await e.onchange({target:e})}})()");await click('[data-view=schedule]');};
  const read=()=>evaluate("[...document.querySelectorAll('#schedule-staff-summary p')].map(e=>e.textContent)");
  const initial=['上午无航班人员（4人）：李四、王五、赵六、陈七','下午无航班人员（3人）：张三、赵六、陈七','半休人员（1人）：王五（勾选航班：F2）'];
  const names=['张三','李四','王五','赵六','陈七','周八'],role='登机核验';
  const flights=['10:00','12:00','14:00','18:00','次日01:00'].map((windowStart,i)=>({id:`f${i}`,flightNo:`F${i}`,windowStart,windowEnd:['10:30','12:30','14:30','18:30','次日01:30'][i]}));
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],peopleTeamLeaders:Object.fromEntries(names.map(n=>[n,false])),day:{serviceDate:'2064-08-24',title:'班表三行统计',flights,roleNames:[role],roster:names,remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,roleConfigs:[{roleName:role,requiredCount:1,workMode:'timed',concurrent:false}],memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:[role]})),memberAvailability:names.map(memberName=>({memberName,participating:true,...(memberName==='王五'?{halfRest:'selected-flights',workFlightNos:['F2']}:{})})),cells:flights.map((f,i)=>({id:`c${i}`,flightId:f.id,flightNo:f.flightNo,roleName:role,workStart:f.windowStart,workEnd:f.windowEnd,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'}))}});
  const pid=s.selectedPlanId;
  for(const r of s.configuration.roleConfigs)if(r.roleName!==role)await command('A','save-role',{...r,requiredCount:0});
  for(let i=0;i<5;i++)await command('A','edit-cell',{cellId:`c${i}`,text:names[i]},pid);
  await command('A','adopt',{},pid);
  await refresh();assert.deepEqual(await read(),initial);
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});await refresh();
    assert.deepEqual(await read(),initial);
    const layout=await evaluate("(()=>{const board=document.querySelector('.schedule-board-layout'),summary=document.querySelector('#schedule-staff-summary'),r=summary.getBoundingClientRect();return{next:board.nextElementSibling===summary,overflow:document.documentElement.scrollWidth>innerWidth+1,fit:r.left>=0&&r.right<=innerWidth+1}})()");
    assert.deepEqual(layout,{next:true,overflow:false,fit:true});
    await evaluate("document.querySelector('#schedule-staff-summary').scrollIntoView({block:'center'})");
    await writeFile(join(directory,`staff-summary-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  await command('A','edit-cell',{cellId:'c0',text:'李四'},pid);await refresh();
  assert.deepEqual(await read(),['上午无航班人员（3人）：王五、赵六、陈七','下午无航班人员（2人）：赵六、陈七',initial[2]]);
  assert.deepEqual((await state('A')).formalRelaxedShiftSummary.morningFree.map(p=>p.memberName),['李四','王五','赵六','陈七']);
  await click('#undo-move');await until(async()=>JSON.stringify(await read())===JSON.stringify(initial),'撤销后统计恢复');
  await click('[data-cell-id="c0"] [data-clear-position]');
  await until(async()=> (await read())[1]==='下午无航班人员（2人）：赵六、陈七','页面清空后统计更新');
  await click('#undo-move');await until(async()=>JSON.stringify(await read())===JSON.stringify(initial),'页面撤销恢复');
  await command('A','new-plan',{serviceDate:'2064-08-26'});await refresh();
  assert.deepEqual(await read(),['上午无航班人员（0人）：无','下午无航班人员（0人）：无','半休人员（0人）：无']);
  await evaluate("(async()=>{const e=document.querySelector('#service-date');e.value='2064-08-24';await e.onchange({target:e})})()");assert.deepEqual(await read(),initial);
  await command('B','new-plan',{serviceDate:'2064-08-24'});
  await evaluate("(async()=>{const e=document.querySelector('#active-group');e.value='B';await e.onchange({target:e})})()");
  assert.ok((await read()).every(s=>s.includes('（0人）：无')));
  await refresh();assert.deepEqual(await read(),initial);
  // Verify the independent expected roster detects missing and wrong names.
  await evaluate("document.querySelector('[data-staff-summary=morning]').textContent='上午无航班人员（4人）：张三、王五、赵六、陈七'");
  assert.throws(()=>assert.deepEqual(['上午无航班人员（4人）：张三、王五、赵六、陈七',...initial.slice(1)],initial));
  assert.notDeepEqual(await read(),initial);await refresh();assert.deepEqual(await read(),initial);
  // The flight starts before noon, while both boarding workers start after
  // noon: neither is "morning free". This differs from the original fixture.
  const morningNames=['合成甲','乙乙','张三'];
  const crossing=[{id:'ke',flightNo:'KE0166',windowStart:'11:35',windowEnd:'12:50'},
    {id:'pm',flightNo:'MF8683',windowStart:'15:40',windowEnd:'16:40'}];
  s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
    peopleTeamLeaders:Object.fromEntries(morningNames.map(n=>[n,false])),day:{serviceDate:'2064-08-26',title:'上午航班午后登机',
      flights:crossing,roleNames:[role],roster:morningNames,remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',
      releasePolicy:'task',transitionMinutes:0,roleConfigs:[{roleName:role,requiredCount:1,workMode:'timed',concurrent:false}],
      memberConfigs:morningNames.map(memberName=>({memberName,eligibleRoleNames:[role]})),
      memberAvailability:morningNames.map(memberName=>({memberName,participating:true})),
      cells:crossing.map((f,i)=>({id:`cross${i}`,flightId:f.id,flightNo:f.flightNo,roleName:role,
        workStart:i===0?'12:10':'15:40',workEnd:f.windowEnd,requiredCountOverride:i===0?2:1,
        rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'}))}});
  const crossingPid=s.selectedPlanId;
  for(const r of s.configuration.roleConfigs)if(r.roleName!==role)await command('A','save-role',{...r,requiredCount:0});
  await command('A','edit-cell',{cellId:'cross0',text:'合成甲 / 乙乙'},crossingPid);
  await command('A','edit-cell',{cellId:'cross1',text:'张三'},crossingPid);
  await command('A','adopt',{},crossingPid);await refresh();
  const expected='上午无航班人员（1人）：张三';
  assert.equal((await read())[0],expected);
  const record=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const formal=record.groups.A.plans[crossingPid].adopted;
  const beforeDraft=(await state('A')).plans[crossingPid].draft;
  const report=await evaluate("fetch('/api/groups/A/relaxed-shift-statistics?month=2064-08').then(r=>r.json())");
  for(const name of ['合成甲','乙乙'])assert.equal(report.rows.find(r=>r.memberName===name).morningFreeCount,0);
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});await refresh();
    assert.equal((await read())[0],expected);
    await evaluate("document.querySelector('#schedule-staff-summary').scrollIntoView({block:'center'})");
    await writeFile(join(directory,`morning-flight-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  assert.deepEqual((await state('A')).plans[crossingPid].draft,beforeDraft,'查看纠正后的名单不改变安排');
  await command('A','edit-cell',{cellId:'cross0',text:'张三 / 乙乙'},crossingPid);await refresh();
  assert.equal((await read())[0],'上午无航班人员（0人）：无');
  assert.deepEqual((await state('A')).formalRelaxedShiftSummary.morningFree.map(p=>p.memberName),['张三']);
  await click('#undo-move');await until(async()=>(await read())[0]===expected,'午后登机撤销后上午名单恢复');
  // Export and restore into an empty group workspace, then reload the same
  // actual assignments. Imports do not need a re-solve to correct the list.
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${crossingPid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  await writeFile(join(directory,'morning-flight-configuration.xlsx'),Buffer.from(bytes,'base64'));
  s=await state('A');const rootRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${rootRevision}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  await command('A','import-complete-configuration',preview.payload);await refresh();assert.equal((await read())[0],expected);
  await reload();await click('[data-view=schedule]');assert.equal((await read())[0],expected);
  assert.deepEqual((await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())")).groups.A.plans[crossingPid].adopted,formal);
  assert.deepEqual((await state('A')).plans[crossingPid].draft,beforeDraft,'空库导入和重开保持原安排，无需重排');
  await evaluate("(async()=>{const e=document.querySelector('#service-date');e.value='2064-08-24';await e.onchange({target:e})})()");
  assert.deepEqual(await read(),initial,'原有日期的三行和半休快照同样在重开后保持');
  await evaluate("(async()=>{const e=document.querySelector('#service-date');e.value='2064-08-26';await e.onchange({target:e})})()");
  assert.equal((await read())[0],expected);
  console.log('班表三行：上午航班午后岗位、月报、实际任务时段/边界/跨日/零任务、半休航班、手调/清空/撤销、日期/A/B、Excel空库导入/模拟云重开、宽窄屏及故意错人检出通过；'+directory);
}
