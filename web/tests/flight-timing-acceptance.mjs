import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

export async function flightTimingAcceptance({state,command,evaluate,reload,call}) {
  const until=async(fn,label)=>{const end=Date.now()+30000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,60));}throw Error('等待航班特例：'+label);};
  const click=selector=>evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw Error('缺少控件 '+${JSON.stringify(selector)});for(let p=el.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;el.click()})()`);
  const value=(selector,value)=>evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  const mutate=async(fn)=>{const revision=(await state('A')).revision;await fn();await until(async()=>(await state('A')).revision>revision,'保存');};
  const rule=minutes=>({anchor:'arrival',offsetMinutes:0,durationMinutes:minutes});
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const roles=['登机核验'],names=['甲','乙'];
  const flights=[{id:'a',flightNo:'CX937',windowStart:'10:00',windowEnd:'11:30'},
    {id:'b',flightNo:'KE0166',windowStart:'11:00',windowEnd:'12:30'}];
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
    day:{serviceDate:'2064-08-24',title:'航班岗位时间特例隔离验收',flights,roleNames:roles,roster:names,
      remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,
      roleConfigs:[{roleName:roles[0],requiredCount:1,workMode:'boarding',concurrent:false,relativeTiming:rule(50)}],
      memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:roles})),
      memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:flights.map(f=>({id:f.id,flightId:f.id,flightNo:f.flightNo,roleName:roles[0],rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'}))}});
  const pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!roles.includes(role.roleName))await command('A','save-role',{...role,requiredCount:0});
  const current=async()=>{const s=await state('A');return s.plans[s.selectedPlanId];};
  const refresh=async()=>{await evaluate(`(async()=>{for(const v of ['B','A']){const e=document.querySelector('#active-group');e.value=v;await e.onchange({target:e})}})()`);await click('[data-view=config]');};
  await refresh();
  await click('#add-flight-timing');
  assert.match(await evaluate("document.querySelector('#flight-timing-feedback').textContent"),/完整航班号/);
  await value('#flight-timing-number',' cx 937 ');await value('#flight-timing-role',roles[0]);await click('#add-flight-timing');
  const row='[data-flight-timing-row]';
  assert.equal(await evaluate(`document.querySelector('${row} [data-flight-timing-end]').value`),'50','新增从通用时间起步');
  await value(`${row} [data-flight-timing-end]`,'70');
  await evaluate("window.__ftFetch=window.fetch;window.fetch=(input,options)=>String(input).includes('/workspace/command')&&String(options?.body).includes('save-role-timings')?Promise.resolve(new Response(JSON.stringify({detail:'模拟特例保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.__ftFetch(input,options)");
  await click('#save-role-timings');await until(()=>evaluate("document.querySelector('.app-message')?.textContent.includes('模拟特例保存失败')"),'失败提示');
  assert.equal(await evaluate(`document.querySelector('${row} [data-flight-timing-end]').value`),'70','失败保留输入');
  await evaluate('window.fetch=window.__ftFetch');
  await mutate(()=>click('#save-role-timings'));
  s=await state('A');
  assert.deepEqual(s.configuration.roleConfigs.find(r=>r.roleName===roles[0]).flightTimings,{CX937:rule(70)});
  assert.deepEqual(s.plans[pid].day.roleConfigs.find(r=>r.roleName===roles[0]).flightTimings,{CX937:rule(70)},'当前班表按模板同步岗位时间特例');
  await value('#flight-timing-number','CX937');await value('#flight-timing-role',roles[0]);await click('#add-flight-timing');
  assert.match(await evaluate("document.querySelector('#flight-timing-feedback').textContent"),/已有特例/);
  assert.equal(await evaluate(`document.querySelectorAll('${row}').length`),1);
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await evaluate("document.querySelector('#flight-timing-exceptions').scrollIntoView({block:'center'})");
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'页面不横向撑开');
    assert.equal(await evaluate(`([...document.querySelectorAll('#flight-timing-exceptions input,#flight-timing-exceptions select,#flight-timing-exceptions button')].every(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1}))`),true,'控件在屏内');
    const shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
    await writeFile(fileURLToPath(new URL(`../../.tmp/flight-timing-${width}.png`,import.meta.url)),Buffer.from(shot.data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  await mutate(()=>click('#apply-config'));
  s=await command('A','solve',{},pid);let plan=s.plans[pid];
  const expected=[['CX937','10:00','11:10'],['KE0166','11:00','11:50']];
  const actual=p=>p.schedule.tasks.map(t=>[p.schedule.flights.find(f=>f.id===t.flightId).flightNo,t.start,t.end]);
  assert.equal(plan.valid,true,JSON.stringify(plan.issues));assert.deepEqual(actual(plan),expected,'应有两个任务及特例/通用分钟均正确');
  const legal=structuredClone(plan.draft),member=legal[0].memberId;
  s=await command('A','assign',{assignments:legal.map(a=>({...a,memberId:member}))},pid);
  assert.ok(s.plans[pid].issues.some(i=>i.code==='overlap'),'后置破坏仍拒绝');
  await command('A','assign',{assignments:legal},pid);await command('A','adopt',{},pid);
  const formal=structuredClone((await current()).adopted);
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))`);
  s=await state('A');const groupsRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${groupsRevision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  const decoded=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  await command('A','import-complete-configuration',decoded.payload);await reload();
  await evaluate('window.confirm=()=>true');
  s=await state('A');s=await command('A','solve',{},s.selectedPlanId);assert.deepEqual(actual(s.plans[s.selectedPlanId]),expected,'空库迁移重登后实际重排');
  assert.deepEqual(s.plans[pid].adopted,formal,'正式历史保持');
  await refresh();
  await value(`${row} [data-flight-timing-end]`,'');await mutate(()=>click('#save-role-timings'));await mutate(()=>click('#apply-config'));
  s=await state('A');s=await command('A','solve',{},s.selectedPlanId);
  assert.equal(actual(s.plans[s.selectedPlanId])[0][2],'11:30','空结束覆盖通用为完整航班');
  await refresh();await click(`${row} [data-delete-flight-timing]`);await mutate(()=>click('#save-role-timings'));await mutate(()=>click('#apply-config'));
  s=await state('A');s=await command('A','solve',{},s.selectedPlanId);
  assert.equal(actual(s.plans[s.selectedPlanId])[0][2],'10:50','删除恢复通用');
  assert.deepEqual(s.plans[pid].adopted,formal);
  console.log('Flight timing: UI failure retention, exact override/inheritance, full-window override/delete, both widths, solver/manual validator, Excel empty import and cloud reopen passed.');
}
