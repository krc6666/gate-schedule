import {html,flowRoles,flowRoleOptions as options,flowRoleNotice,type StaffingPreference,type WorkRules,type State} from './workbench-model';
import {sourceFlightScope} from './flight-scope-input';
import {ruleScopeSections,ruleCardId,revealRule} from './rule-scope-view';

const identity=(row:StaffingPreference)=>JSON.stringify([row.flightNo,...[row.firstRole,row.secondRole].filter(Boolean).sort()]);
const secondOptions=(roles:string[],selected:string)=>`<option value="" ${selected===''?'selected':''}>不选：优先独立安排</option>${options(roles,selected)}`;

export const staffingBalanceScopeLabel=(rules:WorkRules)=>rules.staffingBalanceFlights===undefined?'全部航班（旧设置）':rules.staffingBalanceFlights.includes('*')?'全部航班':rules.staffingBalanceFlights.length?rules.staffingBalanceFlights.join('、'):'未选择航班';

export function staffingPreferencesHtml(state:State,rules:WorkRules,kind:string):string {
  const roles=flowRoles(state),rows=rules.staffingPreferences??[];
  const selected=rules.staffingBalanceFlights?.includes('*')?undefined:rules.staffingBalanceFlights;
  const day=state.selectedPlanId?state.plans?.[state.selectedPlanId]?.day:undefined;
  const flights=[...new Set([...(state.flightLibrary??[]).map(f=>f.flightNo),...(state.flightTemplates??[]).map(f=>f.flightNo),...(day?.flights??[]).map(f=>f.flightNo),...(selected??[])])].sort();
  const form=(scope:'common'|'exception')=>`<div class="forbidden-exception-form" data-staffing-form="${scope}">
    ${scope==='exception'?'<label>适用航班<input data-staffing-exception-flight placeholder="如 KE、KE0166 或 KE*" /></label>':''}
    <label>优先岗位<select data-staffing-first><option value="">请选择岗位</option>${options(roles,'')}</select></label>
    <label>搭配岗位（可选）<select data-staffing-second>${secondOptions(roles,'')}</select></label>
    <button type="button" class="btn btn-sm btn-outline-primary" data-staffing-add-${scope}>添加${scope==='common'?'通用设置':'航班特例'}</button>
    <p class="section-note" data-staffing-error role="status" hidden></p></div>`;
  return `<section class="staffing-preferences"><label class="switch-label"><input type="checkbox" data-staffing-balance ${rules.staffingBalanceEnabled?'checked':''} />启用通用人员分担</label>
    <label>人员分担范围<select data-staffing-balance-scope><option value="selected" ${selected!==undefined?'selected':''}>仅勾选的航班</option><option value="all" ${selected===undefined?'selected':''}>全部航班</option></select></label>
    <p class="section-note">${html(staffingBalanceScopeLabel(rules))}。仅勾选航班同时执行人员参与和减少多项兼任；未勾选航班沿原流动接续，可以同人连续承担督导→接机2→登机核验。下方指定岗位偏好仍按自身范围独立生效。</p>
    ${selected!==undefined?`<fieldset class="staffing-flight-selection"><legend>选择需要人员分担的航班（可多选）</legend><div style="display:flex;flex-wrap:wrap;gap:8px 18px">${flights.map(f=>`<label class="switch-label"><input type="checkbox" data-staffing-balance-flight="${html(f)}" ${selected.includes(f)?'checked':''} />${html(f)}</label>`).join('')}</div>${flights.length?'':'<p class="section-note">暂无航班，请先在航班页维护航班模板。</p>'}${selected.length?'':'<p class="section-note">未选择航班：不会对任何航班增加参与或限制多项兼任。</p>'}</fieldset>`:''}
    <p class="section-note">在选中范围内：先让下方指定岗位优先分人，减少少数人承担三项及以上工作的情况；再优先保留已设置的一次正常接续，随后尽量安排其他空闲且有资质的人员。不会仅为多用一个人拆开正常接续。共享任务只计一次，各独立时段分别考虑，缺人仍允许合法兼任。关闭后仅执行下方已设置的岗位偏好。</p>
    <p class="section-note">优先分人，缺人允许兼任。只选一个岗位：优先安排当前保障时段没有航班任务且有资质的人，不论原来哪个岗兼它；下午有班不影响上午分担。选两个岗位：这两个岗在同航班优先分开。指定岗位的分人偏好先于正常接续；不增加岗位或缺岗，不改变资格、出勤、固定、专岗及禁止规则。保存配置后重新排班生效，合法人工兼任可以保留。</p>
    ${ruleScopeSections(rows,`staffing-${kind}`,(row,i)=>`<details id="${ruleCardId('staffing-card',kind,identity(row))}" class="rule-card ${row.flightNo==='*'?'is-common':'is-exception'}" data-staffing-rule="${i}">
      <summary><span class="rule-scope-badge">${html(row.flightNo==='*'?'通用':row.flightNo+' 特例')}</span><strong>${html(row.firstRole)}${row.secondRole?' ＋ '+html(row.secondRole):' · 优先独立安排'}</strong><span class="rule-status">${row.enabled?'优先分人':'已停用'}</span><span class="chevron" aria-hidden="true">⌄</span></summary>
      <div class="rule-card-body">${flowRoleNotice(roles,[row.firstRole,row.secondRole].filter(Boolean))}<div class="separation-fields">
      ${row.flightNo==='*'?'':`<label>适用航班<input data-staffing-scope value="${html(row.flightNo)}" placeholder="KE / KE0166 / KE*" /></label>`}
      <label>优先岗位<select data-staffing-first>${options(roles,row.firstRole)}</select></label>
      <label>搭配岗位（可选）<select data-staffing-second>${secondOptions(roles,row.secondRole)}</select></label>
      <label class="switch-label"><input type="checkbox" data-staffing-enabled ${row.enabled?'checked':''} />优先分人，缺人允许兼任</label></div>
      <p class="section-note">${row.secondRole?'仅比较同航班的这两个岗位，不限制普通接机到登机接续。':'与当前保障时段的其他航班岗位比较，优先独立安排；缺人仍允许合法兼任，不限制独立时段的后续航班。'}${row.flightNo==='*'?'其他航班沿用此设置，特例可单独启停。':'本特例覆盖相同单岗位或组合的系列、通用设置；停用不回退，删除恢复继承。'}单岗位与双岗位组合分别维护。</p>
      <button type="button" class="btn btn-sm btn-outline-danger" data-staffing-delete>${row.flightNo==='*'?'删除此通用设置':'删除此特例（恢复继承）'}</button></div></details>`,{common:form('common'),exceptions:form('exception')})}</section>`;
}

