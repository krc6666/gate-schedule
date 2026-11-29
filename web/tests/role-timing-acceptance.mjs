import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

// Exercises the same Python/WASM worker and controls used by dev.py, with an
// isolated cloud account or empty browser storage supplied by the harness.
export async function roleTimingAcceptance({state,command,evaluate,reload,call}){
  await evaluate('window.confirm=()=>true');
  const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const until=async(fn,label)=>{const end=Date.now()+30000;while(Date.now()<end){const result=await fn();if(result)return result;await pause(60);}throw Error('岗位时间等待超时：'+label);};
  const click=selector=>evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw Error('缺少岗位时间控件');for(let p=el.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;el.click()})()`);
  const value=(selector,value)=>evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  const current=async()=>{const s=await state('A');return s.plans[s.selectedPlanId];};
  const mutate=async(action)=>{const revision=(await state('A')).revision;await action();await until(async()=> (await state('A')).revision>revision,'保存设置');};
  const flights=[{id:'A',flightNo:'A100',windowStart:'10:00',windowEnd:'11:30'},
    {id:'B',flightNo:'B200',windowStart:'10:30',windowEnd:'12:00'}];
  const roles=['接机1','登机主验','登机核验'],names=['甲','乙'];
  const preferences=[{flightNo:'*',arrivalRole:roles[0],boardingRoles:roles.slice(1),
    targetFlightScopes:Object.fromEntries(roles.slice(1).map(role=>[role,'later-overlap'])),enabled:true,ordered:true}];
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,
    handoffPreferences:preferences,workRules:{pairs:[],baggage:[],separationGroups:[
      {id:'boarding',name:'同航班登机分人',flightNo:'*',roles:roles.slice(1),enabled:true}]},
    day:{serviceDate:'2063-08-24',title:'岗位时间接续验收',flights,roleNames:roles,roster:names,
      remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:5,
      roleConfigs:roles.map((roleName,index)=>({roleName,requiredCount:0,workMode:index===0?'arrival':'boarding',concurrent:false})),
      memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:roles})),
      memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:flights.flatMap(f=>roles.map(roleName=>({id:f.id+roleName,flightId:f.id,flightNo:f.flightNo,roleName,
        rawValue:'',internalNames:[],externalLabels:[],semantics:'empty',
        requiredCountOverride:Number(f.id==='A'?roleName===roles[0]:roleName!==roles[0])})))}});
  const pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!roles.includes(role.roleName))await command('A','save-role',{...role,requiredCount:0});
  s=await command('A','solve',{},pid);
  assert.equal(s.plans[pid].day.strictTaskIntervals,true);
  assert.ok(s.plans[pid].issues.some(issue=>issue.code==='coverage_shortfall'),'无时段不能放行整段重叠');
  await evaluate(`(async()=>{for(const name of ['B','A']){const el=document.querySelector('#active-group');el.value=name;await el.onchange({target:el})}})()`);
  await click('[data-view=config]');
  assert.equal(await evaluate('[...document.querySelectorAll("[data-role-time-start]")].every(el=>el.value==="0")'),true,'未设置的开始统一默认0');
  await value(`[data-role-time-end="${roles[0]}"]`,'40');
  assert.equal(await evaluate('document.querySelectorAll("#save-role-timings").length'),1);
  assert.equal(await evaluate('document.querySelectorAll("[data-save-role-timing]").length'),0);
  await mutate(()=>click('#save-role-timings'));
  assert.equal((await state('A')).configuration.roleConfigs.find(r=>r.roleName===roles[0]).relativeTiming.offsetMinutes,0,'只填结束按默认开始0保存，其他完整航班行不阻止保存');
  const beforeIncomplete=(await state('A')).revision;
  await value(`[data-role-time-end="${roles[0]}"]`,'0');
  await click('#save-role-timings');
  assert.equal((await state('A')).revision,beforeIncomplete,'结束不晚于开始才拒绝整批保存');
  for(const [role,start,end] of [[roles[0],0,40],[roles[1],0,15],[roles[2],15,30]]){
    await value(`[data-role-time-start="${role}"]`,String(start));
    await value(`[data-role-time-end="${role}"]`,String(end));
  }
  assert.equal((await state('A')).revision,beforeIncomplete,'连续修改多个岗位均不提前写入');
  await click('[data-view=rules]');await until(()=>evaluate('!!document.querySelector("#leave-stay")'),'未保存离开保护');
  await click('#leave-stay');
  assert.equal(await evaluate(`document.querySelector('[data-role-time-end="${roles[2]}"]').value`),'30','取消离开保留所有输入');
  await evaluate("window.__timingFetch=window.fetch;window.fetch=(input,options)=>String(input).includes('/workspace/command')&&String(options?.body).includes('save-role-timings')?Promise.resolve(new Response(JSON.stringify({detail:'模拟岗位时间保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.__timingFetch(input,options)");
  await click('#save-role-timings');
  await until(()=>evaluate('document.querySelector(".app-message")?.textContent.includes("模拟岗位时间保存失败")'),'保存失败提示');
  assert.equal((await state('A')).revision,beforeIncomplete);
  assert.equal(await evaluate(`document.querySelector('[data-role-time-end="${roles[2]}"]').value`),'30','保存失败保留全部草稿');
  await evaluate('window.fetch=window.__timingFetch');
  await mutate(()=>click('#save-role-timings'));
  assert.equal((await state('A')).revision,beforeIncomplete+1,'三个岗位只提交一次');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<500});
    await evaluate('document.querySelector("[data-role-time-start]").scrollIntoView({block:"center"})');
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'岗位时间表不撑宽页面');
    assert.equal(await evaluate('[...document.querySelectorAll(".role-timing-table input,.role-timing-table button")].every(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1})'),true,'起止与按钮均在屏内');
    const screenshot=await call('Page.captureScreenshot',{format:'png'});
    await writeFile(fileURLToPath(new URL(`../../.tmp/role-time-${width}.png`,import.meta.url)),Buffer.from(screenshot.data,'base64'));
    await evaluate('document.querySelector("#save-role-timings").scrollIntoView({block:"center"})');
    assert.equal(await evaluate('(()=>{const r=document.querySelector("#save-role-timings").getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight})()'),true,'统一保存按钮可见');
    const saveScreenshot=await call('Page.captureScreenshot',{format:'png'});
    await writeFile(fileURLToPath(new URL(`../../.tmp/role-batch-save-${width}.png`,import.meta.url)),Buffer.from(saveScreenshot.data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  await mutate(()=>click('#apply-config'));
  await click('[data-view=schedule]');await click('#solve-draft');
  await until(()=>evaluate('!!document.querySelector("#confirm-prepare")'),'准备窗口');
  await mutate(()=>click('#confirm-prepare'));
  let plan=await current();assert.equal(plan.valid,true,JSON.stringify(plan.issues));
  const task=role=>plan.schedule.tasks.find(t=>t.roleId===role);
  const owner=role=>plan.draft.find(a=>a.taskId===task(role).id).memberId;
  assert.deepEqual([task(roles[0]).start,task(roles[0]).end],['10:00','10:40']);
  assert.deepEqual([task(roles[2]).start,task(roles[2]).end],['10:45','11:00']);
  assert.notEqual(owner(roles[0]),owner(roles[1]),'首选时间冲突');
  assert.equal(owner(roles[0]),owner(roles[2]),'保留可行备选的优先级');
  const legal=structuredClone(plan.draft);
  s=await command('A','assign',{assignments:legal.map(a=>a.taskId===task(roles[1]).id?{...a,memberId:owner(roles[0])}:a)},pid);
  assert.ok(s.plans[pid].issues.some(i=>i.code==='overlap'),'后置人工破坏必须检出');
  await command('A','assign',{assignments:legal},pid);
  await command('A','adopt',{},pid);
  const formal=structuredClone((await current()).adopted);
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))`);
  const decoded=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  assert.equal(decoded.payload.day.roleConfigs.find(r=>r.roleName===roles[2]).relativeTiming.offsetMinutes,15);
  s=await state('A');
  const groupsRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  const restored=await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${groupsRevision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`);
  assert.equal(restored,200);
  assert.equal((await state('A')).people.length,0,'迁移前为空库');
  const fresh=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  s=await command('A','import-complete-configuration',fresh.payload);
  await reload();
  await evaluate('window.confirm=()=>true');
  s=await state('A');
  assert.deepEqual(s.configuration.roleConfigs.find(r=>r.roleName===roles[2]).relativeTiming,
    {anchor:'arrival',offsetMinutes:15,durationMinutes:15});
  s=await command('A','solve',{},s.selectedPlanId);
  plan=s.plans[s.selectedPlanId];assert.equal(plan.valid,true,JSON.stringify(plan.issues));
  assert.equal(owner(roles[0]),owner(roles[2]));
  assert.deepEqual(s.plans[pid].adopted,formal,'旧正式记录保持');
  await evaluate(`(async()=>{for(const name of ['B','A']){const el=document.querySelector('#active-group');el.value=name;await el.onchange({target:el})}})()`);
  await click('[data-view=config]');
  const beforeClear=(await state('A')).revision;
  await click(`[data-clear-role-timing="${roles[0]}"]`);
  assert.equal(await evaluate(`document.querySelector('[data-role-time-start="${roles[0]}"]').value`),'0');
  assert.equal(await evaluate(`document.querySelector('[data-role-time-end="${roles[0]}"]').value`),'');
  assert.equal((await state('A')).revision,beforeClear,'清除先暂存');
  await mutate(()=>click('#save-role-timings'));
  await mutate(()=>click('#apply-config'));
  await click('[data-view=schedule]');await click('#solve-draft');
  await until(()=>evaluate('!!document.querySelector("#confirm-prepare")'),'清除后准备窗口');
  await mutate(()=>click('#confirm-prepare'));
  plan=await current();
  assert.deepEqual([task(roles[0]).start,task(roles[0]).end],['10:00','11:30'],'清除后按整航班窗口占用');
  assert.ok(plan.issues.some(i=>i.code==='coverage_shortfall'));
  assert.deepEqual((await state('A')).plans[pid].adopted,formal);
  console.log('Role timing passed: real editor, precise tasks, whole-flight fallback, feasible backup, manual conflict, Excel empty import, reopen and old formal.');
}
