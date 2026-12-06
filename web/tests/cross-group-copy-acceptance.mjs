import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function crossGroupCopyAcceptance({state,command,evaluate,reload,call,directory}) {
  console.log('Cross-group copy: starting fixture');
  await evaluate('window.confirm=()=>true');
  const until=async(fn,label)=>{const end=Date.now()+45000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error('跨组复制等待超时：'+label);};
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺控件：'+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const input=(selector,value)=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  const backup=()=>evaluate("fetch('/api/groups/B/workspace/backup').then(r=>r.json())");
  const switchGroup=async(group)=>{await input('#active-group',group);await until(()=>evaluate(`document.querySelector('#active-group').value==='${group}'&&!document.querySelector('#active-group').disabled`),'切组');await click('[data-view=config]');};
  const blank=await backup(),role='登机主验',extra='跨组新增岗';
  const config=group=>{
    const roster=['甲','乙'];const flights=[{id:'f1',flightNo:'CX937',windowStart:'10:00',windowEnd:'11:00'},{id:'f2',flightNo:'FD573',windowStart:'12:00',windowEnd:'13:00'}];
    return {source:'跨组复制隔离验收',rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
      peopleIds:{'甲':group+'-a','乙':group+'-b'},
      day:{serviceDate:'2063-08-24',title:'跨组复制',remarks:[],remarksReviewed:true,extraOccupancies:[],releasePolicy:'task',attendanceMode:'duty',transitionMinutes:0,
        flights,roleNames:[role],roster,roleConfigs:[{roleName:role,requiredCount:1,workMode:'continuous'}],
        memberConfigs:roster.map(memberName=>({memberName,eligibleRoleNames:[role]})),
        memberAvailability:roster.map(memberName=>({memberName,participating:true})),
        cells:flights.map(f=>({id:f.id+'-role',flightId:f.id,flightNo:f.flightNo,roleName:role,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'}))}};
  };
  await command('A','import-complete-configuration',config('A'));
  await command('B','import-complete-configuration',config('B'));
  for(const g of ['A','B']){
    for(const r of (await state(g)).configuration.roleConfigs)if(r.roleName!==role)await command(g,'save-role',{...r,requiredCount:0});
  }
  await command('A','add-template-role',{flightNo:'CX937',roleName:extra,sourceRoleName:role});
  await command('A','save-flight-template',{flightNo:'CX937',roleNames:[role,extra],roles:[
    {roleName:role,requiredCount:2,workModeOverride:'continuous',exclusiveSameFlight:false,supportRole:true,qualifiedMemberIds:['A-a'],workStart:'10:05',workEnd:'10:35'},
    {roleName:extra,requiredCount:0,workModeOverride:'arrival',exclusiveSameFlight:true,supportRole:false,qualifiedMemberIds:['A-a']}]});
  await command('B','save-flight-qualification',{flightNo:'CX937',roleName:role,qualifiedMemberIds:['B-a','B-b']});
  console.log('Cross-group copy: fixture ready');
  await switchGroup('B');
  assert.equal(await evaluate("document.querySelector('#copy-flight-roles').textContent"),'复制岗位配置');
  assert.equal(await evaluate("document.querySelector('.position-copy-label').textContent"),'本组航班间复制：');
  assert.equal(await evaluate("document.querySelector('#open-cross-group-copy').textContent"),'从其他组复制岗位配置');
  const open=async()=>{await click('#open-cross-group-copy');await until(()=>evaluate('!!document.querySelector("#cross-copy-source-group")'),'独立弹窗');};
  const choose=async()=>{await input('#cross-copy-source-flight','CX937');await input('#cross-copy-target-flight','CX937');};
  await open();
  console.log('Cross-group copy: dialog opened');
  assert.equal(await evaluate("document.querySelector('#cross-copy-target-group').textContent"),'B组（当前组）');
  assert.equal(await evaluate("document.querySelector('#cross-copy-source-group').value"),'A');
  assert.equal(await evaluate("document.querySelectorAll('#cross-copy-target-group select').length"),0);
  await input('#cross-copy-source-flight','CX937');
  assert.equal(await evaluate("document.querySelector('#cross-copy-target-flight').value"),'CX937','同号目标自动选中');
  assert.match(await evaluate("document.querySelector('#cross-copy-summary').textContent"),/新增（需选择资质）：跨组新增岗/);
  assert.equal(await evaluate("document.querySelector('.cross-copy-scope').open"),false);
  await input('#cross-copy-target-flight','FD573');await input('#cross-copy-source-flight','CX937');
  assert.equal(await evaluate("document.querySelector('#cross-copy-target-flight').value"),'FD573','保留手选异号目标');
  await choose();const before=await backup();
  await evaluate('window.confirm=()=>false');await click('#confirm-cross-group-copy');assert.deepEqual(await backup(),before);
  await evaluate('window.confirm=()=>true');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<600});
    assert.equal(await evaluate("(()=>{const d=document.querySelector('#app-dialog'),r=d.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&d.scrollWidth<=d.clientWidth+1})()"),true);
    await writeFile(join(directory,`cross-group-copy-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  // A failed save keeps both selections and all persisted data for retry.
  await evaluate("window.__copyFetch=window.fetch;window.fetch=(url,init)=>String(url).endsWith('/workspace/command')&&JSON.parse(init?.body||'{}').action==='copy-other-group-flight-roles'?Promise.resolve(new Response(JSON.stringify({detail:'模拟复制保存失败'}),{status:503})):window.__copyFetch(url,init)");
  await click('#confirm-cross-group-copy');await until(()=>evaluate("document.querySelector('.dialog-error')?.textContent.includes('模拟复制保存失败')"),'失败保留');
  assert.equal(await evaluate("document.querySelector('#cross-copy-source-flight').value"),'CX937');
  assert.equal(await evaluate("document.querySelector('#cross-copy-target-flight').value"),'CX937');
  assert.deepEqual(await backup(),before);
  await evaluate('window.fetch=window.__copyFetch');
  await click('#confirm-cross-group-copy');await until(()=>evaluate('!document.querySelector("#app-dialog")'),'复制完成');
  const after=await backup();assert.deepEqual(after.groups.A,before.groups.A);assert.deepEqual(after.shared,before.shared);
  const check=async()=>{
    const s=await state('B'),f=s.flightLibrary.find(f=>f.flightNo==='CX937');
    assert.deepEqual(f.roleNames,[role,extra]);
    assert.deepEqual(f.roles.map(r=>[r.roleName,r.requiredCount,r.workModeOverride,r.exclusiveSameFlight,r.supportRole,r.qualifiedMemberIds]),[
      [role,2,'continuous',false,true,['B-a','B-b']],[extra,0,'arrival',true,false,[]]]);
    assert.equal(f.roles[0].workStart,'10:05');assert.equal(f.roles[0].workEnd,'10:35');
    assert.deepEqual(s.people.map(p=>p.id),['B-a','B-b']);
    assert.equal(s.flightLibrary.find(f=>f.flightNo==='FD573').roles[0].requiredCount,1);
  };
  await check();
  assert.equal(await evaluate("document.querySelector('#template-CX937').open"),true,'成功直接展开目标');
  assert.equal(await evaluate("document.activeElement===document.querySelector('#template-CX937 > summary')"),true,'键盘焦点在目标航班');
  assert.match(await evaluate("document.querySelector('.app-message').textContent"),/A组 CX937.*B组 CX937.*跨组新增岗.*资质/);
  assert.match(await evaluate("document.querySelector('#template-CX937 [data-cross-copy-result]').textContent"),/待选择资质.*跨组新增岗/);
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<600});
    await evaluate("document.querySelector('#template-CX937').scrollIntoView({block:'start'})");
    assert.equal(await evaluate("(()=>{const r=document.querySelector('#template-CX937 > summary').getBoundingClientRect();return r.top>=100&&r.bottom<innerHeight})()"),true,'定位标题保持可见');
    await writeFile(join(directory,`cross-group-result-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await click('[data-copy-qualify]');
  assert.match(await evaluate("document.querySelector('#dialog-title').textContent"),/CX937.*跨组新增岗.*资质人员/);
  assert.equal(await evaluate("document.querySelectorAll('[data-qualified-person]:checked').length"),0,'新增岗位快捷入口不自动授予资质');
  await click('[data-close-dialog]');
  await call('Emulation.clearDeviceMetricsOverride');
  console.log('Cross-group copy: copied and checked');
  const planId=after.groups.B.selectedPlanId;
  assert.deepEqual(after.groups.B.plans[planId].day,before.groups.B.plans[planId].day,'复制不改当天资料');
  // Opening/cancelling the separate dialog never executes the local copy.
  const beforeCancel=await backup();
  await input('#copy-source-flight','CX937');await input('#copy-target-flight','FD573');
  await open();await click('[data-close-dialog]');
  await input('#copy-source-flight','FD573');await input('#copy-target-flight','CX937');
  await open();await click('[data-close-dialog]');await check();
  assert.deepEqual(await backup(),beforeCancel);
  // Explicit latest configuration is used in actual scheduling after reopen.
  const solve=async()=>{
    await evaluate('window.confirm=()=>true');
    await switchGroup('B');await click('[data-view=schedule]');await click('#solve-draft');
    await until(()=>evaluate('!!document.querySelector("#prepare-latest-config")'),'排班准备');
    await click('#prepare-latest-config');await click('#prepare-all-people');
    await click('#confirm-prepare');await until(()=>evaluate('!document.querySelector("#confirm-prepare")&&!document.querySelector("#solve-draft")?.disabled'),'排班完成');
    const s=await state('B'),p=s.plans[s.selectedPlanId];
    assert.equal(p.valid,true,JSON.stringify(p.issues));
    await writeFile(join(directory,'cross-group-copy-schedule.json'),JSON.stringify(p,null,2));
    const flight=p.day.flights.find(f=>f.flightNo==='CX937');
    const tasks=p.schedule.tasks.filter(t=>t.flightId===flight.id&&t.roleId===role&&t.requiredCount>0);
    assert.equal(tasks.length,1);assert.equal(tasks[0].requiredCount,2);assert.equal(tasks[0].start,'10:00');assert.equal(tasks[0].end,'11:00');
    assert.deepEqual(p.draft.filter(a=>a.taskId===tasks[0].id).map(a=>a.memberId).sort(),['B-a','B-b']);
  };
  await reload();await check();console.log('Cross-group copy: reopen checked, solving');await solve();
  // Same-group copy remains a distinct command and continues to copy qualifications.
  await switchGroup('B');await input('#copy-source-flight','CX937');await input('#copy-target-flight','FD573');
  await click('#copy-flight-roles');await until(async()=> (await state('B')).flightLibrary.find(f=>f.flightNo==='FD573').roles[0].requiredCount===2,'本组复制');
  assert.deepEqual((await state('B')).flightLibrary.find(f=>f.flightNo==='FD573').roles[0].qualifiedMemberIds,['B-a','B-b']);
  // Export the resulting configuration, import into an empty workspace and reopen.
  const bytes=await evaluate("fetch('/api/groups/B/workspace/configuration/export').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))");
  await writeFile(join(directory,'cross-group-copy.xlsx'),Buffer.from(bytes));
  const current=await state('B'),root=await backup();
  assert.equal(await evaluate(`fetch('/api/groups/B/workspace/restore?expectedRevision=${current.revision}&expectedGroupsRevision=${root.revision}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('B')).people.length,0);
  const preview=await evaluate(`fetch('/api/groups/B/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  await command('B','import-complete-configuration',preview.payload);
  await switchGroup('A');await switchGroup('B');await reload();
  const s=await state('B'),f=s.flightLibrary.find(f=>f.flightNo==='CX937');
  assert.deepEqual(f.roles[0].qualifiedMemberIds,['B-a','B-b']);assert.equal(f.roles[0].requiredCount,2);
  await solve();
  console.log('Cross-group copy: independent entry, fixed target, cancellation/failure/retry, source isolation, qualifications, same-group copy, migration, cloud reopen and actual solve passed');
}
