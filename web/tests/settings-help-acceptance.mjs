import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function settingsHelpAcceptance({evaluate,click,value,until,call,directory,login,released}) {
  const backup=()=>evaluate('fetch("/api/groups/A/workspace/backup").then(r=>r.json())');
  const before=await backup();
  assert.equal(await evaluate('document.querySelectorAll(".app-nav [data-view]").length'),7,'六个业务入口和独立说明');
  await click('[data-view=help]');
  await until(()=>evaluate('!!document.querySelector("#help-search")'),'帮助入口');
  const total=await evaluate('document.querySelectorAll(".help-entry").length');
  assert.ok(total>=30);
  assert.equal(await evaluate('document.querySelectorAll(".help-entry[open]").length'),0);
  await evaluate('document.querySelector("#help-search").focus()');
  await call('Input.insertText',{text:'核验 1次'});
  assert.equal(await evaluate('document.activeElement.id'),'help-search','连续输入不丢焦点');
  assert.ok(await evaluate('!!document.querySelector("#help-daily-limits")'));
  assert.ok(await evaluate('document.querySelectorAll("#help-results mark").length>0'));
  await value('#help-category','人数与缺岗');
  assert.ok(await evaluate('Array.from(document.querySelectorAll(".help-entry summary span")).every(e=>e.textContent==="人数与缺岗")'));
  await value('#help-search','没有这项规则<svg onload=alert(1)>');
  assert.match(await evaluate('document.querySelector("#help-results").textContent'),/没有找到/);
  assert.equal(await evaluate('document.querySelectorAll("#help-results svg").length'),0);
  await click('#help-reset');
  assert.equal(await evaluate('document.activeElement.id'),'help-search');
  assert.equal(await evaluate('document.querySelectorAll(".help-entry").length'),total);
  for(const width of [1440,390]){
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await value('#help-category','专岗与支援');
    await click('#help-support summary');
    assert.ok(await evaluate('document.querySelector("#help-support").open'));
    assert.match(await evaluate('document.querySelector("#help-support").textContent'),/选人.*未选位置留缺岗/s);
    assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'),'宽窄屏不横溢');
    await writeFile(join(directory,`help-${width}.png`),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
    await click('#help-reset');
  }
  // 键盘读说明，不依赖鼠标。
  await evaluate('document.querySelector("#help-start summary").focus()');
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});
  await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  await until(()=>evaluate('document.querySelector("#help-start").open'),'键盘展开说明');
  await click('[data-go=rules]');
  await until(()=>evaluate('!!document.querySelector("#team-leader-last")'),'返回规则设置');
  // 修改后转说明仍走原有未保存保护，放弃只撤回本次本地输入。
  await evaluate('document.querySelector("#team-leader-rules").open=true');
  await click('#team-leader-last');
  await click('[data-go=help]');
  await until(()=>evaluate('!!document.querySelector("#leave-stay")'),'未保存保护');
  await click('#leave-stay');
  assert.ok(await evaluate('!!document.querySelector("#rules-search")'));
  await click('[data-go=help]');await click('#leave-discard');
  await until(()=>evaluate('!!document.querySelector("#help-search")'),'放弃后打开帮助');
  await value('#help-search','值班');
  await click('[data-view=config]');await click('[data-view=help]');
  assert.equal(await evaluate('document.querySelector("#help-search").value'),'值班','返回保留本次查阅条件');
  assert.ok(await evaluate('!!document.querySelector("#help-duty")'));
  assert.deepEqual(await backup(),before,'查阅、搜索、折叠和放弃编辑不写业务资料');
  await click('.cloud-more summary');await click('#cloud-logout');
  await until(()=>evaluate('document.body.textContent.includes("会话已结束")'),'退出隔离账号');
  await until(released,'释放隔离使用权');
  await evaluate('location.reload();true');
  await until(()=>evaluate('crossOriginIsolated && !!document.querySelector("#cloud-login-form, #cloud-empty, [data-view=help]")'),'刷新后的登录入口');
  await evaluate('window.confirm=()=>true');
  if(await evaluate('!!document.querySelector("#cloud-login-form")'))await login();
  await until(()=>evaluate('!!document.querySelector("#cloud-empty, [data-view=help]")'),'重新进入未保存的隔离空工作区');
  if(await evaluate('!!document.querySelector("#cloud-empty")'))await click('#cloud-empty');
  await until(()=>evaluate('!!document.querySelector("[data-view=help]")'),'刷新重新打开');
  await click('[data-view=help]');
  assert.equal(await evaluate('document.querySelectorAll(".help-entry").length'),total);
  assert.deepEqual(await backup(),before,'重新打开保持资料');
  console.log('Settings help acceptance passed: '+directory);
}
