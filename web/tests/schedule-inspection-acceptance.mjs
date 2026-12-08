import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';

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
  const exportSheet=async name=>{
    const encoded=await evaluate(`fetch('/api/groups/A/workspace/export/${pid}').then(async r=>{if(!r.ok)throw Error('导出失败');return btoa(String.fromCharCode(...new Uint8Array(await r.arrayBuffer())))})`);
    const path=join(directory,name);await writeFile(path,Buffer.from(encoded,'base64'));return path;
  };
  const beforeExport=await exportSheet('before-flight-hover.xlsx');
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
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
  const highlighted=()=>evaluate("[...document.querySelectorAll('.palette-person.flight-person-highlight')].map(e=>e.querySelector('strong').textContent).sort()");
  const hoverFlight=async no=>{
    const point=await evaluate(`(async()=>{const e=[...document.querySelectorAll('.schedule-sheet .schedule-flight-head')].find(e=>e.querySelector('.flight-number').textContent===${JSON.stringify(no)});e.scrollIntoView({block:'center',inline:'center',behavior:'instant'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await call('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
  };
  const leaveFlight=()=>call('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1});
  // G02/G04、R03、V04：直接检查表内位置，不能以侧栏人数去重替代表内去重。
  const assertFirstOccurrences=async expected=>{
    const positions=await evaluate(`(()=>{
      const header=document.querySelector('.schedule-sheet .flight-highlight-active');
      const tasks=new Set(JSON.parse(header.dataset.highlightTasks));
      const seen=new Set();
      return [...document.querySelectorAll('.schedule-sheet [data-flight-member]')].filter(e=>JSON.parse(e.dataset.taskIds).some(id=>tasks.has(id))).map(e=>{
        const first=!seen.has(e.dataset.flightMember);seen.add(e.dataset.flightMember);
        return {name:e.textContent.replace('⠿','').trim(),first,highlight:e.classList.contains('flight-person-highlight')};
      });
    })()`);
    assert.deepEqual(positions.filter(p=>p.highlight).map(p=>p.name).sort(),[...expected].sort(),'表内每个人只高亮一次，兼岗重复不得多亮');
    assert.ok(positions.every(p=>p.highlight===p.first),'按表内从上到下的首次出现高亮，后续重复不亮');
  };
  await hoverFlight('CX937');await pause(800);await leaveFlight();await pause(1400);
  assert.deepEqual(await highlighted(),[],'提前移开不延迟误亮');
  await hoverFlight('CX937');await pause(1600);
  assert.deepEqual(await highlighted(),[],'不足两秒不高亮');
  await until(async()=>JSON.stringify(await highlighted())===JSON.stringify(['丙','乙','甲'].sort()),'两秒后仅高亮本航班三名人员，兼岗在人员栏只亮一次');
  await assertFirstOccurrences(['甲','乙','丙']);
  assert.equal(await evaluate("[...document.querySelectorAll('.schedule-sheet .flight-person-highlight')].every(e=>JSON.parse(e.dataset.taskIds).some(id=>JSON.parse(document.querySelector('.schedule-sheet .flight-highlight-active').dataset.highlightTasks).includes(id)))"),true,'其他航班姓名不高亮');
  assert.ok(await evaluate("[...document.querySelectorAll('.schedule-sheet .schedule-name.flight-person-highlight')].every(e=>getComputedStyle(e).backgroundColor!=='rgba(0, 0, 0, 0)')"),'高亮具有可见底色');
  await writeFile(join(directory,'schedule-flight-highlight.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  const afterExport=await exportSheet('during-flight-hover.xlsx');
  execFileSync(process.env.GATE_TEST_PYTHON??'python',['-c',"from zipfile import ZipFile;import sys; a,b=map(ZipFile,sys.argv[1:]); names=[n for n in a.namelist() if n.startswith('xl/')]; assert names; assert all(a.read(n)==b.read(n) for n in names), '悬停改变了Excel内容或格式'",beforeExport,afterExport]);
  await hoverFlight('TR121');assert.deepEqual(await highlighted(),[],'换航班先取消原高亮');
  await until(async()=>JSON.stringify(await highlighted())===JSON.stringify(['丁','己','戊'].sort()),'切换航班重新等待两秒');
  await assertFirstOccurrences(['丁','己','戊']);
  await leaveFlight();assert.deepEqual(await highlighted(),[],'离开立即取消');
  assert.deepEqual(await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())"),snapshot,'查看人数/悬停不修改资料');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    for(let layout=0;layout<2;layout++){
      await assertCounts(['3人','3人','3人','3人']);
      await hoverFlight('TR121');
      await until(async()=> (await highlighted()).length===3,'宽窄屏与两种布局均高亮');
      await assertFirstOccurrences(['丁','己','戊']);
      await leaveFlight();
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
  await hoverFlight('TR121');
  await until(async()=>JSON.stringify(await highlighted())===JSON.stringify(['丁','己','庚','戊'].sort()),'编辑后高亮采用最新四人');
  await assertFirstOccurrences(['丁','己','庚','戊']);
  await leaveFlight();
  await hoverFlight('TR121');await click('[data-view=config]');await leaveFlight();await click('[data-view=schedule]');await pause(2200);
  assert.deepEqual(await highlighted(),[],'切页取消尚未到时的高亮');
  const formal=(await state('A')).plans[pid].adopted;
  await reload();await click('[data-view=schedule]');
  await assertCounts(['3人','3人','3人','4人']);
  assert.deepEqual((await state('A')).plans[pid].adopted,formal,'保存重开不改归档原安排');
  await click('[data-view=config]');await click('[data-view=schedule]');
  await assertCounts(['3人','3人','3人','4人']);
  const emptyDay=structuredClone((await state('A')).plans[pid].day);emptyDay.flights=[];emptyDay.cells=[];
  await command('A','save-input',{day:emptyDay},pid);await refresh();
  await assertCounts(['3人','3人','3人','3人']);
  const beforeFormalHover=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  await hoverFlight('TR121');
  const formalPeople=()=>evaluate("[...new Set([...document.querySelectorAll('.schedule-sheet .schedule-name.flight-person-highlight')].map(e=>e.textContent))].sort()");
  await until(async()=>JSON.stringify(await formalPeople())===JSON.stringify(['丁','己','戊'].sort()),'归档按自身三人高亮，不使用当前编辑四人');
  await assertFirstOccurrences(['丁','己','戊']);
  await writeFile(join(directory,'schedule-flight-highlight-formal.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await leaveFlight();assert.deepEqual(await formalPeople(),[]);
  assert.deepEqual(await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())"),beforeFormalHover,'归档查看高亮不写资料');
  assert.deepEqual((await state('A')).plans[pid].adopted,formal);
}
