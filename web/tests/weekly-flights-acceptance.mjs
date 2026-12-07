import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

// G01/G03/G05/G06、U02、D01、V03/V04：直接走连续勾选、切星期、保存重开。
export async function weeklyFlightsAcceptance({state,command,evaluate,reload,call,directory}) {
  const until=async(fn,label)=>{const end=Date.now()+30000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,40));}throw Error('每周航班等待超时：'+label);};
  const click=selector=>evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const checked=no=>evaluate(`document.querySelector('[data-weekly-flight="${no}"]').checked`);
  const selected=()=>evaluate('document.querySelector("[data-weekday][aria-selected=true]").dataset.weekday');
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  for(const [flightNo,windowStart,windowEnd] of [['MON101','09:00','10:00'],['TUE202','11:00','12:00'],['CX937','10:00','11:30'],['KE0166','11:35','12:50'],['MF8683','14:00','15:30'],['FD573','16:00','17:30'],['TR121','18:00','19:00'],['AK151','23:05','次日00:05']]) {
    await command('A','create-flight-template',{flightNo,windowStart,windowEnd});
  }
  await evaluate("(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()");
  await click('[data-view=flights]');
  await click('[data-weekday="1"]');await click('[data-weekly-flight=MON101]');
  await click('[data-weekday="2"]');await click('[data-weekly-flight=TUE202]');
  await click('[data-weekday="1"]');
  assert.equal(await checked('MON101'),true,'星期一勾选后直接切星期二再返回，不能丢失星期一选择');
  await until(async()=>{
    const s=await state('A');return s.weeklyFlightPresets['1']?.some(f=>f.flightNo==='MON101')&&s.weeklyFlightPresets['2']?.some(f=>f.flightNo==='TUE202');
  },'不用逐星期保存，两天都应自动存入');
  assert.equal(await selected(),'1','保存回执不能把所选星期改回日期对应星期');
  await click('[data-view=config]');await click('[data-view=flights]');
  assert.equal(await selected(),'1','切页再返回保持当前维护星期');
  assert.equal(await checked('MON101'),true);
  await click('[data-weekday="2"]');assert.equal(await checked('TUE202'),true);
  const expected={'0':['AK151'],'1':['MON101'],'2':['TUE202'],'3':['CX937'],'4':['KE0166'],'5':['MF8683'],'6':['FD573']};
  for(const day of ['3','4','5','6','0']){await click(`[data-weekday="${day}"]`);await click(`[data-weekly-flight=${expected[day][0]}]`);}
  await until(()=>evaluate('document.querySelector(".save-state").textContent==="已保存"'),'七天自动保存');
  assert.equal(await selected(),'0','后台保存全部结束后仍在所选星期日');
  const assertPresets=async()=>{
    for(const group of ['A','B']){
      const s=await state(group);
      assert.deepEqual(Object.fromEntries(Object.entries(s.weeklyFlightPresets).map(([day,flights])=>[day,flights.map(f=>f.flightNo)])),expected,'每个星期的独立选择与A/B共用内容');
    }
  };
  await assertPresets();
  console.log('Weekly flights: seven days saved');
  // Hold a real write while the user switches weekday and changes another selection.
  await evaluate("window.__weeklyFetch=window.fetch;window.fetch=(i,o)=>String(o?.body).includes('save-weekly-flights')?new Promise(r=>{window.__weeklyRelease=()=>{window.fetch=window.__weeklyFetch;r(window.__weeklyFetch(i,o))}}):window.__weeklyFetch(i,o)");
  await click('[data-weekly-flight=AK151]');
  await until(()=>evaluate('!!window.__weeklyRelease'),'挂起星期保存');
  await click('[data-weekday="3"]');await click('[data-weekly-flight=TR121]');
  await click('[data-weekday="0"]');assert.equal(await checked('AK151'),false,'保存等待期间切回仍保留取消');
  await click('[data-weekday="3"]');assert.equal(await checked('TR121'),true,'后续勾选保留');
  await evaluate('window.__weeklyRelease();true');
  await until(()=>evaluate('document.querySelector(".save-state").textContent==="已保存"'),'连续保存完成');
  assert.equal(await selected(),'3');
  console.log('Weekly flights: delayed writes preserved');
  assert.deepEqual((await state('A')).weeklyFlightPresets['0'],[],'明确零航班应保存为空列表');
  await click('[data-weekday="0"]');await click('#remove-weekly-flights');
  await until(async()=>!('0' in (await state('A')).weeklyFlightPresets),'取消预设');
  await click('[data-weekly-flight=AK151]');
  await until(()=>evaluate('document.querySelector(".save-state").textContent==="已保存"'),'恢复星期日');
  // A failed write keeps inputs and blocks navigation until retry succeeds.
  await evaluate("window.fetch=(i,o)=>String(o?.body).includes('save-weekly-flights')?Promise.resolve(new Response(JSON.stringify({detail:'模拟星期保存失败'}),{status:503})):window.__weeklyFetch(i,o)");
  await click('[data-weekday="3"]');await click('[data-weekly-flight=TR121]');
  await until(()=>evaluate('!!document.querySelector("#retry-template-settings")'),'失败重试入口');
  await click('[data-weekday="4"]');await click('[data-weekday="3"]');assert.equal(await checked('TR121'),false);
  await click('[data-view=config]');await until(()=>evaluate('!!document.querySelector("#retry-template-settings")'),'失败阻止离页');
  assert.equal(await evaluate('!!document.querySelector("#weekly-flight-choices")'),true);
  await evaluate('window.fetch=window.__weeklyFetch');await click('#retry-template-settings');
  await until(()=>evaluate('document.querySelector(".save-state").textContent==="已保存"'),'重试成功');
  await assertPresets();
  console.log('Weekly flights: failed write and retry passed');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<500});
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'星期与航班在窄屏可操作');
    const shot=await call('Page.captureScreenshot',{format:'png'});await writeFile(join(directory,`weekly-${width}.png`),Buffer.from(shot.data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  await reload();await click('[data-view=flights]');
  console.log('Weekly flights: cloud reopened');
  await click('[data-weekday="1"]');assert.equal(await checked('MON101'),true,'云保存重开保留星期一');
  await click('[data-weekday="2"]');assert.equal(await checked('TUE202'),true,'云保存重开保留星期二');
  await assertPresets();
  const bytes=await evaluate("fetch('/api/groups/A/workspace/configuration/export').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))");
  const s=await state('A'),revision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${s.revision}&expectedGroupsRevision=${revision}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.deepEqual((await state('A')).weeklyFlightPresets,{});
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  await command('A','import-complete-configuration',preview.payload);
  await evaluate("(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()");
  await reload();await assertPresets();
  // Explicitly apply Monday after transfer; weekly editing itself never creates a day.
  await evaluate('window.confirm=()=>true');
  await click('[data-view=flights]');await click('[data-weekday="1"]');await click('#apply-weekly-flights');
  if(await evaluate('!!document.querySelector("#save-preparation")'))await click('#save-preparation');
  await until(async()=>{const s=await state('A');return s.plans[s.selectedPlanId]?.day.flights.map(f=>f.flightNo).join(',')==='MON101';},'用于当天航班并保存');
  await assertPresets();
  // 迁移重开后走真实归档入口，独立核对七天和最终提交航班。
  const sync=()=>evaluate("(async()=>{for(const name of ['B','A']){const e=document.querySelector('#active-group');e.value=name;await e.onchange({target:e})}})()");
  const value=(selector,v)=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(v)};e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  const choices=()=>evaluate('Array.from(document.querySelectorAll("[data-prepare-flight]:checked"),e=>e.closest("tr").children[1].textContent).sort()');
  const open=async(selector='#archive-next')=>{await click(selector);await until(()=>evaluate('!!document.querySelector("#prepare-duty-content[data-loaded]")'),'准备窗口值班读取');};
  await click('[data-view=schedule]');
  const source=await state('A'),sourceId=source.selectedPlanId,other=await state('B');
  await open('#solve-draft');assert.deepEqual(await choices(),['MON101'],'当天重排不自动替换');await click('[data-close-dialog]');
  await open();
  const target=await evaluate('document.querySelector("#prepare-date").value');
  const key=String(new Date(target+'T12:00:00Z').getUTCDay());
  assert.deepEqual(await choices(),expected[key],'打开即按后天星期默认勾选');
  const dates={};
  for(let i=0;i<7;i++){
    const date=`2080-01-${String(i+1).padStart(2,'0')}`;
    const weekday=String(new Date(date+'T12:00:00Z').getUTCDay());dates[weekday]=date;
    await value('#prepare-date',date);
    assert.deepEqual(await choices(),expected[weekday],'修改日期自动重新勾选该星期');
    assert.match(await evaluate('document.querySelector("#prepare-weekly-notice").textContent'),new RegExp('星期'+['日','一','二','三','四','五','六'][Number(weekday)]));
  }
  await value('#prepare-date',dates['2']);
  await evaluate('Array.from(document.querySelectorAll("[data-prepare-flight]")).find(e=>e.closest("tr").children[1].textContent==="AK151").click()');
  assert.deepEqual(await choices(),['AK151','TUE202']);
  await click('#prepare-weekly-flights');assert.deepEqual(await choices(),['TUE202'],'主动恢复撤销人工加选');
  await click('[data-close-dialog]');assert.deepEqual(await state('A'),source,'切日期及取消不写资料');
  await command('A','save-weekly-flights',{weekday:'0',flights:[]});
  await command('A','save-weekly-flights',{weekday:'6',remove:true});
  await sync();await click('[data-view=schedule]');await open();
  await value('#prepare-date',dates['0']);assert.deepEqual(await choices(),[],'显式空星期不选');
  await value('#prepare-date',dates['2']);await value('#prepare-date',dates['6']);
  assert.deepEqual(await choices(),['TUE202'],'缺模板保留改日期前的选择');
  assert.match(await evaluate('document.querySelector("#prepare-weekly-notice").textContent'),/尚未设置.*保留/);
  await value('#prepare-date',dates['2']);
  await evaluate('Array.from(document.querySelectorAll("[data-prepare-flight]")).find(e=>e.closest("tr").children[1].textContent==="AK151").click()');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<500});
    await evaluate('document.querySelector("#prepare-weekly-notice").scrollIntoView({block:"center"})');
    assert.equal(await evaluate('document.querySelector("#app-dialog").scrollWidth<=document.querySelector("#app-dialog").clientWidth+1'),true);
    await writeFile(join(directory,`archive-weekly-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  await click('#confirm-prepare');
  await until(async()=>{const current=await state('A');return current.selectedPlanId!==sourceId;},'归档原日并创建目标班表');
  const result=await state('A'),next=result.plans[result.selectedPlanId];
  assert.equal(next.day.serviceDate,dates['2']);
  assert.deepEqual(next.day.flights.map(f=>f.flightNo).sort(),['AK151','TUE202'],'人工确认集合原样进入最终班表');
  assert.ok(next.day.cells.every(c=>['AK151','TUE202'].includes(c.flightNo)));
  assert.deepEqual(result.plans[sourceId].day,source.plans[sourceId].day,'原日输入不变');
  assert.deepEqual(result.plans[sourceId].draft,source.plans[sourceId].draft,'原日安排不变');
  assert.deepEqual(result.plans[sourceId].adopted.day,source.plans[sourceId].day,'归档保存原日');
  assert.deepEqual((await state('B')).plans,other.plans,'另一组班表不变');
  assert.deepEqual(result.weeklyFlightPresets['2'].map(f=>f.flightNo),['TUE202'],'人工勾选不写回模板');
  console.log('Weekly flights: seven independent days, saves/retry, Excel empty import/reopen, daily application, archive defaults/date/manual/cancel/confirmation and responsive layout passed');
}