/** Edits configuration only; domain resolves scopes and solver priorities. */
export function bindStaffingPreferences(container:HTMLElement,state:State,modify:(change:(rules:WorkRules)=>void,repaint?:boolean)=>void,root=container):void {
  const roles=flowRoles(state),rows=state.workRules?.staffingPreferences??[],kind=container.dataset.workEditor!;
  container.querySelector<HTMLInputElement>('[data-staffing-balance]')!.onchange=e=>{
    modify(r=>{r.staffingBalanceEnabled=(e.target as HTMLInputElement).checked;if(r.staffingBalanceEnabled&&r.staffingBalanceFlights===undefined)r.staffingBalanceFlights=[];},true);
  };
  container.querySelector<HTMLSelectElement>('[data-staffing-balance-scope]')!.onchange=e=>{
    modify(r=>{r.staffingBalanceFlights=(e.target as HTMLSelectElement).value==='all'?['*']:[];},true);
  };
  container.querySelectorAll<HTMLInputElement>('[data-staffing-balance-flight]').forEach(box=>{
    box.onchange=()=>modify(r=>{const selected=new Set(r.staffingBalanceFlights??[]);if(box.checked)selected.add(box.dataset.staffingBalanceFlight!);else selected.delete(box.dataset.staffingBalanceFlight!);r.staffingBalanceFlights=[...selected].sort();},true);
  });
  const show=(row:StaffingPreference)=>revealRule(root,ruleCardId('staffing-card',kind,identity(row)),true);
  const error=(form:HTMLElement,message:string)=>{const note=form.querySelector<HTMLElement>('[data-staffing-error]')!;note.textContent=message;note.hidden=false;};
  container.querySelectorAll<HTMLElement>('[data-staffing-form]').forEach(form=>{
    form.querySelector<HTMLButtonElement>('button')!.onclick=()=>{
      const scope=form.dataset.staffingForm==='common'?'*':sourceFlightScope(form.querySelector<HTMLInputElement>('[data-staffing-exception-flight]')!.value);
      const first=form.querySelector<HTMLSelectElement>('[data-staffing-first]')!.value;
      const second=form.querySelector<HTMLSelectElement>('[data-staffing-second]')!.value;
      if(!scope||scope==='通用'||(form.dataset.staffingForm==='exception'&&scope==='*')){error(form,'请填写具体航班或航司代码；通用组合请在上方添加。');return;}
      if(!roles.includes(first)||(second&&!roles.includes(second))||first===second){error(form,'请选择优先岗位；搭配岗位可不选，选择时须为不同岗位。');return;}
      const added:StaffingPreference={flightNo:scope,firstRole:first,secondRole:second,enabled:true};
      const existing=rows.find(row=>identity(row)===identity(added));
      if(existing){error(form,'这个航班范围与岗位设置已存在，双岗位顺序对调也属于同一组合。');show(existing);return;}
      modify(r=>{(r.staffingPreferences??=[]).push(added);},true);show(added);
    };
  });
  container.querySelectorAll<HTMLElement>('[data-staffing-rule]').forEach(card=>{
    const index=Number(card.dataset.staffingRule),original=rows[index];
    const change=(fields:Partial<StaffingPreference>)=>{
      const next={...original,...fields};
      if(!next.flightNo||next.flightNo==='通用'||(original.flightNo!=='*'&&next.flightNo==='*')){alert('航班特例请填写具体航班或航司代码。');return false;}
      if(!next.firstRole||next.firstRole===next.secondRole){alert('请选择优先岗位；搭配岗位可不选，选择时须为不同岗位。');return false;}
      if(rows.some((row,i)=>i!==index&&identity(row)===identity(next))){alert('这个航班范围与岗位设置已存在，请修改已有条目。');return false;}
      modify(r=>{r.staffingPreferences![index]=next;},true);show(next);return true;
    };
    const scope=card.querySelector<HTMLInputElement>('[data-staffing-scope]');
    if(scope)scope.onchange=()=>{if(!change({flightNo:sourceFlightScope(scope.value)}))scope.value=original.flightNo;};
    for(const [selector,field] of [['[data-staffing-first]','firstRole'],['[data-staffing-second]','secondRole']] as const){
      const select=card.querySelector<HTMLSelectElement>(selector)!;
      select.onchange=()=>{if(!change({[field]:select.value}))select.value=original[field];};
    }
    card.querySelector<HTMLInputElement>('[data-staffing-enabled]')!.onchange=e=>{change({enabled:(e.target as HTMLInputElement).checked});};
    card.querySelector<HTMLButtonElement>('[data-staffing-delete]')!.onclick=()=>modify(r=>{r.staffingPreferences!.splice(index,1);},true);
  });
}
