import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile, mkdir, rm, readdir } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createServer } from "node:net";
import {dedicatedCrossConfiguration} from './dedicated-cross-fixture.mjs';

const repo = fileURLToPath(new URL("../../", import.meta.url));
const python = process.env.GATE_TEST_PYTHON ?? join(repo, ".venv-local/Scripts/python.exe");
const chrome = [process.env.GATE_TEST_BROWSER, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(p => p && existsSync(p));
const delay = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, label) {
  const end = Date.now() + 15000;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await delay(30); }
  throw new Error(`等待超时：${label}`);
}

// This flow includes all configuration transfers, server restarts and fourteen
// browser subtests. Keep each wait bounded while allowing the complete suite to finish.
test("真实后端 Chrome：自由流程排序、系列保存、实际求解和重启", { timeout: 180000 }, async t => {
  assert.ok(chrome, "需要 Chrome/Edge");
  assert.ok(existsSync(python), "先按 README 创建 .venv-local，或设置 GATE_TEST_PYTHON");
  const temporaryRoot = join(repo, ".tmp");
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(join(temporaryRoot, "gate-workbench-real-"));
  let server, browser, ws, baseUrl, sessionId;
  let nextId = 0;
  const pending = new Map();
  const runtimeErrors = [];
  let interceptedDrag = null;
  let acceptDialogs = true;
  let promptReply;
  const call = (method, params = {}) => new Promise((resolveCall, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Chrome 调用超时：${method}`)); }, 15000);
    pending.set(id, { resolveCall: value => { clearTimeout(timer); resolveCall(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const evaluate = async expression => {
    const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const click = async (selector, saveOnLeave = true) => { await evaluate(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); if(!el)throw new Error('找不到控件'); const ancestors=[]; for(let p=el.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS'&&!p.open)ancestors.unshift(p); for(const p of ancestors)p.querySelector(':scope > summary').click(); el.click(); })()`);
    if (saveOnLeave && selector.includes('data-view') && await evaluate('!!document.querySelector("#leave-save")')) {
      await evaluate('document.querySelector("#leave-save").click()');
      await until(()=>evaluate('!document.querySelector("#leave-save")'),'保存后离开');
    }
  };
  const value = (selector, inputValue, checked = false) => evaluate(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); el.${checked ? "checked" : "value"}=${JSON.stringify(inputValue)}; el.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  const state = async () => (await fetch(`${baseUrl}/api/workspace`)).json();
  const current = async () => { const s = await state(); return s.plans[s.selectedPlanId]; };
  const waitElement = async selector => {
    try { return await until(() => evaluate(`!!document.querySelector(${JSON.stringify(selector)})`), selector); }
    catch (error) { throw new Error(`${error.message}; 页面提示：${await evaluate("document.querySelector('.app-message')?.textContent ?? document.body.textContent.slice(0,1500)")}`); }
  };
  const mutate = async action => {
    const revision = (await state()).revision;
    await action();
    try { await until(async () => (await state()).revision > revision, "后端事务提交"); }
    catch(error) { throw new Error(`${error.message}; ${await evaluate("document.querySelector('.run-error')?.textContent || document.querySelector('.dialog-error')?.textContent || document.querySelector('.app-message')?.textContent || document.body.textContent.slice(-2000)")}`); }
    await until(() => evaluate(`!document.querySelector('.schedule-progress[data-run-status="running"]') && ![...document.querySelectorAll('#app button')].every(b=>b.disabled)`), "页面完成更新");
  };
  const rerun = async ({keepDayCounts=false}={}) => { await until(()=>evaluate("!!document.querySelector('#solve-draft') && !document.querySelector('#solve-draft').disabled"),'排班入口就绪'); await click('#solve-draft'); await waitElement('#confirm-prepare'); if(keepDayCounts)await click('#prepare-keep-day-counts'); await mutate(() => click('#confirm-prepare')); };
  const reloadPage = async () => { await evaluate('window.__reloadMarker=true'); await call('Page.reload'); await until(()=>evaluate('!window.__reloadMarker && !!document.querySelector(".wb-matrix")'),'新页面矩阵加载'); };
  const typeCell = (selector,text) => evaluate(`(() => {const el=document.querySelector(${JSON.stringify(selector)});el.focus();el.textContent=${JSON.stringify(text)};el.dispatchEvent(new InputEvent('input',{bubbles:true}));el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));})()`);
  const drag = (source,target) => evaluate(`(() => {const from=document.querySelector(${JSON.stringify(source)}),to=document.querySelector(${JSON.stringify(target)});if(!from||!to)throw Error('拖动元素不存在');const dt=new DataTransfer();from.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:dt}));to.dispatchEvent(new DragEvent('dragover',{bubbles:true,dataTransfer:dt,cancelable:true}));to.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:dt,cancelable:true}));from.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:dt}));})()`);
  const launchServer = async () => {
    let output = "", errors = "";
    const environment = { ...process.env, PYTHONIOENCODING: "utf-8", TEMP: temporaryRoot, TMP: temporaryRoot };
    if (process.env.GATE_TEST_EXECUTABLE) {
      const listener = createServer();
      await new Promise((resolvePort,reject)=>{listener.once('error',reject);listener.listen(0,'127.0.0.1',resolvePort);});
      const port = listener.address().port;
      await new Promise(resolvePort=>listener.close(resolvePort));
      baseUrl = `http://127.0.0.1:${port}`;
      environment.GATE_SCHEDULE_DATA = directory;
      server = spawn(process.env.GATE_TEST_EXECUTABLE, ['--no-browser','--port',String(port)], {cwd:directory,windowsHide:true,env:environment});
    } else {
      server = spawn(python, ["-B", join(repo, "tests/serve_workbench.py"), join(directory, "state.sqlite3")], { cwd: repo, windowsHide: true, env: environment });
    }
    server.stdout.on("data", b => { output += b; }); server.stderr.on("data", b => { errors += b; });
    if (!process.env.GATE_TEST_EXECUTABLE) baseUrl = await until(() => output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0], "后端监听端口");
    await until(async () => { try { return (await fetch(`${baseUrl}/api/workspace`)).ok; } catch { if (server.exitCode !== null) throw new Error(errors); return false; } }, "后端启动");
  };
  const stopServer = async () => { if (!server || server.exitCode !== null || server.signalCode !== null) return; const done = new Promise(r => server.once("exit", r)); server.kill(); await Promise.race([done,delay(5000)]); };
  t.after(async () => {
    ws?.close();
    if (browser && browser.exitCode === null && browser.signalCode === null) { const done = new Promise(r => browser.once("exit", r)); browser.kill(); await Promise.race([done, delay(3000)]); }
    if (server && server.exitCode === null && server.signalCode === null) await stopServer();
    assert.equal(dirname(resolve(directory)), resolve(temporaryRoot));
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  });
  await launchServer();
  const profile = join(directory, "chrome");
  browser = spawn(chrome, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "about:blank"], { windowsHide: true, stdio: "ignore" });
  const portFile = await until(async () => { try { return await readFile(join(profile, "DevToolsActivePort"), "utf8"); } catch { return false; } }, "Chrome 调试端口");
  const [port, path] = portFile.trim().split(/\r?\n/);
  ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise(r => ws.addEventListener("open", r, { once: true }));
  ws.addEventListener("message", event => {
    const m = JSON.parse(event.data);
    if (m.method === 'Input.dragIntercepted') interceptedDrag = m.params.data;
    if (m.method === "Page.javascriptDialogOpening") void call("Page.handleJavaScriptDialog", { accept: acceptDialogs, ...(m.params.type==='prompt'?{promptText:promptReply??(m.params.defaultPrompt||'CX*')}:{}) });
    if (m.method === "Runtime.exceptionThrown") runtimeErrors.push(m.params.exceptionDetails);
    const p = pending.get(m.id); if (!p) return;
    pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolveCall(m.result);
  });
  await call("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: join(directory, "downloads") });
  const target = await call("Target.createTarget", { url: "about:blank" });
  sessionId = (await call("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
  await call("Page.enable"); await call("Runtime.enable");
  await call("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await call("Page.navigate", { url: baseUrl });
  await waitElement('[data-view="config"]');
  const command=async(action,payload={},planId=null)=>{
    const s=await state();
    const response=await fetch(`${baseUrl}/api/workspace/command`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({expectedRevision:s.revision,action,payload,planId})});
    const result=await response.json();assert.equal(response.ok,true,JSON.stringify(result));return result;
  };
  const fixture=JSON.parse(execFileSync(python,['-c',`import json
from tests.test_relative_scheduling import relative_day
day=relative_day()
day['roleConfigs'][0].pop('relativeTiming')
print(json.dumps(day))`],{cwd:repo,encoding:'utf8'}));
  fixture.flights.forEach(f=>{f.flightNo='CX937';f.departureTime=null});
  fixture.cells.forEach(c=>c.flightNo='CX937');
  // One participant keeps the single-task editor fixture feasible under the
  // current minimum-one-flight rule.
  fixture.memberAvailability.forEach((entry,index)=>entry.participating=index===0);
  let s=await command('import-complete-configuration',{day:fixture,rotationMinutes:60,rotationEnabled:true});
  const pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!fixture.roleNames.includes(role.roleName))await command('save-role',{...role,requiredCount:0});
  await evaluate('window.__roleTimingReload=true');await call('Page.reload');await until(()=>evaluate('!window.__roleTimingReload && !!document.querySelector("[data-view=config]")'),'岗位时间配置页');
  await click('[data-view="config"]');
  await waitElement('[data-role-time-start="登机核验"]');
  await value('[data-role-time-start="登机核验"]','-10');
  await value('[data-role-time-end="登机核验"]','10');
  await mutate(()=>click('#save-role-timings'));
  s=await state();
  assert.deepEqual(s.configuration.roleConfigs.find(r=>r.roleName==='登机核验').relativeTiming,
    {anchor:'arrival',offsetMinutes:-10,durationMinutes:20});
  await mutate(()=>click('#apply-config'));
  await click('[data-view="schedule"]');await rerun();
  let timingPlan=await current();
  assert.equal(timingPlan.day.strictTaskIntervals,true);
  assert.deepEqual([timingPlan.schedule.tasks[0].start,timingPlan.schedule.tasks[0].end],['前日23:20','前日23:40']);
  await click('[data-view="config"]');
  await click('[data-clear-role-timing="登机核验"]');
  await mutate(()=>click('#save-role-timings'));
  await mutate(()=>click('#apply-config'));
  if(process.env.GATE_TEST_ROLE_TIMING_ONLY==='1')return;
  await evaluate('window.__phase2Reload=true');await call('Page.reload');await until(()=>evaluate('!window.__phase2Reload && !!document.querySelector("[data-view=rules]")'),'新页面规则入口');
  await click('[data-view="rules"]');
  assert.equal(await evaluate('document.querySelector("#relative-time-rules")'),null);
  assert.match(await evaluate('document.querySelector("#handoff-preference-rules > summary").textContent'),/接续兼职/);
  await value('[data-flow-exception-source]','大件行李拦截');await value('[data-flow-exception-flight]','CX937');await click('#add-flow-exception');
  await value('#flow-exceptions [data-flow-rule]:last-of-type [data-flow-source]','大件行李拦截');
  while(await evaluate('!!document.querySelector("#flow-exceptions [data-flow-rule]:last-of-type [data-flow-remove-target]")'))await click('#flow-exceptions [data-flow-rule]:last-of-type [data-flow-remove-target]');
  await click('#flow-exceptions [data-flow-rule]:last-of-type [data-flow-add-target]');
  await value('#flow-exceptions [data-flow-rule]:last-of-type [data-flow-target]','登机核验');
  assert.deepEqual(await evaluate('[...document.querySelector("#flow-exceptions [data-flow-rule]:last-of-type [data-flow-flight-scope]").options].map(o=>o.value)'),['same-flight','later-overlap','earlier-overlap']);
  assert.equal(await evaluate('document.querySelector("#flow-exceptions [data-flow-rule]:last-of-type [data-flow-flight-scope]").value'),'same-flight');
  await value('#flow-exceptions [data-flow-rule]:last-of-type [data-flow-flight-scope]','later-overlap');
  await click('#flow-exceptions [data-flow-rule]:last-of-type [data-flow-add-target]');
  await value('#flow-exceptions [data-flow-rule]:last-of-type [data-flow-target-row="1"] [data-flow-target]','接机1');
  await click('#flow-exceptions [data-flow-rule]:last-of-type [data-flow-target-row="1"] [data-flow-up]');
  await value('#flow-exceptions [data-flow-rule]:last-of-type [data-flow-scope]','CX*');
  assert.equal(await evaluate('document.querySelectorAll("[data-flow-enabled]").length'),0);
  await mutate(()=>click('#save-rules'));
  s=await state();
  assert.ok(s.handoffPreferences.some(p=>p.flightNo==='CX*'&&p.arrivalRole==='大件行李拦截'&&p.boardingRoles.join(',')==='接机1,登机核验'));
  assert.ok(s.handoffPreferences.some(p=>p.flightNo==='CX*'&&p.targetFlightScopes?.['登机核验']==='later-overlap'&&p.targetFlightScopes?.['接机1']==='same-flight'));
  await click('[data-view="flights"]');
  await value('[data-flight][data-field="departureTime"]','00:20');
  await value('[data-flight][data-field="arrivalTime"]','前日23:10');
  await mutate(()=>click('#save-preparation'));
  await click('[data-view="schedule"]');
  await click('#solve-draft');await waitElement('#confirm-prepare');
  await click('#prepare-latest-config');
  await mutate(()=>click('#confirm-prepare'));
  let p=await current();
  assert.equal(p.valid,true,JSON.stringify(p.issues));
  assert.equal(p.schedule.tasks[0].start,'前日23:30');
  assert.equal(p.schedule.tasks[0].end,'00:30');
  assert.equal(p.day.flights[0].arrivalTime,'前日23:10');
  await stopServer();await launchServer();await evaluate('window.__phase2Reload=true');await call('Page.navigate',{url:baseUrl});await until(()=>evaluate('!window.__phase2Reload && !!document.querySelector("[data-view=rules]")'),'重启后规则入口');
  await click('[data-view="rules"]');
  assert.ok((await state()).handoffPreferences.some(p=>p.flightNo==='CX*'&&p.boardingRoles[0]==='接机1'));
  assert.equal((await current()).schedule.tasks[0].start,'前日23:30');
  await t.test('岗位分人组：自由岗位、启停、特例、连续草稿、保存与重启',async()=>{
    const base='[data-work-editor="base"]';
    const card=`${base} [data-separation-group="0"]`;
    await click(`${base} [data-group-add]`);
    assert.equal(await evaluate(`document.querySelector('${card} [data-group-enabled]').disabled`),true);
    await value(`${card} [data-group-name]`,'接机登机分人测试');
    await click(`${card} [data-group-add-role]`);
    await value(`${card} [data-group-role]`,'接机1');
    await click(`${card} [data-group-add-role]`);
    await value(`${card} [data-group-role-row="1"] [data-group-role]`,'登机核验');
    assert.equal(await evaluate(`document.querySelector('${card} [data-group-enabled]').checked`),true,'选满两岗默认启用，不能要求用户补一个隐藏步骤');
    // Prompt accepts its default CX*, preserving the group's stable identity.
    await click(`${card} [data-group-exception]`);
    const exception=`${base} [data-separation-group="1"]`;
    await waitElement(exception);
    await value(`${exception} [data-group-enabled]`,false,true);
    await value(`${exception} [data-group-scope]`,'CX937');
    await click(`${exception} [data-group-remove-role="1"]`);
    await click(`${exception} [data-group-add-role]`);
    await value(`${exception} [data-group-role-row="1"] [data-group-role]`,'登机核验');
    await value(`${exception} [data-group-enabled]`,false,true);
    await mutate(()=>click('#save-rules'));
    let saved=(await state()).workRules.separationGroups;
    assert.equal(saved.length,2);
    assert.equal(saved[0].name,'接机登机分人测试');
    assert.deepEqual(saved[0].roles,['接机1','登机核验']);
    assert.equal(saved[0].id,saved[1].id);
    assert.equal(saved[0].enabled,true);assert.equal(saved[1].enabled,false);
    assert.equal(saved[1].flightNo,'CX937');
    const expected=structuredClone(saved);
    await stopServer();await launchServer();await evaluate('window.__groupReload=true');await call('Page.navigate',{url:baseUrl});
    await until(()=>evaluate('!window.__groupReload && !!document.querySelector("[data-view=rules]")'),'分人组重启');
    await click('[data-view="rules"]');
    assert.deepEqual((await state()).workRules.separationGroups,expected);
    await click(`${exception} [data-group-delete]`);
    await mutate(()=>click('#save-rules'));
    saved=(await state()).workRules.separationGroups;
    assert.equal(saved.length,1);assert.equal(saved[0].id,expected[0].id);
    await click('#day-work-override');
    await click('[data-work-editor="day"] [data-group-add]');
    await value('[data-work-editor="day"] [data-separation-group="1"] [data-group-name]','当天独立草稿');
    await mutate(()=>click('#save-rules'));
    assert.equal((await current()).day.workRules.separationGroups[1].name,'当天独立草稿');
    assert.equal((await state()).workRules.separationGroups.length,1);
    await click('#day-work-override');await mutate(()=>click('#save-rules'));
    for(const width of [1440,390]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      await evaluate(`document.querySelector('${card}').scrollIntoView({block:'center'})`);
      assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'));
      assert.ok(await evaluate(`[...document.querySelectorAll('${card} input,${card} select,${card} button')].every(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1})`));
      await writeFile(join(temporaryRoot,`separation-groups-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
    }
    // Conversion is explicit and must never overwrite a newer unsaved draft.
    await click(`${base} [data-work-add-pair]`);
    await value(`${base} [data-work-pair="0"] [data-work-field="firstRole"]`,'接机1');
    await value(`${base} [data-work-pair="0"] [data-work-field="secondRole"]`,'接机2');
    await mutate(()=>click('#save-rules'));
    await value(`${card} [data-group-name]`,'已改名的分人组');
    assert.equal(await evaluate('document.querySelector("#convert-work-groups").disabled'),true);
    await mutate(()=>click('#save-rules'));
    await click('#convert-work-groups');await mutate(()=>click('#save-rules'));
    const converted=(await state()).workRules;
    assert.equal(converted.pairs.length,1);assert.equal(converted.pairs[0].mode,'sequence');assert.equal(converted.separationGroups.length,2);
    assert.equal(converted.separationGroups[0].name,'已改名的分人组');
  });
  await t.test('分人集合完整操作：不补勾选→保存→重新排班，禁止衔接硬限制与手工反向',async()=>{
    const day=structuredClone(fixture);day.serviceDate='2057-08-09';
    day.flights=[{id:'F',flightNo:'CX937',windowStart:'08:00',windowEnd:'11:00'}];
    day.roleNames=['接机1','接机2','登机1','登机2'];
    day.roleConfigs=day.roleNames.map(roleName=>({roleName,requiredCount:1,workMode:roleName.startsWith('接机')?'arrival':'boarding',concurrent:true}));
    day.memberConfigs=day.roster.map(memberName=>({memberName,eligibleRoleNames:day.roleNames}));
    day.memberAvailability=day.roster.map(memberName=>({memberName,participating:true}));
    day.cells=day.roleNames.map(roleName=>({id:roleName,roleName,flightId:'F',flightNo:'CX937',rawValue:'',internalNames:[],externalLabels:[],semantics:'empty',fixedMemberNames:[]}));
    const empty={pairs:[],baggage:[],separationGroups:[],forbiddenHandoffs:[]};
    const prefs=day.roleNames.slice(0,-1).map((arrivalRole,i)=>({flightNo:'*',arrivalRole,boardingRoles:day.roleNames.slice(i+1),enabled:true,ordered:true}));
    let currentState=await command('import-complete-configuration',{day,workRules:empty,handoffPreferences:prefs,rotationEnabled:true,rotationMinutes:60});
    const testPid=currentState.selectedPlanId;
    for(const r of currentState.configuration.roleConfigs)if(!day.roleNames.includes(r.roleName))await command('save-role',{...r,requiredCount:0});
    await evaluate('window.__guardReload=true');await call('Page.reload');await until(()=>evaluate('!window.__guardReload&&!!document.querySelector("[data-view=rules]")'),'新场景');
    await click('[data-view="rules"]');
    const base='[data-work-editor="base"]';
    for(const [i,roles] of [['接机1','接机2'],['登机1','登机2']].entries()){
      await click(`${base} [data-group-add]`);
      const card=`${base} [data-separation-group="${i}"]`;
      for(const [j,role] of roles.entries()){
        await click(`${card} [data-group-add-role]`);await value(`${card} [data-group-role-row="${j}"] [data-group-role]`,role);
      }
      assert.equal(await evaluate(`document.querySelector('${card} [data-group-enabled]').checked`),true);
    }
    // Explicit off stays off when adding a third role; the activation button
    // repairs the screenshot's existing stopped group without guessing intent.
    const first=`${base} [data-separation-group="0"]`;
    await value(`${first} [data-group-enabled]`,false,true);
    assert.match(await evaluate(`document.querySelector('${first} [data-group-state]').textContent`),/已停用/);
    await click(`${first} [data-group-add-role]`);
    assert.equal(await evaluate(`document.querySelector('${first} [data-group-enabled]').checked`),false);
    await click(`${first} [data-group-remove-role="2"]`);await click(`${first} [data-group-activate]`);
    await click(`${base} [data-forbidden-add-rule]`);
    const blocked=`${base} [data-forbidden-rule="0"]`;
    await value(`${blocked} [data-forbidden-source]`,'接机1');
    await click(`${blocked} [data-forbidden-role="登机1"][data-forbidden-flight-scope="same-flight"]`);
    assert.equal(await evaluate(`document.querySelector('${blocked} [data-forbidden-role="登机1"][data-forbidden-flight-scope="same-flight"]').checked`),true);
    assert.equal(await evaluate(`document.querySelector('${blocked} [data-forbidden-enabled]').checked`),true);
    await value(`${base} [data-forbidden-exception-flight]`,'CX*');
    await value(`${base} [data-forbidden-exception-source]`,'接机1');
    await click(`${base} [data-forbidden-add-exception]`);const exception=`${base} [data-forbidden-rule="1"]`;
    await value(`${exception} [data-forbidden-enabled]`,false,true);
    await mutate(()=>click('#save-rules'));
    assert.equal((await state()).workRules.forbiddenHandoffs.length,2);
    await click(`${exception} [data-forbidden-delete]`);await mutate(()=>click('#save-rules'));
    // 此场景使用当天导入的临时岗位人数，明确保留它们以单独验证关系规则。
    await click('[data-view="schedule"]');await rerun({keepDayCounts:true});
    let result=(await state()).plans[testPid];assert.equal(result.valid,true,JSON.stringify(result.issues));assert.equal(result.draft.length,4);
    const owners=Object.fromEntries(result.draft.map(a=>[a.taskId,a.memberId]));
    assert.notEqual(owners['imported-接机1'],owners['imported-接机2']);assert.notEqual(owners['imported-登机1'],owners['imported-登机2']);
    assert.notEqual(owners['imported-接机1'],owners['imported-登机1']);
    result=(await command('edit-slot',{taskId:'imported-登机1',slot:0,memberId:owners['imported-接机1']},testPid)).plans[testPid];
    assert.ok(result.issues.some(i=>i.code==='forbidden_handoff'));
    await reloadPage();await click('[data-view="schedule"]');
    assert.ok(await evaluate('document.querySelectorAll(".wb-matrix .schedule-cell-conflict[title*=禁止衔接]").length>=2'),'来源和目标格均标红说明禁止衔接');
    await command('undo-edit',{},testPid);
    // A separate same-group violation must still be caught after manual edits.
    result=(await command('edit-slot',{taskId:'imported-接机2',slot:0,memberId:owners['imported-接机1']},testPid)).plans[testPid];
    assert.ok(result.issues.some(i=>i.code==='role_separation'));await command('undo-edit',{},testPid);
    await evaluate('window.__guardReload=true');await call('Page.reload');await until(()=>evaluate('!window.__guardReload&&!!document.querySelector("[data-view=rules]")'),'恢复规则页');
    await click('[data-view="rules"]');
    await click('#day-work-override');
    assert.match(await evaluate('document.querySelector("#day-work-relations").textContent'),/已开启/);
    await click('[data-work-editor="day"] [data-forbidden-rule="0"] [data-forbidden-clear-all]');
    await mutate(()=>click('#save-rules'));
    assert.equal((await current()).day.workRules.forbiddenHandoffs[0].enabled,false);
    assert.equal((await state()).workRules.forbiddenHandoffs[0].enabled,true);
    await click('#day-work-override');await mutate(()=>click('#save-rules'));
    for(const width of [1440,390]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      await evaluate(`document.querySelector('${blocked}').scrollIntoView({block:'center'})`);
      assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'));
      assert.ok(await evaluate(`[...document.querySelectorAll('${blocked} input,${blocked} select,${blocked} button')].every(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1})`));
      await writeFile(join(temporaryRoot,`forbidden-handoffs-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
    }
  });
  await t.test('大件窗口与轮次：界面配置、三类规则、实际接续、手工反向和重启',async()=>{
    const day=JSON.parse(execFileSync(python,['-c','import json;from tests.test_baggage_flow_roles import turn_day;print(json.dumps(turn_day()))'],{cwd:repo,encoding:'utf8'}));
    day.serviceDate='2057-08-11';
    const empty={pairs:[],baggage:[],baggageWindow:null,separationGroups:[],forbiddenHandoffs:[]};
    let source=await command('import-complete-configuration',{day,workRules:empty,handoffPreferences:[],rotationEnabled:false,rotationMinutes:15});
    for(const role of source.configuration.roleConfigs)if(!day.roleNames.includes(role.roleName))await command('save-role',{...role,requiredCount:0});
    await reloadPage();await click('[data-view="rules"]');
    const base='[data-work-editor="base"]';
    await click(`${base} [data-baggage-window-enabled]`);
    await value(`${base} [data-baggage-time-basis]`,'departure-offsets');
    await value(`${base} [data-baggage-handoff-mode]`,'fixed');
    assert.equal(await evaluate(`document.querySelector('${base} [data-baggage-window-field="startBeforeMinutes"]').value`),'180');
    assert.equal(await evaluate(`document.querySelector('${base} [data-baggage-window-field="remainderToleranceMinutes"]').value`),'15');
    await value(`${base} [data-baggage-window-field="rotationMinutes"]`,'90');
    await value(`${base} [data-baggage-window-field="rotationMinutes"]`,'60');
    for(const [index,target] of ['入境申报','登机1','登机2'].entries()){
      await click('#add-flow-rule');
      const row=`[data-flow-rule="${index}"]`;
      const choices=await evaluate(`[...document.querySelector('${row} [data-flow-source]').options].map(o=>o.value)`);
      assert.ok(['大件1','大件2','大件3'].every(r=>choices.includes(r)));
      await value(`${row} [data-flow-source]`,`大件${index+1}`);
      await click(`${row} [data-flow-add-target]`);await value(`${row} [data-flow-target]`,target);
      assert.ok((await evaluate(`[...document.querySelector('${row} [data-flow-target]').options].map(o=>o.value)`)).includes(`大件${index===0?2:1}`));
    }
    for(const [index,roles] of [['入境申报','登机1','登机2'],['大件2','入境申报']].entries()){
      await click(`${base} [data-group-add]`);
      const card=`${base} [data-separation-group="${index}"]`;
      for(const [position,role] of roles.entries()){
        await click(`${card} [data-group-add-role]`);await value(`${card} [data-group-role-row="${position}"] [data-group-role]`,role);
      }
    }
    await click(`${base} [data-forbidden-add-rule]`);
    await value(`${base} [data-forbidden-rule="0"] [data-forbidden-source]`,'大件1');
    await click(`${base} [data-forbidden-rule="0"] [data-forbidden-role="登机1"][data-forbidden-flight-scope="same-flight"]`);
    await mutate(()=>click('#save-rules'));
    source=await state();assert.deepEqual(source.workRules.baggageWindow,{timeBasis:'departure-offsets',startBeforeMinutes:180,endBeforeMinutes:60,rotationMinutes:60,remainderToleranceMinutes:15,handoffMode:'fixed',twoPersonSecondRole:'大件2'});
    assert.match(await evaluate(`document.querySelector('${base} .baggage-window-preview').textContent`),/3 名不同人员/);
    assert.match(await evaluate(`document.querySelector('${base} .baggage-window-preview').textContent`),/大件3/);
    await click('[data-view="schedule"]');await rerun({keepDayCounts:true});
    const plan=await current();assert.equal(plan.valid,true,JSON.stringify(plan.issues));
    const baggage=plan.schedule.tasks.filter(t=>t.roleId==='大件行李拦截');
    assert.equal(baggage.length,3);assert.deepEqual(baggage.map(t=>[t.start,t.end]),[['08:30','09:30'],['09:30','10:30'],['10:30','11:45']]);
    const owner=id=>plan.draft.find(a=>a.taskId===id)?.memberId;
    assert.equal(new Set(baggage.map(t=>owner(t.id))).size,3);
    for(const [index,role] of ['入境申报','登机1','登机2'].entries())assert.equal(owner(baggage[index].id),owner(plan.schedule.tasks.find(t=>t.roleId===role).id));
    await command('edit-slot',{taskId:baggage[1].id,slot:0,memberId:owner(baggage[0].id)},plan.id);
    assert.ok((await current()).issues.some(i=>i.code==='baggage_rotation_person'));
    await command('undo-edit',{},plan.id);
    await reloadPage();
    // Recalculate a populated draft with fewer turns, then restore the rule.
    for(const [minutes,count] of [[120,2],[60,3]]){
      await click('[data-view="rules"]');await value(`${base} [data-baggage-window-field="rotationMinutes"]`,String(minutes));
      await mutate(()=>click('#save-rules'));await click('[data-view="schedule"]');await rerun({keepDayCounts:true});
      const updated=await current();assert.equal(updated.valid,true,JSON.stringify(updated.issues));
      assert.equal(updated.baggageCoverage.requiredPeople,count,'已有草稿减少轮次仍能保存');
    }
    await stopServer();await launchServer();await call('Page.navigate',{url:baseUrl});await until(()=>evaluate('!!document.querySelector("[data-view=rules]")'),'大件规则重启');
    assert.deepEqual((await state()).workRules,source.workRules);
    assert.equal((await current()).baggageCoverage.requiredPeople,3);
    await click('[data-view="rules"]');await evaluate('document.querySelector("#baggage-rules-base").open=true');
    await value(`${base} [data-baggage-window-field="remainderToleranceMinutes"]`,'0');
    await mutate(()=>click('#save-rules'));
    assert.match(await evaluate(`document.querySelector('${base} .baggage-window-preview').textContent`),/4 名不同人员/);
    await value(`${base} [data-baggage-window-field="remainderToleranceMinutes"]`,'15');
    await mutate(()=>click('#save-rules'));
    assert.match(await evaluate(`document.querySelector('${base} .baggage-window-preview').textContent`),/3 名不同人员/);
    for(const width of [1440,390]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      await evaluate(`document.querySelector('${base} .baggage-window').scrollIntoView({block:'center'})`);
      assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'));
      assert.ok(await evaluate(`[...document.querySelectorAll('${base} .baggage-window input')].every(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1})`));
      await writeFile(join(temporaryRoot,`baggage-window-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
    }
  });
  await t.test('通用接续与手动特例：未配置航班继承、覆盖删除、原历史与迁移、四色宽窄屏',async()=>{
    const day=structuredClone(fixture);day.serviceDate='2057-08-18';
    day.roleNames=['接机1','接机2','登机主验','登机核验','登机人证核对/队伍秩序维护'];
    day.flights=[{id:'F',flightNo:'CX937',windowStart:'10:00',windowEnd:'11:20'}];
    day.roleConfigs=day.roleNames.map(roleName=>({roleName,requiredCount:1,workMode:roleName.startsWith('接机')?'arrival':'boarding',concurrent:false}));
    day.roster=['甲','乙','丙'];day.memberConfigs=day.roster.map(memberName=>({memberName,eligibleRoleNames:day.roleNames}));
    day.memberAvailability=day.roster.map(memberName=>({memberName,participating:true}));
    day.cells=day.roleNames.map((roleName,i)=>({id:'flow'+i,flightId:'F',flightNo:'CX937',roleName,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty',fixedMemberNames:i<2?[day.roster[i]]:[]}));
    const shared={flightNo:'*',arrivalRole:'接机2',boardingRoles:['登机核验','登机主验'],enabled:true,ordered:true,targetFlightScopes:{'登机核验':'same-flight','登机主验':'same-flight'}};
    const empty={pairs:[],baggage:[],baggageWindow:null,separationGroups:[],forbiddenHandoffs:[]};
    // These explicit fixture requirements make the preferred target observable:
    // without them a concurrent worker may legally serve both boarding roles.
    empty.separationGroups.push({id:'boarding',name:'登机岗位分人',flightNo:'*',roles:day.roleNames.slice(2),enabled:true});
    let source=await command('import-complete-configuration',{day,workRules:empty,handoffPreferences:[shared],rotationEnabled:false,rotationMinutes:60});
    const planId=source.selectedPlanId;
    const history=Object.fromEntries(Object.entries(source.plans).filter(([id])=>id!==planId).map(([id,p])=>[id,structuredClone(p.adopted)]));
    for(const role of source.configuration.roleConfigs)if(!day.roleNames.includes(role.roleName))await command('save-role',{...role,requiredCount:0});
    await reloadPage();await click('[data-view="rules"]');
    await evaluate('document.querySelector("#baggage-rules-base").open=true');
    assert.equal(await evaluate('document.querySelector("#flow-exceptions").open'),false);
    assert.equal(await evaluate('document.querySelectorAll("[data-flow-common] [data-flow-rule]").length'),1);
    assert.equal(await evaluate('document.querySelectorAll("[data-flow-common] [data-flow-scope]").length'),0);
    const before=(await state()).handoffPreferences;acceptDialogs=false;
    await click('#add-flow-exception');acceptDialogs=true;
    assert.deepEqual((await state()).handoffPreferences,before);
    assert.equal(await evaluate('document.querySelectorAll("#flow-exceptions [data-flow-rule]").length'),0);
    const solveFlight=async(flightNo)=>{
      const raw=structuredClone((await state()).plans[planId].day);
      raw.flights[0].flightNo=flightNo;raw.cells.forEach(c=>c.flightNo=flightNo);
      await command('save-input',{day:raw},planId);await reloadPage();await click('[data-view="schedule"]');await rerun();
      const s=await state(),p=s.plans[planId];assert.equal(p.valid,true,JSON.stringify(p.issues));
      const owner=s.people.find(p=>p.name==='乙').id;
      return p.schedule.tasks.find(t=>['登机核验','登机主验'].includes(t.roleId)&&p.draft.some(a=>a.taskId===t.id&&a.memberId===owner)).roleId;
    };
    assert.equal(await solveFlight('KE0166'),'登机核验','无特例沿用通用');
    await click('[data-view="rules"]');await value('[data-flow-exception-source]',shared.arrivalRole);await value('[data-flow-exception-flight]','CX937');await click('#add-flow-exception');
    assert.equal(await evaluate('document.querySelector("#flow-exceptions").open'),true);
    const exception='#flow-exceptions [data-flow-rule]';
    assert.equal(await evaluate(`document.querySelector('${exception} [data-flow-target]').value`),'登机核验','新特例从此来源通用设置复制');
    await click(`${exception} [data-flow-target-row="1"] [data-flow-up]`);await mutate(()=>click('#save-rules'));
    assert.deepEqual((await state()).handoffPreferences[0],shared);
    assert.equal(await solveFlight('CX937'),'登机主验','手动特例覆盖通用');
    assert.equal(await solveFlight('TW616'),'登机核验','其他未配置航班仍用通用，不自动生成逐班设置');
    const prefs=(await state()).handoffPreferences;
    assert.equal(prefs.length,2);
    const file=await fetch(`${baseUrl}/api/workspace/configuration/export/${planId}`).then(r=>r.arrayBuffer());
    const preview=await fetch(`${baseUrl}/api/workspace/configuration/preview`,{method:'POST',body:file}).then(r=>r.json());
    assert.deepEqual(preview.payload.handoffPreferences,prefs);
    await stopServer();await launchServer();await call('Page.navigate',{url:baseUrl});await until(()=>evaluate('!!document.querySelector("[data-view=rules]")'),'通用特例重启');
    await click('[data-view="rules"]');await evaluate('document.querySelector("#baggage-rules-base").open=true');
    assert.equal(await evaluate('document.querySelector("#flow-exceptions").open'),false);
    assert.deepEqual((await state()).handoffPreferences,prefs);
    const accents=await evaluate('[".flow-settings",".baggage-window",".separation-settings",".forbidden-handoffs"].map(s=>getComputedStyle(document.querySelector(s)).getPropertyValue("--rule-accent")||getComputedStyle(document.querySelector(s)).borderLeftColor)');
    assert.equal(new Set(accents).size,4);
    for(const width of [1440,390]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
      await evaluate('document.querySelector(".flow-settings").scrollIntoView({block:"start"})');
      assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'));
      await writeFile(join(temporaryRoot,`flow-common-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
      await evaluate('document.querySelector("#flow-exceptions").open=true;document.querySelector("#flow-exceptions").scrollIntoView({block:"start"})');
      assert.ok(await evaluate('[...document.querySelectorAll("#flow-exceptions input,#flow-exceptions select,#flow-exceptions button")].every(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1})'));
      await writeFile(join(temporaryRoot,`flow-exception-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
      await evaluate('document.querySelector("#flow-exceptions").open=false');
    }
    await click(`${exception} [data-flow-remove-rule]`);await mutate(()=>click('#save-rules'));
    assert.deepEqual((await state()).handoffPreferences,[shared]);
    assert.equal(await solveFlight('CX937'),'登机核验','删除特例恢复通用');
    for(const [id,formal] of Object.entries(history))assert.deepEqual((await state()).plans[id].adopted,formal,'既有正式历史保持');
    await click('[data-view="rules"]');
  });
  await t.test('专岗仍可维护跨班接续：原引用、开关与迁移重启保持',async()=>{
    const original=await state(),prefs=structuredClone(original.handoffPreferences);
    const formal=Object.fromEntries(Object.entries(original.plans).map(([id,p])=>[id,p.adopted]));
    for(const roleName of ['登机主验','登机核验'])await command('save-role',{roleName,exclusiveSameFlight:true});
    let source=await state();
    assert.deepEqual(source.handoffPreferences,prefs,'设置专岗不清除既有引用');
    await reloadPage();await click('[data-view="rules"]');
    await evaluate('document.querySelector("#baggage-rules-base").open=true');
    assert.ok(await evaluate('[...document.querySelectorAll("[data-flow-target] option")].some(o=>o.value==="登机核验"&&o.selected&&!o.disabled)'), '专岗原引用可继续维护跨班接续');
    assert.match(await evaluate('document.querySelector(".flow-settings").textContent'),/不超过支援阈值时，专岗须保障到原航班结束/);
    assert.match(await evaluate('document.querySelector(".flow-settings").textContent'),/超过时每架航班至少留一名专岗人员/);
    assert.ok(await evaluate('[...document.querySelectorAll("[data-flow-source] option")].some(o=>o.value==="登机主验"&&!o.disabled)'));
    await click('#add-flow-rule');
    assert.ok(await evaluate('[...document.querySelectorAll("[data-flow-common] [data-flow-source]")].at(-1).options.length>0'));
    await mutate(()=>click('#save-rules'));
    source=await state();assert.deepEqual(source.handoffPreferences.slice(0,prefs.length),prefs);
    const file=await fetch(`${baseUrl}/api/workspace/configuration/export/${source.selectedPlanId}`).then(r=>r.arrayBuffer());
    const preview=await fetch(`${baseUrl}/api/workspace/configuration/preview`,{method:'POST',body:file}).then(r=>r.json());
    assert.deepEqual(preview.payload.handoffPreferences,source.handoffPreferences.map(row=>({...row,targetFlightScopes:row.targetFlightScopes??{}})),'Excel会为新建空目标规则显式补空范围表，原引用保持');
    assert.equal(preview.payload.day.roleConfigs.find(r=>r.roleName==='登机核验').exclusiveSameFlight,true);
    await stopServer();await launchServer();await call('Page.navigate',{url:baseUrl});
    await until(()=>evaluate('!!document.querySelector("[data-view=rules]")'),'专岗规则重启');
    assert.ok((await state()).flowRuleRoles.includes('登机核验'));
    await command('save-role',{roleName:'登机核验',exclusiveSameFlight:false});
    await reloadPage();await click('[data-view="rules"]');
    assert.ok(await evaluate('[...document.querySelectorAll("[data-flow-target] option")].some(o=>o.value==="登机核验"&&!o.disabled)'), '取消专岗并保存后恢复');
    assert.ok((await state()).flowRuleRoles.includes('登机主验'),'其他专岗仍可维护跨班规则');
    for(const [id,adopted] of Object.entries(formal))assert.deepEqual((await state()).plans[id].adopted,adopted,'不自动改写正式');
  });
  await t.test('同航班专岗人员可按明确规则接另一重叠航班，保存重启保持',async()=>{
    const input=dedicatedCrossConfiguration();
    let imported=await command('import-complete-configuration',input);
    const id=imported.selectedPlanId;
    imported=await command('solve',{},id);
    const plan=imported.plans[id];
    assert.equal(plan.valid,true,JSON.stringify(plan.issues));
    const worker=imported.people.find(p=>p.name==='跨班验证员').id;
    assert.equal(plan.draft.filter(a=>a.memberId===worker).length,2,'同一人跨CX937/KE0166接续');
    assert.ok(plan.schedule.tasks.some(t=>t.roleId==='入境申报'&&t.exclusiveSameFlight));
    const bytes=await fetch(`${baseUrl}/api/workspace/configuration/export/${id}`).then(r=>r.arrayBuffer());
    const preview=await fetch(`${baseUrl}/api/workspace/configuration/preview`,{method:'POST',body:bytes}).then(r=>r.json());
    assert.deepEqual(preview.payload.handoffPreferences,input.handoffPreferences);
    await stopServer();await launchServer();
    assert.equal((await state()).plans[id].draft.filter(a=>a.memberId===worker).length,2);
    await call('Page.navigate',{url:baseUrl});
    await until(()=>evaluate('!!document.querySelector("[data-view=rules]")'),'跨班接续重启后页面');
    await click('[data-view="rules"]');
  });
  await t.test('规则页唯一维护：同航班接机分人，晚结束航班可接同名岗，保存重排重启',async()=>{
    const input=JSON.parse(execFileSync(python,['-c','import json;from tests.test_arrival_cross_flight import arrival_configuration;print(json.dumps(arrival_configuration()))'],{cwd:repo,encoding:'utf8'}));
    input.handoffPreferences.forEach(row=>{row.boardingRoles=row.boardingRoles.filter(r=>r!==row.arrivalRole);row.targetFlightScopes=Object.fromEntries(row.boardingRoles.map(r=>[r,'later-overlap']));});
    input.day.flowPreferences=structuredClone(input.handoffPreferences);
    let s=await command('import-complete-configuration',input);
    for(const role of s.configuration.roleConfigs)if(!input.day.roleNames.includes(role.roleName))await command('save-role',{...role,requiredCount:0});
    await reloadPage();await click('[data-view=config]');
    assert.equal(await evaluate('document.querySelectorAll("[data-flow-rule]").length'),0,'配置页无重复维护');
    await click('[data-view=rules]');
    for(const [index,role] of ['接机1','接机2'].entries()){
      const selector=`[data-flow-rule="${index}"] [data-flow-target-row="0"]`;
      assert.ok(await evaluate(`[...document.querySelector(${JSON.stringify(selector+' [data-flow-target]')}).options].some(o=>o.value===${JSON.stringify(role)}&&!o.disabled)`),'来源同名岗可选');
      await value(selector+' [data-flow-target]',role);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(selector+' [data-flow-flight-scope]')}).value`),'later-overlap');
      assert.ok(await evaluate(`[...document.querySelector(${JSON.stringify(selector+' [data-flow-flight-scope]')}).options].every(o=>o.value==='later-overlap'||o.value==='earlier-overlap'||o.disabled)`),'同名不能选本航班');
    }
    await mutate(()=>click('#save-rules'));
    const prefs=(await state()).handoffPreferences;
    s=await command('solve',{},(await state()).selectedPlanId);
    const p=s.plans[s.selectedPlanId];assert.equal(p.valid,true,JSON.stringify(p.issues));assert.equal(p.draft.length,4);
    const tasks=new Map(p.schedule.tasks.map(t=>[t.id,t]));
    for(const name of ['甲','乙']){const id=s.people.find(m=>m.name===name).id;const mine=p.draft.filter(a=>a.memberId===id);assert.equal(mine.length,2);assert.equal(tasks.get(mine[0].taskId).roleId,tasks.get(mine[1].taskId).roleId,'同人跨航班承担同名接机');}
    await stopServer();await launchServer();await call('Page.navigate',{url:baseUrl});await waitElement('[data-view=rules]');
    assert.deepEqual((await state()).handoffPreferences,prefs);assert.equal((await current()).draft.length,4);
    await click('[data-view=rules]');
  });
  await t.test('缺人留空高于同人跨班兼职，重排、归档与迁移重启保留',async()=>{
    const input=dedicatedCrossConfiguration(),source='入境申报',target='登机人证核对/队伍秩序维护',missing='接机2';
    input.day.roleNames=[...input.day.roleNames,missing];
    input.day.roleConfigs.push({roleName:missing,requiredCount:0,workMode:'arrival',exclusiveSameFlight:true,concurrent:false});
    input.day.cells.push(...input.day.flights.map(f=>({id:f.id+missing,flightId:f.id,flightNo:f.flightNo,roleName:missing,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty',requiredCountOverride:Number(f.id==='B')})));
    input.balanceSettings={flightCountGap:null,priorityEnabled:false,priorityRoleNames:[],priorityAdjustments:[],coveragePriorities:[{roleName:target,priority:'leave-empty'}]};
    const imported=await command('import-complete-configuration',input);
    for(const role of imported.configuration.roleConfigs)if(!input.day.roleNames.includes(role.roleName))await command('save-role',{...role,requiredCount:0});
    await reloadPage();await click('[data-view=schedule]');await click('#solve-draft');
    await click('#prepare-no-people');await value('[data-prepare-person="跨班验证员"][data-field=participating]',true,true);await mutate(()=>click('#confirm-prepare'));
    const check=async()=>{
      const s=await state(),p=s.plans[s.selectedPlanId],person=s.people.find(m=>m.name==='跨班验证员').id;
      const sourceTask=p.schedule.tasks.find(t=>t.roleId===source),targetTask=p.schedule.tasks.find(t=>t.roleId===target);
      assert.ok(p.draft.some(a=>a.taskId===sourceTask.id&&a.memberId===person),'来源岗位仍保留');
      assert.ok(!p.draft.some(a=>a.taskId===targetTask.id),'接机缺人时不能因兼职填回优先留空岗');
      assert.ok(p.issues.some(i=>i.code==='coverage_shortfall'));
      assert.ok(p.issues.every(i=>i.code==='coverage_shortfall'));
    };
    await check();await click('#archive-next');await value('#prepare-date','2058-08-26');await click('#prepare-no-people');await value('[data-prepare-person="跨班验证员"][data-field=participating]',true,true);await mutate(()=>click('#confirm-prepare'));await check();
    const content=await fetch(`${baseUrl}/api/workspace/configuration/export/${(await current()).id}`).then(r=>r.arrayBuffer());
    const preview=await fetch(`${baseUrl}/api/workspace/configuration/preview`,{method:'POST',body:content}).then(r=>r.json());
    assert.deepEqual(preview.payload.handoffPreferences,input.handoffPreferences);
    await stopServer();await launchServer();await call('Page.navigate',{url:baseUrl});await waitElement('[data-view=rules]');await check();await click('[data-view=rules]');
  });
  await click('#rules-expand-all');
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await evaluate('document.querySelector("[data-flow-rule]:last-child").scrollIntoView({block:"center"})');
    assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'));
    assert.ok(await evaluate('[...document.querySelectorAll("[data-flow-rule]:last-child select,[data-flow-rule]:last-child button")].every(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1})'));
    await writeFile(join(temporaryRoot,`flow-rules-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  await t.test('大件通用显示：不重叠分格、跨日重叠合并、共享编辑清空、归档重启与导出',async()=>{
    const day=JSON.parse(execFileSync(python,['-c',`import json
from tests.test_baggage_window import baggage_day
print(json.dumps(baggage_day()))`],{cwd:repo,encoding:'utf8'}));
    day.serviceDate='2059-08-28';
    day.flights=[
      ['CX937','10:10','11:30'],['KE0166','11:00','12:15'],
      ['MF8683','15:40','16:40'],['FD573','17:25','18:25'],
      ['AK151','23:05','次日00:05'],['TR121','23:30','次日00:55'],
    ].map(([flightNo,windowStart,windowEnd])=>({id:flightNo,flightNo,windowStart,windowEnd}));
    const role='大件行李拦截';
    day.cells=day.flights.map(f=>({id:f.id+'bag',flightId:f.id,flightNo:f.flightNo,roleName:role,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty',fixedMemberNames:[]}));
    day.roster=Array.from({length:8},(_,i)=>'大件验证员'+i);
    day.memberConfigs=day.roster.map(memberName=>({memberName,eligibleRoleNames:[role]}));
    day.memberAvailability=day.roster.map(memberName=>({memberName,participating:true}));
    day.workRules.baggageWindow.remainderToleranceMinutes=15;
    let s=await command('import-complete-configuration',{day,workRules:day.workRules,handoffPreferences:[],rotationEnabled:true,rotationMinutes:60});
    for(const r of s.configuration.roleConfigs)if(r.roleName!==role)await command('save-role',{...r,requiredCount:0});
    const pid=s.selectedPlanId;
    s=await command('solve',{},pid);const original=s.plans[pid];
    assert.equal(original.valid,true,JSON.stringify(original.issues));
    const cells=original.schedule.matrix[role];
    const sharedId=cells.MF8683.find(a=>cells.FD573.some(b=>a.task_id===b.task_id)).task_id;
    assert.ok(sharedId,'真实开检窗口生成跨MF/FD的共享轮换，分格不拆业务任务');
    await reloadPage();await click('[data-view=schedule]');
    const check=async()=>{
      const groups=await evaluate(`(() => {const row=[...document.querySelectorAll('.wb-matrix tbody tr')].find(r=>r.querySelector('th')?.textContent===${JSON.stringify(role)});return [...row.querySelectorAll('td')].map(c=>({span:c.colSpan,columns:c.dataset.sharedBaggage?JSON.parse(c.dataset.sharedBaggage):[c.querySelector('[data-column]')?.dataset.column]}));})()`);
      assert.deepEqual(groups.map(g=>g.columns),[['CX937','KE0166'],['MF8683'],['FD573'],['AK151','TR121']]);
      const layout=(await state()).displayPreferences.layout;
      assert.deepEqual(groups.map(g=>g.span),layout==='flights'?[3,1,1,3]:[2,1,1,2]);
    };
    await check();await mutate(()=>click('#toggle-schedule-layout'));await check();
    const mf=`[data-position-label="MF8683 ${role}"]`,fd=`[data-position-label="FD573 ${role}"]`;
    assert.match(await evaluate(`document.querySelector(${JSON.stringify(mf+' [data-clear-position]')}).title`),/共享轮换会同步影响FD573/);
    await click(`${mf} [data-cell-detail]`);
    await mutate(()=>value(`[data-assignment-task="${sharedId}"][data-slot="0"]`,''));
    await click('[data-close-dialog]');
    for(const selector of [mf,fd])assert.ok(await evaluate(`document.querySelector(${JSON.stringify(selector)}).classList.contains('schedule-cell-vacancy')`),'共享任务缺口同步显示在两个独立格');
    await mutate(()=>click('#undo-move'));await check();
    await mutate(()=>click(`${mf} [data-clear-position]`));
    assert.ok(!(await current()).draft.some(a=>a.taskId===sharedId),'清空分格仍清空真实共享轮换');
    await mutate(()=>click('#undo-move'));
    assert.deepEqual((await current()).draft,original.draft);
    await mutate(()=>click('#archive-only'));await check();
    await click('[data-view=history]');
    assert.match(await evaluate('document.querySelector(".history-plan").textContent'),/MF8683/);
    assert.match(await evaluate('document.querySelector(".history-plan").textContent'),/FD573/);
    await click('[data-view=schedule]');await check();
    await mkdir(join(directory,'downloads'),{recursive:true});
    await click('#share-html');
    const htmlName=await until(async()=>{const names=await readdir(join(directory,'downloads'));return names.find(n=>n.endsWith('.html'));},'班表HTML');
    const exported=await readFile(join(directory,'downloads',htmlName),'utf8');
    assert.ok(!exported.includes('data-shared-baggage="[&quot;MF8683&quot;'));
    assert.match(exported,/data-shared-baggage="\[&quot;AK151&quot;/);
    assert.deepEqual(await evaluate(`(() => {const d=new DOMParser().parseFromString(${JSON.stringify(exported)},'text/html');const row=[...d.querySelectorAll('tbody tr')].find(r=>r.querySelector('th')?.textContent===${JSON.stringify(role)});return [...row.querySelectorAll('td')].map(c=>c.colSpan);})()`),[2,1,1,2],'正式快照导出也使用通用分组');
    await click('#share-png');
    const pngName=await until(async()=>{const names=await readdir(join(directory,'downloads'));return names.find(n=>n.endsWith('.png'));},'班表图片');
    assert.ok((await readFile(join(directory,'downloads',pngName))).length>1000);
    await stopServer();await launchServer();await call('Page.navigate',{url:baseUrl});await waitElement('[data-view=schedule]');await click('[data-view=schedule]');
    await check();assert.deepEqual((await current()).draft,original.draft);
    await mutate(()=>click('#toggle-schedule-layout'));await check();
    await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await writeFile(join(temporaryRoot,'baggage-window-groups.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  });
  await t.test('配置人数0→1→重排：有需求空岗必报警，明确当天例外、零需求与正式保护',async()=>{
    const role='登机查验（VIP/F/优先通道）',other='登机核验';
    const input=dedicatedCrossConfiguration();
    const day=input.day;
    day.serviceDate='2059-08-24';day.flights=[day.flights[0]];
    day.roleNames=[other,role];
    day.roleConfigs=day.roleNames.map(roleName=>({roleName,requiredCount:0,workMode:'boarding',concurrent:false}));
    day.cells=day.roleNames.map(roleName=>({id:'count-'+roleName,flightId:'A',flightNo:'CX937',roleName,rawValue:'',internalNames:[],externalLabels:[],semantics:'empty',requiredCountOverride:Number(roleName===other)}));
    day.memberConfigs=[{memberName:day.roster[0],eligibleRoleNames:[other]}];
    input.handoffPreferences=[];day.flowPreferences=[];
    let saved=await command('import-complete-configuration',input),id=saved.selectedPlanId;
    for(const person of saved.people)if(!day.roster.includes(person.name))await command('save-person',{...person,status:'休假'});
    await command('solve',{},id);await command('archive-only',{},id);
    const formal=(await current()).adopted;
    await reloadPage();await click('[data-view=config]');
    const demand=`[data-template-demand="CX937"][data-template-role="${role}"]`;
    await evaluate('document.querySelector("#template-CX937").open=true');
    await mutate(()=>value(demand,'1'));
    assert.equal((await current()).day.cells.find(c=>c.roleName===role).requiredCountOverride,0,'保存配置不篡改旧草稿');
    await click('[data-view=schedule]');
    const before=await current();
    await click('#solve-draft');await waitElement('#prepare-keep-day-counts');
    assert.equal(await evaluate('document.querySelector("#prepare-keep-day-counts").checked'),false);
    await click('[data-close-dialog]');assert.deepEqual(await current(),before,'取消不写');
    await click('#solve-draft');await click('#prepare-keep-day-counts');
    await mutate(()=>click('#confirm-prepare'));
    assert.ok(!(await current()).schedule.tasks.some(t=>t.roleId===role),'明确沿用当天0');
    await rerun();
    let p=await current(),task=p.schedule.tasks.find(t=>t.roleId===role);
    assert.equal(task.requiredCount,1);
    assert.ok(p.issues.some(i=>i.code==='coverage_shortfall'&&i.taskId===task.id));
    assert.match(p.message,/未完成|缺/);
    const cell=`[data-position-label="CX937 ${role}"]`;
    for(let layout=0;layout<2;layout++) {
      assert.ok(await evaluate(`document.querySelector(${JSON.stringify(cell)}).classList.contains('schedule-cell-vacancy')`));
      await mutate(()=>click('#toggle-schedule-layout'));
    }
    assert.deepEqual(p.adopted,formal);
    const changed=structuredClone(p.day);
    changed.memberConfigs[0].eligibleRoleNames.push(role);
    changed.cells.find(c=>c.roleName===other).requiredCountOverride=0;
    await command('save-input',{day:changed},id);
    // 另一岗位仍需要人，新增第二名查验员，验证可满足时确实安排。
    await command('save-person',{name:'查验人数验证员',eligibleRoleNames:[role]});
    const withQualification=(await current()).day;
    withQualification.memberConfigs.push({memberName:'查验人数验证员',eligibleRoleNames:[role]});
    withQualification.roster.push('查验人数验证员');
    withQualification.memberAvailability.push({memberName:'查验人数验证员',participating:true});
    await command('save-input',{day:withQualification},id);
    await reloadPage();await click('[data-view=schedule]');await rerun();
    p=await current();task=p.schedule.tasks.find(t=>t.roleId===role);
    assert.ok(p.draft.some(a=>a.taskId===task.id));
    await command('clear-position',{cellIds:[p.day.cells.find(c=>c.roleName===role).id]},id);
    p=await current();assert.ok(p.issues.some(i=>i.code==='coverage_shortfall'&&i.taskId===task.id),'合法安排被人工破坏后仍报警');
    await command('save-person',{...(await state()).people.find(p=>p.name==='查验人数验证员'),status:'休假'});
    await reloadPage();await click('[data-view=config]');await evaluate('document.querySelector("#template-CX937").open=true');
    await mutate(()=>value(demand,'0'));await click('[data-view=schedule]');await rerun();
    p=await current();assert.ok(!p.schedule.tasks.some(t=>t.roleId===role),'最新0移除任务，不误报缺岗');
    assert.deepEqual(p.adopted,formal,'重排及手改均不改旧正式');
    await stopServer();await launchServer();await call('Page.navigate',{url:baseUrl});await waitElement('[data-view=schedule]');await click('[data-view=schedule]');
    assert.equal((await current()).day.cells.find(c=>c.roleName===role).requiredCountOverride,0);
  });
  await t.test('新增岗位按航班补需求：载入基础配置、Excel、重启与缺口可见',async()=>{
    const input=dedicatedCrossConfiguration(), role='专项补格验证岗';
    input.day.serviceDate='2060-08-24';
    let saved=await command('import-complete-configuration',input), id=saved.selectedPlanId;
    await command('solve',{},id);await command('archive-only',{},id);
    const formal=(await current()).adopted;
    const [included,excluded]=(await current()).day.flights.map(f=>f.flightNo);
    await command('add-template-role',{flightNo:included,roleName:role});
    await command('save-role',{roleName:role,requiredCount:1,workMode:'boarding'});
    const template=(await state()).flightLibrary.find(f=>f.flightNo===included);
    Object.assign(template.roles.find(r=>r.roleName===role),{requiredCount:2,workModeOverride:'boarding'});
    await command('save-flight-template',template);
    // Export before loading: this used to create a demand in both flights.
    const file=await fetch(`${baseUrl}/api/workspace/configuration/export/${id}`).then(r=>r.arrayBuffer());
    const preview=await fetch(`${baseUrl}/api/workspace/configuration/preview`,{method:'POST',body:file}).then(r=>r.json());
    const counts=Object.fromEntries(preview.payload.day.cells.filter(c=>c.roleName===role).map(c=>[c.flightNo,c.requiredCountOverride]));
    assert.equal(counts[included],2);assert.equal(counts[excluded],0);
    await reloadPage();await click('[data-view=config]');
    await mutate(()=>click('#apply-config'));
    const check=async()=>{
      const p=await current(),tasks=p.schedule.tasks.filter(t=>t.roleId===role);
      assert.equal(tasks.length,1);assert.equal(tasks[0].requiredCount,2);
      const flight=p.schedule.flights.find(f=>f.id===tasks[0].flightId);
      assert.equal(flight.flightNo,included);
      assert.ok(p.issues.some(i=>i.code==='coverage_shortfall'&&i.taskId===tasks[0].id));
      assert.deepEqual(p.adopted,formal);
      await click('[data-view=schedule]');
      const vacancy=`[data-position-label="${included} ${role}"]`;
      assert.ok(await evaluate(`document.querySelector(${JSON.stringify(vacancy)}).classList.contains('schedule-cell-vacancy')`));
    };
    await check();await reloadPage();await check();
  });
  await t.test('设置联动：提示、取消、最新时间、独立大件轮次和归档保护',async()=>{
    const input=dedicatedCrossConfiguration();input.day.serviceDate='2061-08-24';
    const day=input.day;day.flowPreferences=[];input.handoffPreferences=[];
    day.roleNames=['大件行李拦截'];
    day.roleConfigs=[{roleName:'大件行李拦截',requiredCount:1,workMode:'continuous',concurrent:true}];
    day.flights=[{id:'M',flightNo:'MF8683',windowStart:'15:40',windowEnd:'16:40'},
      {id:'F',flightNo:'FD573',windowStart:'17:00',windowEnd:'18:00'}];
    day.cells=day.flights.map(f=>({id:f.id+'bag',flightId:f.id,flightNo:f.flightNo,roleName:'大件行李拦截',rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'}));
    day.memberConfigs=day.roster.map(memberName=>({memberName,eligibleRoleNames:day.roleNames}));
    input.workRules={pairs:[],baggage:[],baggageWindow:{timeBasis:'flight-window',startBeforeMinutes:180,endBeforeMinutes:60,rotationMinutes:60,remainderToleranceMinutes:15}};
    const saved=await command('import-complete-configuration',input),pid=saved.selectedPlanId;
    await command('solve',{},pid);await command('archive-only',{},pid);
    const formal=(await current()).adopted;
    const template=(await state()).flightLibrary.find(f=>f.flightNo==='FD573');
    template.windowStart='17:25';template.windowEnd='18:25';
    await command('save-flight-template',template);
    await reloadPage();await click('[data-view=schedule]');
    await waitElement('#schedule-configuration-stale');
    assert.match(await evaluate('document.querySelector("#schedule-configuration-stale").textContent'),/设置已修改/);
    const before=await current();
    await click('#solve-draft');await waitElement('#confirm-prepare');
    assert.equal(await evaluate(`document.querySelector('[data-prepare-window="F"][data-field="windowStart"]').value`),'17:25');
    await click('#prepare-keep-day-config');
    assert.equal(await evaluate(`document.querySelector('[data-prepare-window="F"][data-field="windowStart"]').value`),'17:00');
    await click('[data-close-dialog]');assert.deepEqual(await current(),before);
    assert.ok(await evaluate('!!document.querySelector("#schedule-configuration-stale")'));
    await rerun();
    let p=await current();
    assert.equal(p.day.flights.find(f=>f.flightNo==='FD573').windowStart,'17:25');
    assert.equal(p.day.flights.find(f=>f.flightNo==='FD573').windowEnd,'18:25');
    assert.equal(p.configurationStatus.stale,false);
    assert.equal(await evaluate('!!document.querySelector("#schedule-configuration-stale")'),false);
    assert.deepEqual(p.baggageCoverage.groups.map(g=>[g.flights,g.start,g.end,g.requiredPeople]),[
      [['MF8683'],'15:40','16:40',1],[['FD573'],'17:25','18:25',1]]);
    assert.deepEqual(p.adopted,formal);
    assert.equal(await evaluate('document.querySelectorAll("[data-shared-baggage]").length'),0);
    await stopServer();await launchServer();await call('Page.navigate',{url:baseUrl});
    await waitElement('[data-view=schedule]');await click('[data-view=schedule]');
    assert.equal((await current()).configurationStatus.stale,false);
  });
  if(process.env.GATE_TEST_CONFIGURATION_FILE)await t.test('现场配置原样：最新查验1进入普通重排且安排或明确报警',async()=>{
    const bytes=await readFile(process.env.GATE_TEST_CONFIGURATION_FILE);
    const response=await fetch(`${baseUrl}/api/workspace/configuration/preview`,{method:'POST',body:bytes});
    const preview=await response.json();assert.equal(response.ok,true,JSON.stringify(preview));
    assert.ok(preview.payload.history?.state,'真实现场必须包含完整保存记录');
    const revision=(await state()).revision;
    const restored=await fetch(`${baseUrl}/api/workspace/restore?expectedRevision=${revision}`,{method:'POST',body:JSON.stringify(preview.payload.history)});
    assert.equal(restored.ok,true,await restored.clone().text());
    const original=preview.payload.history.state;
    assert.deepEqual((await state()).people.map(p=>p.name).sort(),original.people.filter(p=>!p.deleted).map(p=>p.name).sort(),'原样恢复不混入其他测试人员');
    const adopted=Object.fromEntries(Object.entries(original.plans).map(([id,p])=>[id,p.adopted]));
    await reloadPage();await click('[data-view=schedule]');await rerun();
    const p=await current(),role='登机查验（VIP/F/优先通道）';
    const fid=p.day.flights.find(f=>f.flightNo==='KE0166').id;
    const task=p.schedule.tasks.find(t=>t.flightId===fid&&t.roleId===role);
    assert.equal(task.requiredCount,1);
    assert.ok(p.draft.some(a=>a.taskId===task.id)||p.issues.some(i=>i.code==='coverage_shortfall'&&i.taskId===task.id));
    for(const [id,formal] of Object.entries(adopted))assert.deepEqual((await state()).plans[id].adopted,formal);
    await writeFile(join(temporaryRoot,'demand-original-config.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  });
  assert.deepEqual(runtimeErrors, []);
});
