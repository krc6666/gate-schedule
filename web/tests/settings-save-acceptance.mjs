import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function settingsSaveAcceptance({evaluate,click,until,call,save,login,ready,released,directory}) {
  const state=()=>evaluate("fetch('/api/groups/A/workspace').then(r=>r.json())");
  const initial=await state(),pid=initial.selectedPlanId;
  const measurements=[];
  await configurationEditing({evaluate,click,until,state});
  const originalPlans=(await state()).plans;
  await click('[data-view=rules]');
  await click('#rules-expand-all');
  const order='[data-coverage-order-action="enable"][data-coverage-order-tier="normal"]';
  const beforeOrder=await evaluate(`(()=>{window.scrollTo(0,document.documentElement.scrollHeight-innerHeight-40);return scrollY})()`);
  assert.ok(beforeOrder>100,'在页面下方调整以捕捉上下跳动');
  await click(order);
  await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
  assert.ok(Math.abs(await evaluate('scrollY')-beforeOrder)<=1,'调整保岗顺序后保持页面上下位置');
  const move='[data-coverage-order-action="down"][data-coverage-order-tier="normal"]:not(:disabled)';
  for(let index=0;index<3;index++) {
    await click(move);
    await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    assert.ok(Math.abs(await evaluate('scrollY')-beforeOrder)<=1,'连续调整顺序保持原位置');
  }
  // Count real scheduling requests separately from ordinary settings saves.
  await evaluate(`(()=>{const original=window.fetch;window.__settingsRuns=[];window.fetch=(input,init)=>{const url=String(input instanceof Request?input.url:input);if(/\\/workspace\\/runs(?:$|[/?])/.test(url))window.__settingsRuns.push(url);return original(input,init)}})()`);
  for(const enabled of [false,true,false]) {
    await evaluate(`(()=>{const e=document.querySelector('[data-baggage-enabled]');for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.checked=${enabled};e.dispatchEvent(new Event('change',{bubbles:true}));window.__settingsStart=performance.now()})()`);
    const beforeSave=await evaluate('scrollY');
    await click('#save-rules');
    await until(()=>evaluate(`!document.querySelector('#save-rules').disabled && document.querySelector('.save-state').textContent.includes('已保存')`),'保存设置完成');
    measurements.push(await evaluate('performance.now()-window.__settingsStart'));
    await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    assert.ok(Math.abs(await evaluate('scrollY')-beforeSave)<=1,'保存设置后保持页面上下位置');
    const current=await state();
    assert.equal(current.workRules.baggageEnabled,enabled);
    for(const [identity,plan] of Object.entries(originalPlans)) {
      for(const key of ['day','draft','adopted','schedule','issues','valid','formalSchedule'])
        assert.deepEqual(current.plans[identity][key],plan[key],`${identity}: ${key}保存设置不能改写原班表`);
    }
    assert.ok(current.plans[pid].configurationStatus.stale,'保留设置已改待重排提示');
  }
  assert.deepEqual(await evaluate('window.__settingsRuns'),[],'普通保存不得启动自动排班');
  await click('[data-view=schedule]');
  await until(()=>evaluate('!!document.querySelector(".wb-matrix")'),'核对原班表');
  await writeFile(join(directory,'settings-save-schedule.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await save();await click('.cloud-more summary');await click('#cloud-logout');await until(released,'释放隔离会话');
  await evaluate('location.reload();true');await login();await ready();
  const reopened=await state();
  assert.equal(reopened.workRules.baggageEnabled,false);
  assert.deepEqual(reopened.plans[pid].draft,originalPlans[pid].draft);
  assert.deepEqual(reopened.plans[pid].adopted,initial.plans[pid].adopted);
  const result={settingsSaveMs:measurements,plans:Object.keys(initial.plans).length,tasks:initial.plans[pid].schedule.tasks.length};
  await writeFile(join(directory,'settings-save-timing.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify(result));console.log('设置保存、原班表与历史保持、未触发求解、模拟云保存重开通过：'+directory);
}

async function configurationEditing({evaluate,click,until,state}) {
  await click('[data-view=config]');
  const before=await state();
  const result=await evaluate(`(()=>{
    const input=document.querySelector('[data-template-demand]'),flight=input.dataset.templateDemand,role=input.dataset.templateRole;
    const select=attr=>Array.from(document.querySelectorAll('['+attr+']')).find(e=>e.getAttribute(attr)===flight&&e.dataset.templateRole===role);
    const exclusive=select('data-template-exclusive'),support=select('data-template-support');
    for(let p=input.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;
    input.scrollIntoView({block:'center'});input.focus({preventScroll:true});
    const page=document.querySelector('.view-root'),scroll=scrollY,originalFetch=window.fetch;
    let release;window.__editGate=new Promise(r=>release=r);window.__releaseEdit=release;window.__editRequests=[];window.__configRuns=[];
    window.fetch=async(input,init)=>{if(String(input).includes('/workspace/runs'))window.__configRuns.push(String(input));const command=init?.body&&typeof init.body==='string'?JSON.parse(init.body):null;if(command?.action==='save-flight-template'){window.__editRequests.push(command);await window.__editGate;}return originalFetch(input,init)};
    const start=performance.now();input.value='1';input.dispatchEvent(new Event('change',{bubbles:true}));
    const blocked=input.disabled||exclusive.disabled||support.disabled;
    exclusive.checked=!exclusive.checked;exclusive.dispatchEvent(new Event('change',{bubbles:true}));
    support.checked=!support.checked;support.dispatchEvent(new Event('change',{bubbles:true}));
    input.value='2';input.dispatchEvent(new Event('change',{bubbles:true}));
    window.__editingInput=input;window.__editingPage=page;
    return {ms:performance.now()-start,blocked,flight,role,exclusive:exclusive.checked,support:support.checked,scroll,inputRetained:input.isConnected,focus:document.activeElement===input};
  })()`);
  console.log('配置连续编辑：'+JSON.stringify(result));
  assert.equal(result.blocked,false,'后台保存等待时人数/专岗/支援必须可继续修改');
  assert.ok(result.inputRetained && result.focus,'连续修改保持输入焦点');
  await evaluate('window.__releaseEdit()');
  await until(()=>evaluate(`document.querySelector('.save-state').textContent==='已保存'`),'后台依次保存全部配置');
  assert.equal(await evaluate('window.__editingInput.isConnected&&window.__editingPage.isConnected'),true,'保存回执不能重建页面');
  assert.equal(await evaluate('window.__editingInput.value'),'2');
  assert.ok(Math.abs(await evaluate('scrollY')-result.scroll)<=1);
  const saved=await state(),role=saved.flightLibrary.find(f=>f.flightNo===result.flight).roles.find(r=>r.roleName===result.role);
  assert.equal(role.requiredCount,2);assert.equal(role.exclusiveSameFlight,result.exclusive);assert.equal(role.supportRole,result.support);
  assert.deepEqual(await evaluate('window.__configRuns'),[],'修改岗位配置不触发排班');
  assert.ok(saved.revision>before.revision);
  await evaluate(`(()=>{const original=window.fetch;let fail=true;window.fetch=(input,init)=>{if(fail&&typeof init?.body==='string'&&JSON.parse(init.body).action==='save-flight-template'){fail=false;return Promise.resolve(Response.json({detail:'测试保存失败'},{status:503}))}return original(input,init)};window.__editingInput.value='3';window.__editingInput.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await until(()=>evaluate(`!!document.querySelector('#retry-template-settings')`),'失败明确提示与重试');
  assert.equal(await evaluate('window.__editingInput.value'),'3','失败保留输入');
  assert.equal((await state()).revision,saved.revision,'失败不部分写入');
  await evaluate(`(()=>{const original=window.fetch;window.__allowConfigRetry=false;window.fetch=(input,init)=>{if(!window.__allowConfigRetry&&typeof init?.body==='string'&&JSON.parse(init.body).action==='save-flight-template')return Promise.resolve(Response.json({detail:'等待用户重试'},{status:503}));return original(input,init)}})()`);
  await click('[data-view=schedule]');
  await until(()=>evaluate(`!!document.querySelector('#retry-template-settings')`),'失败阻止切页');
  assert.equal(await evaluate('window.__editingInput.isConnected&&window.__editingInput.value==="3"'),true,'失败切页保持原输入');
  await evaluate('window.__allowConfigRetry=true');
  await click('#retry-template-settings');
  await until(()=>evaluate(`document.querySelector('.save-state').textContent==='已保存'`),'重试全部设置');
  assert.equal((await state()).flightLibrary.find(f=>f.flightNo===result.flight).roles.find(r=>r.roleName===result.role).requiredCount,3);
  // Restore the fixture before checking the original settings-save contract.
  await evaluate(`(async()=>{const before=${JSON.stringify(before.flightLibrary.find(f=>f.flightNo===result.flight))};const s=await fetch('/api/groups/A/workspace').then(r=>r.json());await fetch('/api/groups/A/workspace/command',{method:'POST',headers:{'Content-Type':'application/json','X-Gate-Rule-Schema':'flight-role-v2'},body:JSON.stringify({expectedRevision:s.revision,action:'save-flight-template',payload:before})});for(const name of ['B','A']){const g=document.querySelector('#active-group');g.value=name;await g.onchange({target:g})}})()`);
}
