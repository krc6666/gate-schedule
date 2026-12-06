import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

export async function dutyEveningAcceptance({state,command,evaluate,reload,call}) {
  const until=async(fn,label)=>{const end=Date.now()+30000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,70));}throw Error('等待值班岗位：'+label);};
  const click=selector=>evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw Error('缺少控件 '+${JSON.stringify(selector)});for(let p=el.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;el.click()})()`);
  const value=(selector,value)=>evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  const mutate=async(fn)=>{const revision=(await state('A')).revision;await fn();await until(async()=>(await state('A')).revision>revision,'保存');};
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const roles=['接机1','督导'],names=['甲','乙','丙','丁'];
  const flights=[{id:'a',flightNo:'F1',windowStart:'18:00',windowEnd:'18:30'}, {id:'b',flightNo:'F2',windowStart:'19:00',windowEnd:'19:30'}];
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
    balanceSettings:{flightCountGap:0,priorityEnabled:false,priorityRoleNames:[],priorityAdjustments:[]},
    day:{serviceDate:'2064-08-24',title:'值班晚间岗位隔离验收',flights,roleNames:roles,roster:names,
      remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,
      roleConfigs:roles.map(roleName=>({roleName,requiredCount:1,workMode:'arrival',concurrent:false})),
      memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:roles})),
      memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:flights.flatMap(f=>roles.map((roleName,i)=>({id:f.id+'-'+i,flightId:f.id,flightNo:f.flightNo,roleName,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'})))}});
  const pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!roles.includes(role.roleName))await command('A','save-role',{...role,requiredCount:0});
  const duty=s.people.find(p=>p.name==='甲').id;
  await command('A','save-duty-settings',{...s.dutyRoster,anchorDate:'2064-08-24',dutyMemberIds:[duty],standbyMemberIds:[]});
  await command('A','update-duty-roster',{date:'2064-08-24',slot:'duty-0',memberId:duty});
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
  const check=(s,flight,role=roles[0],memberId=duty)=>{
    const p=s.plans[s.selectedPlanId];assert.equal(p.valid,true,JSON.stringify(p.issues));
    const tasks=p.schedule.tasks.filter(t=>(!role||t.roleId===role)&&p.schedule.flights.find(f=>f.id===t.flightId)?.flightNo===flight);
    assert.equal(tasks.length,role?1:2,'核对目标航班与可用岗位身份');
    const actual=tasks.find(t=>p.draft.some(a=>a.taskId===t.id&&a.memberId===memberId));
    assert.ok(actual,'实际人员分配命中目标');
    assert.ok(p.message.includes(flight+'／'+actual.roleId),'提示反映实际岗位');
    assert.equal(p.draft.length,4,'两航班各两岗位均有实际人员');
    assert.equal(new Set(p.draft.map(a=>a.memberId)).size,4,'四名出勤均实际安排');
    assert.equal(p.draft.filter(a=>a.memberId===memberId).length,1,'备选不表示全部承担');
    console.log('Verified actual assignment: '+s.people.find(p=>p.id===memberId).name+' -> '+flight+' / '+actual.roleId);
  };
  s=await command('A','solve',{},pid);check(s,'F1');await command('A','adopt',{},pid);
  const formal=structuredClone((await state('A')).plans[pid].adopted);
  // Change both the flight and role, then keep the flight and change the role.
  await refresh();await value(`${row(0)} [data-duty-evening-flight]`,'F2');await value(`${row(0)} [data-duty-evening-role]`,roles[1]);
  await mutate(()=>click('#save-duty-settings'));
  await click('[data-view=schedule]');await click('#solve-draft');await until(()=>evaluate("!!document.querySelector('#confirm-prepare')"),'实际重排确认');
  await mutate(()=>click('#confirm-prepare'));
  await until(()=>evaluate("!document.querySelector('#confirm-prepare') && !!document.querySelector('#solve-draft') && !document.querySelector('#solve-draft').disabled"),'实际重排完成并关闭确认');
  s=await state('A');check(s,'F2',roles[1]);
  await refresh();await value(`${row(0)} [data-duty-evening-flight]`,'F1');await mutate(()=>click('#save-duty-settings'));
  s=await command('A','solve',{},pid);check(s,'F1',roles[1]);
  const secondDuty=s.people.find(p=>p.name==='乙').id;
  await command('A','save-person',{...s.people.find(p=>p.id===secondDuty),dutyQualified:true});
  await command('A','update-duty-roster',{date:'2064-08-24',slot:'duty',memberId:secondDuty});
  // This case changes the sole duty identity; slot two is tested separately below.
  await command('A','update-duty-roster',{date:'2064-08-24',slot:'duty-1',memberId:null});
  const changedDuty=await evaluate("fetch('/api/groups/A/duty-statistics?month=2064-08').then(r=>r.json())");
  assert.deepEqual(changedDuty.rows.find(r=>r.date==='2064-08-24').dutyMemberIds,[secondDuty,null]);
  s=await command('A','solve',{},pid);check(s,'F1',roles[1],secondDuty);
  await command('A','reset-duty-roster',{date:'2064-08-24'});
  // Reset the pool as well so the original duty identity is deterministic.
  await command('A','save-person',{...s.people.find(p=>p.id===secondDuty),dutyQualified:false});
  await command('A','update-duty-roster',{date:'2064-08-24',slot:'duty-0',memberId:duty});
  await refresh();await click(`${row(0)} [data-duty-evening-enabled]`);await mutate(()=>click('#save-duty-settings'));
  s=await command('A','solve',{},pid);check(s,'F2');
  await refresh();await value(`${row(1)} [data-duty-evening-role]`,'');
  assert.equal(await evaluate(`document.querySelector('${row(1)} [data-duty-evening-role]').selectedOptions[0].textContent`),'任意岗位（仅指定航班）');
  await mutate(()=>click('#save-duty-settings'));
  await click('[data-view=schedule]');await click('#solve-draft');await until(()=>evaluate("!!document.querySelector('#confirm-prepare')"),'任意岗位实际重排确认');
  await mutate(()=>click('#confirm-prepare'));
  await until(()=>evaluate("!document.querySelector('#confirm-prepare') && !!document.querySelector('#solve-draft') && !document.querySelector('#solve-draft').disabled"),'任意岗位实际重排完成');
  s=await state('A');check(s,'F2','');
  assert.equal(s.dutyRoster.eveningPreferences[1].roleName,'');
  // A concrete role can be selected again after using flight-only preference.
  await refresh();
  await value(`${row(1)} [data-duty-evening-role]`,roles[1]);await mutate(()=>click('#save-duty-settings'));
  s=await command('A','solve',{},pid);check(s,'F2',roles[1]);
  await refresh();await value(`${row(1)} [data-duty-evening-role]`,'');await value(`${row(1)} [data-duty-evening-flight]`,'F1');await mutate(()=>click('#save-duty-settings'));
  s=await command('A','solve',{},pid);check(s,'F1','');
  await refresh();await value(`${row(1)} [data-duty-evening-flight]`,'F2');await mutate(()=>click('#save-duty-settings'));
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))`);
  s=await state('A');const groupsRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${groupsRevision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  const decoded=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  await command('A','import-complete-configuration',decoded.payload);await reload();await evaluate('window.confirm=()=>true');
  s=await state('A');assert.equal(s.dutyRoster.eveningPreferences[1].roleName,'');
  s=await command('A','solve',{},s.selectedPlanId);check(s,'F2','');
  assert.deepEqual(s.plans[pid].adopted,formal,'旧正式保持');
  await refresh();await click(`${row(1)} [data-duty-evening-delete]`);await click(`${row(0)} [data-duty-evening-delete]`);await mutate(()=>click('#save-duty-settings'));
  assert.deepEqual((await state('A')).dutyRoster.eveningPreferences,[]);
  // Both duty members must get actual evening work, in the real scheduling flow.
  s=await state('A');
  const pair=[duty,secondDuty];
  await command('A','save-duty-settings',{...s.dutyRoster,dutyMemberIds:pair,
    eveningPreferences:[{flightNo:'F2',roleName:'',enabled:true}],
    secondEveningPreferences:[{flightNo:'F2',roleName:'',enabled:true}]});
  await command('A','update-duty-roster',{date:'2064-08-24',slot:'duty-1',memberId:secondDuty});
  await refresh();await click('[data-view=schedule]');await click('#solve-draft');
  await until(()=>evaluate("!!document.querySelector('#confirm-prepare')"),'双人留守实际重排确认');
  await mutate(()=>click('#confirm-prepare'));
  await until(()=>evaluate("!document.querySelector('#confirm-prepare') && !!document.querySelector('#solve-draft') && !document.querySelector('#solve-draft').disabled"),'双人留守实际重排完成');
  s=await state('A');
  for(const identity of pair){
    check(s,'F2','',identity);
    const name=s.people.find(p=>p.id===identity).name;
    assert.ok(s.plans[pid].message.includes(name+'已优先安排'),'两名值班分别反馈留守结果');
  }
  const projection=await evaluate("fetch('/api/groups/A/duty-statistics?month=2064-08').then(r=>r.json())");
  assert.deepEqual(new Set(projection.rows.find(r=>r.date==='2064-08-24').dutyMemberIds),new Set(pair));
  s=await command('A','adopt',{},pid);
  assert.deepEqual(new Set(s.plans[pid].adopted.dutyMemberIds),new Set(pair),'新归档保留两名值班');
  const previousFormal=structuredClone(s.plans[pid].adopted),otherGroup=structuredClone(await state('B'));
  // Each position now edits and consumes its own ordered alternatives.
  await command('A','save-duty-settings',{...s.dutyRoster,eveningPreferences:[],secondEveningPreferences:[]});
  await command('A','update-duty-roster',{date:'2064-08-24',slot:'duty-0',memberId:pair[0]});
  await command('A','update-duty-roster',{date:'2064-08-24',slot:'duty-1',memberId:pair[1]});
  await refresh();
  const slotRow=(slot,i)=>`[data-duty-position="${slot}"] [data-duty-evening-row="${i}"]`;
  const addSlot=async(slot,flight,role)=>{
    await click(slot===1?'#add-duty-evening':'#add-duty-evening-2');
    const i=await evaluate(`document.querySelectorAll('[data-duty-position="${slot}"] [data-duty-evening-row]').length-1`);
    await value(`${slotRow(slot,i)} [data-duty-evening-flight]`,flight);
    await value(`${slotRow(slot,i)} [data-duty-evening-role]`,role);
  };
  const first=[{flightNo:'F1',roleName:roles[0],enabled:true},{flightNo:'F2',roleName:roles[1],enabled:true}];
  const second=[{flightNo:'F2',roleName:roles[1],enabled:true},{flightNo:'F1',roleName:roles[0],enabled:true}];
  await addSlot(1,'F1',roles[0]);await addSlot(1,'F2',roles[1]);
  await addSlot(2,'F1',roles[0]);await addSlot(2,'F2',roles[1]);
  await click(`${slotRow(2,1)} [data-duty-evening-up]`);
  assert.equal(await evaluate(`document.querySelector('${slotRow(1,0)} [data-duty-evening-flight]').value`),'F1','2号调序不能修改1号');
  await click(`${slotRow(2,0)} [data-duty-evening-down]`);await click(`${slotRow(2,1)} [data-duty-evening-up]`);
  await click(`${slotRow(2,0)} [data-duty-evening-enabled]`);await click(`${slotRow(2,0)} [data-duty-evening-enabled]`);
  await addSlot(2,'ABSENT',roles[0]);await click(`${slotRow(2,2)} [data-duty-evening-delete]`);
  const beforeFailure=(await state('A')).revision;
  await evaluate("window.__dutyFetch=window.fetch;window.fetch=(input,options)=>String(input).includes('/workspace/command')&&String(options?.body).includes('save-duty-settings')?Promise.resolve(new Response(JSON.stringify({detail:'模拟独立顺序保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.__dutyFetch(input,options)");
  await click('#save-duty-settings');await until(()=>evaluate("document.querySelector('.app-message')?.textContent.includes('模拟独立顺序保存失败')"),'两套顺序失败保留');
  assert.equal((await state('A')).revision,beforeFailure);
  assert.equal(await evaluate("document.querySelectorAll('[data-duty-position=\"2\"] [data-duty-evening-row]').length"),2);
  await evaluate('window.fetch=window.__dutyFetch');await mutate(()=>click('#save-duty-settings'));
  s=await state('A');assert.deepEqual(s.dutyRoster.eveningPreferences,first);assert.deepEqual(s.dutyRoster.secondEveningPreferences,second);
  assert.deepEqual(s.plans[pid].adopted,previousFormal,'保存不同顺序不改旧正式');
  assert.deepEqual(await state('B'),otherGroup,'只保存A组两套顺序不写B组');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await evaluate("document.querySelector('#duty-qualification-settings').open=true;document.querySelector('[data-duty-position=\"2\"]').scrollIntoView({block:'center'})");
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'双套顺序不能撑宽页面');
    assert.equal(await evaluate("[...document.querySelectorAll('#duty-evening-settings input,#duty-evening-settings select,#duty-evening-settings button')].every(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1})"),true,'两套顺序宽窄屏均可操作');
    const shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
    await writeFile(fileURLToPath(new URL(`../../.tmp/duty-slots-${width}.png`,import.meta.url)),Buffer.from(shot.data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  const reschedule=async()=>{
    await click('[data-view=schedule]');await click('#solve-draft');
    await until(()=>evaluate("!!document.querySelector('#confirm-prepare')"),'独立顺序重排确认');
    await mutate(()=>click('#confirm-prepare'));
    await until(()=>evaluate("!document.querySelector('#confirm-prepare') && !!document.querySelector('#solve-draft') && !document.querySelector('#solve-draft').disabled"),'独立顺序实际排班');
    return state('A');
  };
  s=await reschedule();check(s,'F1',roles[0],pair[0]);check(s,'F2',roles[1],pair[1]);
  assert.ok(s.plans[pid].message.includes('值班1号'));assert.ok(s.plans[pid].message.includes('值班2号'));
  // A single swap changes people, not either position's preference list.
  await command('A','update-duty-roster',{date:'2064-08-24',slot:'duty-0',memberId:pair[1]});
  s=await command('A','solve',{},pid);check(s,'F1',roles[0],pair[1]);check(s,'F2',roles[1],pair[0]);
  const slotBytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))`);
  const slotRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${slotRevision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  const slotDecoded=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(slotBytes)})}).then(r=>r.json())`);
  assert.deepEqual(slotDecoded.payload.dutyRoster.eveningPreferences,first);
  assert.deepEqual(slotDecoded.payload.dutyRoster.secondEveningPreferences,second);
  await command('A','import-complete-configuration',slotDecoded.payload);await refresh();await reload();await evaluate('window.confirm=()=>true');
  await click('[data-view=statistics]');
  assert.equal(await evaluate(`document.querySelector('${slotRow(2,0)} [data-duty-evening-flight]').value`),'F2','云重登重新显示2号顺序');
  s=await reschedule();check(s,'F1',roles[0],pair[1]);check(s,'F2',roles[1],pair[0]);
  assert.deepEqual(s.plans[pid].adopted,previousFormal);
  // Complete restore/import updates shared template revision tokens, not B's facts.
  const facts=source=>{const result=structuredClone(source);delete result.revision;delete result.priorityStatistics.revision;return result;};
  assert.deepEqual(facts(await state('B')),facts(otherGroup),'迁移后另一组所有业务资料保持');
  // Turning off position two must not silently inherit position one's list.
  await click('[data-view=statistics]');
  await click(`${slotRow(2,1)} [data-duty-evening-delete]`);await click(`${slotRow(2,0)} [data-duty-evening-delete]`);
  await mutate(()=>click('#save-duty-settings'));
  s=await state('A');assert.deepEqual(s.dutyRoster.secondEveningPreferences,[]);assert.deepEqual(s.dutyRoster.eveningPreferences,first);
  await refresh();assert.equal(await evaluate("document.querySelectorAll('[data-duty-position=\"2\"] [data-duty-evening-row]').length"),0);
  console.log('Independent duty slots: opposite orders, controls and failed-save retention, both actual assignments, swapped people, Excel empty import, cloud reopen, old formal and group isolation passed.');
  console.log('Duty evening: exact/any role and flight changes, real reschedule button, changed duty identity, fallback, Excel empty import and cloud reopen passed.');
}
