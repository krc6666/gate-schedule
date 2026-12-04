import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

export async function positionCopyAcceptance({command,state,evaluate,reload,call,blank}) {
  await mkdir(fileURLToPath(new URL('../../.tmp/position-copy/',import.meta.url)),{recursive:true});
  const until=async(fn,label)=>{const end=Date.now()+90000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error('复制岗位等待超时：'+label);};
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const input=(selector,value)=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  const saved=async action=>{const rev=(await state('A')).revision;await action();await until(async()=> (await state('A')).revision>rev,'保存');await until(()=>evaluate('!document.querySelector("#copy-flight-roles")?.disabled&&!document.querySelector("#save-flight-template")?.disabled'),'页面恢复');};
  await click('[data-view=flights]');await click('#new-flight-template');
  await input('#template-number','NEW888');await input('#template-start','18:00');await input('#template-end','19:15');
  await saved(()=>click('#save-flight-template'));
  // Several flights exercise the visible list and narrow-screen wrapping.
  for(let i=1;i<=5;i++)await command('A','create-flight-template',{flightNo:`COPY${i}`,windowStart:'20:00',windowEnd:'21:00'});
  await evaluate(`(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()`);
  await click('[data-view=config]');
  await input('#copy-source-flight','CX937');await input('#copy-target-flight','CX937');
  assert.equal(await evaluate('document.querySelector("#copy-flight-roles").disabled'),true,'不能覆盖自己');
  await input('#copy-target-flight','NEW888');
  const before=await state('A'),beforeB=await state('B');
  const source=before.flightLibrary.find(f=>f.flightNo==='CX937'),target=before.flightLibrary.find(f=>f.flightNo==='NEW888');
  assert.ok(source.roles.some(r=>r.supportRole),'来源携带支援标记');
  await evaluate('window.copyPrompts=[];window.confirm=m=>{window.copyPrompts.push(m);return false}');
  await click('#copy-flight-roles');assert.deepEqual(await state('A'),before,'取消覆盖不改数据');
  assert.match((await evaluate('window.copyPrompts'))[0],/CX937.*NEW888/);
  await evaluate(`window.confirm=()=>true;window.copyFetch=window.fetch;window.fetch=(i,o)=>String(o?.body).includes('copy-flight-roles')?Promise.resolve(new Response(JSON.stringify({detail:'模拟复制保存失败'}),{status:503,headers:{'Content-Type':'application/json'}})):window.copyFetch(i,o)`);
  await click('#copy-flight-roles');await until(()=>evaluate('document.querySelector("#copy-positions-status")?.textContent.includes("未保存")'),'保存失败提示');
  assert.deepEqual(await state('A'),before,'失败原子保持');
  assert.deepEqual(await evaluate('[document.querySelector("#copy-source-flight").value,document.querySelector("#copy-target-flight").value]'),['CX937','NEW888'],'失败保留选择供重试');
  await evaluate('window.fetch=window.copyFetch');await saved(()=>click('#copy-flight-roles'));
  let after=await state('A'),copied=after.flightLibrary.find(f=>f.flightNo==='NEW888');
  const expectedRoles=source.roles.map(r=>({...r,qualifiedMemberIds:r.qualifiedMemberIds??before.people.filter(p=>p.eligibleRoleNames.includes(r.roleName)).map(p=>p.id)}));
  assert.deepEqual(copied.roleNames,source.roleNames);assert.deepEqual(copied.roles,expectedRoles,'复制来源航班的实际资质名单，旧通用名单明确封存');
  assert.equal(copied.windowStart,target.windowStart);assert.equal(copied.windowEnd,target.windowEnd);
  assert.deepEqual(after.flightLibrary.filter(f=>f.flightNo!=='NEW888'),before.flightLibrary.filter(f=>f.flightNo!=='NEW888'));
  assert.deepEqual(after.people,before.people,'人员基本资料保持');assert.deepEqual(after.plans,before.plans,'旧班表保持');
  assert.deepEqual(await state('B'),beforeB,'B组保持');
  for(const width of [1440,390]) {
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await evaluate('document.querySelector("#position-rules").scrollIntoView({block:"start"})');
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true);
    assert.equal(await evaluate('(()=>{const r=document.querySelector("#copy-flight-roles").getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1})()'),true);
    await writeFile(fileURLToPath(new URL(`../../.tmp/position-copy/config-${width}.png`,import.meta.url)),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');await reload();
  after=await state('A');assert.deepEqual(after.flightLibrary.find(f=>f.flightNo==='NEW888'),copied);
  const bytes=await evaluate("fetch('/api/groups/A/workspace/configuration/export').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))");
  const groupsRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(s=>s.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${after.revision}&expectedGroupsRevision=${groupsRevision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).flightLibrary.some(f=>f.flightNo==='NEW888'),false);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  await command('A','import-complete-configuration',preview.payload);await reload();
  await evaluate('window.confirm=()=>true');
  after=await state('A');assert.deepEqual(after.flightLibrary.find(f=>f.flightNo==='NEW888'),copied);
  await click('[data-view=schedule]');await click('#solve-draft');await click('#prepare-latest-config');
  await click('#prepare-no-flights');
  await evaluate('(()=>{const e=[...document.querySelectorAll("[data-prepare-flight]")].find(e=>e.closest("tr").textContent.includes("NEW888"));if(!e)throw Error("准备窗口缺少新增航班");e.click()})()');
  await saved(()=>click('#confirm-prepare'));
  await until(()=>evaluate('!document.querySelector("#confirm-prepare")&&!document.querySelector(".schedule-progress[data-run-status=running]")'),'实际重排');
  after=await state('A');const p=after.plans[after.selectedPlanId];
  assert.deepEqual(p.day.flights.map(f=>f.flightNo),['NEW888']);
  for(const role of source.roles) {
    const tasks=p.schedule.tasks.filter(t=>t.roleId===role.roleName);
    assert.equal(tasks.reduce((sum,t)=>sum+t.requiredCount,0),role.requiredCount??after.configuration.roleConfigs.find(r=>r.roleName===role.roleName).requiredCount,'复制人数用于实际任务');
  }
  console.log('岗位复制：真实新增、顶部选择、取消覆盖/失败重试、完整复制、宽窄屏、A/B/旧班保持、云重登、Excel空库导入后实际使用通过');
}
