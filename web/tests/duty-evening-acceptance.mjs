import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

export async function dutyEveningAcceptance({state,command,evaluate,reload,call}) {
  const until=async(fn,label)=>{const end=Date.now()+30000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,70));}throw Error('等待值班岗位：'+label);};
  const click=selector=>evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw Error('缺少控件 '+${JSON.stringify(selector)});for(let p=el.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;el.click()})()`);
  const value=(selector,value)=>evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  const mutate=async(fn)=>{const revision=(await state('A')).revision;await fn();await until(async()=>(await state('A')).revision>revision,'保存');};
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const roles=['接机1'],names=['甲','乙'];
  const flights=[{id:'a',flightNo:'F1',windowStart:'18:00',windowEnd:'18:30'}, {id:'b',flightNo:'F2',windowStart:'19:00',windowEnd:'19:30'}];
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
    balanceSettings:{flightCountGap:0,priorityEnabled:false,priorityRoleNames:[],priorityAdjustments:[]},
    day:{serviceDate:'2064-08-24',title:'值班晚间岗位隔离验收',flights,roleNames:roles,roster:names,
      remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,
      roleConfigs:[{roleName:roles[0],requiredCount:1,workMode:'arrival',concurrent:false}],
      memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:roles})),
      memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:flights.map(f=>({id:f.id,flightId:f.id,flightNo:f.flightNo,roleName:roles[0],rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'}))}});
  const pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!roles.includes(role.roleName))await command('A','save-role',{...role,requiredCount:0});
  const duty=s.people.find(p=>p.name==='甲').id;
  await command('A','save-duty-settings',{...s.dutyRoster,anchorDate:'2064-08-24',dutyMemberIds:[duty],standbyMemberIds:[]});
  const refresh=async()=>{await evaluate(`(async()=>{for(const v of ['B','A']){const e=document.querySelector('#active-group');e.value=v;await e.onchange({target:e})}})()`);await click('[data-view=statistics]');};
  await refresh();
  const row=i=>`[data-duty-evening-row="${i}"]`;
  const add=async flight=>{await click('#add-duty-evening');const i=await evaluate("document.querySelectorAll('[data-duty-evening-row]').length-1");await value(`${row(i)} [data-duty-evening-flight]`,flight);await value(`${row(i)} [data-duty-evening-role]`,roles[0]);};
  await add('f1');await add('F2');
  await click(`${row(1)} [data-duty-evening-up]`);
  assert.equal(await evaluate(`document.querySelector('${row(0)} [data-duty-evening-flight]').value`),'F2');
  await click(`${row(0)} [data-duty-evening-down]`);
  await evaluate("window.__dutyFetch=window.fetch;window.fetch=(input,options)=>String(input).includes('/workspace/command')&&String(options?.body).includes('save-duty-settings')?Promise.resolve(new Response(JSON.stringify({detail:'模拟轮值保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.__dutyFetch(input,options)");
  await click('#save-duty-settings');await until(()=>evaluate("document.querySelector('.app-message')?.textContent.includes('模拟轮值保存失败')"),'失败提示');
  assert.equal(await evaluate("document.querySelectorAll('[data-duty-evening-row]').length"),2,'保存失败保留草稿');
  await evaluate('window.fetch=window.__dutyFetch');await mutate(()=>click('#save-duty-settings'));
  const prefs=[{flightNo:'F1',roleName:roles[0],enabled:true},{flightNo:'F2',roleName:roles[0],enabled:true}];
  assert.deepEqual((await state('A')).dutyRoster.eveningPreferences,prefs);
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await evaluate("document.querySelector('#duty-qualification-settings').open=true;document.querySelector('#duty-evening-settings').scrollIntoView({block:'center'})");
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true);
    assert.equal(await evaluate("[...document.querySelectorAll('#duty-evening-settings input,#duty-evening-settings select,#duty-evening-settings button')].every(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1})"),true,'宽窄屏控件可操作');
    const shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
    await writeFile(fileURLToPath(new URL(`../../.tmp/duty-evening-${width}.png`,import.meta.url)),Buffer.from(shot.data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  const check=(s,flight)=>{const p=s.plans[s.selectedPlanId];assert.equal(p.valid,true,JSON.stringify(p.issues));assert.match(p.message,new RegExp('值班晚间岗位：甲已优先安排'+flight));const task=p.schedule.tasks.find(t=>p.schedule.flights.find(f=>f.id===t.flightId)?.flightNo===flight);assert.ok(task);assert.ok(p.draft.some(a=>a.taskId===task.id&&a.memberId===duty),'实际分配到所选航班岗位');assert.equal(p.draft.filter(a=>a.memberId===duty).length,1,'备选不表示全部承担');};
  s=await command('A','solve',{},pid);check(s,'F1');await command('A','adopt',{},pid);
  const formal=structuredClone((await state('A')).plans[pid].adopted);
  await refresh();await click(`${row(0)} [data-duty-evening-enabled]`);await mutate(()=>click('#save-duty-settings'));
  s=await command('A','solve',{},pid);check(s,'F2');
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))`);
  s=await state('A');const groupsRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${groupsRevision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  const decoded=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  await command('A','import-complete-configuration',decoded.payload);await reload();await evaluate('window.confirm=()=>true');
  s=await state('A');s=await command('A','solve',{},s.selectedPlanId);check(s,'F2');
  assert.deepEqual(s.plans[pid].adopted,formal,'旧正式保持');
  await refresh();await click(`${row(1)} [data-duty-evening-delete]`);await click(`${row(0)} [data-duty-evening-delete]`);await mutate(()=>click('#save-duty-settings'));
  assert.deepEqual((await state('A')).dutyRoster.eveningPreferences,[]);
  console.log('Duty evening: edit/reorder/disable/delete, save failure retention, both widths, actual preferred assignments, Excel empty import and cloud reopen passed.');
}
