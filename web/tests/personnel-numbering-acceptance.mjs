import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function personnelNumberingAcceptance({state,command,evaluate,reload,call,directory}) {
  const until=async(fn,label)=>{const end=Date.now()+25000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,60));}throw Error('人员编号：'+label);};
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺少 '+${JSON.stringify(selector)});e.click()})()`);
  const refresh=async()=>{await evaluate("(async()=>{for(const v of ['B','A']){const e=document.querySelector('#active-group');e.value=v;await e.onchange({target:e})}})()");await click('[data-view=schedule]');};
  const current=async()=>{const s=await state('A');return s.plans[s.selectedPlanId];};
  const mutate=async(fn)=>{const revision=(await state('A')).revision;await fn();await until(async()=>(await state('A')).revision>revision,'安排保存');await until(()=>evaluate('!document.querySelector("#solve-draft")?.disabled'),'完成重绘');};
  const names=['张三','李四','王五','赵六','陈七','周八'],roles=['督导','登机核验'];
  const date='2064-08-24';
  const flights=['CX937','FD571','KE0166'].map((flightNo,i)=>({id:'f'+i,flightNo,windowStart:(10+i*2)+':00',windowEnd:(10+i*2)+':30'}));
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],day:{serviceDate:date,title:'人员竖列与编号验收',flights,roleNames:roles,roster:names,remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,roleConfigs:roles.map(roleName=>({roleName,requiredCount:1,workMode:'timed',concurrent:false})),memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:roles})),memberAvailability:names.map(memberName=>({memberName,participating:true})),cells:flights.flatMap((f,i)=>roles.map((roleName,j)=>({id:`c${i}${j}`,flightId:f.id,flightNo:f.flightNo,roleName,workStart:f.windowStart,workEnd:f.windowEnd,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'})))}});
  const pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!roles.includes(role.roleName))await command('A','save-role',{...role,requiredCount:0});
  for(let i=0;i<3;i++)await command('A','edit-cell',{cellId:`c${i}0`,text:names[i]},pid);
  await refresh();
  const verify=async(group='A')=>{
    const workspace=await state(group),p=workspace.plans[workspace.selectedPlanId];
    const expected=p.schedule.members.map((m,i)=>[m.id,String(i+1)]);
    const displayed=await evaluate("[...document.querySelectorAll('[data-palette-member]')].map(e=>[e.dataset.paletteMember,e.querySelector('[data-personnel-number]')?.dataset.personnelNumber])");
    assert.deepEqual(displayed,expected,'每位当前人员一行且连续编号');
    const rows=await evaluate("[...document.querySelectorAll('#people-overview tbody tr')].map(e=>({id:e.dataset.personnelMember,number:e.cells[0].dataset.personnelNumber,count:Number(e.cells[2].textContent),flights:e.cells[3].textContent}))");
    assert.equal(rows.length,p.schedule.members.length,'零航班人员同样参与核对');
    for(const r of p.schedule.memberFlights){const row=rows.find(e=>e.id===r.memberId);assert.ok(row);assert.equal(row.number,expected.find(e=>e[0]===r.memberId)[1]);assert.equal(row.count,r.count);assert.equal(row.flights,r.flightNos.join('、')||'尚无安排');}
    return displayed;
  };
  const original=await verify();assert.equal(original.length,names.length);
  // G01/G02/U02/V04: hover must identify every matching cell by member ID,
  // including a shared cell, without selecting a person or changing data.
  await command('A','edit-cell',{cellId:'c00',text:'张三 / 李四'},pid);
  await command('A','edit-cell',{cellId:'c10',text:'张三'},pid);
  await refresh();
  const hover=async(name,expected)=>{
    const member=(await current()).schedule.members.find(m=>m.name===name);
    await evaluate(`document.querySelector('[data-palette-member="${member.id}"]').scrollIntoView({block:'center'})`);
    const before=await state('A');
    const scroll=await evaluate('[scrollX,scrollY,document.querySelector(".schedule-sheet").scrollLeft]');
    const point=await evaluate(`(()=>{const r=document.querySelector('[data-palette-member="${member.id}"] strong').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await call('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
    assert.deepEqual(await evaluate("[...document.querySelectorAll('.person-hovered')].map(e=>e.dataset.cellId).sort()"),expected.slice().sort(),name+'的承担格应完整高亮');
    assert.deepEqual(await evaluate('[scrollX,scrollY,document.querySelector(".schedule-sheet").scrollLeft]'),scroll,'悬停不自动滚动');
    assert.equal(await evaluate("document.querySelectorAll('.palette-person.selected').length"),0,'悬停不进入安排人员模式');
    assert.deepEqual(await state('A'),before,'悬停不保存或修改班表');
  };
  await hover('张三',['c00','c10']);
  await writeFile(join(directory,'personnel-hover.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await hover('李四',['c00']);
  await hover('周八',[]);
  await hover('张三',['c00','c10']);
  await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:5,y:5});
  assert.equal(await evaluate("document.querySelectorAll('.person-hovered').length"),0,'移开恢复原样');
  const select=async(value)=>{await evaluate(`(()=>{const e=document.querySelector('[data-palette-target]');e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}))})()`);};
  const p=await current(),task=p.schedule.tasks.find(t=>!p.draft.some(a=>a.taskId===t.id));assert.ok(task);
  await select(task.id);await until(()=>evaluate("!!document.querySelector('[data-candidate-status=available], [data-candidate-status=blocked]')"),'异步候选');
  const candidates=await evaluate("[...document.querySelectorAll('[data-palette-member]')].map(e=>[e.dataset.paletteMember,e.querySelector('[data-personnel-number]')?.dataset.personnelNumber])");
  for(const [id,number] of candidates)assert.equal(number,original.find(e=>e[0]===id)?.[1],'候选重排不串号');
  await hover('张三',['c00','c10']);
  await select('');await verify();
  const id=original[3][0],target='td[data-cell-id="c01"]';
  await click(`[data-palette-member="${id}"]`);assert.equal(await evaluate(`document.querySelector('[data-palette-member="${id}"]').classList.contains('selected')`),true);
  await mutate(()=>click(target+' .schedule-cell'));await verify();
  assert.ok((await current()).draft.some(a=>a.memberId===id));
  await mutate(()=>click(target+' [data-clear-position]'));await verify();
  await mutate(()=>click('#undo-move'));await verify();
  await mutate(()=>click(target+' [data-clear-position]'));
  // Drag from the new left column through the same real pointer path as the sheet.
  const drag=async(touch)=>{
    await evaluate("document.querySelector('.schedule-progress:not([data-run-status=running])')?.remove();document.querySelector('.schedule-board-layout').scrollIntoView({block:'start'})");
    const points=await evaluate(`(()=>{const point=e=>{const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}};return{a:point(document.querySelector('[data-palette-member="${id}"] [data-drag-handle]')),b:point(document.querySelector('${target} .schedule-cell'))}})()`);
    const {a,b}=points;
    if(touch){
      await call('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
      await call('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{...a,id:1}]});
      await call('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:a.x+15,y:a.y,id:1}]});
      await call('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...b,id:1}]});
      await mutate(()=>call('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]}));
      await call('Emulation.setTouchEmulationEnabled',{enabled:false});
    }else{
      await call('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',buttons:1,clickCount:1,...a});
      await call('Input.dispatchMouseEvent',{type:'mouseMoved',buttons:1,x:a.x+15,y:a.y});
      await call('Input.dispatchMouseEvent',{type:'mouseMoved',buttons:1,...b});
      await mutate(()=>call('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',buttons:0,clickCount:1,...b}));
    }
    await verify();assert.ok((await current()).draft.some(a=>a.memberId===id));
  };
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});await refresh();
  await drag(false);await mutate(()=>click(target+' [data-clear-position]'));await drag(true);
  for(const width of [1440,800,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});await refresh();await verify();
    const layout=await evaluate("(()=>{const palette=document.querySelector('[data-schedule-palette]'),a=palette.getBoundingClientRect(),b=document.querySelector('.schedule-sheet').getBoundingClientRect();return {left:a.right<=b.left+1,below:a.top>=b.bottom-1,overflow:document.documentElement.scrollWidth>innerWidth+1,rows:[...palette.querySelectorAll('[data-palette-member]')].map(e=>{const r=e.getBoundingClientRect();return{x:r.left,y:r.top,display:getComputedStyle(e).display}})}})()");
    assert.equal(layout.overflow,false);assert.equal(width>600?layout.left:layout.below,true,'宽屏人员在左，手机在表后');
    assert.ok(layout.rows.every((r,i,all)=>r.x===all[0].x&&(!i||r.y>all[i-1].y)),'人员一人一行竖排');
    assert.ok(layout.rows.every(r=>r.display==='grid'),'通用按钮样式不能覆盖编号和姓名的对齐');
    await evaluate("document.querySelector('.schedule-board-layout').scrollIntoView({block:'start'})");
    await writeFile(join(directory,`personnel-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  await command('A','new-plan',{serviceDate:'2064-08-26'});await refresh();await verify();
  await evaluate(`(async()=>{const e=document.querySelector('#service-date');e.value='${date}';await e.onchange({target:e})})()`);await verify();
  await command('B','new-plan',{serviceDate:date});
  await evaluate("(async()=>{const e=document.querySelector('#active-group');e.value='B';await e.onchange({target:e})})()");await verify('B');
  await refresh();await verify();await reload();await click('[data-view=schedule]');await verify();
  console.log('人员编号：左栏单列、概览同号/零航班/原统计、候选重排、选人/清空/撤销、鼠标/触屏拖动、宽窄屏、日期/A/B与模拟云重登通过；'+directory);
}
