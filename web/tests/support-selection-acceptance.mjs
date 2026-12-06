import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';

const repo=fileURLToPath(new URL('../../',import.meta.url));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,label){const end=Date.now()+90000;while(Date.now()<end){if(await fn())return;await delay(80)}throw Error('等待超时：'+label)}

export async function supportSelectionAcceptance({command,state,evaluate,reload,call}){
  const config=JSON.parse(execFileSync(process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe'),
    ['-X','utf8','-B','-c','import json;from tests.test_support_selection import selection_configuration;print(json.dumps(selection_configuration()))'],{cwd:repo,encoding:'utf8'}));
  // Use another day so source migration cannot replace the preceding history.
  config.day.serviceDate='2026-09-02';
  let s=await command('A','import-complete-configuration',config),pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!config.day.roleNames.includes(role.roleName))s=await command('A','save-role',{roleName:role.roleName,requiredCount:0});
  s=await command('A','solve',{},pid);
  const task=s.plans[pid].schedule.tasks.find(t=>t.supportSelection),taskId=task.id;
  const ids=Object.fromEntries(s.people.map(p=>[p.name,p.id]));
  const assigned=p=>p.draft.filter(a=>a.taskId===taskId).map(a=>a.memberId);
  assert.deepEqual(assigned(s.plans[pid]),[],'未选的支援岗应留空');
  const groupB=await state('B');
  const sync=()=>evaluate(`(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()`);
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('控件不存在：'+${JSON.stringify(selector)});e.click()})()`);
  const cell=`[data-drop-ids='${JSON.stringify([taskId])}'] [data-support-pick]`;
  const saved=async action=>{const rev=(await state('A')).revision;await action();await until(async()=>((await state('A')).revision>rev),'保存手选人员');await until(()=>evaluate('!document.querySelector("#solve-draft").disabled'),'保存后恢复操作');};
  const open=async()=>{await click(cell);await until(()=>evaluate('!!document.querySelector("#schedule-candidate-menu [data-candidate-id]")'),'点击支援格直接弹出人员名单');};
  const pick=async name=>{await open();await saved(()=>click(`[data-candidate-id="${ids[name]}"]`));};
  const solve=async()=>{
    await click('#solve-draft');await until(()=>evaluate('!!document.querySelector("#confirm-prepare")'),'准备窗口');
    await click('#confirm-prepare');await until(()=>evaluate('!document.querySelector("#confirm-prepare")&&!document.querySelector(".schedule-progress[data-run-status=running]")'),'页面重排');
    return (await state('A')).plans[pid];
  };
  await sync();await click('[data-view=schedule]');
  assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(cell)})`),true);
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(cell)}).contentEditable`),'false');
  await open();const beforeFailure=await state('A');
  await evaluate(`(()=>{const original=window.fetch;window.fetch=async function(input,init){const url=String(input?.url??input);if(url.includes('/workspace/command')&&init?.body&&JSON.parse(init.body).action==='edit-slot'){window.fetch=original;return new Response(JSON.stringify({error:'隔离测试保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})}return original.call(this,input,init)}})()`);
  await click(`[data-candidate-id="${ids['甲']}"]`);
  await until(()=>evaluate('!document.querySelector("#solve-draft").disabled'),'失败后可重试');
  assert.deepEqual(await state('A'),beforeFailure,'保存失败保留原安排和所选记录');
  await pick('甲');assert.deepEqual(assigned((await state('A')).plans[pid]),[ids['甲']]);
  assert.match(await evaluate(`document.querySelector(${JSON.stringify(cell)}).textContent`),/甲/);
  assert.deepEqual(assigned(await solve()),[ids['甲']],'重排保持甲');
  await pick('乙');assert.deepEqual(assigned((await state('A')).plans[pid]),[ids['乙']]);
  await saved(()=>click('#undo-move'));assert.deepEqual(assigned((await state('A')).plans[pid]),[ids['甲']]);
  await open();await saved(()=>click('[data-clear-slot]'));
  assert.deepEqual(assigned(await solve()),[],'清空后重排不能补其他人');
  await pick('乙');assert.deepEqual(assigned(await solve()),[ids['乙']]);
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await open();
    assert.equal(await evaluate('(()=>{const r=document.querySelector("#schedule-candidate-menu").getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1})()'),true,'宽窄屏选人浮层可操作');
    await writeFile(join(repo,'.tmp',`support-selection-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
    await click('[data-close-picker]');
  }
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  const beforeExport=await state('A');
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  const imported=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  assert.deepEqual(imported.payload.history.state.plans[pid].supportSettings.selections[taskId],[ids['乙']]);
  await reload();await click('[data-view=schedule]');
  assert.deepEqual(assigned(await solve()),[ids['乙']],'保存模拟云退出重登后仍保留指定乙');
  assert.deepEqual((await state('A')).plans[pid].supportSettings.selections,beforeExport.plans[pid].supportSettings.selections);
  assert.deepEqual(await state('B'),groupB,'A组手选不改变B组');
  console.log('支援逐格选人：直接点格弹名单、选甲显示甲、重排保持、改乙/撤销/清空、宽窄屏、Excel历史及模拟云重登通过');
}
