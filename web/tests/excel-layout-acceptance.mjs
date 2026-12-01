import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readdir,writeFile,copyFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

export async function excelLayoutAcceptance({state,command,evaluate,reload,call,directory}) {
  const until=async(fn,label)=>{const end=Date.now()+30000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error('Excel班表：'+label);};
  const click=selector=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('缺少 '+${JSON.stringify(selector)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const refresh=()=>evaluate("(async()=>{for(const v of ['B','A']){const e=document.querySelector('#active-group');e.value=v;await e.onchange({target:e})}})()");
  const repo=fileURLToPath(new URL('../../',import.meta.url));
  await mkdir(join(repo,'.tmp/export-sync'),{recursive:true});
  const inspect=filename=>JSON.parse(execFileSync(process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe'),['-X','utf8','-B','-c',
    "import json,sys;from openpyxl import load_workbook;b=load_workbook(sys.argv[1]);s=b.worksheets[0];print(json.dumps(dict(rows=list(s.values),sheets=b.sheetnames,orientation=s.page_setup.orientation,pages=len(s.row_breaks.brk),borders=s['B3'].border.left.style,font=s['B3'].font.sz)));b.close()",filename],{cwd:repo,encoding:'utf8'}));
  const normalize=text=>String(text??'').replace(/\s+/g,' ').trim();
  // Use actual visible cells as the independent expectation, including colspan.
  const visible=()=>evaluate(`(()=>{const table=document.querySelector('.schedule-sheet table');const columns=[...table.querySelectorAll('thead .flight-number')].map(e=>e.textContent);return {columns,rows:[...table.querySelectorAll('tbody tr')].map(tr=>({role:tr.querySelector('th').textContent,values:[...tr.querySelectorAll('td')].flatMap(td=>Array(td.colSpan).fill((td.querySelector('.schedule-cell')??td).textContent))}))}})()`);
  const compare=(data,page)=>{
    assert.deepEqual(data.rows[1].slice(1,page.columns.length+1).map(v=>String(v).split('\n')[0]),page.columns,'全部航班在同一表头，包括第六个；不能只查下载成功');
    for(const row of page.rows){const exported=data.rows.find(r=>r[0]===row.role);assert.ok(exported,'缺岗位 '+row.role);assert.deepEqual(exported.slice(1,page.columns.length+1).map(normalize),row.values.map(normalize),'逐航班核对人员 '+row.role);}
    assert.equal(data.pages,0,'不在第五航班后拆开班表');
  };
  let downloadNumber=0;
  const downloaded=async(label)=>{
    const target=join(directory,'export-'+(++downloadNumber));await mkdir(target);
    await call('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:target});
    await click('#export-formal');
    let file;
    await until(async()=>{file=(await readdir(target)).find(f=>f.endsWith('.xlsx'));return file;},label);
    return join(target,file);
  };
  await call('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:directory});
  if(process.env.GATE_TEST_CONTINUATION_SNAPSHOT){
    // The owner's read-only cloud copy is exercised only against mock storage.
    await click('[data-view=schedule]');const page=await visible();
    const path=await downloaded('真实资料副本导出');compare(inspect(path),page);
    await copyFile(path,join(repo,'.tmp/export-sync/现场资料核对.xlsx'));
    console.log('现场只读副本：'+page.columns.length+'航班/'+page.rows.length+'岗位，页面与下载Excel逐格一致；未写真实云。');
    return;
  }
  const date='2064-08-24',names=['张三','李四','王五','赵六','陈七','周八'];
  const roles=['督导','登机核验','接机1'];
  const flights=['CX937','FD571','KE0166','AE','AK151','TR121'].map((flightNo,i)=>({id:'f'+i,flightNo,windowStart:(10+i*2)+':00',windowEnd:(10+i*2)+':30'}));
  const cells=flights.flatMap((f,i)=>roles.map((roleName,j)=>({id:`c${i}${j}`,flightId:f.id,flightNo:f.flightNo,roleName,workStart:f.windowStart,workEnd:f.windowEnd,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'})));
  let s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,handoffPreferences:[],day:{serviceDate:date,title:'Excel班表格式验收',flights,roleNames:roles,roster:names,remarks:[{kind:'unclassified',rawText:'请提前核对航班和保障窗口。'}],remarksReviewed:true,extraOccupancies:[],attendanceMode:'duty',releasePolicy:'task',transitionMinutes:0,roleConfigs:roles.map(roleName=>({roleName,requiredCount:1,workMode:'timed',concurrent:false})),memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:roles})),memberAvailability:names.map(memberName=>({memberName,participating:true})),cells}});
  for(const role of s.configuration.roleConfigs)if(!roles.includes(role.roleName))await command('A','save-role',{...role,requiredCount:0});
  const ids=names.map(n=>s.people.find(p=>p.name===n).id);
  const pid=s.selectedPlanId;
  await command('A','save-duty-settings',{...s.dutyRoster,enabled:true,anchorDate:date,dutyMemberIds:ids,standbyMemberIds:ids});
  const expected={};
  for(const [i,f] of flights.entries())for(const [j,role] of roles.entries()){
    const name=names[((i%2)*3+j)%names.length];expected[role+'|'+f.flightNo]=name;
    s=await command('A','edit-cell',{cellId:`c${i}${j}`,text:name},pid);
  }
  assert.equal(s.plans[pid].valid,true,JSON.stringify(s.plans[pid].issues));
  await refresh();await click('[data-view=schedule]');
  assert.equal(await evaluate("document.querySelectorAll('#share-html,#share-png').length"),0);
  const firstPage=await visible(),path=await downloaded('实际Excel下载');
  const check=(data,group)=>{
    assert.match(data.rows[0][0],new RegExp(group+'组'));
    assert.match(data.rows[0][0],new RegExp(date));
    assert.equal(data.rows[1][0],'岗位');
    const headers=data.rows[1].slice(1,flights.length+1);
    assert.deepEqual(headers,flights.map(f=>f.flightNo+'\n'+f.windowStart+'–'+f.windowEnd));
    for(const role of roles){const row=data.rows.find(r=>r[0]===role);assert.ok(row);for(const [i,f] of flights.entries())assert.equal(row[i+1],expected[role+'|'+f.flightNo]);}
    assert.equal(data.orientation,'landscape');assert.equal(data.borders,'thin');assert.ok(data.font>=12);assert.ok(data.sheets.includes('正式任务明细'));
    const flat=data.rows.flat().filter(v=>v!==null).join('\n');assert.match(flat,/值班人员/);assert.match(flat,/次日备勤人员/);assert.match(flat,/2064-08-25/);assert.match(flat,/请提前核对/);
    return flat;
  };
  const data=inspect(path),flat=check(data,'A');compare(data,firstPage);
  for(const kind of ['missing-flight','wrong-flight','wrong-person']){
    const broken=structuredClone(data);
    if(kind==='missing-flight')broken.rows[1][6]=null;
    if(kind==='wrong-flight')broken.rows[1][6]='OLD999\n20:00–20:30';
    if(kind==='wrong-person')broken.rows[2][6]='错误人员';
    assert.throws(()=>compare(broken,firstPage),undefined,'必须检出 '+kind);
  }
  const roster=await evaluate("fetch('/api/groups/A/duty-statistics?month=2064-08').then(r=>r.json())");
  const duty=roster.rows.find(r=>r.date===date);
  const all=(await state('A')).people;
  for(const id of [...duty.dutyMemberIds,...duty.standbyMemberIds])assert.ok(flat.includes(all.find(p=>p.id===id).name));
  await copyFile(path,join(repo,'.tmp/Excel班表示例.xlsx'));
  // Archive export is read-only, including after current input and names change.
  const formal=structuredClone((await state('A')).plans[pid].adopted);
  await command('A','edit-cell',{cellId:'c00',text:'周八'},pid);
  const raw=await evaluate(`fetch('/api/groups/A/workspace/export/${pid}').then(r=>r.arrayBuffer()).then(b=>Array.from(new Uint8Array(b)))`);
  const old=join(directory,'archive.xlsx');await writeFile(old,Buffer.from(raw));check(inspect(old),'A');
  assert.deepEqual((await state('A')).plans[pid].adopted,formal);
  await reload();await click('[data-view=schedule]');
  assert.equal(await evaluate("document.querySelectorAll('#share-html,#share-png').length"),0);
  const reopened=await evaluate(`fetch('/api/groups/A/workspace/export/${pid}').then(r=>r.arrayBuffer()).then(b=>Array.from(new Uint8Array(b)))`);
  const reopenedFile=join(directory,'reopened.xlsx');await writeFile(reopenedFile,Buffer.from(reopened));check(inspect(reopenedFile),'A');
  // Existing archive and current page deliberately disagree in BOTH flight and person.
  // Current export must save current edits rather than silently returning the archive.
  await command('A','edit-flight-template',{originalFlightNo:'AE',flightNo:'AE218',windowStart:'16:00',windowEnd:'16:30'});
  await refresh();await click('[data-view=schedule]');
  const editor='[data-cell-text="c50"]';
  await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(editor)});e.focus();e.textContent='张三';e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  const changedPage=await visible();
  assert.ok(changedPage.columns.includes('AE218'));assert.ok(!changedPage.columns.includes('AE'));
  assert.equal(normalize(changedPage.rows.find(r=>r.role==='督导').values[5]),'张三');
  const currentFile=await downloaded('改后未离焦直接导出');compare(inspect(currentFile),changedPage);
  const after=(await state('A')).plans[pid];
  assert.equal(after.day.flights.find(f=>f.id==='f3').flightNo,'AE218');
  assert.deepEqual(after.adopted.assignments,after.draft);
  await copyFile(currentFile,join(repo,'.tmp/export-sync/六航班当前班表示例.xlsx'));
  await reload();await click('[data-view=schedule]');compare(inspect(await downloaded('重开当前班表导出')),await visible());
  // B must be identified by the export request, regardless of startup preference.
  let b=await command('B','new-plan',{serviceDate:date});
  b=await command('B','adopt',{},b.selectedPlanId);
  const bBytes=await evaluate(`fetch('/api/groups/B/workspace/export/${b.selectedPlanId}').then(r=>r.arrayBuffer()).then(b=>Array.from(new Uint8Array(b)))`);
  const bFile=join(directory,'B.xlsx');await writeFile(bFile,Buffer.from(bBytes));assert.match(inspect(bFile).rows[0][0],/B组/);
  console.log('Excel班表：六航班同表、页面DOM逐格比对、故意漏航班/错号/错人检出、旧归档不同于当前、改后未离焦导出、重开、轮值及A/B通过；'+directory);
}
