import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const repo=fileURLToPath(new URL('../../',import.meta.url));
const python=process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe');
async function until(fn,label){const end=Date.now()+90000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error(label);}

export async function flightQualificationsAcceptance({command,state,evaluate,reload,call,directory,failSave}){
 const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
 const config=JSON.parse(execFileSync(python,['-X','utf8','-B','-c','import json;from tests.test_flight_qualifications import flight_qualification_configuration;print(json.dumps(flight_qualification_configuration()))'],{cwd:repo,encoding:'utf8'}));
 let s=await command('A','import-complete-configuration',config),pid=s.selectedPlanId;
 for(const r of s.configuration.roleConfigs)if(r.roleName!=='督导')await command('A','save-role',{...r,requiredCount:0});
 const other=await state('B');
 const sync=()=>evaluate("(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()");
 const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺控件 '+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
 const button=no=>`[data-qualification-flight="${no}"][data-qualification="督导"][data-scope=base]`;
 const set=async(no,id)=>{
   await click('[data-view=config]');await click(button(no));
   assert.match(await evaluate('document.querySelector("#app-dialog").textContent'),new RegExp(no));
   await click('#select-none');if(id)await click(`[data-qualified-person="${id}"]`);
   const revision=(await state('A')).revision;await click('#save-qualification');
   await until(async()=>(await state('A')).revision>revision,'保存独立资格');
   await until(()=>evaluate('!document.querySelector("#app-dialog")'),'保存完成');
 };
 const solve=async(expectedFailure=false)=>{
   await click('[data-view=schedule]');await click('#solve-draft');await until(()=>evaluate('!!document.querySelector("#confirm-prepare")'),'排班准备');
   await click('#confirm-prepare');
   try { await until(()=>evaluate(`(!document.querySelector("#confirm-prepare")||${expectedFailure}&&!!document.querySelector('.schedule-progress[data-run-status=failed]'))&&!document.querySelector(".schedule-progress[data-run-status=running]")`),'排班完成'); }
   catch(error){await writeFile(join(directory,'prepare-failure.txt'),await evaluate('document.body.innerText'));throw error;}
   s=await state('A');pid=s.selectedPlanId;return s.plans[pid];
 };
 const check=p=>{
   assert.equal(p.valid,true,JSON.stringify(p.issues));assert.equal(p.draft.length,2);
   for(const no of ['FD100','CX200']){
     const f=p.day.flights.find(f=>f.flightNo===no),task=p.schedule.tasks.find(t=>t.flightId===f.id&&t.roleId==='督导');
     const expected=no==='FD100'?'stable-a':'stable-b';
     assert.deepEqual(task.qualifiedMemberIds,[expected]);assert.equal(p.draft.find(a=>a.taskId===task.id).memberId,expected);
   }
 };
 await sync();await set('FD100','stable-a');await set('CX200','stable-b');
 assert.match(await evaluate(`document.querySelector('${button('FD100')}').textContent`),/甲/);
 assert.doesNotMatch(await evaluate(`document.querySelector('${button('FD100')}').textContent`),/乙/);
 let p=await solve();check(p);await command('A','adopt',{},pid);const formal=structuredClone((await state('A')).plans[pid].adopted);
 // Post-edit must be rejected by independent qualification review, despite global qualification.
 const cx=p.day.cells.find(c=>c.flightNo==='CX200'&&c.roleName==='督导');
 await command('A','edit-cell',{cellId:cx.id,text:'甲'},pid);p=(await state('A')).plans[pid];
 assert.ok(p.issues.some(i=>i.code==='ineligible'));assert.deepEqual(p.adopted,formal);
 await sync();p=await solve();check(p);
 await set('CX200',null);p=await solve(true);
 assert.match(await evaluate('document.body.innerText'),/CX200 督导.*合格内部人员不足/);
 check(p); // Existing hard attendance rule rejects this attempt; keep original table.
 await click('[data-close-dialog]');
 await set('CX200','stable-b');p=await solve();check(p);
 for(const width of [1440,390]){
   await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<600});
   await click('[data-view=config]');await click(button('CX200'));
   await writeFile(join(directory,`flight-qualification-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
   await click('[data-close-dialog]');
 }
 await call('Emulation.clearDeviceMetricsOverride');
 const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
 await writeFile(join(directory,'flight-qualifications.xlsx'),Buffer.from(bytes,'base64'));
 s=await state('A');const rev=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
 assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${rev}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
 const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
 assert.ok(preview.payload,JSON.stringify(preview));await command('A','import-complete-configuration',preview.payload);await sync();
 await failSave();assert.deepEqual((await state('A')).flightLibrary.find(f=>f.flightNo==='CX200').roles[0].qualifiedMemberIds,['stable-b']);
 await reload();
 p=await solve();check(p);assert.deepEqual(p.adopted,formal);
 const after=await state('B');assert.deepEqual(after.people,other.people);assert.deepEqual(after.workRules,other.workRules);
 console.log('航班独立资质：FD/CX分别勾选、真实重排、清空、人工违规检出、旧正式保留、Excel空库重登与宽窄屏通过；'+directory);
}
