import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

// G05, U01, D01, V04: verify the visible grid and actual saved assignments.
export async function roleColumnAcceptance({state,command,evaluate,reload,call,directory}) {
  const until=async(fn,label)=>{const end=Date.now()+30000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,60));}throw Error('统一岗位列：'+label);};
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺少控件 '+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const current=async()=>{const s=await state('A');return s.plans[s.selectedPlanId];};
  const refresh=async()=>{await evaluate("(async()=>{for(const name of ['B','A']){const g=document.querySelector('#active-group');g.value=name;await g.onchange({target:g})}})()");await click('[data-view=schedule]');};
  const mutate=async(fn)=>{const revision=(await state('A')).revision;await fn();try{await until(async()=>(await state('A')).revision>revision,'操作保存');}catch(error){throw Error(error.message+' '+await evaluate('document.querySelector(".app-message")?.textContent+" "+document.querySelector(".dialog-error")?.textContent'));}await until(()=>evaluate('!document.querySelector("#solve-draft")?.disabled'),'页面完成保存');};
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const roles=['督导','登机核验'],names=['余雯雯','杜乐乐'];
  const flights=[{id:'A',flightNo:'CX937',windowStart:'10:15',windowEnd:'11:45'},
    {id:'B',flightNo:'MF8683',windowStart:'15:40',windowEnd:'16:40'},
    {id:'C',flightNo:'TW616',windowStart:'次日00:10',windowEnd:'次日01:10'}];
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],
    day:{serviceDate:'2065-08-24',title:'统一岗位列验收',flights,roleNames:roles,roster:names,
      remarks:[],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,
      roleConfigs:roles.map(roleName=>({roleName,requiredCount:1,workMode:'continuous',concurrent:false,exclusiveSameFlight:true})),
      memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:roles})),memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:flights.flatMap(f=>roles.map((roleName,i)=>({id:f.id+i,flightId:f.id,flightNo:f.flightNo,roleName,
        rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'})))}});
  const pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!roles.includes(role.roleName))await command('A','save-role',{...role,requiredCount:0});
  await refresh();await evaluate('window.confirm=()=>true');
  await click('#solve-draft');await until(()=>evaluate('!!document.querySelector("#confirm-prepare")'),'实际排班准备');
  await mutate(()=>click('#confirm-prepare'));await until(()=>evaluate('!document.querySelector("#confirm-prepare")'),'实际排班完成');
  let p=await current();assert.equal(p.valid,true,JSON.stringify(p.issues));assert.equal(p.draft.length,6);
  assert.notEqual(p.schedule.matrix[roles[0]].CX937[0].members[0],p.schedule.matrix[roles[1]].CX937[0].members[0],'夹具两岗位不允许兼任，保证真实交换与冲突能被检出');
  const assignments=p=>[...p.draft].sort((a,b)=>a.taskId.localeCompare(b.taskId)||a.memberId.localeCompare(b.memberId));
  const original=assignments(p);
  const expectedRoles=[...p.day.roleNames];
  const checkFirst=async(width)=>{
    await evaluate('window.scrollTo(0,0)');
    const layout=await evaluate(`(()=>{const board=document.querySelector('.schedule-sheet'),view=document.querySelector('.view-root');const r=board.getBoundingClientRect();return {first:view.firstElementChild?.className,top:r.top,bottom:r.bottom,height:innerHeight,buttons:document.querySelector('.schedule-toolbar').getBoundingClientRect().top,palette:document.querySelector('[data-schedule-palette]')?.getBoundingClientRect().top,notes:document.querySelector('#schedule-page-notices')?.open,head:!!document.querySelector('.content-head'),roles:[...board.querySelectorAll('tbody tr>th')].map(e=>e.textContent)}})()`);
    assert.match(layout.first,/schedule-toolbar/,'班表上方仅保留紧凑常用操作');
    const mainTop=await evaluate('document.querySelector(".app-main").getBoundingClientRect().top');
    assert.ok(layout.top-mainTop<=(width>=1100?110:240),`标题/提示/操作不得挤占表前空间：${layout.top-mainTop}`);
    assert.ok(layout.buttons<=layout.top,'少量操作在班表上方');
    if(width<600)assert.ok(layout.palette>=layout.bottom,'窄屏先显示班表');
    else assert.ok(Math.abs(layout.palette-layout.top)<40,'宽屏人员与班表并排');
    assert.equal(layout.notes,false,'详细提示默认收起');assert.equal(layout.head,false,'没有重复页标题');
    assert.deepEqual([...layout.roles].sort(),[...expectedRoles].sort());
    if(width>=1440)assert.ok(layout.bottom<=layout.height,`常用岗位完整落在首屏：${layout.bottom}/${layout.height}`);
  };
  const check=async(selector='.wb-matrix')=>{
    const grid=await evaluate(`(()=>{const t=document.querySelector(${JSON.stringify(selector)});return {headers:[...t.tHead.rows[0].cells].map(c=>c.textContent),rows:[...t.tBodies[0].rows].map(r=>({roles:[...r.querySelectorAll('th')].map(c=>c.textContent),count:r.cells.length})),width:t.getBoundingClientRect().width,bodyWidth:document.documentElement.scrollWidth,viewport:innerWidth}})()`);
    assert.equal(grid.headers.length,4,'三航班加一岗位列');assert.equal(grid.headers[0],'岗位');
    assert.ok(grid.rows.every(r=>r.roles.length===1),'每行只有左侧一个岗位表头');
    assert.deepEqual(grid.rows.map(r=>r.roles[0]).sort(),[...expectedRoles].sort(),'原有岗位含零需求全部保留且不重复');
    assert.ok(grid.rows.every(r=>r.count===4));assert.ok(grid.headers[3].includes('次日00:10'));
    assert.ok(grid.bodyWidth<=grid.viewport+1,'页面不横向撑开');return grid;
  };
  for(const layout of ['flights','matrix']){
    await command('A','save-display-preferences',{layout,zoom:100,cellSize:100});await refresh();
    for(const width of [1440,390]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      const grid=await check();
      await checkFirst(width);
      if(layout==='flights')assert.ok(grid.width<=Math.max(1200,grid.viewport),'三航班不再占三组岗位/人员宽度');
      if(width===390){
        assert.ok(await evaluate('document.querySelector(".schedule-sheet").scrollWidth>document.querySelector(".schedule-sheet").clientWidth'));
        await evaluate('document.querySelector(".schedule-sheet").scrollLeft=10000');
        assert.ok(await evaluate('document.querySelector(".schedule-sheet").scrollLeft>0'));
        await evaluate('document.querySelector(".schedule-sheet").scrollLeft=0');
      }
      await evaluate('document.querySelector(".schedule-sheet").scrollIntoView({block:"center"})');
      await writeFile(join(directory,`role-column-${layout}-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
    }
  }
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await command('A','save-display-preferences',{layout:'flights',zoom:100,cellSize:100});await refresh();
  const cell='td[data-cell-id="A0"]';
  const initialMember=p.draft.find(a=>a.taskId===p.schedule.matrix[roles[0]].CX937[0].task_id).memberId;
  await mutate(()=>click(`${cell} [data-clear-position]`));
  assert.equal((await current()).draft.length,5,'仅清空对应航班岗位');
  await mutate(()=>click('#undo-move'));assert.deepEqual(assignments(await current()),original);
  await mutate(()=>click(`${cell} [data-clear-position]`));
  await click(`${cell} [data-pick-cell]`);await until(()=>evaluate('!!document.querySelector("#schedule-candidate-menu [data-candidate-id]")'),'原格选人');
  await mutate(()=>click(`#schedule-candidate-menu [data-candidate-id="${initialMember}"]`));
  assert.equal((await current()).draft.length,6);assert.equal((await current()).valid,true);
  await evaluate('document.querySelector(".schedule-progress:not([data-run-status=running])")?.remove();document.querySelector(".wb-matrix").scrollIntoView({block:"center"})');
  const point=selector=>evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  const from=await point(`${cell} [data-drag-handle]`),to=await point('td[data-cell-id="A1"] [data-drag-member]');
  await call('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',buttons:1,clickCount:1,...from});
  await call('Input.dispatchMouseEvent',{type:'mouseMoved',buttons:1,x:from.x+15,y:from.y});
  await call('Input.dispatchMouseEvent',{type:'mouseMoved',buttons:1,...to});
  await mutate(()=>call('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',buttons:0,clickCount:1,...to}));
  p=await current();assert.equal(p.valid,true);assert.notDeepEqual(assignments(p),original);
  await mutate(()=>click('#undo-move'));assert.deepEqual(assignments(await current()),original);
  // Real contenteditable input, deliberately create a conflict, then undo.
  const other=(await current()).schedule.matrix[roles[1]].CX937[0].members[0];
  await mutate(()=>evaluate(`(()=>{const e=document.querySelector('${cell} [data-cell-text]');e.focus();e.textContent=${JSON.stringify(other)};e.dispatchEvent(new InputEvent('input',{bubbles:true}));e.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))})()`));
  assert.equal((await current()).valid,false,'手工破坏仍由独立校验检出');
  assert.ok(await evaluate('!!document.querySelector(".wb-matrix .schedule-cell-conflict")'));
  await mutate(()=>click('#undo-move'));assert.equal((await current()).valid,true);
  assert.equal(await evaluate("document.querySelectorAll('#share-html,#share-png').length"),0);
  await command('A','archive-only',{},pid);
  const formal=structuredClone((await current()).adopted);
  await command('A','new-plan',{serviceDate:'2065-08-26',flightNos:flights.map(f=>f.flightNo)});await refresh();
  await check('.previous-schedule-grid');assert.deepEqual((await state('A')).plans[pid].adopted,formal);
  const bytes=await evaluate("fetch('/api/groups/A/workspace/configuration/export').then(r=>r.arrayBuffer()).then(b=>Array.from(new Uint8Array(b)))");
  const b=await state('A'),revision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${b.revision}&expectedGroupsRevision=${revision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  await command('A','import-complete-configuration',preview.payload);await refresh();await reload();await click('[data-view=schedule]');
  await check();assert.equal((await state('A')).displayPreferences.layout,'flights');
  for(const flightNo of ['AK151','TR121','AE218'])await command('A','create-flight-template',{flightNo,windowStart:'20:00',windowEnd:'21:00'});
  await command('A','new-plan',{serviceDate:'2065-08-27',flightNos:[...flights.map(f=>f.flightNo),'AK151','TR121','AE218']});
  await refresh();await call('Emulation.setDeviceMetricsOverride',{width:1920,height:1080,deviceScaleFactor:1,mobile:false});
  await checkFirst(1920);
  assert.equal(await evaluate('document.querySelector(".wb-matrix").tHead.rows[0].cells.length'),7,'六航班全部保留');
  assert.ok(await evaluate('(()=>{const t=document.querySelector(".wb-matrix").getBoundingClientRect();return t.right<=innerWidth})()'),'桌面六航班整表无需横滚');
  await writeFile(join(directory,'schedule-first-six-flights.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  const repo=fileURLToPath(new URL('../../',import.meta.url));
  const shared=JSON.parse(execFileSync(process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe'),
    ['-X','utf8','-B','-c','import json;from tests.test_shared_baggage_scopes import flexible_configuration;print(json.dumps(flexible_configuration()))'],{cwd:repo,encoding:'utf8'}));
  shared.day.serviceDate='2065-08-28';
  s=await command('A','import-complete-configuration',shared);
  for(const role of s.configuration.roleConfigs)if(!shared.day.roleNames.includes(role.roleName))await command('A','save-role',{...role,requiredCount:0});
  await refresh();await evaluate('window.confirm=()=>true');
  await click('#solve-draft');await until(()=>evaluate('!!document.querySelector("#confirm-prepare")'),'共享大件准备');
  await evaluate(`(()=>{const names=${JSON.stringify(shared.day.roster)};for(const e of document.querySelectorAll('[data-prepare-person][data-field="participating"]')){e.checked=names.includes(e.dataset.preparePerson);e.dispatchEvent(new Event('change',{bubbles:true}));}})()`);
  await mutate(()=>click('#confirm-prepare'));await until(()=>evaluate('!document.querySelector("#confirm-prepare")'),'共享大件排班完成');
  p=await current();assert.equal(p.valid,true,JSON.stringify(p.issues));
  const sharedTasks=p.schedule.tasks.filter(t=>t.roleId==='大件行李拦截').map(t=>t.id);
  assert.equal(sharedTasks.length,2,'实际领域生成两轮共享任务');
  for(const layout of ['flights','matrix']){
    await command('A','save-display-preferences',{layout,zoom:100,cellSize:100});await refresh();
    const grid=await evaluate("(()=>{const t=document.querySelector('.wb-matrix [data-shared-baggage]');return {span:t.colSpan,ids:JSON.parse(t.dataset.dropIds),roles:t.closest('tr').querySelectorAll('th').length}})()");
    assert.equal(grid.span,2,'共享格只跨两航班列');assert.equal(grid.roles,1);assert.deepEqual([...grid.ids].sort(),[...sharedTasks].sort());
    const before=assignments(await current());
    await mutate(()=>click('.wb-matrix [data-shared-baggage] [data-clear-position]'));
    assert.equal((await current()).draft.filter(a=>sharedTasks.includes(a.taskId)).length,0,'清空覆盖两航班的原共享任务');
    await mutate(()=>click('#undo-move'));assert.deepEqual(assignments(await current()),before);
  }
  console.log('统一岗位列：双样式/宽窄屏、实际排班、清空撤销/原格选人/拖动交换/手输冲突、HTML/图片、上一班只读、Excel空库迁移重登、真实共享两轮跨度及清空撤销通过。');
}
