import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const repo=fileURLToPath(new URL('../../',import.meta.url));
const python=process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe');
async function until(fn,label){const end=Date.now()+90000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error(label);}

export async function staffingGeneralAcceptance({command,state,evaluate,reload,call,directory,dialogs}){
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const config=JSON.parse(execFileSync(python,['-X','utf8','-B','-c',
    'import json;from tests.test_staffing_preferences import staffing_configuration;print(json.dumps(staffing_configuration()))'],{cwd:repo,encoding:'utf8'}));
  let s=await command('A','import-complete-configuration',config),pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!config.day.roleNames.includes(role.roleName))s=await command('A','save-role',{...role,requiredCount:0});
  const other=await state('B');
  const sync=()=>evaluate("(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()");
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺控件 '+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const save=async()=>{const before=(await state('A')).revision;await click('#save-rules');await until(async()=>(await state('A')).revision>before,'保存分担策略');await until(()=>evaluate("!document.querySelector('#save-rules').disabled"),'保存完成');};
  const base='[data-work-editor="base"]';
  const solvePage=async()=>{
    await click('[data-view=schedule]');await click('#solve-draft');await until(()=>evaluate('!!document.querySelector("#confirm-prepare")'),'准备排班');
    await click('#confirm-prepare');await until(()=>evaluate("!document.querySelector('#confirm-prepare')&&!document.querySelector('.schedule-progress[data-run-status=running]')"),'计算结束');
    s=await state('A');pid=s.selectedPlanId;const p=s.plans[pid];assert.equal(p.valid,true,JSON.stringify(p.issues));return p;
  };
  const assigned=(p,role)=>p.draft.find(a=>a.taskId===p.schedule.tasks.find(t=>t.flightId==='ke'&&t.roleId===role).id).memberId;
  const split=p=>assert.notEqual(assigned(p,'督导'),assigned(p,'接机2'),'通用分担不需逐个填写岗位');
  const shared=p=>assert.equal(assigned(p,'督导'),assigned(p,'接机2'),'已设置的正常一次接续不为增加参与人数而拆开');
  await sync();let p=await solvePage();shared(p);
  await command('A','adopt',{},pid);const formal=structuredClone((await state('A')).plans[pid].adopted);
  await sync();await click('[data-view=rules]');await click('[data-rule-jump="staffing-rules-base"]');
  assert.equal(await evaluate(`document.querySelector('${base} [data-staffing-balance]').checked`),false);
  await click(`${base} [data-staffing-balance]`);
  await click(`${base} [data-staffing-balance-flight="KE0166"]`);
  const originalRevision=(await state('A')).revision;
  await evaluate("window.__generalFetch=window.fetch;window.fetch=(input,options)=>String(input).endsWith('/workspace/command')?Promise.resolve(new Response(JSON.stringify({detail:'模拟保存失败'}),{status:500,headers:{'Content-Type':'application/json'}})):window.__generalFetch(input,options)");
  await click('#save-rules');await until(()=>evaluate("document.body.textContent.includes('模拟保存失败')"),'失败提示');
  assert.equal((await state('A')).revision,originalRevision);
  assert.equal(await evaluate(`document.querySelector('${base} [data-staffing-balance]').checked`),true);
  await evaluate('window.fetch=window.__generalFetch');await save();
  assert.equal((await state('A')).workRules.staffingBalanceEnabled,true);
  assert.deepEqual((await state('A')).workRules.staffingBalanceFlights,['KE0166']);
  assert.deepEqual((await state('A')).workRules.staffingPreferences??[],[]);
  p=await solvePage();shared(p);assert.deepEqual(p.adopted,formal);
  // A legal manual split is still allowed and undo restores the continuation.
  await command('A','edit-cell',{cellId:'ke-接机2',text:'乙'},pid);
  assert.equal((await state('A')).plans[pid].valid,true);
  split((await state('A')).plans[pid]);
  await command('A','undo-edit',{},pid);await sync();shared((await state('A')).plans[pid]);
  // The existing selected-post preference remains independent of the switch.
  await click('[data-view=rules]');await click(`${base} [data-staffing-balance]`);await save();p=await solvePage();shared(p);
  await click('[data-view=rules]');
  await evaluate(`(()=>{const e=document.querySelector('${base} [data-staffing-form="common"] [data-staffing-first]');e.value='接机2';e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await click(`${base} [data-staffing-add-common]`);await save();p=await solvePage();split(p);
  await click('[data-view=rules]');await click(`${base} [data-staffing-balance]`);await save();p=await solvePage();split(p);
  await click('[data-view=rules]');await click(`${base} [data-staffing-delete]`);await save();
  // Day-specific settings can disable general balancing without changing base.
  await click('#day-work-override');await click('[data-work-editor="day"] [data-staffing-balance]');await save();p=await solvePage();shared(p);
  assert.equal((await state('A')).workRules.staffingBalanceEnabled,true);
  await click('[data-view=rules]');await click('#day-work-override');await save();p=await solvePage();shared(p);
  // Real occupancy makes the alternative unavailable, so coverage wins.
  s=await state('A');let day=structuredClone(s.plans[pid].day);day.extraOccupancies=[{id:'busy',label:'其他保障',memberNames:['乙'],start:'10:00',end:'11:30'}];
  await command('A','save-input',{day},pid);await sync();p=await solvePage();shared(p);
  s=await state('A');day=structuredClone(s.plans[pid].day);day.extraOccupancies=[];
  await command('A','save-input',{day},pid);await sync();p=await solvePage();shared(p);
  await click('[data-view=rules]');await click('[data-rule-jump="staffing-rules-base"]');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await evaluate(`document.querySelector('${base} [data-staffing-balance]').scrollIntoView({block:'center'})`);
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true);
    assert.match(await evaluate(`document.querySelector('${base} .staffing-preferences').textContent`),/一次正常接续/);
    await writeFile(join(directory,`staffing-general-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  await writeFile(join(directory,'staffing-general.xlsx'),Buffer.from(bytes,'base64'));
  s=await state('A');const revision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${revision}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  assert.equal(preview.payload.workRules.staffingBalanceEnabled,true);
  assert.deepEqual(preview.payload.workRules.staffingBalanceFlights,['KE0166']);
  await command('A','import-complete-configuration',preview.payload);await sync();await reload();
  await click('[data-view=rules]');assert.equal(await evaluate(`document.querySelector('${base} [data-staffing-balance]').checked`),true);
  p=await solvePage();shared(p);assert.deepEqual(p.adopted,formal);
  const finalOther=await state('B');assert.deepEqual(finalOther.workRules,other.workRules);assert.deepEqual(finalOther.people,other.people);
  console.log('优先分人：保存、迁移重开、正常接续与手调已通过');
  // General participation still uses an idle worker when no configured normal
  // continuation requests keeping these duties together.
  const noFlow=structuredClone(config);noFlow.day.serviceDate='2064-08-25';
  noFlow.workRules.staffingBalanceEnabled=true;noFlow.handoffPreferences=[];
  await command('A','import-complete-configuration',noFlow);await sync();p=await solvePage();split(p);
  // Exercise the concentration objective on the real native/WASM compiler:
  // the old two-leg route puts four morning duties on one person.
  const dense=structuredClone(config);dense.day.serviceDate='2064-08-26';
  dense.workRules.staffingBalanceEnabled=true;
  dense.handoffPreferences.push({flightNo:'*',arrivalRole:'接机2',boardingRoles:['岗1'],enabled:true,ordered:true});
  for(const role of ['岗0','岗1']){
    dense.day.roleNames.push(role);dense.day.roleConfigs.push({roleName:role,requiredCount:0,workMode:'continuous',concurrent:true});
    for(const member of dense.day.memberConfigs)member.eligibleRoleNames.push(role);
    for(const flight of dense.day.flights)dense.day.cells.push({id:`${flight.id}-${role}`,flightId:flight.id,flightNo:flight.flightNo,roleName:role,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty',workStart:null,workEnd:null,
      requiredCountOverride:flight.id==='ke'?1:0,fixedMemberNames:flight.id==='ke'&&role==='岗0'?['甲']:[]});
  }
  s=await command('A','import-complete-configuration',dense);pid=s.selectedPlanId;await sync();p=await solvePage();
  const loads=new Map();for(const a of p.draft)if(p.schedule.tasks.find(t=>t.id===a.taskId)?.flightId==='ke')loads.set(a.memberId,(loads.get(a.memberId)??0)+1);
  assert.deepEqual([...loads.values()].sort(),[2,2],'四项工作应由两人各承担两项，不能只为衔接奖励集中给一人');
  // MF8683: one flight, one configured continuation, an otherwise idle worker.
  const mfRoles=['接机1','登机主验','晚岗'];
  const mf={rotationEnabled:false,rotationMinutes:60,workRules:{pairs:[],baggage:[],staffingBalanceEnabled:true},
    handoffPreferences:[{flightNo:'*',arrivalRole:'接机1',boardingRoles:['登机主验'],enabled:true,ordered:true}],
    day:{serviceDate:'2064-08-27',title:'MF单班正常一次接续',flights:[{id:'mf',flightNo:'MF8683',windowStart:'15:40',windowEnd:'16:40'},{id:'late',flightNo:'ZZ2',windowStart:'20:00',windowEnd:'21:00'}],roleNames:mfRoles,roster:['甲','乙'],remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,
      roleConfigs:mfRoles.map(roleName=>({roleName,requiredCount:0,workMode:'timed',concurrent:false})),
      memberConfigs:['甲','乙'].map(memberName=>({memberName,eligibleRoleNames:mfRoles})),memberAvailability:['甲','乙'].map(memberName=>({memberName,participating:true})),
      cells:[['mf','接机1','15:40','15:55','甲'],['mf','登机主验','16:10','16:30',null],['late','晚岗','20:00','21:00','乙']].map(([flightId,roleName,workStart,workEnd,fixed],i)=>({id:`mf${i}`,flightId,flightNo:flightId==='mf'?'MF8683':'ZZ2',roleName,workStart,workEnd,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty',requiredCountOverride:1,fixedMemberNames:fixed?[fixed]:[]}))}};
  for(const flight of mf.day.flights)for(const roleName of mfRoles)if(!mf.day.cells.some(c=>c.flightId===flight.id&&c.roleName===roleName))mf.day.cells.push({id:`empty-mf-${flight.id}-${roleName}`,flightId:flight.id,flightNo:flight.flightNo,roleName,workStart:null,workEnd:null,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty',requiredCountOverride:0,fixedMemberNames:[]});
  const mfWorkers=p=>new Set(p.draft.filter(a=>p.schedule.tasks.find(t=>t.id===a.taskId)?.flightId==='mf').map(a=>a.memberId)).size;
  console.log('核对MF单班正常一次接续及当天例外');
  const stage=async(label,run)=>{try{return await run();}catch(error){
    console.log(label,JSON.stringify(dialogs));
    await writeFile(join(directory,'mf-failure.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
    throw new Error(label,{cause:error});}};
  const saveDay=async()=>{
    const previous=dialogs.length,pendingSave=save();
    await until(()=>dialogs.length>previous,'当天修改保存确认');
    assert.match(dialogs.at(-1).message,/修改当天资料会清除当前班表人员安排/);
    await call('Page.handleJavaScriptDialog',{accept:true});await pendingSave;
  };
  s=await stage('MF导入',()=>command('A','import-complete-configuration',mf));
  for(const role of s.configuration.roleConfigs)if(!mfRoles.includes(role.roleName))s=await command('A','save-role',{...role,requiredCount:0});
  await stage('MF同步',sync);p=await stage('MF排班',solvePage);assert.equal(mfWorkers(p),1,'MF单班一次接续应保留，不能为多用一人拆开');
  // Day override can explicitly request separation while base keeps normal flow.
  await click('[data-view=rules]');await click('#day-work-override');
  await evaluate(`(()=>{const e=document.querySelector('[data-work-editor="day"] [data-staffing-first]');e.value='登机主验';e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await click('[data-work-editor="day"] [data-staffing-add-common]');await stage('MF当天例外保存',saveDay);p=await stage('MF当天例外排班',solvePage);
  assert.equal(mfWorkers(p),2,'当天指定岗优先分人仍先于一次接续');
  await click('[data-view=rules]');await click('#day-work-override');await stage('MF恢复长期保存',saveDay);p=await stage('MF恢复长期排班',solvePage);
  assert.equal(mfWorkers(p),1,'关闭当天例外恢复长期正常接续');
  // An ordinary cross-flight one-step continuation is still preferred after
  // both workers already participate. No selected-post rule requests a split.
  const roles=['入境申报','登机核验','其他'];
  const flights=[{id:'a',flightNo:'AA1',windowStart:'09:00',windowEnd:'10:00'},
    {id:'b',flightNo:'BB2',windowStart:'09:30',windowEnd:'10:30'}];
  const normal={rotationEnabled:false,rotationMinutes:60,workRules:{pairs:[],baggage:[],staffingBalanceEnabled:true},
    handoffPreferences:[{flightNo:'*',arrivalRole:'入境申报',boardingRoles:['登机核验'],enabled:true,ordered:true,targetFlightScopes:{登机核验:'later-overlap'}}],
    day:{serviceDate:'2064-08-28',title:'保留正常一次接续',flights,roleNames:roles,roster:['甲','乙'],remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,
      roleConfigs:roles.map(roleName=>({roleName,requiredCount:0,workMode:'timed',concurrent:false})),
      memberConfigs:['甲','乙'].map(memberName=>({memberName,eligibleRoleNames:roles})),memberAvailability:['甲','乙'].map(memberName=>({memberName,participating:true})),
      cells:[['a','入境申报','09:00','09:15','甲'],['a','其他','09:20','09:25','乙'],['b','登机核验','10:00','10:20',null]].map(([flightId,roleName,workStart,workEnd,fixed],i)=>({id:`normal${i}`,flightId,flightNo:flights.find(f=>f.id===flightId).flightNo,roleName,workStart,workEnd,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty',requiredCountOverride:1,fixedMemberNames:fixed?[fixed]:[]}))}};
  for(const flight of flights)for(const roleName of roles)if(!normal.day.cells.some(c=>c.flightId===flight.id&&c.roleName===roleName))normal.day.cells.push({id:`empty-${flight.id}-${roleName}`,flightId:flight.id,flightNo:flight.flightNo,roleName,workStart:null,workEnd:null,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty',requiredCountOverride:0,fixedMemberNames:[]});
  s=await command('A','import-complete-configuration',normal);pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!roles.includes(role.roleName))s=await command('A','save-role',{...role,requiredCount:0});
  await sync();p=await solvePage();
  const normalMember=role=>p.draft.find(a=>a.taskId===p.schedule.tasks.find(t=>t.roleId===role).id).memberId;
  assert.equal(normalMember('入境申报'),normalMember('登机核验'),'入境申报衔接较晚航班登机一次正常保留');
  assert.notEqual(normalMember('入境申报'),normalMember('其他'));
  // The scope controls both participation and concentration, not just labels.
  const scoped=JSON.parse(execFileSync(python,['-X','utf8','-B','-c',
    'import json;from tests.test_staffing_flight_scope import scope_configuration;print(json.dumps(scope_configuration()))'],{cwd:repo,encoding:'utf8'}));
  s=await command('A','import-complete-configuration',scoped);
  for(const role of s.configuration.roleConfigs)if(!scoped.day.roleNames.includes(role.roleName))s=await command('A','save-role',{...role,requiredCount:0});
  await sync();p=await solvePage();
  const workers=(p,flight)=>new Set(p.draft.filter(a=>p.schedule.tasks.find(t=>t.id===a.taskId)?.flightId===flight).map(a=>a.memberId)).size;
  assert.equal(workers(p,'ke'),2,'选中航班三项工作分担');
  assert.equal(workers(p,'mf'),1,'未选MF三岗连续承担');
  await click('[data-view=rules]');await click('[data-rule-jump="staffing-rules-base"]');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await evaluate(`document.querySelector('${base} [data-staffing-balance-scope]').scrollIntoView({block:'center'})`);
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true);
    await writeFile(join(directory,`staffing-scope-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  await click(`${base} [data-staffing-balance-flight="KE0166"]`);await save();p=await solvePage();
  assert.equal(workers(p,'ke'),1,'空选择不分担');assert.equal(workers(p,'mf'),1);
  await click('[data-view=rules]');await click(`${base} [data-staffing-balance-flight="MF8683"]`);await save();p=await solvePage();
  assert.deepEqual((await state('A')).workRules.staffingBalanceFlights,['MF8683']);
  assert.equal(workers(p,'ke'),1);assert.equal(workers(p,'mf'),2,'改选MF后仅MF分担');
  await click('[data-view=rules]');
  await evaluate(`(()=>{const e=document.querySelector('${base} [data-staffing-balance-scope]');e.value='all';e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await save();p=await solvePage();assert.equal(workers(p,'ke'),2);assert.equal(workers(p,'mf'),2);
  assert.deepEqual((await state('A')).workRules.staffingBalanceFlights,['*'],'显式全部可覆盖已有选择');
  await click('[data-view=rules]');
  await evaluate(`(()=>{const e=document.querySelector('${base} [data-staffing-balance-scope]');e.value='selected';e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await click(`${base} [data-staffing-balance-flight="KE0166"]`);await save();
  await click('#day-work-override');
  await click('[data-work-editor="day"] [data-staffing-balance-flight="KE0166"]');
  await click('[data-work-editor="day"] [data-staffing-balance-flight="MF8683"]');await saveDay();p=await solvePage();
  assert.equal(workers(p,'ke'),1);assert.equal(workers(p,'mf'),2,'当天独立范围只选MF');
  assert.deepEqual((await state('A')).workRules.staffingBalanceFlights,['KE0166']);
  await click('[data-view=rules]');await click('#day-work-override');await saveDay();p=await solvePage();
  assert.equal(workers(p,'ke'),2);assert.equal(workers(p,'mf'),1,'恢复长期范围');
  console.log('人员分担多选：选中KE分担/未选MF三岗接续、空选/改选MF/显式全部/当天独立与恢复继承、保存失败/手调/缺人回退、Excel空库导入重登和原正式/B组保持、宽窄屏均通过；'+directory);
}
