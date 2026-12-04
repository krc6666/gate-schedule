import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const repo=fileURLToPath(new URL('../../',import.meta.url));
const python=process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe');
async function until(fn,label){const end=Date.now()+90000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error(label);}

export async function compactWorkAcceptance({command,state,evaluate,reload,call,directory}){
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const config=JSON.parse(execFileSync(python,['-X','utf8','-B','-c',
    'import json;from tests.test_compact_work import compact_configuration;print(json.dumps(compact_configuration()))'],{cwd:repo,encoding:'utf8'}));
  // Native and WASM resolve equal-cost ties differently. This input order
  // reproduces the unconstrained early/late split on the browser backend.
  config.day.cells=[config.day.cells[0],config.day.cells[2],config.day.cells[1],config.day.cells[3]];
  let s=await command('A','import-complete-configuration',config),pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!config.day.roleNames.includes(role.roleName))s=await command('A','save-role',{...role,requiredCount:0});
  const other=await state('B');
  const sync=()=>evaluate("(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()");
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺控件 '+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const save=async()=>{const before=(await state('A')).revision;await click('#save-rules');await until(async()=>(await state('A')).revision>before,'保存紧凑设置');await until(()=>evaluate("!document.querySelector('#save-rules').disabled"),'保存完成');};
  const toggle='[data-work-editor="base"] [data-compact-work]';
  const solvePage=async()=>{
    await click('[data-view=schedule]');await click('#solve-draft');await until(()=>evaluate('!!document.querySelector("#confirm-prepare")'),'准备排班');
    await click('#confirm-prepare');await until(()=>evaluate("!document.querySelector('#confirm-prepare')&&!document.querySelector('.schedule-progress[data-run-status=running]')"),'计算结束');
    s=await state('A');pid=s.selectedPlanId;const p=s.plans[pid];assert.equal(p.valid,true,JSON.stringify(p.issues));return p;
  };
  const workers=p=>Object.fromEntries(p.draft.map(a=>[p.schedule.tasks.find(t=>t.id===a.taskId).flightId,a.memberId]));
  const compact=p=>assert.deepEqual(workers(p),{f0:'甲',f1:'甲',f2:'乙',f3:'乙'});
  const split=p=>assert.deepEqual(workers(p),{f0:'甲',f1:'乙',f2:'甲',f3:'乙'});
  await sync();let p=await solvePage();assert.ok(p.schedule.tasks.every(t=>t.timingMode==='exact'));split(p);
  await command('A','adopt',{},pid);const formal=structuredClone((await state('A')).plans[pid].adopted);
  await sync();await click('[data-view=rules]');await click('[data-rule-jump="compact-work-rules-base"]');
  assert.equal(await evaluate(`document.querySelector('${toggle}').checked`),false);
  await click(toggle);
  const revision=(await state('A')).revision;
  await evaluate("window.__compactFetch=window.fetch;window.fetch=(input,options)=>String(input).endsWith('/workspace/command')?Promise.resolve(new Response(JSON.stringify({detail:'模拟保存失败'}),{status:500,headers:{'Content-Type':'application/json'}})):window.__compactFetch(input,options)");
  await click('#save-rules');await until(()=>evaluate("document.body.textContent.includes('模拟保存失败')"),'失败提示');
  assert.equal((await state('A')).revision,revision);
  assert.equal(await evaluate(`document.querySelector('${toggle}').checked`),true);
  await evaluate('window.fetch=window.__compactFetch');await save();
  split((await state('A')).plans[pid]);
  p=await solvePage();compact(p);assert.deepEqual(p.adopted,formal);
  // An ordinary manual split remains legal; the preference is never a hard rule.
  await command('A','edit-cell',{cellId:'t1',text:'乙'},pid);
  await command('A','edit-cell',{cellId:'t2',text:'甲'},pid);
  p=(await state('A')).plans[pid];assert.equal(p.valid,true);split(p);
  await sync();p=await solvePage();compact(p);
  await click('[data-view=rules]');await click(toggle);await save();p=await solvePage();split(p);
  await click('[data-view=rules]');await click(toggle);await save();
  await click('#day-work-override');await click('[data-work-editor="day"] [data-compact-work]');await save();p=await solvePage();split(p);
  assert.equal((await state('A')).workRules.compactWorkEnabled,true);
  await click('[data-view=rules]');await click('#day-work-override');await save();p=await solvePage();compact(p);
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<600});
    await click('[data-view=rules]');await click('[data-rule-jump="compact-work-rules-base"]');
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+2'),true);
    assert.match(await evaluate('document.querySelector("#compact-work-rules-base").textContent'),/每人的任务数和航班数/);
    await evaluate(`document.querySelector('${toggle}').scrollIntoView({block:"center",behavior:"instant"})`);
    await until(()=>evaluate(`(()=>{const r=document.querySelector('${toggle}').getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight})()`),'紧凑开关可见');
    await writeFile(join(directory,`compact-work-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  await writeFile(join(directory,'compact-work.xlsx'),Buffer.from(bytes,'base64'));
  s=await state('A');const groupsRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${groupsRevision}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  assert.equal(preview.payload.workRules.compactWorkEnabled,true);
  await command('A','import-complete-configuration',preview.payload);await sync();await reload();
  await click('[data-view=rules]');assert.equal(await evaluate(`document.querySelector('${toggle}').checked`),true);
  p=await solvePage();compact(p);assert.deepEqual(p.adopted,formal);
  const finalOther=await state('B');assert.deepEqual(finalOther.workRules,other.workRules);assert.deepEqual(finalOther.people,other.people);
  await writeFile(join(directory,'compact-work-result.json'),JSON.stringify({workers:workers(p),valid:p.valid,formalPreserved:true},null,2));
  const half=structuredClone(config);half.workRules.compactWorkEnabled=true;half.day.serviceDate='2064-09-01';
  half.day.memberAvailability[0].halfRest='selected-flights';half.day.memberAvailability[0].workFlightNos=['X0','X2'];
  await command('A','import-complete-configuration',half);await sync();p=await solvePage();split(p);
  assert.deepEqual(p.day.memberAvailability.find(m=>m.memberName==='甲').workFlightNos,['X0','X2']);
  // A larger day exercises real multi-person cells and the normal five-second budget.
  s=await state('A');const revision2=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${revision2}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  const dense=JSON.parse(execFileSync(python,['-X','utf8','-B','-c',
    'import json;from tests.test_compact_work import dense_compact_configuration;print(json.dumps(dense_compact_configuration(False)))'],{cwd:repo,encoding:'utf8'}));
  s=await command('A','import-complete-configuration',dense);
  for(const role of s.configuration.roleConfigs)if(role.roleName!=='核验')await command('A','save-role',{...role,requiredCount:0});
  const metrics=p=>{
    const rows=p.schedule.members.map(m=>{
      const tasks=p.draft.filter(a=>a.memberId===m.id).map(a=>p.schedule.tasks.find(t=>t.id===a.taskId));
      const minutes=t=>Number(t.split(':')[0])*60+Number(t.split(':')[1]);
      return {id:m.id,count:tasks.length,span:Math.max(...tasks.map(t=>minutes(t.end)))-Math.min(...tasks.map(t=>minutes(t.start)))};
    });
    return {rows,max:Math.max(...rows.map(r=>r.span)),total:rows.reduce((v,r)=>v+r.span,0)};
  };
  await sync();const before=metrics(await solvePage());
  await click('[data-view=rules]');await click(toggle);await save();p=await solvePage();const after=metrics(p);
  assert.equal(p.draft.length,24);assert.equal(p.schedule.tasks.length,12);
  assert.ok(after.max<before.max);assert.ok(after.total<before.total);
  assert.ok(after.rows.every(r=>r.count===3));assert.equal(after.max,200);
  assert.deepEqual(after.rows.map(r=>[r.id,r.count]),before.rows.map(r=>[r.id,r.count]));
  await writeFile(join(directory,'compact-work-dense.json'),JSON.stringify({before,after,valid:p.valid},null,2));
  await writeFile(join(directory,'compact-work-schedule.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  console.log('工作紧凑：实际页面开关重排、12班8人24人次、半休逐班必排、手调合法、失败保留、当天覆盖、导出空库重开、正式历史及宽窄屏通过');
}
