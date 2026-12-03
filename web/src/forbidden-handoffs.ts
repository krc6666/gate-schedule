import {flowRoles,flowRoleOptions as options,flowRoleNotice,flowFlightScopes,html, type WorkRules, type State, type ForbiddenHandoff, type FlowFlightScope} from './workbench-model';
import {ruleScopeSections,ruleCardId,revealRule} from './rule-scope-view';
import {sourceFlightScope} from './flight-scope-input';

const scopes=flowFlightScopes;

/** Edit a selection in one flight scope; other scopes and saved legacy roles stay intact. */
export function selectForbiddenTargets(row:ForbiddenHandoff,roles:string[],scope:FlowFlightScope,selection:'all'|'clear'|{role:string;checked:boolean}):void {
  const wasEmpty=!row.targets.length;
  const allowed=roles.filter(role=>role!==row.sourceRole||scope!=='same-flight');
  if(selection==='clear')row.targets=row.targets.filter(t=>t.flightScope!==scope);
  else if(selection==='all'){
    for(const role of allowed)if(!row.targets.some(t=>t.role===role&&t.flightScope===scope))row.targets.push({role,flightScope:scope});
  }else if(allowed.includes(selection.role)){
    row.targets=row.targets.filter(t=>t.role!==selection.role||t.flightScope!==scope);
    if(selection.checked)row.targets.push({role:selection.role,flightScope:scope});
  }
  if(!row.targets.length)row.enabled=false;
  else if(wasEmpty)row.enabled=true;
}

