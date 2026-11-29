import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const repo=fileURLToPath(new URL('../../',import.meta.url));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,label){const end=Date.now()+90000;while(Date.now()<end){if(await fn())return;await delay(80)}throw Error('等待超时：'+label)}

export async function supportModeAcceptance({command,state,evaluate,reload,call}){
  const blank=await evaluate(`fetch('/api/groups/A/workspace/backup').then(r=>r.json())`);
  const config=JSON.parse(execFileSync(process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe'),
    ['-X','utf8','-B','-c','import json;from tests.test_support_mode import support_configuration_fixture;print(json.dumps(support_configuration_fixture()))'],{cwd:repo,encoding:'utf8'}));
  for(const flight of config.flightLibrary)for(const role of flight.roles)role.supportRole=false;
  let s=await command('A','import-complete-configuration',config),pid=s.selectedPlanId;
  for(const r of s.configuration.roleConfigs)if(!config.day.roleNames.includes(r.roleName))s=await command('A','save-role',{roleName:r.roleName,requiredCount:0});
  const sync=()=>evaluate(`(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()`);
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('控件不存在：'+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const mouseClick=async selector=>{
    const point=await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e?.checkVisibility())throw Error('控件不可见：'+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await call('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
    await call('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});
  };
  const saved=async action=>{const revision=(await state('A')).revision;await action();await until(async()=>((await state('A')).revision>revision),'设置保存');await until(()=>evaluate('!document.querySelector("#support-mode")?.disabled'),'控件恢复');};
  const solvePage=async supportMode=>{
    await click('[data-view=schedule]');await click('#solve-draft');
    await until(()=>evaluate(`!!document.querySelector('#confirm-prepare')`),'排班准备');
    if(supportMode!==undefined&&await evaluate('document.querySelector("#prepare-support-mode").checked')!==supportMode)await mouseClick('#prepare-support-mode');
    await click('#confirm-prepare');
    await until(()=>evaluate(`!document.querySelector('#confirm-prepare')&&!document.querySelector('.schedule-progress[data-run-status="running"]')`),'页面实际求解');
    const next=await state('A');return next.plans[next.selectedPlanId];
  };
  await sync();let p=await solvePage();assert.equal(p.draft.length,5);
  s=await command('A','archive-only',{},pid);const formal=structuredClone(s.plans[pid].adopted);
  await sync();await click('[data-view=config]');await mouseClick('#template-CX937 > summary');
  const selected='[data-template-support="CX937"][data-template-role="接机1"]';
  assert.equal(await evaluate('document.querySelector("#support-mode").checked'),false);
  await saved(()=>mouseClick(selected));
  s=await state('A');assert.equal(s.supportMode,false);
  assert.equal(await evaluate('document.querySelector("[data-template-support=KE0166][data-template-role=接机1]").checked'),false,'改一个航班不改变其他航班');
  p=await solvePage();assert.equal(p.draft.length,5,'模式关闭时勾选不限制常规流动');
  await saved(()=>mouseClick('#schedule-support-mode'));
  s=await state('A');assert.equal(s.supportMode,true);
  assert.equal(s.plans[pid].draft.length,5,'排班页切换保留当前安排');
  await click('#solve-draft');assert.equal(await evaluate('document.querySelector("#prepare-support-mode").checked'),true);
  const beforeCancel=await state('A');await mouseClick('#prepare-support-mode');
  await click('#prepare-keep-day-config');
  assert.equal(await evaluate('document.querySelector("#prepare-support-mode").checked'),false,'重绘保留暂存选择');
  await click('#app-dialog [data-close-dialog]');
  assert.deepEqual(await state('A'),beforeCancel,'取消准备不保存模式或其他修改');
  p=await solvePage(false);assert.equal(p.draft.length,5);assert.equal((await state('A')).supportMode,false);
  await click('[data-view=config]');assert.equal(await evaluate('document.querySelector("#support-mode").checked'),false);
  await saved(()=>mouseClick('#support-mode'));
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1100,deviceScaleFactor:1,mobile:false});
    await evaluate(`(()=>{document.querySelector('#template-CX937').open=true;document.querySelector('#position-rules').scrollIntoView({block:'start'})})()`);
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true);
    await writeFile(join(repo,'.tmp',`support-mode-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1100,deviceScaleFactor:1,mobile:false});
  await click('[data-view=schedule]');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1100,deviceScaleFactor:1,mobile:false});
    await evaluate('document.querySelector("#schedule-support-mode").scrollIntoView({block:"center"})');
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true);
    await writeFile(join(repo,'.tmp',`support-schedule-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
    await click('#solve-draft');
    await writeFile(join(repo,'.tmp',`support-preparation-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
    await click('#app-dialog [data-close-dialog]');
  }
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1100,deviceScaleFactor:1,mobile:false});
  p=await solvePage();assert.equal(p.draft.length,2);assert.ok(p.issues.some(i=>i.code==='coverage_shortfall'));
  assert.equal(p.supportSettings.allowSameFlightHandoffs,true);
  assert.deepEqual(p.schedule.tasks.filter(t=>p.draft.some(a=>a.taskId===t.id)).map(t=>t.roleId).sort(),['接机1','秩序'].sort(),'同一航班正常衔接两岗');
  assert.ok(!p.issues.some(i=>i.code==='support_group_exclusive'));
  s=await state('A');assert.deepEqual(s.plans[pid].adopted,formal);
  const task=p.schedule.tasks.find(t=>t.roleId==='接机2'),member=s.people.find(m=>m.name==='甲').id;
  s=await command('A','edit-slot',{taskId:task.id,slot:0,memberId:member},pid);
  assert.ok(s.plans[pid].issues.some(i=>i.code==='support_group_exclusive'),'人工增加同组其他航班任务必须标红');
  console.log('支援模式：逐岗位开关、模式开关、页面重排及人工反向通过');
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  assert.equal(preview.payload.supportMode,true);
  assert.equal(preview.payload.flightLibrary.find(f=>f.flightNo==='CX937').roles.find(r=>r.roleName==='接机1').supportRole,true);
  const groupsRevision=await evaluate(`fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(s=>s.revision)`);
  const restore=await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${(await state('A')).revision}&expectedGroupsRevision=${groupsRevision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`);
  assert.equal(restore,200);assert.equal(Object.keys((await state('A')).plans).length,0);
  const fresh=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  await command('A','import-complete-configuration',fresh.payload);await reload();s=await state('A');
  assert.equal(s.supportMode,true);const newPid=s.selectedPlanId;
  s=await command('A','solve',{},newPid);assert.equal(s.plans[newPid].draft.length,2);
  assert.deepEqual(s.plans[pid].adopted,formal);
  await sync();await click('[data-view=config]');assert.equal(await evaluate(`document.querySelector('${selected}').checked`),true);
  await click('[data-view=schedule]');await saved(()=>mouseClick('#schedule-support-mode'));
  await click('[data-view=config]');assert.equal(await evaluate('document.querySelector("#support-mode").checked'),false);
  assert.equal(await evaluate(`document.querySelector('${selected}').checked`),true,'关闭保留岗位勾选');
  p=await solvePage();assert.equal(p.draft.length,5);
  await click('#archive-next');assert.equal(await evaluate('document.querySelector("#prepare-support-mode").checked'),false);
  await mouseClick('#prepare-support-mode');const beforeArchiveCancel=await state('A');
  await click('#app-dialog [data-close-dialog]');assert.deepEqual(await state('A'),beforeArchiveCancel);
  await click('#archive-next');await mouseClick('#prepare-support-mode');await click('#confirm-prepare');
  await until(async()=>{const next=await state('A');return next.selectedPlanId!==newPid;},'归档并生成下一班');
  await until(()=>evaluate(`!document.querySelector('#confirm-prepare')&&!document.querySelector('.schedule-progress[data-run-status="running"]')`),'归档页面更新完成');
  s=await state('A');assert.equal(s.supportMode,true);
  const nextPlan=s.plans[s.selectedPlanId];
  assert.equal(nextPlan.supportSettings.enabled,true);
  assert.ok(nextPlan.draft.length<5,'下一班清除原固定人选后仍按支援规则限制兼任，不强制提高支援岗优先级');
  assert.ok(!nextPlan.issues.some(i=>i.code==='support_group_exclusive'));
  assert.equal(s.plans[newPid].adopted.scenario.supportSettings.enabled,false,'原班按原常规模式归档');
  assert.equal(s.plans[newPid].adopted.assignments.length,5);
  await sync();await click('[data-view=schedule]');assert.equal(await evaluate('document.querySelector("#schedule-support-mode").checked'),true);
  console.log('支援模式：排班页保存、准备窗口取消/重绘/确认、归档新旧模式隔离通过');
  console.log('支援模式：Excel空库导入、退出重登、实际规则保留、关闭恢复流动及旧正式不变通过');
}
