import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const repo=fileURLToPath(new URL('../../',import.meta.url));
const python=process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label){const end=Date.now()+60000;while(Date.now()<end){const value=await fn();if(value)return value;await delay(80)}throw Error('等待超时：'+label)}

export async function cellNotesAcceptance({state,command,evaluate,reload,call,directory}){
  const config=JSON.parse(execFileSync(python,['-X','utf8','-B','-c','import json;from tests.test_balance_workflow import small_configuration;print(json.dumps(small_configuration(None)))'],{cwd:repo,encoding:'utf8'}));
  let current=await command('A','import-complete-configuration',config),pid=current.selectedPlanId;
  for(const role of current.configuration.roleConfigs)if(role.roleName!=='接机1')await command('A','save-role',{roleName:role.roleName,requiredCount:0});
  await command('A','edit-cell',{cellId:'c0',text:'甲'},pid);await command('A','edit-cell',{cellId:'c1',text:'乙'},pid);
  await evaluate(`(async()=>{for(const name of ['B','A']){const g=document.querySelector('#active-group');g.value=name;await g.onchange({target:g})}})()`);
  await evaluate(`document.querySelector('[data-view="schedule"]').click()`);
  const edit=async(text,key='Enter')=>{
    await until(()=>evaluate(`!!document.querySelector('[data-cell-text="c0"]')`),'岗位编辑格');
    await evaluate(`(()=>{const e=document.querySelector('[data-cell-text="c0"]');e.focus();e.textContent=${JSON.stringify(text)};e.dispatchEvent(new InputEvent('input',{bubbles:true}));e.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},bubbles:true,cancelable:true}))})()`);
    await until(async()=>{const s=await state('A');return s.plans[pid].cellNotes?.c0?.join('/')===text.split('/').map(n=>n.trim()).filter(n=>n!=='甲').join('/')},'手填文字保存');
    await until(()=>evaluate(`!document.querySelector('.save-state')?.textContent.includes('正在保存')`),'页面保存结束');
  };
  await edit('黄');
  let p=(await state('A')).plans[pid];
  assert.equal(p.draft.filter(a=>a.taskId==='imported-c0').length,0,'黄仅显示，不能假充实际人员');
  assert.ok(p.issues.some(i=>i.code==='coverage_shortfall'));assert.ok(p.issues.some(i=>i.code==='member_without_flight'));
  assert.equal(p.schedule.members.length,2);
  await edit('甲 / 黄加班 / 外援<文字>');
  p=(await state('A')).plans[pid];assert.equal(p.valid,true,JSON.stringify(p.issues));
  assert.equal(p.draft.length,2);assert.deepEqual(p.schedule.memberFlights.map(r=>r.count),[1,1]);
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    assert.match(await evaluate(`document.querySelector('[data-cell-text="c0"]').textContent`),/黄加班.*外援<文字>/);
    assert.equal(await evaluate(`document.querySelectorAll('[data-cell-text="c0"] [data-cell-note] img').length`),0);
    await writeFile(join(repo,'.tmp',`cell-notes-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await evaluate(`document.querySelector('#share-html').click()`);
  const html=await until(async()=>{try{return await readFile(join(directory,'登机口班表-2026-08-02.html'),'utf8')}catch{return false}},'HTML下载');
  assert.match(html,/黄加班/);assert.match(html,/外援&lt;文字&gt;/);
  await evaluate(`window.__noteImage=[];const f=CanvasRenderingContext2D.prototype.fillText;CanvasRenderingContext2D.prototype.fillText=function(text,...args){window.__noteImage.push(String(text));return f.call(this,text,...args)};document.querySelector('#share-png').click()`);
  await until(async()=>{try{return (await readFile(join(directory,'登机口班表-2026-08-02.png'))).subarray(1,4).toString()==='PNG'}catch{return false}},'PNG下载');
  assert.match(await evaluate('window.__noteImage.join("")'),/黄加班/);
  await reload();
  p=(await state('A')).plans[pid];assert.deepEqual(p.cellNotes.c0,['黄加班','外援<文字>']);
  assert.deepEqual(p.adopted.cellNotes.c0,p.cellNotes.c0);
  // Save a plain formula-like string: Excel must retain it as text.
  await command('A','edit-cell',{cellId:'c0',text:'甲 / =2+2'},pid);
  p=await command('A','adopt',{},pid);
  const file=await evaluate(`fetch('/api/groups/A/workspace/export/${pid}').then(r=>r.arrayBuffer()).then(b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')))`);
  await writeFile(join(directory,'notes-formal.xlsx'),Buffer.from(file,'base64'));
  const result=execFileSync(python,['-X','utf8','-B','-c',
    'import sys;from openpyxl import load_workbook;b=load_workbook(sys.argv[1]);assert any("=2+2" in str(c.value) for row in b.worksheets[0] for c in row);assert all(c.data_type!="f" for sheet in b for row in sheet for c in row);print("Excel note text retained")',join(directory,'notes-formal.xlsx')],{encoding:'utf8'});
  assert.match(result,/retained/);
  assert.deepEqual(p.plans[pid].schedule.memberFlights.map(r=>r.count),[1,1]);
  const latest=await state('A');
  const run=await evaluate(`fetch('/api/groups/A/workspace/runs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify({expectedRevision:latest.revision,action:'solve',planId:pid})})}).then(r=>r.json())`);
  const resultRun=await until(async()=>{const r=await evaluate(`fetch('/api/groups/A/workspace/runs/${run.id}').then(r=>r.json())`);return r.status!=='running'?r:false},'带手填文字同日实际计算');
  assert.equal(resultRun.status,'completed',JSON.stringify(resultRun));
  assert.deepEqual((await state('A')).plans[pid].cellNotes.c0,['=2+2']);
  console.log('手填文字：保存、重开、HTML/PNG/Excel、零统计与真实缺岗检查通过');
}