export function forbiddenHandoffsHtml(state:State,rules:WorkRules,kind='base'):string {
  const roles=flowRoles(state);
  return `<section class="forbidden-handoffs">
    <p class="section-note">明确指定哪些岗位不能由同一人接续承担。禁止优先于接续兼职，即使绕经其他岗位也不能规避。本航班、重叠时段中较早或较晚结束的航班分别设置；共享大件池在池内重叠航班中比较，普通岗位相对来源航班比较。修改后保存配置并重新排班。</p>
    ${ruleScopeSections(rules.forbiddenHandoffs??[],`forbidden-${kind}`, (row,i)=>`<details id="${ruleCardId('forbidden-card',kind,row.flightNo,row.sourceRole)}" class="flow-rule rule-card ${row.flightNo==='*'?'is-common':'is-exception'}" data-forbidden-rule="${i}">
      <summary><span class="rule-scope-badge">${row.flightNo==='*'?'通用':html(row.flightNo)+' 特例'}</span><strong>${html(row.sourceRole)}</strong><span class="rule-status">${row.enabled?'已启用':'已停用'}</span><span data-rule-path>${row.targets.length?'禁止接续：'+row.targets.map(t=>`${html(t.role)}（${scopes[t.flightScope]}）`).join('、'):'尚未添加禁止目标'}</span><span class="chevron" aria-hidden="true">⌄</span></summary><div class="rule-card-body">
      ${flowRoleNotice(roles,[row.sourceRole,...row.targets.map(target=>target.role)])}
      ${sourceFlightScope(row.flightNo)!==row.flightNo?`<p class="inactive-rule-note" data-forbidden-old-scope>旧值“${html(row.flightNo)}”只按原编号匹配。若要覆盖该航司，请将来源航班改为“${html(sourceFlightScope(row.flightNo))}”，保存配置后重新排班。</p>`:""}
      <div class="form-grid">${row.flightNo==='*'?'':`<label>来源航班<input data-forbidden-scope value="${html(row.flightNo)}" placeholder="如 KE、KE0166 或 KE*" /></label>`}
      <label>来源岗位<select data-forbidden-source>${options(roles,row.sourceRole)}</select></label>
      <label class="switch-label"><input type="checkbox" data-forbidden-enabled ${row.enabled?'checked':''} ${row.targets.length?'':'disabled'}/>启用禁止衔接</label></div>
      <p class="section-note">勾选要禁止接续的目标岗位，可多选。“全选”和“清空”只作用于所在航班范围；本航班不能选择来源岗位自身。</p>
      <div class="forbidden-picker">${Object.entries(scopes).map(([scope,title])=>{
        const selected=row.targets.filter(t=>t.flightScope===scope);
        const legacy=[...new Set(selected.map(t=>t.role).filter(role=>!roles.includes(role)))];
        const selectable=roles.filter(role=>role!==row.sourceRole||scope!=='same-flight');
        return `<details id="${ruleCardId('forbidden-picker',kind,row.flightNo,row.sourceRole,scope)}" class="forbidden-scope-picker" data-forbidden-picker="${scope}"><summary><strong>${title}</strong><span>选择岗位 · 已选 ${selected.length} 项</span><span class="chevron" aria-hidden="true">⌄</span></summary><div class="forbidden-picker-body"><div class="button-row"><button type="button" class="btn btn-sm" data-forbidden-select-all="${scope}" ${selectable.every(role=>selected.some(t=>t.role===role))?'disabled':''}>全选</button><button type="button" class="btn btn-sm" data-forbidden-clear="${scope}" ${selected.length?'':'disabled'}>清空</button></div><div class="forbidden-role-choices">${[...roles,...legacy].map(role=>{
          const unavailable=!roles.includes(role)||(role===row.sourceRole&&scope==='same-flight');
          return `<label class="${unavailable?'is-unavailable ':''}${selected.some(t=>t.role===role)?'is-selected':''}"><input type="checkbox" data-forbidden-role="${html(role)}" data-forbidden-flight-scope="${scope}" aria-label="${html(title)} 禁止接续 ${html(role)}" ${selected.some(t=>t.role===role)?'checked':''} ${unavailable?'disabled':''}/><span>${html(role)}${legacy.includes(role)?'（旧岗位）':''}</span></label>`;
        }).join('')}</div></div></details>`;
      }).join('')}</div>
      <div class="button-row"><button type="button" class="btn btn-sm" data-forbidden-clear-all ${row.targets.length?'':'disabled'}>清空全部禁止目标</button>
      <button type="button" class="btn btn-sm btn-outline-danger" data-forbidden-delete>${row.flightNo==='*'?'删除此禁止衔接':'删除特例，恢复继承'}</button></div>
      ${row.flightNo==='*'?'':'<p class="section-note">特例替换此来源的全部通用目标；关闭不回退，删除恢复继承。</p>'}
    </div></details>`,{
      common:'<div class="button-row rule-add-actions"><button type="button" class="btn btn-outline-primary" data-forbidden-add-rule>＋ 增加通用规则</button></div>',
      exceptions:`<details id="forbidden-${kind}-add-exception" class="forbidden-exception-add"><summary>＋ 增加航班特例</summary><div class="forbidden-exception-form"><label>来源航班<input data-forbidden-exception-flight placeholder="如 KE、KE0166 或 KE*" /></label><label>来源岗位<select data-forbidden-exception-source><option value="">请选择来源岗位</option>${options(roles,'')}</select></label><button type="button" class="btn btn-sm" data-forbidden-add-exception ${roles.length?'':'disabled'}>添加特例</button><p class="section-note">可输入航司代码 KE（保存为 KE*）、完整航班号 KE0166 或显式系列 KE*。添加后沿用该岗位的通用设置，再单独调整。</p><p class="forbidden-exception-error" data-forbidden-exception-error role="status" hidden></p></div></details>`,
    })}
    </section>`;
}

