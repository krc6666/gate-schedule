import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

// G05 / D01 / V04: the sidebar must consume the same row as monthly statistics.
export async function dutySummaryAcceptance({state,command,evaluate,reload,call,directory}) {
  const until=async(fn,label)=>{const end=Date.now()+30000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,70));}throw Error('右侧轮值：'+label);};
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺少 '+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const refresh=()=>evaluate("(async()=>{for(const v of ['B','A']){const e=document.querySelector('#active-group');e.value=v;await e.onchange({target:e})}})()");
  const date='2064-08-24',names=['轮值甲','轮值乙','轮值丙','轮值丁'];
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],day:{serviceDate:date,title:'右侧轮值验收',flights:[{id:'f',flightNo:'F1',windowStart:'18:00',windowEnd:'18:30'}],roleNames:['接机1'],roster:names,remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,roleConfigs:[{roleName:'接机1',requiredCount:4,workMode:'arrival',concurrent:false}],memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:['接机1']})),memberAvailability:names.map(memberName=>({memberName,participating:true})),cells:[{id:'c',flightId:'f',flightNo:'F1',roleName:'接机1',rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'}]}});
  const ids=names.map(n=>s.people.find(p=>p.name===n).id);
  s=await command('A','save-duty-settings',{...s.dutyRoster,enabled:true,anchorDate:'2064-08-23',dutyMemberIds:ids,standbyMemberIds:ids});
  await refresh();await click('[data-view=schedule]');
  assert.equal(await evaluate("!!document.querySelector('[data-duty-summary]')"),true,'班表右侧应有值班备勤摘要');
  const report=()=>evaluate(`fetch('/api/groups/A/duty-statistics?month=2064-08').then(r=>r.json())`);
  const verify=async()=>{
    await until(()=>evaluate("document.querySelector('[data-duty-summary]')?.dataset.loaded==='true'"),'读取摘要');
    const r=(await report()).rows.find(r=>r.date===date),people=(await state('A')).people;
    const label=id=>people.find(p=>p.id===id)?.name??'未配置';
    assert.equal(await evaluate("document.querySelector('[data-summary-duty]').textContent"),r.dutyMemberIds.map(label).join('、'));
    assert.equal(await evaluate("document.querySelector('[data-summary-standby]').textContent"),r.standbyMemberIds.map(label).join('、'));
    assert.match(await evaluate("document.querySelector('[data-duty-summary]').textContent"),new RegExp(r.standbyDate));
    return r;
  };
  let row=await verify();
  assert.ok((await report()).rows.every(r=>Number(r.date.slice(-2))%2===0),'旧单号基准打开双号当天后，本月必须可选双号');
  await click('[data-view=statistics]');
  await until(()=>evaluate(`!!document.querySelector('[data-duty-date="${date}"][data-duty-slot="duty-1"]')`),'月表');
  const other=row.standbyMemberIds[0];
  await evaluate(`(()=>{const e=document.querySelector('[data-duty-date="${date}"][data-duty-slot="duty-1"]');e.value=${JSON.stringify(other)};e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await until(async()=>((await report()).rows.find(r=>r.date===date).dutyMemberIds[1]===other),'统计换人保存');
  await until(()=>evaluate('!document.querySelector("#save-duty-settings")?.disabled'),'保存结束');
  await click('[data-view=schedule]');row=await verify();assert.equal(row.dutyMemberIds[1],other);
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await refresh();await click('[data-view=schedule]');await verify();
    const layout=await evaluate("(()=>{const a=document.querySelector('[data-duty-summary]').getBoundingClientRect(),t=document.querySelector('.schedule-sheet').getBoundingClientRect();return {right:a.left>=t.right-1,below:a.top>=t.bottom-1,overflow:document.documentElement.scrollWidth>innerWidth+1}})()");
    assert.equal(layout.overflow,false);assert.equal(width>=1100?layout.right:layout.below,true,'宽屏轮值在右，窄屏在表后');
    await evaluate("document.querySelector('.schedule-board-layout').scrollIntoView()");
    const shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(directory,`duty-summary-${width}.png`),Buffer.from(shot.data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  await evaluate("window.__summaryFetch=window.fetch;window.fetch=(input,options)=>String(input).includes('/duty-statistics?')?Promise.resolve(new Response('{}',{status:503})):window.__summaryFetch(input,options)");
  await click('[data-view=config]');await click('[data-view=schedule]');
  await until(()=>evaluate("!!document.querySelector('[data-duty-summary] [role=alert]')"),'读取失败提示');
  assert.equal(await evaluate("!!document.querySelector('[data-summary-duty]')"),false,'读取失败不留旧姓名');
  await evaluate('window.fetch=window.__summaryFetch');await click('[data-retry-duty-summary]');await verify();
  await command('A','reset-duty-roster',{date});
  s=await state('A');await command('A','save-duty-settings',{...s.dutyRoster,enabled:false});await refresh();await click('[data-view=schedule]');
  await until(()=>evaluate("document.querySelector('[data-duty-summary]')?.dataset.loaded==='true'"),'停用显示');
  assert.match(await evaluate("document.querySelector('[data-duty-summary]').textContent"),/已停用/);
  assert.equal(await evaluate("document.querySelector('[data-summary-duty]').textContent"),'未配置、未配置');
  await command('A','save-duty-settings',{...s.dutyRoster,enabled:true});await refresh();await click('[data-view=schedule]');await verify();
  // Opening the actual work date aligns only that month, including legacy odd anchors.
  const nextMonthBefore=await evaluate("fetch('/api/groups/A/duty-statistics?month=2064-09').then(r=>r.json())");
  const chooseDate=value=>evaluate(`(async()=>{const e=document.querySelector('#service-date');e.value=${JSON.stringify(value)};await e.onchange({target:e})})()`);
  await chooseDate('2064-08-25');
  await until(()=>evaluate("document.querySelector('[data-duty-summary]')?.dataset.loaded==='true'"),'非工作班');
  assert.equal(await evaluate("!!document.querySelector('[data-summary-duty]')"),true);
  const oddReport=await report();
  assert.ok(oddReport.rows.some(r=>r.date==='2064-08-25'));
  assert.ok(oddReport.rows.every(r=>Number(r.date.slice(-2))%2===1));
  assert.deepEqual((await evaluate("fetch('/api/groups/A/duty-statistics?month=2064-09').then(r=>r.json())")).rows,nextMonthBefore.rows,'本月对齐不能改变下个月');
  await chooseDate('2064-09-01');
  await until(()=>evaluate("document.querySelector('[data-duty-summary]')?.dataset.loaded==='true'"),'跨月读取');
  const september=await evaluate("fetch('/api/groups/A/duty-statistics?month=2064-09').then(r=>r.json())");
  const septemberRow=september.rows.find(r=>r.date==='2064-09-01');
  assert.ok(septemberRow);
  assert.match(await evaluate("document.querySelector('[data-duty-summary]').textContent"),new RegExp(septemberRow.standbyDate));
  await chooseDate(date);await verify();
  // Hold an A response even after abort, then release it while displaying B.
  await command('B','new-plan',{serviceDate:date});
  await evaluate("window.fetch=(input,options)=>String(input).includes('/groups/A/duty-statistics?')?window.__summaryFetch(input,options).then(r=>r.json()).then(data=>new Promise(resolve=>{window.__releaseSummary=()=>resolve(new Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}}))})):window.__summaryFetch(input,options)");
  await click('[data-view=config]');await click('[data-view=schedule]');
  await until(()=>evaluate("typeof window.__releaseSummary==='function'"),'延迟A请求');
  await evaluate("(async()=>{const e=document.querySelector('#active-group');e.value='B';await e.onchange({target:e})})()");
  await until(()=>evaluate("document.querySelector('[data-duty-summary]')?.dataset.loaded==='true'"),'B组摘要');
  const beforeLate=await evaluate("document.querySelector('[data-duty-summary]').textContent");
  await evaluate('window.__releaseSummary();window.fetch=window.__summaryFetch');
  assert.equal(await evaluate("document.querySelector('[data-duty-summary]').textContent"),beforeLate,'迟到A响应不能覆盖B组');
  const b=await state('B'),bReport=await evaluate("fetch('/api/groups/B/duty-statistics?month=2064-08').then(r=>r.json())"),bRow=bReport.rows.find(r=>r.date===date);
  if(bRow)assert.equal(await evaluate("document.querySelector('[data-summary-duty]').textContent"),bRow.dutyMemberIds.map(id=>b.people.find(p=>p.id===id)?.name??'未配置').join('、'));
  else assert.match(beforeLate,/本日不是轮值工作班/);
  await refresh();await click('[data-view=schedule]');await verify();
  await reload();await click('[data-view=schedule]');await verify();
  console.log('右侧轮值：月表同源、统计换人、宽窄屏、失败重试、停用、日期跨月/组切换及迟到响应、重登通过；截图 '+directory);
}
