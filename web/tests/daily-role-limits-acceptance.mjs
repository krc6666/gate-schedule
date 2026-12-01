import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

export async function dailyRoleLimitsAcceptance({state,command,evaluate,reload,call}) {
  await evaluate('window.confirm=()=>true');
  const until=async(fn,label)=>{const end=Date.now()+30000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,60));}throw Error('每日上限等待超时：'+label);};
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺控件：'+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const input=(selector,value)=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  const refresh=()=>evaluate("(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()");
  const mutate=async(fn)=>{const rev=(await state('A')).revision;await fn();await until(async()=> (await state('A')).revision>rev,'提交');};
  const enabled='[data-daily-limit-enabled="核验"]',count='[data-daily-limit-count="核验"]';
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  assert.deepEqual((await state('A')).dailyRoleLimits,[]);
  const roles=['核验','接机1'],names=['甲','乙'];
  const flights=[0,1,2].map(i=>({id:String(i),flightNo:'F'+i,windowStart:`${10+i*2}:00`,windowEnd:`${11+i*2}:00`}));
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
    day:{serviceDate:'2063-08-24',title:'每日岗位次数验收',flights,roleNames:roles,roster:names,
      remarks:[],remarksReviewed:true,extraOccupancies:[],releasePolicy:'task',attendanceMode:'duty',
      roleConfigs:roles.map(roleName=>({roleName,requiredCount:roleName==='核验'?1:0,workMode:'timed'})),
      memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:roles})),
      memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:flights.flatMap(f=>roles.map(roleName=>({id:f.id+roleName,flightId:f.id,flightNo:f.flightNo,roleName,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'})))}});
  for(const role of s.configuration.roleConfigs)if(!roles.includes(role.roleName))await command('A','save-role',{...role,requiredCount:0});
  const pid=s.selectedPlanId;
  s=await command('A','solve',{},pid);assert.equal(s.plans[pid].draft.length,3);
  await command('A','archive-only',{},pid);
  const formal=structuredClone((await state('A')).plans[pid].adopted);
  await refresh();await click('[data-view=rules]');
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(count)}).disabled`),true);
  await click(enabled);await input(count,'2');
  const rev=(await state('A')).revision;
  await evaluate("window.__dailyFetch=window.fetch;window.fetch=(i,o)=>String(i).includes('/workspace/command')&&String(o?.body).includes('save-rules')?Promise.resolve(new Response(JSON.stringify({detail:'模拟上限保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.__dailyFetch(i,o)");
  await click('#save-rules');await until(()=>evaluate("document.querySelector('.app-message')?.textContent.includes('模拟上限保存失败')"),'失败保留');
  assert.equal((await state('A')).revision,rev);
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(count)}).value`),'2');
  await evaluate('window.fetch=window.__dailyFetch');
  for(const value of ['', '0','1.5']){await input(count,value);await click('#save-rules');assert.equal((await state('A')).revision,rev);}
  await input(count,'1');await mutate(()=>click('#save-rules'));
  s=await state('A');assert.deepEqual(s.dailyRoleLimits,[{roleName:'核验',enabled:true,maxCount:1}]);
  assert.deepEqual(s.plans[pid].adopted,formal);assert.equal(s.plans[pid].draft.length,3,'不追改原表');
  const solvePage=async()=>{
    await click('[data-view=schedule]');await click('#solve-draft');
    await until(()=>evaluate("!!document.querySelector('#confirm-prepare')"),'重排确认');
    await mutate(()=>click('#confirm-prepare'));
    await until(()=>evaluate("!document.querySelector('#confirm-prepare')&&!document.querySelector('#solve-draft')?.disabled"),'排班结束');
    const next=await state('A');return next.plans[next.selectedPlanId];
  };
  let p=await solvePage();assert.equal(p.draft.length,2);
  assert.equal(new Set(p.draft.map(a=>a.memberId)).size,2);
  assert.ok(p.issues.some(i=>i.code==='coverage_shortfall'&&i.message.includes('每日上限1次')));
  const missing=p.schedule.tasks.find(t=>!p.draft.some(a=>a.taskId===t.id));
  const member=p.draft[0].memberId;
  const candidates=await evaluate(`fetch('/api/groups/A/workspace/candidates/${p.id}/${encodeURIComponent(missing.id)}?slot=0').then(r=>r.json())`);
  assert.ok(Array.isArray(candidates),JSON.stringify({planId:p.id,taskId:missing.id,candidates}));
  assert.equal(candidates.find(c=>c.id===member).available,false);
  s=await command('A','edit-slot',{taskId:missing.id,slot:0,memberId:member},p.id);
  assert.ok(s.plans[p.id].issues.some(i=>i.code==='daily_role_limit_exceeded'&&i.relatedTaskIds.length===2));
  await command('A','undo-edit',{},p.id);
  await refresh();await click('[data-view=rules]');await input(count,'2');await mutate(()=>click('#save-rules'));
  p=await solvePage();assert.equal(p.draft.length,3);assert.equal(p.valid,true);
  await click('[data-view=rules]');await click(enabled);await mutate(()=>click('#save-rules'));
  assert.deepEqual((await state('A')).dailyRoleLimits,[{roleName:'核验',enabled:false,maxCount:2}]);
  p=await solvePage();assert.equal(p.draft.length,3);
  await click('[data-view=rules]');await click(enabled);await input(count,'1');await mutate(()=>click('#save-rules'));
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<500});
    await evaluate("document.querySelector('#daily-role-limit-rules').open=true;document.querySelector('[data-daily-limit-count=核验]').scrollIntoView({block:'center'})");
    assert.equal(await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(count)}),r=e.getBoundingClientRect(),table=e.closest('table');return r.width>0&&r.left>=0&&r.right<=innerWidth+1&&table.getBoundingClientRect().width<=innerWidth&&document.documentElement.scrollWidth<=innerWidth+1})()`),true);
    const shot=await call('Page.captureScreenshot',{format:'png'});await writeFile(fileURLToPath(new URL(`../../.tmp/daily-limits-${width}.png`,import.meta.url)),Buffer.from(shot.data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  const bytes=await evaluate("fetch('/api/groups/A/workspace/configuration/export').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))");
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  assert.deepEqual(preview.payload.dailyRoleLimits,[{roleName:'核验',enabled:true,maxCount:1}]);
  s=await state('A');
  const rootRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${rootRevision}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  const fresh=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  await command('A','import-complete-configuration',fresh.payload);
  await refresh();await reload();
  s=await state('A');assert.deepEqual(s.dailyRoleLimits,[{roleName:'核验',enabled:true,maxCount:1}]);
  await click('[data-view=rules]');assert.equal(await evaluate(`document.querySelector(${JSON.stringify(count)}).value`),'1');
  p=await solvePage();assert.equal(p.draft.length,2);assert.equal(new Set(p.draft.map(a=>a.memberId)).size,2);
  s=await state('A');assert.deepEqual(s.plans[pid].adopted,formal);
}
