import {createCloudBackend} from "./cloud-backend";
import {installLocalRuntime, readLegacyDocuments, type Documents, type BrowserRuntime} from "./browser-local";
import {CloudWorkspace} from "./cloud-workspace";
import {CloudScopes, type CloudRead} from "./cloud-scopes";
import {cloudBridge} from "./cloud-bridge";
import {CloudSession, type SessionState} from "./cloud-session";
import {type Account, accountLabel, sameAccess, renderOnline, manageAccounts} from './cloud-accounts';
import {openReadonly} from './cloud-readonly';
import "./cloud.css";

export async function startCloud(configuration: {url: string; key: string}): Promise<void> {
  document.documentElement.dataset.gateCloud = "true";
  const root = document.querySelector<HTMLDivElement>("#app")!;
  const sessionId = crypto.randomUUID();
  const backend = createCloudBackend(configuration, sessionId);
  let runtime: BrowserRuntime | null = null;
  let cloudRead: CloudRead;
  let sessionUser = "";
  let ended = false;
  let opening = false;
  let account:Account;
  let permissionChanged=false;
  let preservedInput:HTMLTextAreaElement|null=null;
  let onlineBusy=false;
  let onlineTimer:ReturnType<typeof setInterval>|undefined;
  const toolbar = document.createElement("div"); toolbar.id = "cloud-toolbar";
  const sessionNotice = document.createElement("div"); sessionNotice.className = "cloud-session-notice";
  const session = new CloudSession(backend, sessionId, state => {
    if (ended) return;
    if (state.phase === "transferred") { end(state.message); return; }
    if (state.phase === "stopped") return;
    if (runtime) { renderSession(state); refresh(); return; }
    if (state.phase === "active") {
      if (!opening) { opening = true; void load(); }
      else if (state.request) { root.before(toolbar); toolbar.append(sessionNotice); renderSession(state); }
      return;
    }
    if (state.phase === "connecting") return;
    root.replaceChildren();
    const main = document.createElement("main"); main.className = "cloud-login";
    const message = document.createElement("p"); message.setAttribute("role", "status"); message.textContent = state.message;
    main.append(message);
    if (state.phase === "blocked") { const retry = document.createElement("button"); retry.textContent = "重新申请登录"; retry.onclick = () => void session.connect(); main.append(retry); }
    if (state.phase === "paused") { opening = false; const retry = document.createElement("button"); retry.textContent = "重新验证使用权"; retry.onclick = () => void session.resume(); main.append(retry); }
    const cancel = document.createElement("button"); cancel.textContent = state.phase === "waiting" ? "取消登录申请" : "退出登录";
    cancel.onclick = async () => { await session.stop().catch(() => {}); await backend.client.auth.signOut({scope: "local"}); end(); }; main.append(cancel); root.append(main);
  });
  const renderSession = (state: SessionState) => {
    const frozen = state.phase !== "active" || state.deciding || permissionChanged;
    root.inert = frozen;
    // A modal escapes ancestor inertness and blocks toolbar clicks. Keep the
    // session controls in that modal, while freezing only its business fields.
    const modal = root.querySelector<HTMLDialogElement>("dialog[open]");
    (modal ?? toolbar).append(sessionNotice);
    if (modal) for (const child of modal.children) if (child instanceof HTMLElement && child !== sessionNotice) child.inert = frozen;
    sessionNotice.replaceChildren();
    const message = document.createElement("span"); message.textContent = permissionChanged ? '账号权限已变更，当前输入保留，操作已暂停。请先保留输入，再退出并重新登录。' : state.phase === "paused" ? "编辑已暂停，当前输入保留。" + state.message : state.message;
    sessionNotice.append(message);
    if(permissionChanged){
      const preserve=document.createElement('button');preserve.className='btn btn-outline-secondary';preserve.textContent='查看并复制当前填写内容';
      preserve.disabled=preservedInput!==null;
      preserve.onclick=()=>{
        const text=document.createElement('textarea');text.readOnly=true;text.rows=6;text.setAttribute('aria-label','保留的填写内容');
        text.value=[...root.querySelectorAll<HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement>('input,select,textarea')]
          .filter(el=>el!==text&&!(el instanceof HTMLInputElement&&['password','hidden','file'].includes(el.type)))
          .map(el=>`${el.getAttribute('aria-label')??el.closest('label')?.textContent?.trim()??'填写内容'}：${el instanceof HTMLInputElement&&['checkbox','radio'].includes(el.type)?el.checked?'已勾选':'未勾选':el.value}`).join('\n');
        preservedInput=text;sessionNotice.append(text);preserve.disabled=true;text.focus();text.select();
      };
      const logout=document.createElement('button');logout.className='btn btn-outline-secondary';logout.textContent='退出并重新登录';
      logout.onclick=async()=>{if(!confirm('请先复制需要保留的输入。退出后当前未保存内容会丢失，确定退出？'))return;await session.stop().catch(()=>{});await backend.client.auth.signOut({scope:'local'});end();location.reload();};
      sessionNotice.append(preserve,logout);
      if(preservedInput)sessionNotice.append(preservedInput);
    }
    if (state.request?.status === "pending") {
      const text = document.createElement("span"); text.textContent = "另一台设备请求登录。"; sessionNotice.append(text);
      for (const allow of [false, true]) {
        const button = document.createElement("button"); button.className = "btn btn-outline-secondary"; button.id = allow ? "cloud-allow-login" : "cloud-deny-login";
        button.textContent = allow ? "保存并允许交接" : "拒绝登录"; button.disabled = state.phase !== "active" || state.deciding;
        button.onclick = () => void session.decide(allow, async () => {
          if (cloudRead?.canWrite === false) return true;
          if (!cloudBridge.workspace || !cloudBridge.canTransfer()) return false;
          const cloud = cloudBridge.workspace!; cloud.pending = cloudBridge.hasEdits();
          if (cloud.dirty && !await cloud.save(cloudBridge.prepare)) return false;
          cloud.pending = cloudBridge.hasEdits();
          return !cloud.dirty && cloudBridge.canTransfer();
        }); sessionNotice.append(button);
      }
    }
    if (state.phase === "paused" && !permissionChanged) { const resume = document.createElement("button"); resume.id = "cloud-resume-session"; resume.textContent = "重新验证使用权"; resume.onclick = () => void session.resume(); sessionNotice.append(resume); }
  };
  const end = (message = "会话已结束，请重新登录。") => {
    if (ended) return;
    ended = true; cloudBridge.active = false;
    clearInterval(onlineTimer);
    cloudBridge.workspace?.dispose(); runtime?.dispose(); toolbar.remove(); sessionNotice.remove(); root.inert = false;
    void session.stop().catch(() => {});
    root.textContent = message;
    const button = document.createElement("button"); button.textContent = "重新登录"; button.onclick = () => location.reload(); root.append(button);
  };
  const refresh = () => {
    const cloud = cloudBridge.workspace;
    if (!cloud || ended) return;
    if (runtime) renderSession(session.state);
    cloud.pending = cloudBridge.hasEdits();
    toolbar.querySelector<HTMLButtonElement>("#cloud-save")!.disabled = cloud.saving || session.state.phase !== "active" || session.state.deciding || permissionChanged;
    const status = toolbar.querySelector<HTMLButtonElement>("#cloud-status")!;
    status.textContent = (cloud.error ? "ⓘ " : cloud.dirty ? "○ " : "✓ ") + cloud.label;
    status.title = cloud.error || cloud.savedAt?.toLocaleString("zh-CN", {hour12: false}) || "本次登录尚未保存到云端";
    status.disabled = !cloud.error;
  };
  cloudBridge.refresh = refresh;
  const authorize = async () => {
    if(permissionChanged)throw Error('账号权限已变更，请保留输入后重新登录。');
    const current=await backend.account();
    if(!sameAccess(account,current)){
      permissionChanged=true;cloudBridge.active=false;session.pause('账号权限已变更');renderSession(session.state);refresh();
      throw Error('账号权限已变更，请保留输入后重新登录。');
    }
    if(session.state.phase!=='active')throw Error('操作已暂停，请重新验证使用权。');
  };
  const updateOnline=async()=>{
    if(onlineBusy||ended||!runtime)return;onlineBusy=true;
    const target=toolbar.querySelector<HTMLElement>('#cloud-online');
    try{await authorize();const peers=await backend.online();if(!ended&&target)renderOnline(target,peers,account);}
    catch(error){if(target)target.textContent=permissionChanged?'账号权限已变更，已暂停操作':'在线人数暂不可用';}
    finally{onlineBusy=false;}
  };
  const accountToolbar=()=>{
    const identity=document.createElement('span');identity.id='cloud-account-identity';identity.textContent=`${account.name} · ${accountLabel(account)}`;
    const online=document.createElement('div');online.id='cloud-online';online.setAttribute('aria-live','polite');online.textContent='正在读取在线人数…';
    toolbar.querySelector('.cloud-toolbar-inner')!.prepend(identity);toolbar.append(online);
    clearInterval(onlineTimer);onlineTimer=setInterval(()=>void updateOnline(),10000);void updateOnline();
  };
  const open = async (documents: Documents | null) => {
    root.textContent = "正在打开工作区…";
    cloudBridge.access = {admin: cloudRead.admin, groups: cloudRead.groups, canWrite:cloudRead.canWrite};
    if(cloudRead.canWrite===false){
      runtime=await installLocalRuntime({documents,access:cloudRead,authorize,changed:()=>{}},message=>{root.textContent=message;});
      if(ended){runtime.dispose();return;}
      toolbar.innerHTML='<div class="cloud-toolbar-inner"><button id="cloud-reload" class="btn btn-outline-secondary">刷新云端资料</button><button id="cloud-logout" class="btn btn-outline-secondary">退出登录</button></div>';
      root.before(toolbar);toolbar.append(sessionNotice);accountToolbar();renderSession(session.state);
      toolbar.querySelector<HTMLButtonElement>('#cloud-reload')!.onclick=()=>{end();location.reload();};
      toolbar.querySelector<HTMLButtonElement>('#cloud-logout')!.onclick=async()=>{await session.stop();await backend.client.auth.signOut({scope:'local'});end();};
      await openReadonly(root,cloudRead.groups[0]);return;
    }
    const scopes = new CloudScopes(cloudRead, (shared, changes) => backend.saveScopes(shared, changes));
    const cloud = new CloudWorkspace(0, async () => runtime!.snapshot(), async (expected, docs) => {
      if (session.state.phase !== "active") throw new Error("编辑已暂停，请先验证使用权。");
      await authorize();
      try { await scopes.save(docs as Documents); return expected + 1; } catch (error) { if (String(error).includes("SESSION_EXPIRED")) session.pause(error); throw error; }
    }, refresh, message => alert("保存到云端失败\n\n" + message));
    cloudBridge.workspace = cloud;
    runtime = await installLocalRuntime({documents, access: cloudRead, authorize, changed: () => cloud.changed()}, message => { root.textContent = message; });
    if (ended) { runtime.dispose(); return; }
    toolbar.innerHTML = '<div class="cloud-toolbar-inner"><button id="cloud-save" class="btn btn-primary">保存到云端</button><button id="cloud-status" class="cloud-status" aria-live="polite"></button><details class="cloud-more"><summary aria-label="更多操作（…）">…</summary><div><button id="cloud-reload">重新读取云端</button><button id="cloud-logout">退出登录</button></div></details></div>';
    root.before(toolbar);
    toolbar.append(sessionNotice); renderSession(session.state);
    if (cloudRead.admin) {
      const manage=document.createElement('button');manage.id='cloud-group-accounts';manage.textContent='账号审批与权限';
      toolbar.querySelector('.cloud-more > div')!.append(manage);manage.onclick=()=>void manageAccounts(backend);
    }
    accountToolbar();
    const save = () => { if (!permissionChanged && session.state.phase === "active" && !session.state.deciding) void cloud.save(cloudBridge.prepare); };
    toolbar.querySelector<HTMLButtonElement>("#cloud-save")!.onclick = save;
    toolbar.querySelector<HTMLButtonElement>("#cloud-status")!.onclick = save;
    const mayExit = () => { cloud.pending = cloudBridge.hasEdits(); return !cloud.needsLeaveWarning || confirm(cloud.saving ? "正在保存到云端，离开可能无法确认结果。确定离开？" : "有修改尚未保存到云端，离开将丢失当前修改。确定离开？"); };
    toolbar.querySelector<HTMLButtonElement>("#cloud-logout")!.onclick = async () => {
      if (!mayExit()) return;
      // Release while the access token still exists; signOut removes it.
      await session.stop();
      const {error} = await backend.client.auth.signOut({scope: "local"});
      if (error) { await session.connect(); alert("退出失败，请重试；当前编辑保留。"); return; }
      end();
    };
    toolbar.querySelector<HTMLButtonElement>("#cloud-reload")!.onclick = () => { if (mayExit()) { end(); location.reload(); } };
    document.documentElement.dataset.gateLocal = "true";
    await import("./workbench"); refresh();
  };
  const chooseInitial = async () => {
    root.innerHTML = '<main class="cloud-login"><h1>云端尚无工作区</h1><p>请选择首次使用的资料，点击“保存到云端”后才上传。</p><button id="cloud-migrate" class="btn btn-primary">迁入此浏览器原有资料</button><button id="cloud-empty" class="btn btn-outline-secondary">新建空白工作区</button><p>桌面版资料可在进入后通过“导入数据”迁入。</p><p id="cloud-initial-error" role="alert"></p></main>';
    root.querySelector<HTMLButtonElement>("#cloud-migrate")!.onclick = async () => {
      try {
        const legacy = await readLegacyDocuments();
        if (!legacy["group-workspaces-v1"]) throw new Error("此浏览器没有可迁入的完整A/B资料。原资料保留，请改用完整配置文件导入。");
        if (!confirm("将此浏览器原A/B资料作为首次云端工作区，原本机资料保留。继续？")) return;
        await open({"group-workspaces-v1": legacy["group-workspaces-v1"]});
        cloudBridge.workspace!.changed();
      } catch (error) { showError(error); }
    };
    root.querySelector<HTMLButtonElement>("#cloud-empty")!.onclick = async () => {
      if (!confirm("新建空白工作区，原本机资料保留。之后仍需显式保存到云端。继续？")) return;
      try { await open(null); } catch (error) { showError(error); }
    };
  };
  const showError = (error: unknown) => {
    cloudBridge.workspace?.dispose(); runtime?.dispose(); runtime = null; toolbar.remove();
    root.replaceChildren();
    const message = document.createElement("p"); message.setAttribute("role", "alert"); message.textContent = String(error);
    const retry = document.createElement("button"); retry.textContent = "重新读取"; retry.onclick = () => void load();
    const logout = document.createElement("button"); logout.textContent = "退出登录"; logout.onclick = () => { void backend.client.auth.signOut({scope: "local"}).then(() => end()); };
    root.append(message, retry, logout);
  };
  const load = async () => {
    try {
      root.textContent = "正在读取云端…";
      const result = await backend.read(); cloudRead = result;
      if(result.canWrite!==account.canWrite||result.admin!==account.admin||JSON.stringify(result.groups)!==JSON.stringify(account.admin?['A','B']:[account.groupId]))throw Error('账号权限已变更，请重新登录。');
      if (ended || session.state.phase !== "active") return;
      if (result.documents === null) await chooseInitial(); else await open(result.documents);
    } catch (error) { if (!ended) showError(error); }
  };
  backend.client.auth.onAuthStateChange((_event, session) => {
    if (sessionUser && (!session || session.user.id !== sessionUser)) end();
  });
  window.addEventListener("pagehide", () => { clearInterval(onlineTimer);void session.stop().catch(() => {}); cloudBridge.workspace?.dispose(); runtime?.dispose(); cloudBridge.active = false; });
  window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
  const enter=async()=>{
    account=await backend.account();
    if(account.status==='approved'){await session.connect();return;}
    root.innerHTML='<main class="cloud-login"><h1>账号申请</h1><p id="cloud-account-state"></p><form id="cloud-apply-form"><label>姓名<input id="cloud-name" required maxlength="80"></label><label>申请班组<select id="cloud-requested-group"><option value="A">A组</option><option value="B">B组</option></select></label><button type="submit" class="btn btn-primary">提交申请</button></form><p id="cloud-account-message" role="status"></p><button id="cloud-account-refresh" class="btn btn-outline-secondary">刷新审批状态</button><button id="cloud-account-logout" class="btn btn-outline-secondary">退出登录</button></main>';
    root.querySelector('#cloud-account-state')!.textContent=account.status==='disabled'?'账号已停用，请联系管理员。':'账号等待管理员审批，批准后才能查看班组资料。';
    const form=root.querySelector<HTMLFormElement>('#cloud-apply-form')!;form.hidden=account.status==='disabled';
    root.querySelector<HTMLInputElement>('#cloud-name')!.value=account.name;
    root.querySelector<HTMLSelectElement>('#cloud-requested-group')!.value=account.requestedGroup??'A';
    form.onsubmit=async e=>{e.preventDefault();const button=form.querySelector<HTMLButtonElement>('button')!;button.disabled=true;try{account=await backend.apply(root.querySelector<HTMLInputElement>('#cloud-name')!.value,root.querySelector<HTMLSelectElement>('#cloud-requested-group')!.value as 'A'|'B');root.querySelector('#cloud-account-message')!.textContent='申请已提交，请等待管理员审批。';}catch(error){root.querySelector('#cloud-account-message')!.textContent=String(error);}finally{button.disabled=false;}};
    root.querySelector<HTMLButtonElement>('#cloud-account-refresh')!.onclick=async()=>{try{await enter();}catch(error){root.querySelector('#cloud-account-message')!.textContent=String(error);}};
    root.querySelector<HTMLButtonElement>('#cloud-account-logout')!.onclick=async()=>{await backend.client.auth.signOut({scope:'local'});end();};
  };
  let registering=false;
  root.innerHTML = '<main class="cloud-login"><h1>登机口排班</h1><form id="cloud-login-form"><div id="cloud-registration" hidden><label>姓名<input id="cloud-name" maxlength="80" autocomplete="name"></label><label>申请班组<select id="cloud-requested-group"><option value="A">A组</option><option value="B">B组</option></select></label><p>注册后请验证邮箱，再登录等待管理员审批。</p></div><label>账号邮箱<input id="cloud-email" type="email" autocomplete="username" required /></label><label>密码<input id="cloud-password" type="password" autocomplete="current-password" required /></label><button id="cloud-submit" class="btn btn-primary" type="submit">登录</button><button id="cloud-register-toggle" type="button" class="btn btn-outline-secondary">注册账号</button><p id="cloud-login-error" role="alert"></p></form></main>';
  root.querySelector<HTMLButtonElement>('#cloud-register-toggle')!.onclick=()=>{registering=!registering;root.querySelector<HTMLElement>('#cloud-registration')!.hidden=!registering;root.querySelector<HTMLInputElement>('#cloud-name')!.required=registering;root.querySelector<HTMLInputElement>('#cloud-password')!.autocomplete=registering?'new-password':'current-password';root.querySelector<HTMLInputElement>('#cloud-password')!.minLength=registering?8:0;root.querySelector('#cloud-submit')!.textContent=registering?'提交注册':'登录';root.querySelector('#cloud-register-toggle')!.textContent=registering?'返回登录':'注册账号';root.querySelector('#cloud-login-error')!.textContent='';};
  root.querySelector<HTMLFormElement>("#cloud-login-form")!.onsubmit = async event => {
    event.preventDefault();
    const button = root.querySelector<HTMLButtonElement>("#cloud-submit")!; button.disabled = true;
    const toggle=root.querySelector<HTMLButtonElement>('#cloud-register-toggle')!;toggle.disabled=true;
    const password = root.querySelector<HTMLInputElement>("#cloud-password")!;
    try {
      if(registering){
        const {data,error}=await backend.client.auth.signUp({email:root.querySelector<HTMLInputElement>('#cloud-email')!.value.trim(),password:password.value,options:{data:{name:root.querySelector<HTMLInputElement>('#cloud-name')!.value.trim(),requestedGroup:root.querySelector<HTMLSelectElement>('#cloud-requested-group')!.value}}});
        if(error)throw Error(/signup.*disabled|signups not allowed/i.test(error.code??'')||/signups not allowed/i.test(error.message)?'新用户注册尚未开放，请联系管理员开启后重试。已填写内容保留。':'注册失败：'+error.message);
        password.value='';
        if(data.session&&data.user){sessionUser=data.user.id;await enter();}
        else root.querySelector('#cloud-login-error')!.textContent='注册申请已提交。请检查邮箱完成验证，再返回登录；重复邮箱也请直接尝试登录。';
        return;
      }
      const {data, error} = await backend.client.auth.signInWithPassword({email: root.querySelector<HTMLInputElement>("#cloud-email")!.value.trim(), password: password.value});
      if (error || !data.user) throw new Error("登录失败，请检查邮箱、密码或网络。");
      password.value = ""; sessionUser = data.user.id; await enter();
    } catch (error) { const target=root.querySelector<HTMLElement>("#cloud-login-error");if(target)target.textContent = String(error);else showError(error); }
    finally { button.disabled = false;toggle.disabled=false; }
  };
}
