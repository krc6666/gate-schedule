import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function ruleDiagnosticsAcceptance({state,command,evaluate,reload,call,directory}) {
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const pause=ms=>new Promise(r=>setTimeout(r,ms));
  const until=async(fn,label)=>{const end=Date.now()+20000;while(Date.now()<end){if(await fn())return;await pause(60);}throw Error(label);};
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('控件不存在');for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS'&&!(e.tagName==='SUMMARY'&&p===e.parentElement))p.open=true;e.click()})()`);
  const refresh=async(group='A')=>{await evaluate(`(async()=>{for(const v of ${JSON.stringify([group==='A'?'B':'A',group])}){const e=document.querySelector('#active-group');e.value=v;await e.onchange({target:e})}})()`);await click('[data-view=schedule]');};
  const roles=['督导','接机1','接机2','入境申报','登机核验','登机主验'],names=['甲','乙','丙','丁','戊','己','庚','辛'];
  const flights=[['CX937','10:00','11:00'],['TR121','10:10','11:30'],['AK151','10:20','12:00']].map(([flightNo,windowStart,windowEnd],i)=>({id:`f${i}`,flightNo,windowStart,windowEnd,arrivalTime:windowStart}));
  const preferences=[['CX937','督导','接机1','same-flight'],['TR121','接机1','登机核验','same-flight'],['AK151','入境申报','登机主验','same-flight'],['TR121','入境申报','登机主验','later-overlap']]
    .map(([flightNo,arrivalRole,target,scope])=>({flightNo,arrivalRole,boardingRoles:[target],enabled:true,ordered:true,targetFlightScopes:{[target]:scope}}));
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],workRules:{pairs:[],baggage:[],baggageEnabled:false},
    balanceSettings:{flightCountGap:null,priorityEnabled:false,priorityRoleNames:[],priorityAdjustments:[]},peopleTeamLeaders:Object.fromEntries(names.map(n=>[n,false])),
    day:{serviceDate:'2064-12-10',title:'规则冲突折叠检查',flights,roleNames:roles,roster:names,remarks:[],remarksReviewed:true,attendanceMode:'duty',releasePolicy:'task',
      roleConfigs:roles.map((roleName,i)=>({roleName,requiredCount:1,workMode:'arrival',exclusiveSameFlight:i===0,concurrent:false,
        relativeTiming:{anchor:'arrival',offsetMinutes:[0,0,20,0,40,30][i],durationMinutes:[20,20,20,50,20,20][i]}})),
      memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:roles})),memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:flights.flatMap((f,i)=>roles.map((roleName,j)=>({id:`c${i}-${j}`,flightId:f.id,flightNo:f.flightNo,roleName,workStart:f.windowStart,workEnd:f.windowEnd,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'})))}});
  for(const r of s.configuration.roleConfigs)if(!roles.includes(r.roleName))s=await command('A','save-role',{roleName:r.roleName,requiredCount:0});
  const pid=s.selectedPlanId;s=await command('A','solve',{},pid);s=await command('A','adopt',{},pid);
  const formal=structuredClone(s.plans[pid].adopted),draft=structuredClone(s.plans[pid].draft);
  const rules={pairs:[],baggage:[],baggageEnabled:false,forbiddenHandoffs:[{flightNo:'*',sourceRole:'接机1',targets:[{role:'登机核验',flightScope:'same-flight'}],enabled:true}],
    separationGroups:[{id:'separate',name:'申报主验分人',flightNo:'AK151',roles:['入境申报','登机主验'],enabled:true}]};
  s=await command('A','save-rules',{configuration:s.configuration,balanceSettings:s.balanceSettings,preferences,workRules:rules});
  assert.equal(s.plans[pid].ruleDiagnostics.length,4);assert.equal(s.plans[pid].formalRuleDiagnostics.length,0);
  assert.deepEqual(s.plans[pid].adopted,formal);assert.deepEqual(s.plans[pid].draft,draft);
  await refresh();
  const backup=()=>evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const before=await backup();
  assert.equal(await evaluate("document.querySelector('#schedule-rule-diagnostics').open"),false);
  assert.equal(await evaluate("document.querySelectorAll('.rule-diagnostic').length"),4);
  assert.equal(await evaluate("document.querySelector('.rule-diagnostic-body').checkVisibility()"),false);
  assert.equal(await evaluate("Boolean(document.querySelector('.schedule-board-layout').compareDocumentPosition(document.querySelector('#schedule-rule-diagnostics'))&Node.DOCUMENT_POSITION_FOLLOWING)"),true,'放在班表下方');
  await click('#schedule-rule-diagnostics > summary');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.rule-diagnostic')].map(e=>e.open)"),[false,false,false,false]);
  await click('.rule-diagnostic > summary');
  assert.equal(await evaluate("document.querySelectorAll('.rule-diagnostic[open]').length"),1);
  assert.match(await evaluate("document.querySelector('.rule-diagnostic[open]').textContent"),/专人专岗.*冲突说明/s);
  assert.deepEqual(await backup(),before,'展开查看不写资料');
  await click('.rule-diagnostic[open] [data-diagnostic-rule]');
  assert.equal(await evaluate("document.querySelector('[id=\"flow-card-CX937/%E7%9D%A3%E5%AF%BC\"]').open"),true,'直接展开对应接续');
  await click('[data-view=schedule]');await click('#schedule-rule-diagnostics > summary');await click('.rule-diagnostic > summary');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1050,deviceScaleFactor:1,mobile:false});
    await evaluate("document.querySelector('#schedule-rule-diagnostics').scrollIntoView({block:'start'})");
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true);
    await writeFile(join(directory,`rule-diagnostics-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await click('#toggle-schedule-layout');
  await until(()=>evaluate("!document.querySelector('#toggle-schedule-layout').disabled"),'布局保存');
  assert.equal(await evaluate("document.querySelectorAll('.rule-diagnostic').length"),4);
  assert.equal(await evaluate("document.querySelectorAll('.rule-diagnostic[open]').length"),1,'布局切换保持逐条展开状态');
  await click('[data-view=rules]');
  await click('[data-work-editor="base"] [data-forbidden-rule="0"] [data-forbidden-enabled]');
  const revision=(await state('A')).revision;await click('#save-rules');
  await until(async()=>((await state('A')).revision>revision),'保存关闭禁止');
  await until(()=>evaluate("!document.querySelector('#save-rules').disabled"),'保存回执');await click('[data-view=schedule]');
  assert.equal(await evaluate("document.querySelectorAll('.rule-diagnostic').length"),3,'移除阻挡后对应提示消失，无需重排');
  s=await state('A');assert.deepEqual(s.plans[pid].draft,draft);assert.deepEqual(s.plans[pid].adopted,formal);
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  const rootRevision=(await backup()).revision;
  const restored=await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${(await state('A')).revision}&expectedGroupsRevision=${rootRevision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(async r=>({status:r.status,value:await r.json()}))`);
  assert.equal(restored.status,200,JSON.stringify(restored.value));
  assert.equal(Object.keys((await state('A')).plans).length,0);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  assert.ok(preview.payload?.day,JSON.stringify(preview));
  await command('A','import-complete-configuration',preview.payload);await reload();await refresh();
  assert.equal(await evaluate("document.querySelectorAll('.rule-diagnostic').length"),3,'Excel空库导入重开重新计算相同提示');
  s=await state('A');assert.equal(s.plans[s.selectedPlanId].formalRuleDiagnostics.length,0);
  console.log('班表下方规则冲突：四类原因、两层折叠、规则定位、两布局/宽窄屏、修改消除、原安排/归档保持及Excel空库迁移重开通过');
}
