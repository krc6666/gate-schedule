export type Account = {id:string; name:string; email?:string; status:'pending'|'approved'|'disabled'; groupId:'A'|'B'|null; requestedGroup:'A'|'B'|null; canWrite:boolean; admin:boolean};
export function parseAccount(value: unknown): Account {
  const a = value as Account;
  if (!a || typeof a.id !== 'string' || !a.id || typeof a.name !== 'string' || !a.name
    || !['pending','approved','disabled'].includes(a.status) || typeof a.admin !== 'boolean' || typeof a.canWrite !== 'boolean'
    || ![null,'A','B'].includes(a.groupId) || ![null,'A','B'].includes(a.requestedGroup)
    || a.status === 'approved' && !a.admin && a.groupId === null
    || a.admin && (a.status !== 'approved' || !a.canWrite)) throw Error('账号权限回执无效，请重新登录。');
  return a;
}
export const accountLabel = (a: Account) => a.admin ? '管理员' : `${a.groupId ?? '待审批'}组 · ${a.canWrite ? '可编辑' : '只读'}`;
export const sameAccess = (a: Account,b: Account) => a.id===b.id && a.status===b.status && a.groupId===b.groupId && a.admin===b.admin && a.canWrite===b.canWrite;

export function renderOnline(root: HTMLElement, accounts: Account[], self: Account): void {
  const unique = [...new Map(accounts.map(a=>[a.id,a])).values()];
  root.replaceChildren();
  const text = document.createElement('span'); text.id='cloud-online-count';
  text.textContent=`当前 ${unique.length} 人在线`;
  const detail=document.createElement('details'),summary=document.createElement('summary');summary.append(text);detail.append(summary);
  for(const a of unique){const row=document.createElement('p');row.textContent=`${a.name}${a.id===self.id?'（我）':''} · ${accountLabel(a)}`;detail.append(row);}
  root.append(detail);
  const editors=unique.filter(a=>a.id!==self.id&&a.canWrite&&(a.admin||self.admin||a.groupId===self.groupId));
  if(self.canWrite&&editors.length){const warning=document.createElement('span');warning.id='cloud-collaboration-warning';warning.textContent='同组还有可编辑账号在线，修改前请先沟通。在线不代表正在修改。';root.append(warning);}
}

type AccountBackend = {accounts:()=>Promise<Account[]>; manage:(id:string,status:Account['status'],group:'A'|'B',write:boolean)=>Promise<Account>};
export async function manageAccounts(backend:AccountBackend):Promise<void>{
 const dialog=document.createElement('dialog');dialog.className='cloud-accounts-dialog';
 const title=document.createElement('h2');title.textContent='账号审批与权限';
 const note=document.createElement('p');note.textContent='选择所属组、查看或编辑权限后保存。修改权限或停用后，原页面会暂停操作，未保存输入保留。';
 const list=document.createElement('div'),status=document.createElement('p');status.setAttribute('role','status');
 const close=document.createElement('button');close.textContent='关闭';close.onclick=()=>{dialog.close();dialog.remove();};
 dialog.append(title,note,list,status,close);document.body.append(dialog);dialog.showModal();dialog.oncancel=e=>{e.preventDefault();close.click();};
 const load=async()=>{
  list.textContent='正在读取账号…';
  try{
   const accounts=await backend.accounts();list.replaceChildren();
   for(const a of accounts){
    const row=document.createElement('form');row.className='cloud-account-row';row.dataset.accountId=a.id;
    const name=document.createElement('span');name.textContent=`${a.name} · ${a.email??''}${a.requestedGroup?` · 申请${a.requestedGroup}组`:''}`;row.append(name);
    if(a.admin){const label=document.createElement('strong');label.textContent='管理员（两组可编辑）';row.append(label);list.append(row);continue;}
    const select=(label:string,options:[string,string][],value:string)=>{const wrapper=document.createElement('label');wrapper.textContent=label;const input=document.createElement('select');input.setAttribute('aria-label',label);for(const [key,text]of options){const option=new Option(text,key);option.selected=key===value;input.add(option);}wrapper.append(input);row.append(wrapper);return input;};
    const group=select('所属班组',[['A','A组'],['B','B组']],a.groupId??a.requestedGroup??'A');
    const write=select('操作权限',[['false','只读'],['true','可编辑']],String(a.canWrite));
    const state=select('账号状态',[['pending','待审批'],['approved','已批准'],['disabled','已停用']],a.status);
    const save=document.createElement('button');save.type='submit';save.className='btn btn-primary';save.textContent='保存权限';row.append(save);
    row.onsubmit=async e=>{e.preventDefault();save.disabled=true;try{await backend.manage(a.id,state.value as Account['status'],group.value as 'A'|'B',write.value==='true');status.textContent=`${a.name}的权限已保存。`;await load();}catch(error){status.textContent=String(error);}finally{save.disabled=false;}};
    list.append(row);
   }
  }catch(error){list.textContent=String(error);const retry=document.createElement('button');retry.textContent='重新读取';retry.onclick=()=>void load();list.append(retry);}
 };await load();
}
