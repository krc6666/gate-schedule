import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const repo=fileURLToPath(new URL('../../',import.meta.url));
const python=process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label){const end=Date.now()+90000;while(Date.now()<end){const value=await fn();if(value)return value;await delay(80)}throw Error('等待超时：'+label)}

export async function baggageEnabledAcceptance({command,state,evaluate,reload,call,directory}){
  const config=JSON.parse(execFileSync(python,['-X','utf8','-B','-c',
    'import json;from tests.test_baggage_enabled import configuration;print(json.dumps(configuration(True)))'],{cwd:repo,encoding:'utf8'}));
  let current=await command('A','import-complete-configuration',config),pid=current.selectedPlanId;
  for(const role of current.configuration.roleConfigs)if(role.roleName!=='大件行李拦截')await command('A','save-role',{...role,requiredCount:0});
  const sync=()=>evaluate(`(async()=>{for(const name of ['B','A']){const g=document.querySelector('#active-group');g.value=name;await g.onchange({target:g})}})()`);
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error(${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  await sync();await click('[data-view=rules]');
  const other=await state('B');
  const toggle=async enabled=>{
    await click('[data-view=rules]');
    const revision=(await state('A')).revision;
    await evaluate(`(()=>{const e=document.querySelector('[data-baggage-enabled]');for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.checked=${enabled};e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await click('#save-rules');
    await until(async()=>{const s=await state('A');return s.revision>revision&&s.workRules.baggageEnabled===enabled},'保存大件开关');
    await until(()=>evaluate(`!document.querySelector('#save-rules').disabled`),'保存完成');
  };
  const solvePage=async()=>{
    await click('[data-view=schedule]');await click('#solve-draft');
    await until(()=>evaluate(`!!document.querySelector('#confirm-prepare')`),'准备排班');
    await click('#confirm-prepare');
    await until(()=>evaluate(`!document.querySelector('#confirm-prepare')&&!document.querySelector('.schedule-progress[data-run-status="running"]')`),'实际求解完成');
    current=await state('A');pid=current.selectedPlanId;return current.plans[pid];
  };
  let p=await solvePage();assert.equal(p.draft.length,2);
  await command('A','adopt',{},pid);const formal=structuredClone((await state('A')).plans[pid].adopted);
  await sync();await toggle(false);p=await solvePage();
  assert.equal(p.draft.length,0);assert.equal(p.valid,true,JSON.stringify(p.issues));
  assert.equal(p.schedule.tasks.filter(t=>t.roleId==='大件行李拦截').length,2,'保留真实轮次供手填');
  assert.deepEqual(p.adopted,formal,'关闭不能改旧归档');
  assert.equal(await evaluate(`document.querySelector('[data-cell-text="Abag"]').textContent.trim()`),'');
  assert.equal(await evaluate(`!!document.querySelector('[data-cell-id="Abag"].schedule-cell-vacancy')`),false);
  await evaluate(`(()=>{const e=document.querySelector('[data-cell-text="Abag"]');e.focus();e.textContent='甲';e.dispatchEvent(new InputEvent('input',{bubbles:true}));e.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))})()`);
  await until(async()=>{const s=await state('A');return s.plans[pid].draft.length===1},'手填实际轮次保存');
  p=(await state('A')).plans[pid];assert.equal(p.valid,true,JSON.stringify(p.issues));assert.equal(p.cellDrafts?.Abag,undefined);
  const verifyCount=async()=>{
    const stats=await evaluate(`fetch('/api/groups/A/role-statistics?month=2057-08').then(r=>r.json())`);
    const bag=stats.roles.find(r=>r.roleName==='大件行李拦截');assert.equal(bag.members.find(m=>m.memberName==='甲').count,1);
  };
  await verifyCount();
  const excel=await evaluate(`fetch('/api/groups/A/workspace/export/${pid}?view=current').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  const path=join(directory,'manual-baggage.xlsx');await writeFile(path,Buffer.from(excel,'base64'));
  execFileSync(python,['-X','utf8','-B','-c','import sys;from openpyxl import load_workbook;b=load_workbook(sys.argv[1]);r=next(r for r in b.worksheets[0].values if r[0]=="大件行李拦截");assert r[1]=="甲",r;print("manual Excel checked")',path],{cwd:repo,encoding:'utf8'});
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  assert.equal(preview.payload.workRules.baggageEnabled,false);
  await command('A','adopt',{},pid);await sync();await click('[data-view=history]');
  const archived=await evaluate(`Array.from(document.querySelectorAll('.history-matrix tbody tr')).find(r=>r.querySelector('th')?.textContent==='大件行李拦截')?.textContent`);
  assert.match(archived,/甲/);assert.doesNotMatch(archived,/待安排|待配置/,'关闭时归档的空轮保持空白');
  await reload();p=(await state('A')).plans[pid];assert.equal(p.draft.length,1);assert.equal(p.valid,true);await verifyCount();
  await click('[data-view=rules]');assert.equal(await evaluate(`document.querySelector('[data-baggage-enabled]').checked`),false);
  assert.equal(await evaluate(`document.querySelector('[data-work-editor="base"]').textContent.includes('已关闭 · 可手动填人并计轮次')`),true,'关闭摘要应清楚显示中文');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await evaluate(`(()=>{const e=document.querySelector('[data-baggage-enabled]');for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.scrollIntoView({block:'center'})})()`);
    assert.equal(await evaluate(`document.documentElement.scrollWidth<=innerWidth+1`),true);
    await writeFile(join(directory,`baggage-enabled-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await toggle(true);p=await solvePage();assert.equal(p.draft.length,2);assert.equal(p.valid,true,JSON.stringify(p.issues));
  assert.deepEqual(await state('B'),other,'A组开关不改B组');
  console.log('大件开关：关闭自动留空无报警，手填真实人员保存/统计/Excel/重登，开启恢复轮换，A/B及宽窄屏通过');
}
