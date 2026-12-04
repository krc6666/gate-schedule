import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const repo=fileURLToPath(new URL('../../',import.meta.url));
const python=process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe');
async function until(fn,label){const end=Date.now()+90000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error(label);}

export async function preparationConfirmationAcceptance({command,state,evaluate,reload,call,directory}){
 const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
 const config=JSON.parse(execFileSync(python,['-X','utf8','-B','-c','import json;from tests.test_flight_qualifications import flight_qualification_configuration;print(json.dumps(flight_qualification_configuration()))'],{cwd:repo,encoding:'utf8'}));
 let s=await command('A','import-complete-configuration',config),pid=s.selectedPlanId;
 for(const r of s.configuration.roleConfigs)if(r.roleName!=='督导')s=await command('A','save-role',{...r,requiredCount:0});
 s=await command('A','save-duty-settings',{...s.dutyRoster,anchorDate:s.plans[pid].day.serviceDate,dutyMemberIds:s.people.map(p=>p.id),standbyMemberIds:[]});
 s=await command('A','solve',{},pid);await command('A','adopt',{},pid);
 const sync=()=>evaluate("(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()");
 const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺控件 '+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
 const value=(selector,v)=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(v)};e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
 const open=async entry=>{
   await click(entry);await until(()=>evaluate('!!document.querySelector("#prepare-duty-content[data-loaded]")'),'值班读取');
   assert.equal(await evaluate('document.querySelector("#half-rest-selector").open'),true);
   assert.equal(await evaluate('document.querySelectorAll("[data-prepare-duty-slot]").length'),2);
   assert.ok(await evaluate('document.querySelector(".prepare-confirmation").compareDocumentPosition(document.querySelector("[data-prepare-flight]")) & Node.DOCUMENT_POSITION_FOLLOWING'));
 };
 const duty=()=>evaluate('Array.from(document.querySelectorAll("[data-prepare-duty-slot]"),e=>e.value)');
 const close=()=>click('[data-close-dialog]');
 const finish=async()=>{
   await click('#confirm-prepare');
   await until(()=>evaluate('!document.querySelector("#confirm-prepare")&&!document.querySelector(".schedule-progress[data-run-status=running]")'),'实际排班完成');
   s=await state('A');pid=s.selectedPlanId;return s.plans[pid];
 };
 await sync();const other=await state('B');await click('[data-view=schedule]');
 for(const entry of ['#solve-draft','#configure-half-rest','#archive-next']){
   const before=await state('A');await open(entry);
   const date=await evaluate('document.querySelector("#prepare-date").value');
   const report=await evaluate(`fetch('/api/groups/A/duty-statistics?serviceDate=${date}').then(r=>r.json())`);
   assert.deepEqual(await duty(),report.rows.find(r=>r.date===date).dutyMemberIds.map(x=>x??''));
   const values=await duty();await value('[data-prepare-duty-slot="duty-0"]',values[1]);
   assert.deepEqual(await duty(),values.toReversed());
   await click('[data-half-rest-person="甲"]');await click('[data-work-flight-person="甲"][data-work-flight-no="FD100"]');
   assert.match(await evaluate('document.querySelector("[data-half-rest-summary]").textContent'),/甲.*FD100/);
   assert.deepEqual(await state('A'),before,'未确认不能写入');await close();assert.deepEqual(await state('A'),before,'取消不能写入');
 }
 await open('#solve-draft');
 const currentDate=await evaluate('document.querySelector("#prepare-date").value'),originalDuty=await duty();
 await value('[data-prepare-duty-slot="duty-0"]',originalDuty[1]);
 await click('[data-half-rest-person="甲"]');await click('[data-work-flight-person="甲"][data-work-flight-no="FD100"]');
 let p=await finish();assert.equal(p.valid,true,JSON.stringify(p.issues));
 assert.equal(p.day.memberAvailability.find(a=>a.memberName==='甲').halfRest,'selected-flights');
 let report=await evaluate(`fetch('/api/groups/A/duty-statistics?month=${currentDate.slice(0,7)}').then(r=>r.json())`);
 assert.deepEqual(report.rows.find(r=>r.date===currentDate).dutyMemberIds,originalDuty.toReversed());
 const formal=structuredClone(p.adopted);
 await open('#solve-draft');assert.match(await evaluate('document.querySelector("[data-half-rest-summary]").textContent'),/甲.*FD100/);
 // Invalid half-rest keeps both staged changes and saved rows intact.
 const beforeFailure=await state('A');await click('[data-work-flight-clear="甲"]');await click('#confirm-prepare');
 await until(()=>evaluate('!!document.querySelector(".dialog-error")'),'确认失败提示');
 assert.deepEqual(await state('A'),beforeFailure);
 assert.equal(await evaluate('document.querySelector("[data-half-rest-person=甲]").checked'),true);
 await click('[data-work-flight-person="甲"][data-work-flight-no="FD100"]');
 for(const width of [1440,390]){
   await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<600});
   await evaluate('document.querySelector(".modal-body").scrollTop=0');
   await writeFile(join(directory,`preparation-confirmation-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
   assert.equal(await evaluate('document.querySelector("#app-dialog").scrollWidth<=document.querySelector("#app-dialog").clientWidth+1'),true,'窄屏窗口内无横向溢出');
 }
 await call('Emulation.clearDeviceMetricsOverride');await close();
 // A late read must not submit a dialog that was cancelled while confirming.
 await evaluate("window.__preparationFetch=window.fetch;window.fetch=(input,options)=>String(input).includes('duty-statistics?serviceDate=')?new Promise(resolve=>{window.__releasePreparationRead=()=>window.__preparationFetch(input,{...options,signal:undefined}).then(resolve)}):window.__preparationFetch(input,options)");
 await click('#solve-draft');await until(()=>evaluate('!!window.__releasePreparationRead'),'延迟读取');
 await click('#confirm-prepare');await close();await evaluate('window.__releasePreparationRead();true');
 await evaluate('new Promise(r=>setTimeout(r,200))');assert.deepEqual(await state('A'),beforeFailure,'读取完成前取消不再提交');
 await evaluate('window.fetch=window.__preparationFetch');
 // A failed read stays explicit and never silently confirms unknown duty data.
 await evaluate("window.__preparationFetch=window.fetch;window.fetch=(input,options)=>String(input).includes('duty-statistics?serviceDate=')?Promise.resolve(new Response('{}',{status:503})):window.__preparationFetch(input,options)");
 await click('#solve-draft');await until(()=>evaluate('!!document.querySelector("[data-retry-preparation-duty]")'),'读取失败');
 await click('#confirm-prepare');await until(()=>evaluate('!!document.querySelector(".dialog-error")'),'读取失败拒绝确认');
 assert.deepEqual(await state('A'),beforeFailure);await evaluate('window.fetch=window.__preparationFetch');
 await until(()=>evaluate('!!document.querySelector("[data-retry-preparation-duty]")'),'读取失败重试入口');await click('[data-retry-preparation-duty]');
 await until(()=>evaluate('!!document.querySelector("#prepare-duty-content[data-loaded]")'),'重新读取恢复');await close();
 // Changing next-workday date must reload its own roster and discard date-specific edits.
 await open('#archive-next');assert.match(await evaluate('document.querySelector("[data-half-rest-summary]").textContent'),/无半休人员/);
 let nextDate=await evaluate('document.querySelector("#prepare-date").value');
 const nextDuty=await duty();await value('[data-prepare-duty-slot="duty-0"]',nextDuty[1]);
 const alternate=nextDate.slice(0,7)+'-28';await value('#prepare-date',alternate);
 await until(()=>evaluate(`document.querySelector('#prepare-duty-content').dataset.loaded===${JSON.stringify(alternate)}`),'切换日期读取');
 report=await evaluate(`fetch('/api/groups/A/duty-statistics?serviceDate=${alternate}').then(r=>r.json())`);
 assert.deepEqual(await duty(),report.rows.find(r=>r.date===alternate).dutyMemberIds);
 await value('#prepare-date',nextDate);await until(()=>evaluate(`document.querySelector('#prepare-duty-content').dataset.loaded===${JSON.stringify(nextDate)}`),'恢复后天日期');
 const actualNextDuty=await duty();await value('[data-prepare-duty-slot="duty-0"]',actualNextDuty[1]);
 p=await finish();assert.equal(p.day.serviceDate,nextDate);assert.equal(p.valid,true,JSON.stringify(p.issues));
 report=await evaluate(`fetch('/api/groups/A/duty-statistics?month=${nextDate.slice(0,7)}').then(r=>r.json())`);
 assert.deepEqual(report.rows.find(r=>r.date===nextDate).dutyMemberIds,actualNextDuty.toReversed());
 assert.deepEqual((await state('A')).plans[beforeFailure.selectedPlanId].adopted.scenario.members.map(m=>m.id),formal.scenario.members.map(m=>m.id));
 const expected=(await state('A')).dutyRoster;
 assert.deepEqual((await state('B')).dutyRoster,other.dutyRoster,'准备与确认均不写另一组轮值');
 // Complete export -> blank workspace -> import -> save, logout and reopen.
 const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
 await writeFile(join(directory,'preparation-confirmation.xlsx'),Buffer.from(bytes,'base64'));
 const backup=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
 s=await state('A');
 assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${backup.revision}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
 const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))}).then(r=>r.json())`);
 assert.ok(preview.payload);
 await command('A','import-complete-configuration',preview.payload);await sync();await reload();
 const current=await state('A');
 assert.deepEqual(current.dutyRoster,expected,'迁移及云重开保留值班调整');
 await click('[data-view=schedule]');await open('#solve-draft');await close();
 assert.deepEqual((await state('B')).people,other.people);
 // Match the screenshot's working scale: 11 people, five flights, multiple half-rest entries.
 const names=['甲','乙','丙','丁','戊','己','庚','辛','壬','癸','十一'];
 const flights=Array.from({length:5},(_,i)=>({id:`scale-${i}`,flightNo:`S${i+1}00`,windowStart:`${String(8+i*2).padStart(2,'0')}:00`,windowEnd:`${String(9+i*2).padStart(2,'0')}:00`}));
 const day={serviceDate:'2064-08-24',title:'十一人五航班核对',roster:names,roleNames:['督导'],remarks:[],remarksReviewed:true,extraOccupancies:[],transitionMinutes:0,
   roleConfigs:[{roleName:'督导',requiredCount:3,workMode:'continuous',concurrent:false}],
   memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:['督导']})),
   memberAvailability:names.map(memberName=>({memberName,participating:true})),
   cells:flights.map(f=>({id:`cell-${f.id}`,flightId:f.id,flightNo:f.flightNo,roleName:'督导',rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'})),flights};
 s=await command('A','import-complete-configuration',{day,rotationEnabled:false,rotationMinutes:60});
 pid=s.selectedPlanId;
 s=await command('A','save-duty-settings',{...s.dutyRoster,anchorDate:day.serviceDate,dutyMemberIds:s.people.filter(p=>names.includes(p.name)).map(p=>p.id),standbyMemberIds:s.people.filter(p=>names.includes(p.name)).map(p=>p.id)});
 await sync();await click('[data-view=schedule]');await open('#solve-draft');
 assert.equal(await evaluate('document.querySelectorAll("[data-half-rest-person]").length'),11);
 for(const [name,no] of [['甲','S100'],['乙','S200']]){
   await click(`[data-half-rest-person="${name}"]`);await click(`[data-work-flight-person="${name}"][data-work-flight-no="${no}"]`);
 }
 const scaledDuty=await duty();await value('[data-prepare-duty-slot="duty-0"]',scaledDuty[1]);
 for(const width of [1440,390]){
   await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<600});
   await evaluate('document.querySelector(".modal-body").scrollTop=0');
   await writeFile(join(directory,`preparation-confirmation-eleven-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
   assert.equal(await evaluate('document.querySelector("#app-dialog").scrollWidth<=document.querySelector("#app-dialog").clientWidth+1'),true);
 }
 await call('Emulation.clearDeviceMetricsOverride');p=await finish();
 assert.equal(p.valid,true,JSON.stringify(p.issues));assert.equal(p.day.memberAvailability.filter(a=>a.halfRest).length,2);
 for(const [name,no] of [['甲','S100'],['乙','S200']]){
   const person=p.schedule.members.find(m=>m.name===name);
   const assigned=p.draft.filter(a=>a.memberId===person.id).map(a=>p.schedule.tasks.find(t=>t.id===a.taskId).flightId);
   assert.deepEqual([...new Set(assigned)],[p.schedule.flights.find(f=>f.flightNo===no).id]);
 }
 const noAttendance=structuredClone(p.preparationDay);
 noAttendance.memberAvailability.forEach(a=>{a.participating=false;a.halfRest=null;delete a.workFlightNos;});
 await command('A','save-input',{day:noAttendance,rotationEnabled:false,rotationMinutes:60},pid);
 await sync();await click('[data-view=schedule]');
 await until(()=>evaluate('!!document.querySelector("#choose-duty-workers")'),'选择当天人员入口');
 const beforeChoose=await state('A');await open('#choose-duty-workers');await close();
 assert.deepEqual(await state('A'),beforeChoose);
 console.log('统一准备：各入口半休/值班、直接交换、取消不写、失败重试、日期切换、真实重排/归档、导出导入重开与宽窄屏通过；'+directory);
}
