import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

// G01/G02/G05/G06、U01/U02、V03/V04：实际页面、实际区间、兼职去重、修改/撤销/重开。
export async function scheduleInspectionAcceptance({state,command,evaluate,reload,call,directory}) {
  const pause=ms=>new Promise(r=>setTimeout(r,ms));
  const until=async(fn,label)=>{const end=Date.now()+15000;while(Date.now()<end){if(await fn())return;await pause(60);}throw Error(label);};
  const click=selector=>evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const refresh=async()=>{await evaluate("(async()=>{for(const v of ['B','A']){const e=document.querySelector('#active-group');e.value=v;await e.onchange({target:e})}})()");await click('[data-view=schedule]');};
  const names=['甲','乙','丙','丁','戊','己','庚'],roles=['入境申报','接机1','登机人证核对/队伍秩序维护'];
  const flights=[['CX937','10:15','11:45'],['FD571','11:20','12:40'],['AK151','23:05','次日00:05'],['TR121','23:30','次日00:55']]
    .map(([flightNo,windowStart,windowEnd],i)=>({id:`f${i}`,flightNo,windowStart,windowEnd,arrivalTime:windowStart}));
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
    workRules:{pairs:[],baggage:[],baggageEnabled:false},balanceSettings:{flightCountGap:null,priorityEnabled:false,priorityRoleNames:[],priorityAdjustments:[]},
    peopleTeamLeaders:Object.fromEntries(names.map(n=>[n,false])),day:{serviceDate:'2064-12-10',title:'四航班人数与时间',
      flights,roleNames:roles,roster:names,remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,
      roleConfigs:roles.map((roleName,i)=>({roleName,requiredCount:i===2?2:1,exclusiveSameFlight:false,concurrent:true,
        workMode:i===1?'arrival':i===2?'boarding':'continuous',
        relativeTiming:{anchor:'arrival',offsetMinutes:i===2?30:0,durationMinutes:i===0?50:i===1?20:35},
        ...(i===0?{flightTimings:{AK151:{anchor:'arrival',offsetMinutes:0,durationMinutes:10}}}:{})})),
      memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:roles})),memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:flights.flatMap((f,i)=>roles.map((roleName,j)=>({id:`c${i}-${j}`,flightId:f.id,flightNo:f.flightNo,roleName,
        workStart:f.windowStart,workEnd:f.windowEnd,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'})))}});
  const pid=s.selectedPlanId;
  for(let i=0;i<4;i++)for(let j=0;j<3;j++){
    const crew=i%2?['丁','己','丁 / 戊']:['甲','丙','甲 / 乙'];
    await command('A','edit-cell',{cellId:`c${i}-${j}`,text:crew[j]},pid);
  }
  await command('A','adopt',{},pid);await refresh();
  await writeFile(join(directory,'schedule-inspection-state.json'),JSON.stringify((await state('A')).plans[pid],null,2));
  const counts=()=>evaluate("[...document.querySelectorAll('.schedule-sheet .flight-personnel-count')].map(e=>e.textContent)");
  const assertCounts=async expected=>assert.deepEqual(await counts(),expected,'逐航班按已安排身份去重，兼职不重复');
  await assertCounts(['3人','3人','3人','3人']);
  assert.equal(await evaluate("document.querySelector('[data-cell-id=\"c3-0\"]').dataset.workTime"),'23:30—00:20','采用实际岗位区间，而不是单格旧航班窗口');
  assert.equal(await evaluate("document.querySelector('[data-cell-id=\"c2-0\"]').dataset.workTime"),'23:05—23:15','航班岗位时间特例同样采用');
  const snapshot=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  // 明确模拟桌面悬停能力，不依赖运行机器是否连接实体输入设备。
  await call('Emulation.setEmulatedMedia',{features:[{name:'hover',value:'hover'},{name:'pointer',value:'fine'}]});
  assert.equal(await evaluate('matchMedia("(hover: hover)").matches'),true,'本专项使用支持悬停的桌面鼠标环境');
  const selector='[data-cell-id="c3-0"]';
  const point=await evaluate(`(async()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'center',inline:'center',behavior:'instant'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(selector)}).contains(document.elementFromPoint(${point.x},${point.y}))`),true,'鼠标坐标命中目标岗位格');
  const tip=()=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),s=getComputedStyle(e,'::after');return{visible:s.visibility,opacity:Number(s.opacity),content:s.content}})()`);
  await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x,y:point.y});
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(selector)}).matches(':hover')`),true,'真实鼠标事件进入目标岗位格');
  await pause(2000);assert.equal((await tip()).visible,'hidden','不足3秒不显示时间');
  await until(async()=>{const t=await tip();return t.visible==='visible'&&t.opacity===1;},'停留3秒后应显示时间');
  assert.equal((await tip()).content,'"23:30—00:20"','仅时间，不带岗位名、时长或次日');
  await writeFile(join(directory,'schedule-inspection-hover.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1});
  assert.equal((await tip()).visible,'hidden','移开立即隐藏');
  await call('Emulation.setEmulatedMedia',{features:[]});
  assert.deepEqual(await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())"),snapshot,'查看人数/悬停不修改资料');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    for(let layout=0;layout<2;layout++){
      await assertCounts(['3人','3人','3人','3人']);
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),true,'窄屏页面无横溢');
      await evaluate("document.querySelector('.schedule-sheet').scrollIntoView({block:'center'})");
      await writeFile(join(directory,`schedule-inspection-${width}-${layout}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
      const label=await evaluate("document.querySelector('#toggle-schedule-layout').textContent");
      await click('#toggle-schedule-layout');
      await until(async()=> (await evaluate("document.querySelector('#toggle-schedule-layout').textContent"))!==label,'布局保存完成');
    }
  }
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await click('[data-cell-id="c3-2"] [data-clear-position]');
  await until(async()=> (await counts())[3]==='2人','清空后人数同步');
  await click('#undo-move');await until(async()=> (await counts())[3]==='3人','撤销后人数恢复');
  await command('A','edit-cell',{cellId:'c3-2',text:'戊 / 庚'},pid);await refresh();
  await assertCounts(['3人','3人','3人','4人']);
  const formal=(await state('A')).plans[pid].adopted;
  await reload();await click('[data-view=schedule]');
  await assertCounts(['3人','3人','3人','4人']);
  assert.deepEqual((await state('A')).plans[pid].adopted,formal,'保存重开不改归档原安排');
  await click('[data-view=config]');await click('[data-view=schedule]');
  await assertCounts(['3人','3人','3人','4人']);
}
