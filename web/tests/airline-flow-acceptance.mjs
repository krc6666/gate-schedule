import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function airlineFlowAcceptance({state,command,evaluate,reload,call,directory}) {
  const until=async(fn,label)=>{const end=Date.now()+45000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error('等待航司接续：'+label);};
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺少控件 '+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const value=(selector,value)=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺少控件 '+${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  const save=async()=>{const before=(await state('A')).revision;await click('#save-rules');await until(async()=>(await state('A')).revision>before,'保存规则');await until(()=>evaluate('!document.querySelector("#save-rules").disabled'),'保存结束');};
  const sync=async()=>evaluate(`(async()=>{for(const v of ['B','A']){const e=document.querySelector('#active-group');e.value=v;await e.onchange({target:e})}})()`);
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const source='接机1',normal='登机核验',target='登机人证核对/队伍秩序维护',roles=[source,normal,target],names=['甲','乙'];
  const flights=[['cx1','CX937','10:00','11:30'],['cx2','CX931','14:00','15:30'],['ke','KE0166','19:00','20:30']].map(([id,flightNo,windowStart,windowEnd])=>({id,flightNo,windowStart,windowEnd}));
  const common={flightNo:'*',arrivalRole:source,boardingRoles:[normal],enabled:true,ordered:true,targetFlightScopes:{[normal]:'same-flight'}};
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[common],
    balanceSettings:{flightCountGap:null,priorityEnabled:false,priorityRoleNames:[],priorityAdjustments:[]},
    workRules:{pairs:[{flightNo:'*',firstRole:normal,secondRole:target,scope:'same-flight',mode:'separate'}],baggage:[]},
    day:{serviceDate:'2064-08-24',title:'航司范围接续隔离验收',flights,roleNames:roles,roster:names,remarks:[],remarksReviewed:true,
      extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,
      roleConfigs:roles.map((roleName,i)=>({roleName,requiredCount:1,workMode:i?'boarding':'arrival',relativeTiming:{anchor:'arrival',offsetMinutes:i?40:0,durationMinutes:20}})),
      memberConfigs:names.map((memberName,i)=>({memberName,eligibleRoleNames:i?[normal,target]:roles})),
      memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:flights.flatMap(f=>roles.map(roleName=>({id:f.id+roleName,flightId:f.id,flightNo:f.flightNo,roleName,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'})))}});
  const pid=s.selectedPlanId;
  const originalDay=structuredClone(s.plans[pid].day);
  for(const role of s.configuration.roleConfigs)if(!roles.includes(role.roleName))await command('A','save-role',{...role,requiredCount:0});
  await sync();await click('[data-view=rules]');
  const other=await state('B');
  await value('[data-flow-exception-source]',source);await value('[data-flow-exception-flight]','CX937');await click('#add-flow-exception');
  await value('[data-flow-rule="1"] [data-flow-target]',target);
  await value('[data-flow-rule="1"] [data-flow-scope]','c x');
  const scopeValue=()=>evaluate(`document.querySelector(${JSON.stringify('[data-flow-rule="1"] [data-flow-scope]')}).value`);
  assert.equal(await scopeValue(),'CX*');
  await evaluate("window.__afFetch=window.fetch;window.fetch=(input,options)=>String(input).includes('/workspace/command')&&String(options?.body).includes('save-rules')?Promise.resolve(new Response(JSON.stringify({detail:'模拟航司规则保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.__afFetch(input,options)");
  await click('#save-rules');await until(()=>evaluate('document.body.textContent.includes("模拟航司规则保存失败")'),'失败提示');
  assert.deepEqual((await state('A')).handoffPreferences,[common],'失败不写入');
  assert.equal(await scopeValue(),'CX*','失败保留输入');
  await evaluate('window.fetch=window.__afFetch');await save();
  s=await state('A');assert.equal(s.handoffPreferences[1].flightNo,'CX*');
  assert.deepEqual(s.plans[pid].day.flowPreferences,originalDay.flowPreferences,'未重排的已有日计划保持原接续设置');
  assert.deepEqual(await state('B'),other,'A组修改接续不改B组');
  await value('[data-flow-exception-source]',source);await value('[data-flow-exception-flight]','cx');await click('#add-flow-exception');
  assert.match(await evaluate('document.querySelector("[data-flow-exception-feedback]").textContent'),/已有/,'别名不能重复');
  const check=(s,expected,label)=>{
    const p=s.plans[s.selectedPlanId],member=s.people.find(p=>p.name==='甲').id;
    assert.equal(p.valid,true,label+JSON.stringify(p.issues));assert.equal(p.draft.length,9,'三个航班×三个岗位完整');
    for(const [flight,role] of Object.entries(expected)){
      const tasks=p.schedule.tasks.filter(t=>p.day.flights.find(f=>f.id===t.flightId)?.flightNo===flight);
      for(const wanted of [source,role])assert.ok(tasks.some(t=>t.roleId===wanted&&p.draft.some(a=>a.taskId===t.id&&a.memberId===member)),label+flight+wanted);
    }
  };
  const expected={CX937:target,CX931:target,KE0166:normal};
  await click('[data-view=schedule]');await click('#solve-draft');await until(()=>evaluate('!!document.querySelector("#confirm-prepare")'),'准备重排');await click('#confirm-prepare');
  await until(()=>evaluate('!document.querySelector("#confirm-prepare")&&!document.querySelector(".schedule-progress[data-run-status=running]")'),'实际重排');
  check(await state('A'),expected,'页面重新排班');
  await click('[data-view=rules]');await value('[data-flow-exception-source]',source);await value('[data-flow-exception-flight]','cx937');await click('#add-flow-exception');await save();
  await command('A','apply-config',{},pid);s=await command('A','solve',{},pid);check(s,{...expected,CX937:normal},'精确特例优先');
  await sync();await click('[data-view=rules]');await click('[data-flow-rule="2"] [data-flow-remove-rule]');await save();
  await command('A','apply-config',{},pid);check(await command('A','solve',{},pid),expected,'删除精确特例恢复航司');
  await sync();await click('[data-view=rules]');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify('[data-flow-rule="1"]')});for(let p=e;p;p=p.parentElement)if(p.tagName==="DETAILS")p.open=true;e.scrollIntoView({block:"start"})})()`);
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'来源控件不撑宽页面');
    await writeFile(join(directory,`airline-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  const revision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(s=>s.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${(await state('A')).revision}&expectedGroupsRevision=${revision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0,'先清空隔离库');
  const imported=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  assert.equal(imported.payload.handoffPreferences[1].flightNo,'CX*','导出导入保留航司系列');
  await command('A','import-complete-configuration',imported.payload);await reload();
  s=await state('A');check(await command('A','solve',{},s.selectedPlanId),expected,'空库迁移重开实际使用');
  const remaining=await state('B');
  for(const key of ['people','handoffPreferences','workRules'])assert.deepEqual(remaining[key],other[key],`空库迁移后B组${key}保持`);
  console.log('Airline input: edit/create, CX937/CX931 actual continuation, non-CX, exact override/delete, duplicate/failure, responsive UI and Excel empty import/reopen passed.');
}
