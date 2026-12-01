import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

export async function dutyPersonnelAcceptance({state,command,evaluate,reload,call}) {
  const until=async(fn,label)=>{const end=Date.now()+30000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,60));}throw Error('等待人员轮值：'+label);};
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺少控件 '+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const value=(selector,value)=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  const mutate=async(fn)=>{const revision=(await state('A')).revision;await fn();await until(async()=>(await state('A')).revision>revision,'自动保存');};
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const names=['甲','乙','丙','丁'];
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
    day:{serviceDate:'2064-08-24',title:'人员资质与月度选人隔离验收',flights:[{id:'f',flightNo:'F1',windowStart:'18:00',windowEnd:'18:30'}],
      roleNames:['接机1'],roster:names,remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,
      roleConfigs:[{roleName:'接机1',requiredCount:4,workMode:'arrival',concurrent:false}],
      memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:['接机1']})),memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:[{id:'c',flightId:'f',flightNo:'F1',roleName:'接机1',rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'}]}});
  for(const role of s.configuration.roleConfigs)if(role.roleName!=='接机1')await command('A','save-role',{...role,requiredCount:0});
  s=await command('A','save-duty-settings',{...s.dutyRoster,anchorDate:'2064-08-24'});
  const ids=names.map(n=>s.people.find(p=>p.name===n).id),pid=s.selectedPlanId;
  const refresh=()=>evaluate(`(async()=>{for(const v of ['B','A']){const e=document.querySelector('#active-group');e.value=v;await e.onchange({target:e})}})()`);
  await refresh();await click('[data-view=config]');
  const qualifier=(id,field)=>`[data-person-qualification="${field}"][data-person-id="${id}"]`;
  for(const id of ids.slice(0,3))for(const field of ['dutyQualified','standbyQualified'])await mutate(()=>click(qualifier(id,field)));
  assert.deepEqual((await state('A')).dutyRoster.dutyMemberIds,ids.slice(0,3));
  assert.deepEqual((await state('A')).dutyRoster.standbyMemberIds,ids.slice(0,3));
  // A failed checkbox write must return to its saved value.
  await evaluate("window.__personDutyFetch=window.fetch;window.fetch=(input,options)=>String(input).includes('/workspace/command')&&String(options?.body).includes('save-person')?Promise.resolve(new Response(JSON.stringify({detail:'模拟人员资质保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.__personDutyFetch(input,options)");
  await click(qualifier(ids[3],'dutyQualified'));
  await until(()=>evaluate("document.querySelector('.app-message')?.textContent.includes('模拟人员资质保存失败')"),'失败回退');
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(qualifier(ids[3],'dutyQualified'))}).checked`),false);
  await evaluate('window.fetch=window.__personDutyFetch');
  await click(`[data-edit-person="${ids[3]}"]`);await click('#person-duty-qualified');await click('#person-standby-qualified');
  await mutate(()=>click('#save-person'));
  assert.deepEqual((await state('A')).dutyRoster.dutyMemberIds,ids);
  const checkReport=async()=>{
    await click('[data-view=statistics]');await value('#duty-month','2064-08');
    await until(()=>evaluate("!!document.querySelector('[data-duty-slot]')"),'月度轮值');
    await evaluate("document.querySelector('#duty-general-details').open=true");
    const date=await evaluate("document.querySelector('[data-duty-slot]').dataset.dutyDate");
    const field=slot=>`[data-duty-date="${date}"][data-duty-slot="${slot}"]`;
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(field('duty-0'))}).options.length`),5,'四名有资质人员均可选择');
    return field;
  };
  let field=await checkReport();
  const before=await evaluate(`Array.from(document.querySelectorAll('[data-duty-date="'+document.querySelector('[data-duty-slot]').dataset.dutyDate+'"]')).map(e=>e.value)`);
  assert.equal(new Set(before).size,4);
  assert.equal(await evaluate(`Array.from(document.querySelector(${JSON.stringify(field('standby-0'))}).options).some(o=>o.value===${JSON.stringify(before[0])})`),true,'同排值班与备勤可选后交换，后端复查资质');
  await mutate(()=>value(field('duty-0'),before[2]));
  await until(()=>evaluate(`document.querySelector(${JSON.stringify(field('duty-0'))})?.value===${JSON.stringify(before[2])}`),'交换后月表读取');
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(field('duty-0'))}).value`),before[2]);
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(field('standby-0'))}).value`),before[0],'同排人员交换且保存');
  // Rejected monthly write restores the displayed selection too.
  await evaluate("window.fetch=(input,options)=>String(input).includes('/workspace/command')&&String(options?.body).includes('update-duty-roster')?Promise.resolve(new Response(JSON.stringify({detail:'模拟轮值保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.__personDutyFetch(input,options)");
  await value(field('duty-0'),before[0]);
  await until(()=>evaluate("document.querySelector('.app-message')?.textContent.includes('模拟轮值保存失败')"),'轮值失败提示');
  await until(()=>evaluate(`document.querySelector(${JSON.stringify(field('duty-0'))})?.value===${JSON.stringify(before[2])}`),'轮值显示回退');
  await evaluate('window.fetch=window.__personDutyFetch');
  // Removing a qualification preserves explicit monthly edits and flags them.
  await click('[data-view=config]');await mutate(()=>click(qualifier(before[2],'dutyQualified')));
  field=await checkReport();
  assert.match(await evaluate("document.querySelector('#duty-report').textContent"),/无对应资质/);
  assert.match(await evaluate(`document.querySelector(${JSON.stringify(field('duty-0'))}).selectedOptions[0].textContent`),/需复核/);
  await click('[data-view=config]');await mutate(()=>click(qualifier(before[2],'dutyQualified')));
  // Anchor and evening settings still save without erasing the personnel checkboxes.
  await checkReport();await click('#duty-enabled');await mutate(()=>click('#save-duty-settings'));
  await click('#duty-enabled');await mutate(()=>click('#save-duty-settings'));
  assert.equal((await state('A')).dutyRoster.dutyMemberIds.length,4);
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    for(const view of ['config','statistics']){
      await click(`[data-view=${view}]`);
      await until(()=>evaluate(view==='config'?"!!document.querySelector('[data-person-qualification]')":"!!document.querySelector('[data-duty-slot]')"),'响应页面');
      await evaluate(view==='config'?"document.querySelector('#staff-config').open=true;document.querySelector('#staff-config').scrollIntoView()":"document.querySelector('#duty-general-details').open=true;document.querySelector('.duty-roster-table').scrollIntoView()");
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'窄屏表格在容器内滚动');
      const shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
      await writeFile(fileURLToPath(new URL(`../../.tmp/duty-personnel-${view}-${width}.png`,import.meta.url)),Buffer.from(shot.data,'base64'));
    }
  }
  await call('Emulation.clearDeviceMetricsOverride');
  s=await command('A','solve',{},pid);assert.equal(s.plans[pid].valid,true,JSON.stringify(s.plans[pid].issues));
  await command('A','adopt',{},pid);
  const expected=(await state('A')).dutyRoster;
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))`);
  s=await state('A');const groupsRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${groupsRevision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  await command('A','import-complete-configuration',preview.payload);
  const qualifiedNames=async key=>{const current=await state('A');return current.people.filter(p=>current.dutyRoster[key].includes(p.id)).map(p=>p.name).sort();};
  assert.deepEqual(await qualifiedNames('dutyMemberIds'),[...names].sort());
  assert.deepEqual(await qualifiedNames('standbyMemberIds'),[...names].sort());
  const imported=(await state('A')).dutyRoster;
  assert.equal(imported.overrides.length,expected.overrides.length);
  await refresh();await reload();
  assert.deepEqual((await state('A')).dutyRoster,imported,'云端保存、重登与重开保留实际名单');
  await checkReport();
  const current=await state('A');s=await command('A','solve',{},current.selectedPlanId);
  assert.equal(s.plans[s.selectedPlanId].valid,true,JSON.stringify(s.plans[s.selectedPlanId].issues));
  assert.deepEqual((await state('B')).people,[],'B组保持独立');
}
