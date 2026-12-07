import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {createServer as tcpServer} from 'node:net';
import {spawn,execFileSync} from 'node:child_process';
import {readFile,mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve,extname} from 'node:path';
import {startPostgres,repo,users} from './cloud-postgres-fixture.mjs';

const delay=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(fn,label,ms=60000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await delay(60);}throw Error('多账号页面等待超时：'+label);};
test('多账号真实页面＋PostgreSQL：跨组并行、管理员撞车、越权拒绝及输入保留',{timeout:240000},async t=>{
 const {pool,rpc,directory:pgDirectory}=await startPostgres(t);
 await pool.query(await readFile(join(repo,'supabase/202612010001_account_collaboration.sql'),'utf8'));
 await pool.query("alter table auth.users add column raw_user_meta_data jsonb default '{}'::jsonb");
 users.new='44444444-4444-4444-8444-444444444444';
 const development=process.env.GATE_TEST_CLOUD_DEV==='1';
 if(!development)execFileSync(process.platform==='win32'?'npm.cmd':'npm',['run','build:cloud','--','--outDir','../build/accounts-mock'],{cwd:join(repo,'web'),shell:process.platform==='win32',env:{...process.env,VITE_SUPABASE_URL:'https://gate-cloud-test.invalid',VITE_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'},stdio:'pipe'});
 const directory=await mkdtemp(join(repo,'.tmp/ab-accounts/browser-'));let hold=null;const writes=[],errors=[],businessReads=[];
 const sql=async(user,name,args)=>{const c=await pool.connect();try{await c.query('set role authenticated');await c.query("select set_config('request.jwt.claim.sub',$1,false)",[users[user]]);return await rpc(c,name,args);}finally{await c.query('reset role');c.release();}};
 const argNames={gate_account_status:[],gate_account_apply:['p_name','p_group'],gate_account_list:['p_session'],gate_account_manage:['p_session','p_user','p_status','p_group','p_write'],gate_account_online:['p_session'],gate_acquire_session:['p_session'],gate_touch_session:['p_session'],gate_release_session:['p_session'],gate_request_login:['p_session','p_request'],gate_poll_login:['p_session','p_request'],gate_decide_login:['p_session','p_request','p_allow'],gate_cancel_login:['p_session','p_request'],gate_read_scopes_session:['p_session'],gate_save_scopes_session:['p_session','p_shared_revision','p_changes']};
 const server=createServer(async(req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','*');res.setHeader('Access-Control-Allow-Headers',req.headers['access-control-request-headers']??'authorization,apikey,content-type,x-client-info');res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');if(req.method==='OPTIONS'){res.statusCode=204;res.end();return;}
  try{
   const url=new URL(req.url,'http://localhost');
   if(url.pathname.startsWith('/auth/')||url.pathname.startsWith('/rest/')){
    res.setHeader('Content-Type','application/json');const chunks=[];for await(const c of req)chunks.push(c);const body=JSON.parse(Buffer.concat(chunks).toString()||'{}');
    if(url.pathname==='/auth/v1/signup'){
      await pool.query('insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)',[users.new,body.email,body.data]);
      res.end(JSON.stringify({id:users.new,email:body.email,aud:'authenticated',user_metadata:body.data}));return;
    }
    if(url.pathname==='/auth/v1/token'){
      const user=body.email.split('@')[0];if(!users[user])throw Error('Unknown test user');
      const token='e30.'+Buffer.from(JSON.stringify({sub:users[user],role:'authenticated',exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')+'.test';
      res.end(JSON.stringify({access_token:token,refresh_token:'test',expires_in:3600,token_type:'bearer',user:{id:users[user],email:body.email,aud:'authenticated'}}));return;
    }
    if(url.pathname==='/auth/v1/logout'){res.end('{}');return;}
    const encoded=req.headers.authorization?.split(' ')[1]?.split('.')[1];const uid=encoded?JSON.parse(Buffer.from(encoded,'base64url').toString()).sub:null;
    const user=Object.keys(users).find(k=>users[k]===uid);if(!user){res.statusCode=403;res.end(JSON.stringify({code:'42501',message:'Permission denied'}));return;}
    const name=url.pathname.split('/').at(-1),names=argNames[name];if(!names){res.statusCode=404;res.end(JSON.stringify({code:'PGRST202'}));return;}
    if(name==='gate_read_scopes_session')businessReads.push(user);
    const execute=async()=>{try{const value=await sql(user,name,names.map(k=>body[k]??null));res.end(JSON.stringify(value));}catch(e){res.statusCode=e.code==='40001'?409:e.code==='42501'?403:400;res.end(JSON.stringify({code:e.code,message:e.message}));}};
    if(name==='gate_save_scopes_session'){
      writes.push({user,changes:structuredClone(body.p_changes)});
      if(hold){const batch=hold;batch.requests.push({user,execute});if(batch.requests.length===2){hold=null;const first=batch.requests.find(r=>r.user===batch.winner);const second=batch.requests.find(r=>r!==first);await first.execute();await second.execute();}return;}
    }
    await execute();return;
   }
   const name=decodeURIComponent(url.pathname.replace(/^\/gate-schedule\//,''))||'index.html',root=resolve(repo,'build/accounts-mock'),file=resolve(root,name);
   assert.ok(file.startsWith(root));let data=await readFile(file);if(extname(file)==='.js')data=Buffer.from(data.toString().replaceAll('https://gate-cloud-test.invalid',`http://127.0.0.1:${server.address().port}`));
   res.setHeader('Content-Type',({'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.wasm':'application/wasm','.zip':'application/zip'})[extname(file)]??'application/octet-stream');res.end(data);
  }catch(e){res.statusCode=500;res.end(String(e));}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let pageUrl=`http://127.0.0.1:${server.address().port}/gate-schedule/`,launcher;
 if(development){
  const socket=tcpServer();await new Promise(r=>socket.listen(0,'127.0.0.1',r));const port=socket.address().port;await new Promise(r=>socket.close(r));let output='';
  launcher=spawn(process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe'),['-B',join(repo,'dev.py'),'--no-browser','--port',String(port)],{cwd:repo,windowsHide:true,env:{...process.env,TEMP:join(repo,'.tmp/ab-accounts'),TMP:join(repo,'.tmp/ab-accounts'),VITE_SUPABASE_URL:`http://127.0.0.1:${server.address().port}`,VITE_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'},stdio:['ignore','pipe','pipe']});
  for(const stream of [launcher.stdout,launcher.stderr])stream.on('data',c=>output=(output+c.toString()).slice(-10000));pageUrl=`http://127.0.0.1:${port}/`;
  await until(async()=>{if(launcher.exitCode!==null)throw Error(output);try{return(await fetch(pageUrl)).ok}catch{return false}},'隔离dev.py');
 }
 const browser=spawn(process.env.GATE_TEST_BROWSER??'C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+join(directory,'chrome'),'about:blank'],{windowsHide:true,stdio:'ignore'});
 let ws;
 t.after(async()=>{ws?.close();browser.kill();server.closeAllConnections();await new Promise(r=>server.close(r));if(launcher?.exitCode===null){try{execFileSync('taskkill',['/PID',String(launcher.pid),'/T','/F'],{stdio:'ignore'});}catch{}}await writeFile(join(directory,'result.json'),JSON.stringify({errors,writes,pgDirectory},null,2));});
 let port;await until(async()=>{try{port=(await readFile(join(directory,'chrome/DevToolsActivePort'),'utf8')).split(/\r?\n/)[0];return port}catch{return false}},'Chrome');
 const version=await(await fetch(`http://127.0.0.1:${port}/json/version`)).json();ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r,{once:true}));let next=0;const pending=new Map();
 ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.method==='Runtime.exceptionThrown')errors.push(m.params);const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);}});
 const call=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>reject(Error('CDP timeout '+method)),30000);pending.set(id,{resolve:r=>{clearTimeout(timer);resolve(r)},reject:e=>{clearTimeout(timer);reject(e)}});ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));});
 const page=async(user,{selector='#active-group',register=false}={})=>{
  const target=await call('Target.createTarget',{url:'about:blank'}),id=(await call('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;
  const evaluate=async(expression)=>{const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},id);if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value;};
  const click=s=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw Error('缺少'+${JSON.stringify(s)});for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;e.click()})()`);
  const api=(path,body)=>evaluate(`fetch(${JSON.stringify(path)},${body?JSON.stringify({method:'POST',headers:{'Content-Type':'application/json','X-Gate-Rule-Schema':'flight-role-v2'},body:JSON.stringify(body)}):'{}'}).then(async r=>({status:r.status,value:await r.json()}))`);
  const login=async()=>{await until(()=>evaluate('!!document.querySelector("#cloud-login-form")'),'登录表单');await evaluate(`(()=>{window.alerts=[];window.alert=m=>alerts.push(m);window.confirm=()=>true;document.querySelector('#cloud-email').value='${user}@test.invalid';document.querySelector('#cloud-password').value='isolated-test-password';document.querySelector('#cloud-login-form').requestSubmit()})()`);try{await until(()=>evaluate(`!!document.querySelector(${JSON.stringify(selector)})`),'工作区 '+user);}catch(error){throw Error(String(error)+' '+await evaluate('document.body.innerText')+' '+JSON.stringify(errors));}};
  await call('Runtime.enable',{},id);await call('Page.enable',{},id);await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false},id);await call('Page.navigate',{url:pageUrl},id);if(!register)await login();else await until(()=>evaluate('!!document.querySelector("#cloud-login-form")'),'注册入口');
  const edit=async(group,name)=>{const s=(await api(`/api/groups/${group}/workspace`)).value;const result=await api(`/api/groups/${group}/workspace/command`,{expectedRevision:s.revision,action:'save-person',payload:{...s.people[0],name}});assert.equal(result.status,200,JSON.stringify(result.value));};
  const reopen=async()=>{await click('#cloud-logout');await until(async()=>(await pool.query('select session_id from public.gate_account_sessions where user_id=$1',[users[user]])).rows[0]?.session_id===null,'退出释放 '+user);await evaluate('location.reload();true');await login();};
  return {id,evaluate,click,api,edit,reopen,login};
 };
 const admin=await page('admin');
 const a=await page('A'),b=await page('B');
 assert.equal(await a.evaluate("!!document.querySelector('#cloud-group-accounts')"),false);
 assert.deepEqual(await a.evaluate("[...document.querySelector('#active-group').options].map(o=>o.value)"),['A']);assert.deepEqual(await b.evaluate("[...document.querySelector('#active-group').options].map(o=>o.value)"),['B']);
 assert.equal((await a.api('/api/groups/B/workspace')).status,403);assert.equal((await a.api('/api/groups/A/workspace/backup')).value.formatVersion,2);
 await a.click('[data-view=flights]');assert.equal(await a.evaluate("document.querySelector('#new-flight-template').disabled"),true);await a.click('[data-view=config]');
 await Promise.all([a.edit('A','A同时修改'),b.edit('B','B同时修改')]);await Promise.all([a.click('#cloud-save'),b.click('#cloud-save')]);
 for(const p of [a,b])await until(()=>p.evaluate("document.querySelector('#cloud-status').textContent.includes('已保存')"),'两组并行保存');
 const groupDocs=async()=>Object.fromEntries((await pool.query("select scope,document from public.gate_cloud_scopes where scope in ('A','B') order by scope")).rows.map(r=>[r.scope,r.document]));
 let saved=await groupDocs();assert.equal(saved.A.people[0].name,'A同时修改');assert.equal(saved.B.people[0].name,'B同时修改');
 assert.deepEqual(writes.map(w=>Object.keys(w.changes).join()).sort(),['A','B']);
 for(const winner of ['admin','A']){
  await admin.reopen();await a.reopen();const bBefore=structuredClone((await groupDocs()).B);
  await Promise.all([admin.edit('A','管理员碰撞-'+winner),a.edit('A','员工碰撞-'+winner)]);hold={winner,requests:[]};
  await Promise.all([admin.click('#cloud-save'),a.click('#cloud-save')]);
  const win=winner==='admin'?admin:a,lose=winner==='admin'?a:admin;
  await until(()=>win.evaluate("document.querySelector('#cloud-status').textContent.includes('已保存')"),'先保存成功');await until(()=>lose.evaluate("alerts.some(s=>s.includes('版本冲突'))"),'旧版本强制拦截');
  const current=await groupDocs();assert.equal(current.A.people[0].name,winner==='admin'?'管理员碰撞-'+winner:'员工碰撞-'+winner);assert.deepEqual(current.B,bBefore);
  const local=(await lose.api('/api/groups/A/workspace')).value;assert.equal(local.people[0].name,winner==='admin'?'员工碰撞-'+winner:'管理员碰撞-'+winner,'被拒方的当前输入保留');
  const ownBackup=(await lose.api('/api/groups/A/workspace/backup')).value;assert.ok(JSON.stringify(ownBackup).includes(local.people[0].name),'冲突后仍可导出当前输入');
  await lose.click('#cloud-status');await until(()=>lose.evaluate('alerts.length>=2'),'重试仍用原版本');assert.deepEqual(await groupDocs(),current);
 }
 await b.reopen();assert.equal((await b.api('/api/groups/B/workspace')).value.people[0].name,'B同时修改');
 const applicant=await page('new',{selector:'#cloud-apply-form',register:true});
 await applicant.click('#cloud-register-toggle');
 await applicant.evaluate(`(()=>{document.querySelector('#cloud-name').value='注册申请人';document.querySelector('#cloud-requested-group').value='B';document.querySelector('#cloud-email').value='new@test.invalid';document.querySelector('#cloud-password').value='new-test-password';document.querySelector('#cloud-login-form').requestSubmit()})()`);
 await until(()=>applicant.evaluate("document.querySelector('#cloud-login-error')?.textContent.includes('验证')"),'注册验证邮箱提示');
 assert.equal(await applicant.evaluate("document.querySelector('#cloud-password').value"),'');
 assert.equal(businessReads.includes('new'),false);
 await applicant.click('#cloud-register-toggle');await applicant.login();
 assert.equal(await applicant.evaluate("document.querySelector('#cloud-name').value"),'注册申请人');
 assert.equal(await applicant.evaluate("document.querySelector('#cloud-requested-group').value"),'B');
 assert.equal(businessReads.includes('new'),false,'待审批从未读取业务资料');
 await applicant.click('#cloud-apply-form button');
 await until(()=>applicant.evaluate("document.querySelector('#cloud-account-message').textContent.includes('已提交')"),'提交申请');
 // The administrator uses the same approval controls as the check-in reference.
 const manage=async(status,group,write)=>{
  await admin.click('#cloud-group-accounts');
  await until(()=>admin.evaluate(`!!document.querySelector('[data-account-id="${users.new}"]')`),'账号管理列表');
  await admin.evaluate(`(()=>{const row=document.querySelector('[data-account-id="${users.new}"]');row.querySelector('[aria-label="所属班组"]').value='${group}';row.querySelector('[aria-label="操作权限"]').value='${write}';row.querySelector('[aria-label="账号状态"]').value='${status}';row.requestSubmit()})()`);
  await until(()=>admin.evaluate("document.querySelector('.cloud-accounts-dialog [role=status]').textContent.includes('已保存')"),'保存审批');
  for(const width of [1440,390]){
   await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false},admin.id);
   assert.equal(await admin.evaluate("(()=>{const d=document.querySelector('.cloud-accounts-dialog'),r=d.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&d.scrollWidth<=d.clientWidth+1})()"),true);
   await writeFile(join(directory,'approval-'+width+'.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'},admin.id)).data,'base64'));
  }
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false},admin.id);
  await admin.evaluate("document.querySelector('.cloud-accounts-dialog > button').click()");
 };
 await manage('approved','B',false);await applicant.click('#cloud-account-refresh');
 await until(()=>applicant.evaluate("!!document.querySelector('#readonly-plan')"),'只读工作区');
 assert.equal(await applicant.evaluate("!!document.querySelector('#cloud-save')"),false);
 assert.equal(await applicant.evaluate("document.querySelectorAll('[contenteditable=true]').length"),0);
 assert.equal((await applicant.api('/api/groups/A/workspace')).status,403);
 const viewerBefore=await groupDocs(),writeCount=writes.length;
 for(const view of ['configuration','flights','schedule','rules','help','statistics','history','schedule']){
  await applicant.click(`[data-readonly-view=${view}]`);
  assert.equal(await applicant.evaluate("document.querySelector('#readonly-content').textContent.length>0"),true);
  if(view==='help'){
   await applicant.evaluate("(()=>{const e=document.querySelector('#help-search');e.value='支援';e.dispatchEvent(new Event('input',{bubbles:true}))})()");
   assert.equal(await applicant.evaluate("!!document.querySelector('#help-support')"),true);
   await applicant.click('#help-support summary');
   assert.match(await applicant.evaluate("document.querySelector('#help-support').textContent"),/未选位置留缺岗/);
   assert.equal(await applicant.evaluate("document.querySelectorAll('#readonly-content [contenteditable=true], #save-rules').length"),0);
  }
 }
 assert.equal((await applicant.api('/api/groups/B/workspace/command',{expectedRevision:0,action:'save-person',payload:{}})).status,403);
 assert.equal((await applicant.api('/api/groups/B/workspace/runs',{expectedRevision:0,action:'solve'})).status,403);
 const download=await applicant.evaluate("fetch('/api/groups/B/workspace/configuration/export').then(async r=>({status:r.status,bytes:Array.from(new Uint8Array(await r.arrayBuffer()))}))");
 assert.equal(download.status,200);await writeFile(join(directory,'readonly-B.xlsx'),Buffer.from(download.bytes));
 const result=execFileSync(process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe'),['-X','utf8','-c',`import json;from pathlib import Path;from gate_schedule.excel_io import import_complete_configuration;p=import_complete_configuration(Path(${JSON.stringify(join(directory,'readonly-B.xlsx'))}).read_bytes());assert 'groupTransfer' not in p;print(json.dumps(p['day']['roster']))`],{cwd:repo,encoding:'utf8'});
 assert.ok(result.includes('B同时修改')||result.includes('B\\u540c'),'导出对应B组');
 assert.deepEqual(await groupDocs(),viewerBefore);assert.equal(writes.length,writeCount);
 await until(()=>applicant.evaluate("document.querySelector('#cloud-online-count')?.textContent.includes('4')"),'在线账号去重计数');
 await writeFile(join(directory,'readonly.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'},applicant.id)).data,'base64'));
 // Old open viewer must freeze; re-login consumes its newly approved edit rights.
 await manage('approved','B',true);
 assert.equal((await applicant.api('/api/groups/B/workspace')).status,403);
 assert.equal(await applicant.evaluate("document.querySelector('#app').inert"),true);
 await applicant.click('#cloud-logout');await applicant.evaluate('location.reload();true');
 const editor=await page('new');await editor.edit('B','新账号编辑');
 await editor.click('[data-view=config]');await editor.click('#add-person');
 await editor.evaluate("document.querySelector('#person-name').value='未保存的人员输入';document.querySelector('#person-name').dispatchEvent(new Event('input',{bubbles:true}))");
 await manage('disabled','B',false);
 const denial=await editor.api('/api/groups/B/workspace/command',{expectedRevision:0,action:'save-person',payload:{}});
 assert.equal(denial.status,403);assert.equal(await editor.evaluate("document.querySelector('#app').inert"),true);
 assert.equal(await editor.evaluate("document.querySelector('#person-name').value"),'未保存的人员输入');
 await editor.evaluate("[...document.querySelectorAll('.cloud-session-notice button')].find(b=>b.textContent.includes('查看并复制')).click()");
 assert.ok(await editor.evaluate("document.querySelector('textarea[aria-label=保留的填写内容]').value.includes('未保存的人员输入')"));
 assert.deepEqual(await groupDocs(),viewerBefore,'停用后云端仍保留原资料');
 await writeFile(join(directory,'disabled-input-preserved.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'},editor.id)).data,'base64'));
 delete users.new;
 for(const [name,p] of [['admin',admin],['A',a],['B',b]]){await writeFile(join(directory,name+'.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'},p.id)).data,'base64'));}
 assert.deepEqual(errors,[]);console.log(`多账号${development?'dev.py':'静态WASM'}真实网页＋PostgreSQL：A/B同时保存、管理员两种撞车顺序、冲突保留/导出/重试、账号隔离和重登通过；${directory}`);
});
