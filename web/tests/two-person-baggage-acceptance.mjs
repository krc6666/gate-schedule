import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const repo=fileURLToPath(new URL('../../',import.meta.url));
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label){const end=Date.now()+90000;while(Date.now()<end){const r=await fn();if(r)return r;await delay(80)}throw Error('等待超时：'+label)}

export async function twoPersonBaggageAcceptance({command,state,evaluate,reload,call}){
  const config=JSON.parse(execFileSync(process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe'),['-X','utf8','-B','-c',
    'import json;from tests.test_two_person_baggage_handoff import two_person_day;d=two_person_day();d["workRules"]["baggageWindow"].pop("twoPersonSecondRole");next(r for r in d["roleConfigs"] if r["roleName"]=="登机1")["requiredCount"]=1;print(json.dumps(dict(day=d,workRules=d["workRules"],handoffPreferences=d["flowPreferences"],rotationMinutes=60,rotationEnabled=True)))'],{cwd:repo,encoding:'utf8'}));
  let current=await command('A','import-complete-configuration',config),pid=current.selectedPlanId;
  for(const role of current.configuration.roleConfigs)if(!config.day.roleNames.includes(role.roleName))await command('A','save-role',{roleName:role.roleName,requiredCount:0});
  const sync=()=>evaluate(`(async()=>{for(const name of ['B','A']){const g=document.querySelector('#active-group');g.value=name;await g.onchange({target:g})}})()`);
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  await sync();await click('[data-view=rules]');
  assert.equal(await evaluate(`document.querySelector('[data-baggage-two-person-role]').value`),'大件2');
  const saveChoice=async choice=>{
    await click('[data-view=rules]');
    const before=(await state('A')).revision;
    await evaluate(`(()=>{const e=document.querySelector('[data-baggage-two-person-role]');for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.scrollIntoView({block:'center'});e.value=${JSON.stringify(choice)};e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await click('#save-rules');
    await until(async()=>{const s=await state('A');return s.revision>before&&s.workRules.baggageWindow.twoPersonSecondRole===choice},'保存两人接续选项');
    await until(()=>evaluate(`!document.querySelector('#save-rules').disabled`),'规则保存完成');
  };
  const solvePage=async()=>{
    await click('[data-view=schedule]');await click('#solve-draft');
    await until(()=>evaluate(`!!document.querySelector('#confirm-prepare')`),'重排准备');
    await click('#confirm-prepare');
    await until(()=>evaluate(`!document.querySelector('#confirm-prepare')&&!document.querySelector('.schedule-progress[data-run-status="running"]')`),'实际计算完成');
    const s=await state('A');pid=s.selectedPlanId;const p=s.plans[pid];assert.equal(p.valid,true,JSON.stringify(p.issues));return p;
  };
  const verify=(p,count,choice)=>{
    const bags=p.schedule.tasks.filter(t=>t.roleId==='大件行李拦截');assert.equal(bags.length,count);
    const owner=id=>p.draft.find(a=>a.taskId===id)?.memberId;
    const roles=count===3?['入境申报','登机1','登机2']:['入境申报',choice==='大件3'?'登机2':'登机1'];
    for(let i=0;i<count;i++)assert.equal(owner(bags[i].id),owner(p.schedule.tasks.find(t=>t.roleId===roles[i]).id),'第'+(i+1)+'轮必须实际采用对应接续');
    assert.equal(bags[1].timingLabel.includes('接续沿用大件3'),count===2&&choice==='大件3');
  };
  let p=await solvePage();verify(p,2,'大件2');
  await saveChoice('大件3');p=await solvePage();verify(p,2,'大件3');
  current=await command('A','adopt',{},pid);const formal=structuredClone(current.plans[pid].adopted);await sync();
  for(const width of [1440,390]){
    await click('[data-view=rules]');
    await call('Emulation.setDeviceMetricsOverride',{width,height:1100,deviceScaleFactor:1,mobile:false});
    await evaluate(`(()=>{const e=document.querySelector('[data-baggage-two-person-role]');for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.scrollIntoView({block:'center'})})()`);
    assert.equal(await evaluate(`document.querySelector('[data-baggage-two-person-role]').getBoundingClientRect().height>0`),true);
    assert.equal(await evaluate(`document.documentElement.scrollWidth<=innerWidth+1`),true);
    await writeFile(join(repo,'.tmp',`two-person-baggage-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1100,deviceScaleFactor:1,mobile:false});
  await saveChoice('大件2');p=await solvePage();verify(p,2,'大件2');assert.deepEqual(p.adopted,formal);
  await saveChoice('大件3');
  current=await state('A');
  const template=current.flightLibrary.find(f=>f.flightNo===p.day.flights[0].flightNo);
  await command('A','save-flight-template',{...template,windowEnd:'11:00'});
  const day=structuredClone(p.day);day.flights[0].windowEnd='11:00';
  await command('A','save-input',{day},pid);await sync();p=await solvePage();verify(p,3,'大件3');
  assert.deepEqual(p.adopted,formal,'改成三人不改旧归档');
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
  assert.equal(preview.payload.workRules.baggageWindow.twoPersonSecondRole,'大件3');
  await reload();current=await state('A');p=current.plans[pid];verify(p,3,'大件3');
  assert.equal(current.workRules.baggageWindow.twoPersonSecondRole,'大件3');assert.deepEqual(p.adopted,formal);
  await click('[data-view=rules]');assert.equal(await evaluate(`document.querySelector('[data-baggage-two-person-role]').value`),'大件3');
  console.log('两人大件接续：页面2→3→2切换实际生效，三人顺序保持，Excel与重开保留选项，正式不变');
}
