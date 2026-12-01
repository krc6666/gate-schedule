import {createClient} from "@supabase/supabase-js";
import type {LoginRequest} from "./cloud-session";
import type {CloudRead, ScopeChange} from './cloud-scopes';
import {parseAccount, type Account} from './cloud-accounts';

export {cloudConfiguration} from "./cloud-config";

function failure(error: {message?: string; code?: string}): Error {
  if (error.message?.includes('READ_ONLY')) return Error('此账号只能查看，不能保存资料。当前输入保留。');
  if (error.code === "PGRST202") return new Error("云端尚未安装登录审批更新或账号分组更新，请先由管理员完成云端更新后重试。现有资料未改动。");
  if (error.message?.includes("SESSION_ACTIVE")) return new Error("SESSION_ACTIVE：此账号正在另一台设备使用，需原设备同意。");
  if (error.message?.includes("SESSION_REQUEST_BUSY")) return new Error("已有另一台设备申请登录，请稍后重新申请。");
  if (error.message?.includes("SESSION_REQUEST_")) return new Error("登录申请已结束或无效，未交接，请重新申请。");
  if (error.message?.includes("SESSION_")) return new Error("SESSION_EXPIRED：使用权已失效，当前输入保留，请重新验证。");
  if (error.message?.includes("WORKSPACE_CONFLICT")) return new Error("版本冲突：另一页面或电脑已更新云端，已阻止覆盖。请先导出当前资料，再重新登录读取最新版本；不会自动合并。");
  if (/GROUP_FORBIDDEN|SHARED_TEMPLATE_FORBIDDEN/.test(error.message ?? '')) return new Error('权限不足：只能修改账号所属班组；共用航班模板请由管理员维护。当前修改保留。');
  if (error.message?.includes('GROUP_ACCOUNT_ALREADY_ASSIGNED')) return new Error('该账号已绑定另一组，本次没有修改原权限。');
  if (error.code === 'P0002') return new Error('未找到这个登录账号，请先在账号后台创建，再填写同一邮箱绑定班组。');
  if (error.code === "42501" || error.message?.includes("ADMIN_REQUIRED")) return new Error("权限不足：此账号不是数据库指定的管理员，或会话已失效。当前修改保留。");
  if (error.code === "22023" || error.message?.includes("INVALID_WORKSPACE")) return new Error("数据校验失败：云端拒绝不完整或不支持的工作区，当前修改保留。");
  return new Error("网络或云端服务异常：请检查网络、会话及项目状态后重试，当前修改保留。");
}

export function createCloudBackend(configuration: {url: string; key: string}, sessionId: string) {
  const client = createClient(configuration.url, configuration.key, {auth: {persistSession: false, detectSessionInUrl: false}});
  const rpc = async (name: string, args: Record<string, unknown>) => {
    const {data, error} = await client.rpc(name, args).abortSignal(AbortSignal.timeout(30000));
    if (error) throw failure(error);
    return data;
  };
  const request = (data: unknown): LoginRequest => {
    const value = data as LoginRequest | null;
    if (!value || typeof value.id !== "string" || value.id.length < 16 || !["pending", "approved", "rejected", "expired", "cancelled"].includes(value.status)) throw new Error("登录申请回执损坏，未授予使用权。");
    return {id: value.id, status: value.status};
  };
  return {
    client,
    async account() { return parseAccount(await rpc('gate_account_status', {})); },
    async apply(name:string,group:'A'|'B') { return parseAccount(await rpc('gate_account_apply',{p_name:name,p_group:group})); },
    async accounts():Promise<Account[]> { const data=await rpc('gate_account_list',{p_session:sessionId});if(!Array.isArray(data))throw Error('账号列表回执无效');return data.map(parseAccount); },
    async manage(id:string,status:Account['status'],group:'A'|'B',write:boolean) { return parseAccount(await rpc('gate_account_manage',{p_session:sessionId,p_user:id,p_status:status,p_group:group,p_write:write})); },
    async online():Promise<Account[]> { const data=await rpc('gate_account_online',{p_session:sessionId});if(!Array.isArray(data))throw Error('在线列表回执无效');return data.map(parseAccount); },
    async assignGroup(email: string, group: 'A' | 'B') { await rpc('gate_assign_group_account_session', {p_session: sessionId, p_email: email, p_group: group}); },
    async acquireSession(id: string) { await rpc("gate_acquire_session", {p_session: id}); },
    async touchSession(id: string) { await rpc("gate_touch_session", {p_session: id}); },
    async releaseSession(id: string) { await rpc("gate_release_session", {p_session: id}); },
    async requestSession(id: string, requestId: string) { return request(await rpc("gate_request_login", {p_session: id, p_request: requestId})); },
    async pollSession(id: string, requestId: string | null) { const value = await rpc("gate_poll_login", {p_session: id, p_request: requestId}); return value === null ? null : request(value); },
    async decideRequest(id: string, requestId: string, allow: boolean) { await rpc("gate_decide_login", {p_session: id, p_request: requestId, p_allow: allow}); },
    async cancelRequest(id: string, requestId: string) { await rpc("gate_cancel_login", {p_session: id, p_request: requestId}); },
    async read(): Promise<CloudRead> {
      const data = await rpc("gate_read_scopes_session", {p_session: sessionId});
      if (!data || typeof data.admin !== 'boolean' || typeof data.canWrite !== 'boolean' || !Array.isArray(data.groups)
        || (data.admin ? JSON.stringify(data.groups) !== '["A","B"]' : data.groups.length !== 1 || !['A','B'].includes(data.groups[0]))
        || !data.versions || Object.keys(data.versions).sort().join() !== [...data.groups,'shared'].sort().join()
        || Object.values(data.versions).some(v => !Number.isSafeInteger(v) || Number(v)<0)
        || !(data.documents === null ? Object.values(data.versions).every(v=>v===0)
          : data.documents && typeof data.documents === 'object' && !Array.isArray(data.documents) && Object.values(data.versions).every(v=>Number(v)>0))) throw new Error("数据校验失败：云端回执损坏，未使用初始数据替代。");
      if (!data.admin && data.documents === null) throw Error('该班组尚未初始化，请先由管理员保存班组资料。');
      return data;
    },
    async saveScopes(shared: number, changes: Record<string, ScopeChange>): Promise<Record<string, number>> {
      const data = await rpc("gate_save_scopes_session", {p_session: sessionId, p_shared_revision: shared, p_changes: changes});
      if (!data?.versions || Object.values(data.versions).some(v=>!Number.isSafeInteger(v)||Number(v)<1)) throw new Error("云端保存回执无效，未确认成功。");
      return data.versions;
    },
  };
}
