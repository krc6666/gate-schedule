import {html, time, type State, type Plan, type Schedule} from './workbench-model';
import {helpPage, bindHelp, type HelpFilters} from './settings-help';
import './settings-help.css';
import {staffingBalanceScopeLabel} from './staffing-preferences';

/** Viewing selections live only here: never select/create/align a plan in storage. */
export async function openReadonly(root:HTMLElement, group:'A'|'B'):Promise<void>{
 const response=await fetch(`/api/groups/${group}/workspace`);const state:State=await response.json();
 if(!response.ok)throw Error((state as unknown as {detail:string}).detail);
 const helpFilters: HelpFilters = {query:'',category:''};
 let view='schedule',planId=state.selectedPlanId??Object.keys(state.plans)[0]??'',formal=false;
 const table=(headers:string[],rows:unknown[][])=>`<div class="wb-scroll"><table class="wb-table"><thead><tr>${headers.map(h=>`<th>${html(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(v=>`<td>${html(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
 const links=(p:Plan,archived=true)=>`<button class="btn btn-outline-secondary" data-download="/workspace/export/${encodeURIComponent(p.id)}?view=${archived?'formal':'current'}" data-filename="${group}组-${html(p.day.serviceDate)}-${archived?'归档':'当前'}班表.xlsx">导出${archived?'归档':'当前'}班表</button>`;
 const schedule=(p:Plan)=>{
  const s:Schedule|null=formal?p.formalSchedule:p.schedule,day=formal?p.formalDay??p.day:p.day;
  const drafts=formal?p.formalCellDrafts??{}:p.cellDrafts??{},notes=formal?p.formalCellNotes??{}:p.cellNotes??{};
  const columns=[...new Set([...day.flights.map(f=>f.flightNo),...Object.values(s?.matrix??{}).flatMap(c=>Object.keys(c))])];
  const roles=[...new Set([...day.roleNames,...Object.keys(s?.matrix??{})])];
  return `<p>${html(day.serviceDate)} · ${formal?'归档班表':'当前班表'} ${links(p,formal)}</p><div class="wb-scroll"><table class="wb-table wb-matrix"><thead><tr><th>岗位</th>${columns.map(c=>`<th>${html(c)}</th>`).join('')}</tr></thead><tbody>${roles.map(role=>`<tr><th>${html(role)}</th>${columns.map(c=>{
    const cell=day.cells.find(cell=>cell.roleName===role&&cell.flightNo===c),segments=s?.matrix[role]?.[c]??[];
    const contents=cell&&cell.id in drafts?html(drafts[cell.id])+'（待完善）':segments.length?segments.map(segment=>`${segment.members.map(html).join('、')||'空缺'}<small>${time(segment.start)}—${time(segment.end)}</small>`).join('<br>'):html(cell?.rawValue??'');
    return `<td>${contents}${cell&&notes[cell.id]?.length?'<br>'+notes[cell.id].map(html).join(' / '):''}</td>`;
  }).join('')}</tr>`).join('')}</tbody></table></div>`;
 };
 const render=()=>{
  const p=state.plans[planId];
  root.innerHTML=`<header class="cloud-readonly-header"><h1>登机口排班 · ${group}组</h1><span>只读 · 可以查看和导出</span></header><div class="cloud-readonly"><nav aria-label="主要导航">${[['configuration','配置'],['flights','航班'],['schedule','排班'],['rules','规则'],['statistics','统计'],['history','历史'],['help','使用说明']].map(([id,label])=>`<button class="btn ${view===id?'btn-primary':'btn-outline-secondary'}" data-readonly-view="${id}">${label}</button>`).join('')}</nav><div class="cloud-readonly-selection"><label>查看日期 <select id="readonly-plan">${Object.values(state.plans).sort((a,b)=>b.day.serviceDate.localeCompare(a.day.serviceDate)).map(plan=>`<option value="${html(plan.id)}" ${plan.id===planId?'selected':''}>${html(plan.day.serviceDate)} · ${html(plan.day.title)}</option>`).join('')||'<option>尚无计划</option>'}</select></label>${p?`<label>班表状态 <select id="readonly-formal"><option value="current" ${!formal?'selected':''}>当前班表</option><option value="formal" ${formal?'selected':''} ${!p.formalSchedule?'disabled':''}>归档班表</option></select></label>`:''}<button class="btn btn-outline-secondary" data-download="/workspace/configuration/export" data-filename="${group}组-完整配置.xlsx">导出本组配置</button></div><main id="readonly-content" class="wb-card"></main><p id="readonly-error" role="alert"></p></div>`;
  const content=root.querySelector<HTMLElement>('#readonly-content')!;
  if(view==='help'){content.innerHTML=helpPage(helpFilters);bindHelp(content,helpFilters);}
  if(view==='schedule')content.innerHTML=p?schedule(p)+`<h3>班表核对</h3><ul>${(formal?p.formalIssues??[]:p.issues).map(i=>`<li>${html(i.message)}</li>`).join('')||'<li>没有待处理提示</li>'}</ul>`:'<p>尚无班表，请由可编辑账号创建。</p>';
  if(view==='configuration')content.innerHTML='<h2>人员</h2>'+table(['姓名','状态','可用'],state.people.map(person=>[person.name,person.status,person.active?'是':'否']))+'<h2>航班岗位资质</h2>'+table(['航班','岗位','资质人员'],state.flightLibrary.flatMap(f=>(f.roles??[]).map(r=>[f.flightNo,r.roleName,state.people.filter(person=>r.qualifiedMemberIds!==undefined?r.qualifiedMemberIds.includes(person.id):person.eligibleRoleNames.includes(r.roleName)).map(person=>person.name).join('、')||'无人'])))+'<h2>岗位配置</h2>'+table(['岗位','人数','工作方式'],state.configuration.roleConfigs.map(r=>[r.roleName,r.requiredCount??'按航班',r.workMode??'默认']));
  if(view==='flights')content.innerHTML='<h2>航班</h2>'+table(['航班号','开始','结束'],(p?(formal?p.formalDay??p.day:p.day).flights:state.flightLibrary).map(f=>[f.flightNo,f.windowStart,f.windowEnd]));
  if(view==='rules'){
   const rules=state.workRules??state.groupedWorkRules;
   content.innerHTML='<p><button type="button" class="btn btn-outline-secondary" data-readonly-view="help">查看使用说明与例子</button></p><h2>流动接续</h2>'+table(['来源航班','来源岗位','后续岗位','状态'],state.handoffPreferences.map(r=>[r.flightNo,r.arrivalRole,r.boardingRoles.join(' → '),r.enabled?'启用':'停用']))
    +'<h2>岗位关系</h2>'+table(['航班','前岗位','后岗位','关系'],(rules?.pairs??[]).map(r=>[r.flightNo,r.firstRole,r.secondRole,{separate:'分开',sequence:'接续',concurrent:'兼任'}[r.mode]]))
    +'<h2>禁止接续</h2>'+table(['来源航班','来源岗位','禁止后续','状态'],(rules?.forbiddenHandoffs??[]).map(r=>[r.flightNo,r.sourceRole,r.targets.map(t=>t.role).join('、'),r.enabled?'启用':'停用']))
    +'<h2>分离岗位</h2>'+table(['名称','航班','岗位','状态'],(rules?.separationGroups??[]).map(r=>[r.name,r.flightNo,r.roles.join('、'),r.enabled?'启用':'停用']))
    +'<h2>优先分人（缺人允许兼任）</h2><p>通用人员分担：'+(rules?.staffingBalanceEnabled?'已启用 · '+html(staffingBalanceScopeLabel(rules))+'；未选航班沿原流动接续':'未启用，仅执行已设置的岗位偏好')+'</p>'+table(['航班','优先岗位','搭配岗位 / 安排方式','状态'],(rules?.staffingPreferences??[]).map(r=>[r.flightNo,r.firstRole,r.secondRole||'单岗位优先独立安排',r.enabled?'启用':'停用']))
    +'<h2>大件接续</h2>'+table(['航班','轮次','后续岗位','状态'],(rules?.baggage??[]).map(r=>[r.flightNo,r.position,r.targetRoles.join(' → '),r.enabled?'启用':'停用']))
    +'<h2>工作安排紧凑</h2><p>'+(rules?.compactWorkEnabled?'已启用：原规则优先，再按真实分钟尽量缩短首末跨度和空等；保持每人的任务数和航班数。':'未启用（默认关闭）')+' 保存后重新排班生效。</p>'
    +'<h2>重点轮换</h2>'+table(['航班','岗位'],(state.balanceSettings.priorityFlightRoles??[]).map(r=>[r.flightNo,r.roleName]))
    +'<h2>覆盖优先级</h2>'+table(['岗位','优先级'],(state.balanceSettings.coveragePriorities??[]).map(r=>[r.roleName,{protect:'优先保岗',normal:'普通', 'leave-empty':'优先留空'}[r.priority]]))
    +'<h2>每日岗位次数上限</h2>'+table(['岗位','上限','状态'],(state.dailyRoleLimits??[]).map(r=>[r.roleName,r.maxCount,r.enabled?'启用':'停用']))
    +`<p>专岗启动阈值：${html(state.dedicatedSupportThreshold)}；支援模式：${state.supportMode?'开启':'关闭'}；航班数差距：${html(state.balanceSettings.flightCountGap??'不限')}</p>`;
  }
  if(view==='history')content.innerHTML='<h2>历史班表</h2>'+Object.values(state.plans).filter(p=>p.formalSchedule).sort((a,b)=>b.day.serviceDate.localeCompare(a.day.serviceDate)).map(p=>`<p><button class="btn btn-outline-secondary" data-history="${html(p.id)}">${html(p.day.serviceDate)} · 查看归档</button> ${links(p)}</p>`).join('');
  if(view==='statistics'){
   content.innerHTML='<h2>统计</h2><label>月份 <input id="readonly-month" type="month" value="'+html(p?.day.serviceDate.slice(0,7)??new Date().toISOString().slice(0,7))+'"></label><div id="readonly-statistics"></div>';
   let generation=0;
   const load=async()=>{const epoch=++generation,month=root.querySelector<HTMLInputElement>('#readonly-month')!.value,target=root.querySelector('#readonly-statistics')!;try{
    const [result,duty]=await Promise.all(['role-statistics','duty-statistics'].map(async path=>{const response=await fetch(`/api/groups/${group}/${path}?month=${encodeURIComponent(month)}`),value=await response.json();if(!response.ok)throw Error(value.detail);return value;}));
    if(epoch!==generation||!target.isConnected)return;
    const names=new Map(state.people.map(p=>[p.id,p.name]));
    target.innerHTML='<h3>岗位次数</h3>'+table(['岗位','人员','次数'],result.roles.flatMap((r:{roleName:string;members:{memberName:string;count:number}[]})=>r.members.map(m=>[r.roleName,m.memberName,m.count])))
      +'<h3>值班备勤</h3>'+table(['工作班日期','值班人员','次日备勤'],duty.rows.map((r:{date:string;dutyMemberIds:(string|null)[];standbyMemberIds:(string|null)[]})=>[r.date,r.dutyMemberIds.map(id=>names.get(id??'')??'待安排').join('、'),r.standbyMemberIds.map(id=>names.get(id??'')??'待安排').join('、')]));
   }catch(e){if(epoch===generation)target.textContent=String(e);}};
   root.querySelector<HTMLInputElement>('#readonly-month')!.onchange=()=>void load();void load();
  }
  root.querySelectorAll<HTMLButtonElement>('[data-readonly-view]').forEach(b=>b.onclick=()=>{view=b.dataset.readonlyView!;render();});
  root.querySelector<HTMLSelectElement>('#readonly-plan')!.onchange=e=>{planId=(e.target as HTMLSelectElement).value;formal=false;render();};
  const status=root.querySelector<HTMLSelectElement>('#readonly-formal');if(status)status.onchange=()=>{formal=status.value==='formal';render();};
  root.querySelectorAll<HTMLButtonElement>('[data-history]').forEach(b=>b.onclick=()=>{planId=b.dataset.history!;formal=true;view='schedule';render();});
  root.querySelectorAll<HTMLButtonElement>('[data-download]').forEach(b=>b.onclick=async()=>{b.disabled=true;try{const response=await fetch(`/api/groups/${group}${b.dataset.download}`);if(!response.ok)throw Error((await response.json()).detail);const url=URL.createObjectURL(await response.blob());const a=document.createElement('a');a.href=url;a.download=b.dataset.filename!;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(e){root.querySelector('#readonly-error')!.textContent=String(e);}finally{b.disabled=false;}});
 };render();
}
