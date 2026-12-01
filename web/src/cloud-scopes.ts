import type {Documents} from './browser-local';

export type GroupId = 'A' | 'B';
export type CloudAccess = {admin: boolean; groups: GroupId[]; canWrite?: boolean};
export type CloudRead = CloudAccess & {versions: Record<string, number>; documents: Documents | null};
export type ScopeChange = {expectedRevision: number; document: unknown};
const key = 'group-workspaces-v1';
function values(documents: Documents): Record<string, unknown> {
  const root = documents[key] as {groups: Record<string, unknown>; shared: unknown};
  if (!root?.groups || !root.shared) throw Error('数据校验失败：云端资料不完整，未上传。');
  return {...root.groups, shared: root.shared};
}
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}

/** Owns remote versions and acknowledged scope snapshots. No caller can force a save. */
export class CloudScopes {
  private versions: Record<string, number>;
  private baseline: Record<string, unknown>;
  constructor(private read: CloudRead,
    private upload: (shared: number, changes: Record<string, ScopeChange>) => Promise<Record<string, number>>) {
    this.versions = {...read.versions};
    this.baseline = read.documents ? structuredClone(values(read.documents)) : {};
  }
  async save(documents: Documents): Promise<void> {
    if (this.read.canWrite === false) throw Error('此账号只能查看，不能保存云端资料。');
    const current = values(documents), changes: Record<string, ScopeChange> = {};
    const sharedChanged = canonical(current.shared) !== canonical(this.baseline.shared);
    if (sharedChanged && !this.read.admin) throw Error('共用航班模板只允许管理员修改，当前资料保留。');
    for (const scope of [...this.read.groups, ...(this.read.admin ? ['shared'] : [])]) {
      if (sharedChanged || canonical(current[scope]) !== canonical(this.baseline[scope])) {
        if (!current[scope]) throw Error('班组资料不完整，未上传。');
        changes[scope] = {expectedRevision: this.versions[scope], document: structuredClone(current[scope])};
      }
    }
    if (!Object.keys(changes).length) return;
    const versions = await this.upload(this.versions.shared, changes);
    const expected = {...Object.fromEntries(Object.entries(changes).map(([k,c]) => [k,c.expectedRevision+1])),
      shared: this.versions.shared + Number('shared' in changes)};
    if (canonical(versions) !== canonical(expected)) throw Error('云端保存回执无效，请导出当前资料并重新读取核对；未确认保存成功。');
    for (const [scope,change] of Object.entries(changes)) {
      this.versions[scope] = versions[scope];
      this.baseline[scope] = change.document;
    }
    this.versions.shared = versions.shared;
  }
}