/** Owns only editing; domain owns the meaning and final legality. */
export function bindForbiddenHandoffs(container:HTMLElement,state:State,modify:(change:(rules:WorkRules)=>void,repaint?:boolean)=>void,root=container):void {
  const roles=flowRoles(state);
  const kind=container.dataset.workEditor!;
  const show=(row:ForbiddenHandoff,focus=false)=>revealRule(root,ruleCardId('forbidden-card',kind,row.flightNo,row.sourceRole),focus);
  const change=(i:number,fn:(row:ForbiddenHandoff,rules:WorkRules)=>void,repaint=true)=>{
    let edited:ForbiddenHandoff;
    modify(r=>{edited=r.forbiddenHandoffs![i];fn(edited,r);},repaint);
    if(repaint)show(edited!);
  };
  const add=container.querySelector<HTMLButtonElement>('[data-forbidden-add-rule]')!;
  add.disabled=!roles.some(role=>!(state.workRules?.forbiddenHandoffs??[]).some(row=>row.flightNo==='*'&&row.sourceRole===role));
  add.onclick=()=>{
    let added:ForbiddenHandoff|undefined;
    modify(r=>{
    const current=r.forbiddenHandoffs??=[];
    const role=roles.find(role=>!current.some(row=>row.flightNo==='*'&&row.sourceRole===role));
    if(role){added={flightNo:'*',sourceRole:role,targets:[],enabled:false};current.push(added);}
    },true);
    if(added)show(added,true);
  };
  container.querySelector<HTMLButtonElement>('[data-forbidden-add-exception]')!.onclick=()=>{
    const flight=container.querySelector<HTMLInputElement>('[data-forbidden-exception-flight]')!;
    const source=container.querySelector<HTMLSelectElement>('[data-forbidden-exception-source]')!;
    const message=container.querySelector<HTMLElement>('[data-forbidden-exception-error]')!;
    const scope=sourceFlightScope(flight.value),role=source.value;
    const reject=(text:string,input:HTMLElement)=>{message.textContent=text;message.hidden=false;input.focus();};
    if(!scope||scope==='*'||scope==='通用'){reject('请填写具体航班或航班系列；通用规则请在上方通用设置中新增。',flight);return;}
    if(!roles.includes(role)){reject('请选择来源岗位。',source);return;}
    const rows=state.workRules?.forbiddenHandoffs??[];
    const existing=rows.find(row=>row.flightNo===scope&&row.sourceRole===role);
    if(existing){reject('该航班与来源岗位已有特例，请直接修改已有条目。',flight);show(existing,true);return;}
    const common=rows.find(row=>row.flightNo==='*'&&row.sourceRole===role);
    if(common?.targets.some(target=>!roles.includes(target.role))){reject('通用设置含目录外旧岗位，请先核对通用设置后再添加特例。',source);return;}
    const added:ForbiddenHandoff=common?{...structuredClone(common),flightNo:scope}:{flightNo:scope,sourceRole:role,targets:[],enabled:false};
    modify(r=>{(r.forbiddenHandoffs??=[]).push(added);},true);
    show(added,true);
  };
  container.querySelectorAll<HTMLElement>('[data-forbidden-rule]').forEach(card=>{
    const i=Number(card.dataset.forbiddenRule);
    const scopeInput=card.querySelector<HTMLInputElement>('[data-forbidden-scope]');
    if(scopeInput)scopeInput.onchange=e=>change(i,row=>{
      const input=e.target as HTMLInputElement,v=sourceFlightScope(input.value);
      if(!v||v==='*'||v==='通用'){alert('航班特例请填写具体航班或航班系列；通用规则请在通用设置中维护。');return;}
      const existing=(state.workRules?.forbiddenHandoffs??[]).find((other,index)=>index!==i&&other.flightNo===v&&other.sourceRole===row.sourceRole);
      if(existing){alert('该航班与来源岗位已有特例，请直接修改已有条目。');return;}
      row.flightNo=v;
    });
    card.querySelector<HTMLSelectElement>('[data-forbidden-source]')!.onchange=e=>change(i,row=>{
      row.sourceRole=(e.target as HTMLSelectElement).value;row.targets=row.targets.filter(t=>t.role!==row.sourceRole||t.flightScope!=='same-flight');
      if(!row.targets.length)row.enabled=false;
    });
    card.querySelector<HTMLInputElement>('[data-forbidden-enabled]')!.onchange=e=>change(i,row=>{row.enabled=(e.target as HTMLInputElement).checked;});
    card.querySelectorAll<HTMLInputElement>('[data-forbidden-role]').forEach(input=>input.onchange=()=>change(i,row=>{
      selectForbiddenTargets(row,roles,input.dataset.forbiddenFlightScope as FlowFlightScope,{role:input.dataset.forbiddenRole!,checked:input.checked});
    }));
    card.querySelectorAll<HTMLButtonElement>('[data-forbidden-select-all]').forEach(button=>button.onclick=()=>change(i,row=>{
      selectForbiddenTargets(row,roles,button.dataset.forbiddenSelectAll as FlowFlightScope,'all');
    }));
    card.querySelectorAll<HTMLButtonElement>('[data-forbidden-clear]').forEach(button=>button.onclick=()=>change(i,row=>{
      selectForbiddenTargets(row,roles,button.dataset.forbiddenClear as FlowFlightScope,'clear');
    }));
    card.querySelector<HTMLButtonElement>('[data-forbidden-clear-all]')!.onclick=()=>change(i,row=>{row.targets=[];row.enabled=false;});
    card.querySelector<HTMLButtonElement>('[data-forbidden-delete]')!.onclick=()=>modify(r=>{r.forbiddenHandoffs!.splice(i,1);},true);
  });
}
