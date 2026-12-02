import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

export async function dedicatedThresholdAcceptance({state,command,evaluate,reload,call}){
  await evaluate('window.confirm=()=>true');
  const until=async(fn,label)=>{const end=Date.now()+30000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,60));}throw Error('专岗阈值等待超时：'+label);};
  const click=selector=>evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw Error('缺少控件：'+${JSON.stringify(selector)});for(let p=el.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;el.click()})()`);
  const input=value=>evaluate(`(()=>{const el=document.querySelector('#dedicated-support-threshold');el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  const refresh=()=>evaluate("(async()=>{for(const name of ['B','A']){const el=document.querySelector('#active-group');el.value=name;await el.onchange({target:el})}})()");
  const mutate=async(fn)=>{const revision=(await state('A')).revision;await fn();await until(async()=> (await state('A')).revision>revision,'保存或排班');};
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  assert.equal((await state('A')).dedicatedSupportThreshold,2,'空设备默认2');
  const roles=['督导','核验'];
  const flights=[{id:'NEXT',flightNo:'NEXT',windowStart:'次日00:10',windowEnd:'次日01:10'},
    {id:'C',flightNo:'C',windowStart:'11:30',windowEnd:'12:30'},
    {id:'LATE',flightNo:'LATE',windowStart:'23:05',windowEnd:'次日00:05'},
    {id:'B',flightNo:'B',windowStart:'10:30',windowEnd:'12:00'},
    {id:'A',flightNo:'A',windowStart:'10:00',windowEnd:'11:00'}];
  let s=await command('A','import-complete-configuration',{dedicatedSupportThreshold:2,rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
    day:{serviceDate:'2063-08-24',title:'连续重叠专岗阈值验收',flights,roleNames:roles,roster:['甲','乙'],
      remarks:[],remarksReviewed:true,extraOccupancies:[],releasePolicy:'task',attendanceMode:'duty',
      roleConfigs:roles.map(roleName=>({roleName,requiredCount:0,workMode:'timed',exclusiveSameFlight:roleName==='督导',
        relativeTiming:{anchor:'arrival',offsetMinutes:roleName==='督导'?0:45,durationMinutes:roleName==='督导'?20:15}})),
      memberConfigs:[{memberName:'甲',eligibleRoleNames:roles},{memberName:'乙',eligibleRoleNames:['督导']}],memberAvailability:['甲','乙'].map(memberName=>({memberName,participating:true})),
      cells:flights.flatMap(f=>roles.map((roleName,index)=>({id:f.id+index,flightId:f.id,flightNo:f.flightNo,roleName,
        requiredCountOverride:f.id==='A'&&roleName==='督导'?2:Number(f.id==='B'&&roleName==='核验'),
        rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'})))}});
  const pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!roles.includes(role.roleName))await command('A','save-role',{...role,requiredCount:0});
  await refresh();await click('[data-view=rules]');
  assert.equal(await evaluate("document.querySelector('#dedicated-support-threshold').value"),'2');
  await input('3');
  const revision=(await state('A')).revision;
  await evaluate("window.__thresholdFetch=window.fetch;window.fetch=(input,options)=>String(input).includes('/workspace/command')&&String(options?.body).includes('save-rules')?Promise.resolve(new Response(JSON.stringify({detail:'模拟阈值保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.__thresholdFetch(input,options)");
  await click('#save-rules');
  await until(()=>evaluate("document.querySelector('.app-message')?.textContent.includes('模拟阈值保存失败')"),'失败提示');
  assert.equal((await state('A')).revision,revision);
  assert.equal((await state('A')).dedicatedSupportThreshold,2);
  assert.equal(await evaluate("document.querySelector('#dedicated-support-threshold').value"),'3','失败保留输入');
  await evaluate('window.fetch=window.__thresholdFetch');
  await input('-1');await click('#save-rules');assert.equal((await state('A')).revision,revision,'非法整数不能部分保存');
  await input('3');await mutate(()=>click('#save-rules'));
  await click('[data-view=schedule]');await click('#solve-draft');
  await until(()=>evaluate("!!document.querySelector('#confirm-prepare')"),'重排确认');
  await mutate(()=>click('#confirm-prepare'));
  s=await state('A');let p=s.plans[pid];
  assert.equal(p.dedicatedSupportThreshold,3);assert.equal(p.draft.length,2,'等于阈值继续保护');
  assert.equal(p.dedicatedOverlapProtection,true);
  const protectedTarget=p.schedule.tasks.find(t=>t.roleId==='核验');
  const protectedMember=s.people.find(m=>m.name==='甲').id;
  const protectedOptions=await evaluate(`fetch('/api/groups/A/workspace/candidates/${pid}/${encodeURIComponent(protectedTarget.id)}?slot=0').then(r=>r.json())`);
  assert.equal(protectedOptions.find(o=>o.id===protectedMember).available,false,'实际任务错开仍保护重叠航班专岗');
  s=await command('A','edit-slot',{taskId:protectedTarget.id,slot:0,memberId:protectedMember},pid);
  assert.ok(s.plans[pid].issues.some(i=>i.code==='dedicated_flight_overlap'));
  await command('A','undo-edit',{},pid);
  await command('A','archive-only',{},pid);
  const formal=structuredClone((await state('A')).plans[pid].adopted);
  await refresh();await click('[data-view=rules]');await input('2');await mutate(()=>click('#save-rules'));
  s=await state('A');assert.equal(s.plans[pid].dedicatedSupportThreshold,3,'保存配置不追改当前快照');
  assert.equal(s.plans[pid].configurationStatus.stale,true);
  await click('[data-view=schedule]');await click('#solve-draft');
  await until(()=>evaluate("!!document.querySelector('#confirm-prepare')"),'第二次重排确认');
  await mutate(()=>click('#confirm-prepare'));
  s=await state('A');p=s.plans[pid];
  assert.equal(p.valid,true,JSON.stringify(p.issues));assert.equal(p.draft.length,3,'连续三架组留一人后允许合法接续');
  assert.equal(p.dedicatedSupportRetention,true);
  assert.equal(p.dedicatedOverlapProtection,true);
  const headers=()=>evaluate("[...document.querySelectorAll('.wb-matrix thead .flight-number')].map(e=>e.textContent)");
  assert.deepEqual(await headers(),['A','B','C','LATE','NEXT'],'班表按保障开始时间排序，显式次日在当天晚班之后');
  await mutate(()=>click('#toggle-schedule-layout'));
  assert.deepEqual(await headers(),['A','B','C','LATE','NEXT'],'两种班表布局排序一致');
  await mutate(()=>click('#toggle-schedule-layout'));
  assert.equal(p.dedicatedSupportThreshold,2);assert.deepEqual(p.adopted,formal);
  const legal=structuredClone(p.draft),member=s.people.find(m=>m.name==='甲').id;
  const target=p.schedule.tasks.find(t=>t.roleId==='核验');
  await command('A','assign',{assignments:legal.filter(a=>a.taskId!==target.id)},pid);
  const options=await evaluate(`fetch('/api/groups/A/workspace/candidates/${pid}/${encodeURIComponent(target.id)}').then(r=>r.json())`);
  assert.ok(Array.isArray(options),JSON.stringify(options));
  assert.ok(options.some(o=>o.id===member&&o.available),'候选与自动结果一致');
  await command('A','assign',{assignments:legal},pid);
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))`);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  assert.equal(preview.payload.dedicatedSupportThreshold,2);
  s=await state('A');
  const rootRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${rootRevision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  const fresh=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  s=await command('A','import-complete-configuration',fresh.payload);
  await reload();
  s=await state('A');assert.equal(s.dedicatedSupportThreshold,2);
  s=await command('A','solve',{},s.selectedPlanId);p=s.plans[s.selectedPlanId];
  assert.equal(p.draft.length,3);assert.equal(p.valid,true,JSON.stringify(p.issues));
  assert.deepEqual(s.plans[pid].adopted,formal,'旧正式保持原快照和问题');
  await refresh();await click('[data-view=rules]');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<500});
    await click('#dedicated-support-rules summary');
    await evaluate("document.querySelector('#dedicated-support-rules').open=true;document.querySelector('#dedicated-support-threshold').scrollIntoView({block:'center'})");
    assert.equal(await evaluate("(()=>{const r=document.querySelector('#dedicated-support-threshold').getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1&&document.documentElement.scrollWidth<=innerWidth+1})()"),true);
    const shot=await call('Page.captureScreenshot',{format:'png'});
    await writeFile(fileURLToPath(new URL(`../../.tmp/threshold-${width}.png`,import.meta.url)),Buffer.from(shot.data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  // Three dedicated people may send two, so this distinguishes retention from
  // an accidental hard limit of only one outgoing person.
  const names=['甲','乙','丙'];
  const payload={dedicatedSupportThreshold:2,rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
    day:{serviceDate:'2063-08-25',title:'三名专岗留一人',flights,roleNames:roles,roster:names,
      strictTaskIntervals:true,remarks:[],remarksReviewed:true,extraOccupancies:[],releasePolicy:'task',attendanceMode:'duty',
      roleConfigs:roles.map(roleName=>({roleName,requiredCount:0,workMode:'timed',exclusiveSameFlight:roleName==='督导',
        relativeTiming:{anchor:'arrival',offsetMinutes:0,durationMinutes:20}})),
      memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:roles})),
      memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:flights.flatMap(f=>roles.map((roleName,index)=>({id:f.id+index,flightId:f.id,flightNo:f.flightNo,roleName,
        requiredCountOverride:f.id==='A'&&roleName==='督导'||f.id==='B'&&roleName==='核验'?3:0,
        rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'})))}};
  s=await command('A','import-complete-configuration',payload);
  s=await command('A','solve',{},s.selectedPlanId);p=s.plans[s.selectedPlanId];
  assert.equal(p.draft.length,5,'三名专岗留一人，另两人支援');
  assert.equal(p.dedicatedSupportRetention,true);
  const target3=p.schedule.tasks.find(t=>t.roleId==='核验');
  const outgoing=new Set(p.draft.filter(a=>a.taskId===target3.id).map(a=>a.memberId));
  assert.equal(outgoing.size,2);
  const staying=p.draft.find(a=>a.taskId!==target3.id&&!outgoing.has(a.memberId)).memberId;
  const blocked=await evaluate(`fetch('/api/groups/A/workspace/candidates/${p.id}/${encodeURIComponent(target3.id)}?slot=2').then(r=>r.json())`);
  assert.equal(blocked.find(o=>o.id===staying).available,false,'最后一名留守人不能抽走');
  s=await command('A','edit-slot',{taskId:target3.id,slot:2,memberId:staying},p.id);
  assert.ok(s.plans[p.id].issues.some(i=>i.code==='dedicated_support_retention'),'强填由最终校验标红');
  await command('A','undo-edit',{},p.id);
  await reload();s=await state('A');
  assert.equal(s.plans[p.id].draft.length,5);
  assert.equal(s.plans[p.id].dedicatedSupportRetention,true);
  assert.equal(s.plans[p.id].dedicatedOverlapProtection,true);
}
