import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const repo=fileURLToPath(new URL('../../',import.meta.url));
const python=process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe');
async function until(fn,label){const end=Date.now()+90000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error(label);}

export async function staffingPreferencesAcceptance({command,state,evaluate,reload,call,directory}){
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const config=JSON.parse(execFileSync(python,['-X','utf8','-B','-c',
    'import json;from tests.test_staffing_preferences import staffing_configuration;print(json.dumps(staffing_configuration()))'],{cwd:repo,encoding:'utf8'}));
  let s=await command('A','import-complete-configuration',config),pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!config.day.roleNames.includes(role.roleName))s=await command('A','save-role',{...role,requiredCount:0});
  const other=await state('B');
  const sync=()=>evaluate("(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()");
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺控件 '+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const value=(selector,value)=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  const save=async()=>{const before=(await state('A')).revision;await click('#save-rules');await until(async()=>(await state('A')).revision>before,'保存分人规则');await until(()=>evaluate("!document.querySelector('#save-rules').disabled"),'保存完成');};
  const solvePage=async()=>{
    await click('[data-view=schedule]');await click('#solve-draft');await until(()=>evaluate("!!document.querySelector('#confirm-prepare')"),'排班准备');await click('#confirm-prepare');
    await until(()=>evaluate("!document.querySelector('#confirm-prepare')&&!document.querySelector('.schedule-progress[data-run-status=running]')"),'实际计算完成');
    s=await state('A');pid=s.selectedPlanId;const p=s.plans[pid];assert.equal(p.valid,true,JSON.stringify(p.issues));assert.equal(p.draft.filter(a=>p.schedule.tasks.find(t=>t.id===a.taskId)?.flightId).length,3);return p;
  };
  const assigned=(p,role)=>p.draft.find(a=>a.taskId===p.schedule.tasks.find(t=>t.flightId==='ke'&&t.roleId===role).id).memberId;
  const split=p=>assert.notEqual(assigned(p,'督导'),assigned(p,'接机2'),'有可用人员时督导与接机2分人');
  const shared=p=>assert.equal(assigned(p,'督导'),assigned(p,'接机2'),'缺人或停用时仍可合法兼任');
  await sync();let p=await solvePage();shared(p);
  await command('A','adopt',{},pid);const formal=structuredClone((await state('A')).plans[pid].adopted);
  await sync();await click('[data-view=rules]');await click('[data-rule-jump="staffing-rules-base"]');
  const base='[data-work-editor="base"]',form=`${base} [data-staffing-form="exception"]`;
  await value(`${form} [data-staffing-exception-flight]`,'k e');await value(`${form} [data-staffing-first]`,'督导');await value(`${form} [data-staffing-second]`,'接机2');await click(`${form} [data-staffing-add-exception]`);
  const beforeFailure=(await state('A')).revision;
  await evaluate("window.__staffingFetch=window.fetch;window.fetch=(i,o)=>String(i).includes('/workspace/command')&&String(o?.body).includes('save-rules')?Promise.resolve(new Response(JSON.stringify({detail:'模拟分人设置保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.__staffingFetch(i,o)");
  await click('#save-rules');await until(()=>evaluate("document.body.textContent.includes('模拟分人设置保存失败')"),'保存失败提示');
  assert.equal((await state('A')).revision,beforeFailure,'保存失败原资料保持');
  assert.equal(await evaluate(`document.querySelector('${base} [data-staffing-enabled]').checked`),true,'失败保留新设置');
  await evaluate('window.fetch=window.__staffingFetch');await save();
  assert.deepEqual((await state('A')).workRules.staffingPreferences,[{flightNo:'KE*',firstRole:'督导',secondRole:'接机2',enabled:true}]);
  p=await solvePage();split(p);assert.deepEqual(p.adopted,formal,'规则重排不改旧归档');
  await click('[data-view=rules]');await click('[data-rule-jump="staffing-rules-base"]');
  await value(`${form} [data-staffing-exception-flight]`,'KE');await value(`${form} [data-staffing-first]`,'接机2');await value(`${form} [data-staffing-second]`,'督导');await click(`${form} [data-staffing-add-exception]`);
  assert.match(await evaluate(`document.querySelector('${form} [data-staffing-error]').textContent`),/已存在/);
  assert.equal(await evaluate(`document.querySelectorAll('${base} [data-staffing-rule]').length`),1);
  // A precise disabled exception overrides the airline; deleting restores it.
  await value(`${form} [data-staffing-exception-flight]`,'KE0166');await click(`${form} [data-staffing-add-exception]`);
  await click(`${base} [data-staffing-rule="1"] [data-staffing-enabled]`);await save();p=await solvePage();shared(p);
  await click('[data-view=rules]');await click(`${base} [data-staffing-rule="1"] [data-staffing-delete]`);await save();p=await solvePage();split(p);
  // Day-only settings are independent and can be switched back to maintained defaults.
  await click('[data-view=rules]');await click('#day-work-override');await click('[data-work-editor="day"] [data-staffing-enabled]');await save();p=await solvePage();shared(p);
  await click('[data-view=rules]');await click('#day-work-override');await save();p=await solvePage();split(p);
  // Real occupancy makes the other person unavailable without changing headcount.
  s=await state('A');let day=structuredClone(s.plans[pid].day);day.extraOccupancies=[{id:'busy',label:'其他保障',memberNames:['乙'],start:'10:00',end:'11:30'}];
  await command('A','save-input',{day},pid);await sync();p=await solvePage();shared(p);
  s=await state('A');day=structuredClone(s.plans[pid].day);day.extraOccupancies=[];await command('A','save-input',{day},pid);await sync();p=await solvePage();split(p);
  // Soft preference does not prohibit a deliberate legal manual assignment.
  await evaluate(`(()=>{const e=document.querySelector('[data-cell-text="ke-接机2"]');e.focus();e.textContent='甲';e.dispatchEvent(new InputEvent('input',{bubbles:true}));e.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))})()`);
  await until(async()=>{const p=(await state('A')).plans[pid];return assigned(p,'督导')===assigned(p,'接机2')},'合法人工兼任保存');
  assert.equal((await state('A')).plans[pid].valid,true);
  await click('#undo-move');await until(async()=>{const p=(await state('A')).plans[pid];return assigned(p,'督导')!==assigned(p,'接机2')},'撤销恢复分人');
  await click('[data-view=rules]');await click('[data-rule-jump="staffing-rules-base"]');
  // Existing pair can become one role, and can be restored without a new form.
  const card=`${base} [data-staffing-rule="0"]`;
  await value(`${card} [data-staffing-second]`,'');
  await value(`${card} [data-staffing-first]`,'接机2');
  const beforeSingleFailure=(await state('A')).revision;
  await evaluate("window.fetch=(i,o)=>String(i).includes('/workspace/command')&&String(o?.body).includes('save-rules')?Promise.resolve(new Response(JSON.stringify({detail:'模拟单岗位保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.__staffingFetch(i,o)");
  await click('#save-rules');await until(()=>evaluate("document.body.textContent.includes('模拟单岗位保存失败')"),'单岗位保存失败提示');
  assert.equal((await state('A')).revision,beforeSingleFailure);
  assert.equal(await evaluate(`document.querySelector('${card} [data-staffing-second]').value`),'','单岗位失败后可选岗位保持空');
  await evaluate('window.fetch=window.__staffingFetch');await save();
  const single={flightNo:'KE*',firstRole:'接机2',secondRole:'',enabled:true};
  assert.deepEqual((await state('A')).workRules.staffingPreferences,[single]);
  assert.match(await evaluate(`document.querySelector('${card} > summary').textContent`),/接机2 · 优先独立安排/);
  p=await solvePage();split(p);
  await click('[data-view=rules]');await value(`${card} [data-staffing-second]`,'督导');await save();
  p=await solvePage();split(p);
  await click('[data-view=rules]');await value(`${card} [data-staffing-second]`,'');await save();
  // A new single-role rule needs only its first select; duplicates remain visible.
  await value(`${form} [data-staffing-exception-flight]`,'KE');
  await value(`${form} [data-staffing-first]`,'接机2');await value(`${form} [data-staffing-second]`,'');
  await click(`${form} [data-staffing-add-exception]`);
  assert.match(await evaluate(`document.querySelector('${form} [data-staffing-error]').textContent`),/已存在/);
  await value(`${form} [data-staffing-exception-flight]`,'KE0166');await click(`${form} [data-staffing-add-exception]`);
  await click(`${base} [data-staffing-rule="1"] [data-staffing-enabled]`);await save();p=await solvePage();shared(p);
  await click('[data-view=rules]');await click(`${base} [data-staffing-rule="1"] [data-staffing-delete]`);await save();p=await solvePage();split(p);
  // Single-role day override and real shortage use the same persisted path.
  await click('[data-view=rules]');await click('#day-work-override');await click('[data-work-editor="day"] [data-staffing-enabled]');await save();p=await solvePage();shared(p);
  await click('[data-view=rules]');await click('#day-work-override');await save();p=await solvePage();split(p);
  s=await state('A');day=structuredClone(s.plans[pid].day);day.extraOccupancies=[{id:'busy',label:'其他保障',memberNames:['乙'],start:'10:00',end:'11:30'}];
  await command('A','save-input',{day},pid);await sync();p=await solvePage();shared(p);
  s=await state('A');day=structuredClone(s.plans[pid].day);day.extraOccupancies=[];await command('A','save-input',{day},pid);await sync();p=await solvePage();split(p);
  await click('[data-view=rules]');await click('[data-rule-jump="staffing-rules-base"]');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await evaluate(`(()=>{const e=document.querySelector('${base} [data-staffing-enabled]');for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.scrollIntoView({block:'center'})})()`);
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true);
    await writeFile(join(directory,`staffing-preferences-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  await writeFile(join(directory,'staffing-configuration.xlsx'),Buffer.from(bytes,'base64'));
  const preview=()=>evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  assert.deepEqual((await preview()).payload.workRules.staffingPreferences,[single]);
  s=await state('A');const rootRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${rootRevision}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  await command('A','import-complete-configuration',(await preview()).payload);await sync();await reload();
  await click('[data-view=rules]');assert.equal(await evaluate(`document.querySelector('${base} [data-staffing-enabled]').checked`),true);
  assert.equal(await evaluate(`document.querySelector('${card} [data-staffing-second]').value`),'');
  assert.match(await evaluate(`document.querySelector('${card} > summary').textContent`),/接机2 · 优先独立安排/);
  p=await solvePage();split(p);assert.deepEqual(p.adopted,formal);
  const finalOther=await state('B');
  assert.deepEqual(finalOther.workRules,other.workRules,'A组偏好不影响B组规则');
  assert.deepEqual(finalOther.people,other.people,'A组偏好不影响B组人员');
  console.log('优先分人：单/双岗位设置与互换、独立空闲人优先、停用/删除继承、当天例外、真实占用缺人、合法手调、Excel空库导入/模拟云重登与宽窄屏通过；'+directory);
}
