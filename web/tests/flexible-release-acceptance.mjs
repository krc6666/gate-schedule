import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const repo=fileURLToPath(new URL('../../',import.meta.url));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,label){const end=Date.now()+90000;while(Date.now()<end){const result=await fn();if(result)return result;await delay(80)}throw Error('等待超时：'+label)}

export async function flexibleReleaseAcceptance({command,state,evaluate,reload,call}){
  const config=JSON.parse(execFileSync(process.env.GATE_TEST_PYTHON??join(repo,'.venv/Scripts/python.exe'),
    ['-X','utf8','-B','-c','import json;from tests.test_flexible_task_release import release_configuration;print(json.dumps(release_configuration()))'],{cwd:repo,encoding:'utf8'}));
  let current=await command('A','import-complete-configuration',config),pid=current.selectedPlanId;
  for(const role of current.configuration.roleConfigs)if(!config.day.roleNames.includes(role.roleName))await command('A','save-role',{roleName:role.roleName,requiredCount:0});
  const sync=()=>evaluate(`(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()`);
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  await sync();await click('[data-view=schedule]');await click('#solve-draft');
  await until(()=>evaluate(`!!document.querySelector('#confirm-prepare')`),'确认排班准备');await click('#confirm-prepare');
  await until(()=>evaluate(`!document.querySelector('#confirm-prepare')&&!document.querySelector('.schedule-progress[data-run-status="running"]')`),'真实计算完成');
  const verify=p=>{
    assert.equal(p.draft.length,5,JSON.stringify(p.issues));assert.equal(p.valid,true,JSON.stringify(p.issues));
    assert.equal(new Set(p.draft.map(a=>a.memberId)).size,1);
    assert.deepEqual(p.issues,[]);assert.doesNotMatch(p.message,/时间待核对/);
  };
  current=await state('A');pid=current.selectedPlanId;verify(current.plans[pid]);
  assert.doesNotMatch(await evaluate('document.body.innerText'),/时间待核对/);
  assert.equal(await evaluate('document.querySelectorAll(".schedule-sheet .cell-warning").length'),0);
  assert.equal(await evaluate('document.querySelectorAll(".schedule-sheet .schedule-cell-vacancy,.schedule-sheet .schedule-cell-conflict").length'),0);
  assert.equal(await evaluate('Array.from(document.querySelectorAll(".schedule-sheet [title]")).some(e=>e.title.includes("时间待核对"))'),false);
  current=await command('A','adopt',{},pid);const formal=structuredClone(current.plans[pid].adopted);
  assert.deepEqual(current.plans[pid].formalIssues,[]);
  assert.equal(formal.scenario.flexibleTaskRelease,true);
  await sync();await click('[data-view=rules]');
  const beforeNavigation=structuredClone(await state('A'));
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1100,deviceScaleFactor:1,mobile:false});
    await evaluate('scrollTo(0,0)');
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true);
    await writeFile(join(repo,'.tmp',`rules-overview-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
    for(const id of ['handoff-preference-rules','baggage-rules-base','separation-rules-base','forbidden-rules-base']){
      await evaluate(`(()=>{const e=document.querySelector('#rules-search');e.value='不存在的规则xyz';e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
      await click(`[data-rule-jump="${id}"]`);
      assert.equal(await evaluate(`document.querySelector('#${id}').open&&!document.querySelector('#${id}').hidden&&document.querySelector('#rules-search').value===''`),true);
    }
    await click('#rules-collapse-all');
  }
  assert.deepEqual(await state('A'),beforeNavigation,'查找与快捷定位不得修改规则或其他资料');
  const choose=(selector,value)=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  const card=i=>`[data-flow-rule="${i}"]`;
  await click('[data-rule-jump="handoff-preference-rules"]');await click('#add-flow-rule');
  await choose(`${card(0)} [data-flow-source]`,'接机1');
  for(const [i,target] of ['接机2','登机核验','秩序'].entries()){
    await click(`${card(i)} [data-flow-add-target]`);
    await choose(`${card(i)} [data-flow-target]`,target);
    await click(`${card(i)} [data-flow-continue="0"]`);
    assert.equal(await evaluate(`document.querySelector('${card(i+1)}').open`),true,'新后续应自动定位展开');
    assert.equal(await evaluate(`document.activeElement===document.querySelector('${card(i+1)} [data-flow-source]')`),true);
    assert.equal(await evaluate(`document.querySelectorAll('${card(i+1)} [data-flow-target]').length`),0,'新来源不能擅自填下一岗');
  }
  const revision=(await state('A')).revision;await click('#save-rules');
  await until(async()=>{const s=await state('A');return s.revision>revision&&s.handoffPreferences.length===4},'保存三次接续');
  await until(()=>evaluate(`!document.querySelector('#save-rules').disabled`),'规则保存完成');
  const preferences=structuredClone((await state('A')).handoffPreferences);
  assert.deepEqual(preferences.map(r=>[r.arrivalRole,r.boardingRoles,r.enabled]),[
    ['接机1',['接机2'],true],['接机2',['登机核验'],true],['登机核验',['秩序'],true],['秩序',[],false]]);
  await click(`${card(0)} [data-flow-continue="0"]`);
  assert.equal(await evaluate(`document.querySelector('${card(1)}').open`),true);
  assert.equal((await state('A')).revision,revision+1,'沿用已有后续仅导航');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1100,deviceScaleFactor:1,mobile:false});
    await click('#rules-collapse-all');await click('[data-rule-jump="handoff-preference-rules"]');
    await evaluate(`(()=>{const e=document.querySelector('${card(0)}');e.open=true;e.scrollIntoView({block:'start'})})()`);
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true);
    await writeFile(join(repo,'.tmp',`rules-continuation-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  current=await command('A','import-complete-configuration',preview.payload);
  assert.deepEqual(current.handoffPreferences,preferences,'三段设置随Excel保留');
  const importedPid=current.selectedPlanId;
  current=await command('A','solve',{},importedPid);verify(current.plans[importedPid]);
  assert.deepEqual(current.plans[importedPid].day.flowPreferences,preferences,'实际求解读取三段设置');
  await reload();current=await state('A');verify(current.plans[importedPid]);assert.deepEqual(current.plans[pid].adopted,formal);
  assert.deepEqual(current.handoffPreferences,preferences);await click('[data-view=rules]');
  await click('[data-rule-jump="handoff-preference-rules"]');
  assert.match(await evaluate('document.body.innerText'),/接机1 → 接机2 → 登机核验 → 秩序/);
  await sync();await click('[data-view=schedule]');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1100,deviceScaleFactor:1,mobile:false});
    assert.doesNotMatch(await evaluate('document.body.innerText'),/时间待核对/);
    assert.equal(await evaluate('document.querySelectorAll(".schedule-sheet .cell-warning").length'),0);
    await writeFile(join(repo,'.tmp',`flexible-release-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  const beforeBreak=await state('A'),active=beforeBreak.plans[importedPid],removed=active.draft[0];
  current=await command('A','edit-slot',{taskId:removed.taskId,slot:0,memberId:''},importedPid);
  assert.ok(current.plans[importedPid].issues.some(i=>i.code==='coverage_shortfall'));
  await sync();await click('[data-view=schedule]');
  assert.ok(await evaluate('document.querySelectorAll(".schedule-sheet .cell-warning").length')>0,'真实缺岗仍须显示提醒');
  console.log('非专岗三班五岗、页面新增三段接续、快捷定位不改资料、宽窄屏、Excel导入后实际求解、重开和正式快照保持通过');
}
