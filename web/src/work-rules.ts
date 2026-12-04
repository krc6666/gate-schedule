import {baggageWindowHtml,bindBaggageWindow} from './baggage-window';
import {html,flowRoles,flowRoleOptions as options,flowRoleNotice, type WorkRules, type SeparationGroup, type State, type Day, type Plan} from './workbench-model';
import {forbiddenHandoffsHtml,bindForbiddenHandoffs} from './forbidden-handoffs';
import {staffingPreferencesHtml,bindStaffingPreferences,staffingBalanceScopeLabel} from './staffing-preferences';
import {ruleScopeSections,ruleCardId,revealRule,ruleCategory} from './rule-scope-view';
const empty = (): WorkRules => ({pairs: [], baggage: []});
function legacyEditor(state: State, rules: WorkRules): string {
  const roles = flowRoles(state);
  return `<details class="legacy-work-rules"><summary>高级：旧岗位关系（${rules.pairs.length}项，仍然生效）</summary><div class="table-responsive"><table class="data-table"><thead><tr><th>适用航班</th><th>岗位一</th><th>岗位二</th><th>范围</th><th>是否分人</th><th>操作</th></tr></thead><tbody>${rules.pairs.map((r, i) => `<tr data-work-pair="${i}"><td><input data-work-field="flightNo" value="${html(r.flightNo === '*' ? '通用' : r.flightNo)}" placeholder="通用或CX*" /></td><td><select data-work-field="firstRole">${options(roles, r.firstRole)}</select></td><td><select data-work-field="secondRole">${options(roles, r.secondRole)}</select></td><td><select data-work-field="scope">${Object.entries({'same-flight':'同航班','later-flight':'晚结束航班','after-baggage':'大件完成后'}).map(([k,v])=>`<option value="${k}" ${r.scope===k?'selected':''}>${v}</option>`).join('')}</select></td><td><select data-work-field="mode"><option value="separate" ${r.mode==='separate'?'selected':''}>必须分人</option><option value="sequence" ${r.mode!=='separate'?'selected':''}>按接续优先级安排</option></select></td><td><button type="button" class="btn btn-sm" data-work-delete-pair="${i}">删除</button></td></tr>`).join('') || '<tr><td colspan="6">未设置额外分人要求。</td></tr>'}</tbody></table></div><button type="button" class="btn btn-sm" data-work-add-pair>＋ 增加岗位关系</button></details>`;
}
function editor(state: State, rules: WorkRules, kind: string, plan:Plan|null): string {
  const roles = flowRoles(state);
  const groups = rules.separationGroups ?? [];
  const category=(id:string,title:string,summary:string,body:string)=>ruleCategory(`${id}-${kind}`,title,summary,body,kind==='day');
  const separation=`<section class="separation-settings"><div class="button-row rule-add-actions"><button type="button" class="btn btn-outline-primary" data-group-add>＋ 新增禁止同人集合</button></div><p class="section-note">同一集合内的岗位不能安排同一人。新增集合后填写名称，再添加至少两个岗位；支持移除岗位、删除集合和航班特例。</p>${ruleScopeSections(groups,`separation-${kind}`,(g,i) => `
    <details id="${ruleCardId('separation-card',kind,g.id,g.flightNo)}" class="separation-group rule-card ${g.flightNo==='*'?'is-common':'is-exception'}" data-separation-group="${i}">
      <summary><span class="rule-scope-badge">${html(g.flightNo==='*'?'通用':g.flightNo+' 特例')}</span><strong data-group-name-summary>${html(g.name)}</strong><span data-group-state class="rule-status">${g.enabled?'已启用':'已停用'}</span><span data-rule-path>${g.roles.map(html).join('、')||'尚未添加组内岗位'}</span><span class="chevron" aria-hidden="true">⌄</span></summary><div class="rule-card-body">
      ${flowRoleNotice(roles,g.roles)}
      <div class="separation-fields">
        <label>组名称 <input data-group-name value="${html(g.name)}" /></label>
        ${g.flightNo==='*'?'':`<label>适用航班 <input data-group-scope value="${html(g.flightNo)}" placeholder="CX* / CX937" /></label>`}
        <label><input type="checkbox" data-group-enabled ${g.enabled?'checked':''} ${g.roles.length<2?'disabled':''} />启用同航班分人</label>
      </div>
      <p class="section-note ${g.enabled?'':'inactive-rule-note'}">${g.roles.length<2?'请至少选两个岗位，选满两岗自动启用。':g.enabled?'此集合已启用：组内任意两个岗位均不能同人；接机与登机放在同一组也会禁止相互接续。':'此集合已停用，当前不会禁止人员重复。点击“启用此集合”，保存配置后重新排班。'}${g.flightNo!=='*'?' 此项覆盖同组通用/系列设置；关闭不回退，删除后恢复继承。':''}</p>
      <div class="separation-roles">${g.roles.map((role,j)=>`<div data-group-role-row="${j}"><label>组内岗位 <select data-group-role>${options(roles.filter(r=>r===role||!g.roles.includes(r)),role)}</select></label><button type="button" class="btn btn-sm" data-group-remove-role="${j}">移除岗位</button></div>`).join('')}</div>
      <div class="button-row">
        ${!g.enabled&&g.roles.length>=2?'<button type="button" class="btn btn-sm btn-primary" data-group-activate>启用此集合</button>':''}
        <button type="button" class="btn btn-sm" data-group-add-role ${roles.every(role=>g.roles.includes(role))?'disabled':''}>＋ 添加岗位</button>
        <button type="button" class="btn btn-sm" data-group-exception ${g.roles.some(role=>!roles.includes(role))?'disabled':''}>＋ 增加航班特例</button>
        <button type="button" class="btn btn-sm btn-outline-danger" data-group-delete>${g.flightNo==='*'?'删除此集合':'删除此特例（恢复继承）'}</button>
        ${groups.filter(r=>r.id===g.id).length>1?'<button type="button" class="btn btn-sm" data-group-delete-all>删除整组（含特例）</button>':''}
      </div>
    </div></details>`)}
    ${kind==='base' && state.groupedWorkRules && rules.pairs.some(r=>r.scope==='same-flight'&&r.mode==='separate')?'<button type="button" class="btn btn-sm" id="convert-work-groups">旧同航班分人规则转为分人组</button><p class="section-note">转换使用已保存配置；有未保存改动时，请先保存。跨航班及兼任许可仍保留在高级区。</p>':''}
    </section>`;
  return `<div data-work-editor="${kind}">
    ${category('baggage-rules','大件保障',rules.baggageEnabled===false?'已关闭 · 可手动填人并计轮次':rules.baggageWindow?(rules.baggageWindow.handoffMode==='flexible'?'共享大件池 · 按接续灵活交接':'按保障时段固定轮换'):'沿用基础轮换设置',baggageWindowHtml(state,rules,(kind==='day'||!plan?.day.workRulesOverride)?plan?.baggageRulePreview:undefined))}
    ${category('separation-rules','禁止同人集合',`${groups.length} 项 · ${groups.filter(g=>g.enabled).length} 项启用`,separation)}
    ${category('forbidden-rules','禁止衔接',`${rules.forbiddenHandoffs?.length??0} 项 · ${rules.forbiddenHandoffs?.filter(r=>r.enabled).length??0} 项启用`,forbiddenHandoffsHtml(state,rules,kind))}
    ${category('staffing-rules','优先分人',`${rules.staffingBalanceEnabled?'通用分担已启用 · '+staffingBalanceScopeLabel(rules):'通用分担未启用'} · ${rules.staffingPreferences?.length??0} 项岗位偏好 · ${rules.staffingPreferences?.filter(r=>r.enabled).length??0} 项启用 · 缺人允许兼任`,staffingPreferencesHtml(state,rules,kind))}
    ${category('compact-work-rules','工作安排紧凑',rules.compactWorkEnabled?'已启用 · 重新排班后生效':'未启用 · 默认关闭',`<label class="switch-label"><input type="checkbox" data-compact-work ${rules.compactWorkEnabled?'checked':''} />尽量紧凑安排工作，减少长时间空等</label><p class="section-note">适用于普通全天人员。先满足岗位覆盖、资格、固定安排、半休已选航班及原有接续、分担、轮换和均衡偏好，再尽量缩短最长个人首末工作跨度、总跨度和中间空等，按明确工作时间的真实分钟计算。保持每人的任务数和航班数，不靠多塞工作填空档。</p><p class="section-note">默认关闭；保存后重新排班生效，已有班表和正式历史不自动改写。未明确工作时间的任务及其承担人员保持原安排，不能据此保证所有人连续工作或都能早下班。</p>`)}
    ${category('work-relation-rules','其他岗位关系',`${rules.pairs.length} 项旧关系 · 高级维护`,`${kind==='base'?'<button id="load-confirmed-work-rules" type="button" class="btn btn-sm btn-outline-secondary">载入已确认规则</button>':''}${legacyEditor(state,rules)}`)}
    </div>`;
}
export function workRulesHtml(state: State, day: Day | null, plan: Plan | null): string {
  const current = state.workRules ?? empty();
  return `${day?.workRulesOverride?'<p class="inactive-rule-note" role="status">当天独立规则已开启：下方长期大件、集合、禁止衔接、优先分人和紧凑设置不会用于当天排班，请编辑“当天临时例外”或关闭当天独立规则。</p>':''}${editor(state,current,'base',plan)}${day ? ruleCategory('day-work-relations','当天临时例外',day.workRulesOverride?'已开启，覆盖长期大件、集合、禁止、优先分人和紧凑设置':'未开启 · 沿用长期规则',`<label class="switch-label"><input id="day-work-override" type="checkbox" ${day.workRulesOverride?'checked':''} />仅当天使用独立大件、分人、禁止衔接、优先分人和紧凑设置</label>${day.workRulesOverride?editor(state,day.workRules??current,'day',plan):''}`):''}`;
}
export function bindWorkRules(root: HTMLElement, state: State, day: Day | null, onRules: (rules: WorkRules) => void, onDay: () => void, render: () => void, savedRules = state.workRules): void {
  let base = structuredClone(state.workRules ?? empty());
  const modify = (kind: string, fn: (r: WorkRules) => void, repaint = false) => {
    const next = structuredClone(kind==='day' ? day?.workRules ?? base : base); fn(next);
    if(kind==='day' && day){day.workRules=next;onDay();}else{base=next;onRules(next);}
    const convert = root.querySelector<HTMLButtonElement>('#convert-work-groups');
    if(convert)convert.disabled=JSON.stringify(base)!==JSON.stringify(savedRules);
    if(repaint)render();
  };
  const convert = root.querySelector<HTMLButtonElement>('#convert-work-groups');
  if(convert){
    convert.disabled=JSON.stringify(base)!==JSON.stringify(savedRules);
    convert.onclick=()=>{
      if(!state.groupedWorkRules || JSON.stringify(base)!==JSON.stringify(savedRules))return;
      onRules(structuredClone(state.groupedWorkRules));render();
    };
  }
  root.querySelector<HTMLButtonElement>('#load-confirmed-work-rules')?.addEventListener('click', () => {
    if(!confirm('载入已确认的岗位分人规则？保存并重新排班后生效，原正式保留。'))return;
    const next=structuredClone(state.suggestedWorkRules??empty());
    if('baggageWindow' in base)next.baggageWindow=structuredClone(base.baggageWindow);
    if('baggageEnabled' in base)next.baggageEnabled=base.baggageEnabled;
    if('staffingPreferences' in base)next.staffingPreferences=structuredClone(base.staffingPreferences);
    if('staffingBalanceEnabled' in base)next.staffingBalanceEnabled=base.staffingBalanceEnabled;
    if('compactWorkEnabled' in base)next.compactWorkEnabled=base.compactWorkEnabled;
    if('staffingBalanceFlights' in base)next.staffingBalanceFlights=structuredClone(base.staffingBalanceFlights);
    onRules(next);render();
  });
  root.querySelector<HTMLInputElement>('#day-work-override')?.addEventListener('change', e => {
    if(!day)return;day.workRulesOverride=(e.target as HTMLInputElement).checked;day.workRules=structuredClone(base);onDay();render();
  });
  root.querySelectorAll<HTMLElement>('[data-work-editor]').forEach(container => {
    const kind=container.dataset.workEditor!;
    container.querySelector<HTMLInputElement>('[data-compact-work]')!.onchange=e=>modify(kind,r=>{r.compactWorkEnabled=(e.target as HTMLInputElement).checked;},true);
    bindBaggageWindow(container,state,(fn,repaint)=>modify(kind,fn,repaint));
    bindForbiddenHandoffs(container,{...state,workRules:kind==='day'?day?.workRules:base},(fn,repaint)=>modify(kind,fn,repaint),root);
    bindStaffingPreferences(container,{...state,workRules:kind==='day'?day?.workRules:base},(fn,repaint)=>modify(kind,fn,repaint),root);
    const showGroup=(g:SeparationGroup,focus=false)=>revealRule(root,ruleCardId('separation-card',kind,g.id,g.flightNo),focus);
    const changeGroup=(index:number, fn:(g:SeparationGroup,r:WorkRules)=>void, repaint=false)=>{
      let edited:SeparationGroup;
      modify(kind,r=>{edited=r.separationGroups![index];fn(edited,r);},repaint);
      if(repaint)showGroup(edited!);
    };
    container.querySelector<HTMLButtonElement>('[data-group-add]')!.onclick=()=>{
      const added={id:crypto.randomUUID(),name:'新禁止同人集合',flightNo:'*',roles:[],enabled:false};
      modify(kind,r=>{(r.separationGroups??=[]).push(added);},true);
      showGroup(added,true);
    };
    container.querySelectorAll<HTMLElement>('[data-separation-group]').forEach(card=>{
      const i=Number(card.dataset.separationGroup);
      card.querySelector<HTMLInputElement>('[data-group-name]')!.onchange=e=>{
        const name=(e.target as HTMLInputElement).value.trim();
        changeGroup(i,g=>{g.name=name;});
        card.querySelector<HTMLElement>('[data-group-name-summary]')!.textContent=name;
      };
      const scopeInput=card.querySelector<HTMLInputElement>('[data-group-scope]');
      if(scopeInput)scopeInput.onchange=e=>changeGroup(i,g=>{const v=(e.target as HTMLInputElement).value.trim().toUpperCase();g.flightNo=v==='通用'?'*':v;},true);
      card.querySelector<HTMLInputElement>('[data-group-enabled]')!.onchange=e=>changeGroup(i,g=>{g.enabled=(e.target as HTMLInputElement).checked;},true);
      card.querySelector<HTMLButtonElement>('[data-group-activate]')?.addEventListener('click',()=>changeGroup(i,g=>{g.enabled=true;},true));
      card.querySelectorAll<HTMLSelectElement>('[data-group-role]').forEach((select,j)=>select.onchange=()=>changeGroup(i,g=>{g.roles[j]=select.value;},true));
      card.querySelectorAll<HTMLButtonElement>('[data-group-remove-role]').forEach(b=>b.onclick=()=>changeGroup(i,g=>{
        g.roles.splice(Number(b.dataset.groupRemoveRole),1);if(g.roles.length<2)g.enabled=false;
      },true));
      card.querySelector<HTMLButtonElement>('[data-group-add-role]')!.onclick=()=>changeGroup(i,g=>{
        const next=flowRoles(state).find(r=>!g.roles.includes(r));
        if(next){const count=g.roles.length;g.roles.push(next);if(count<2&&g.roles.length>=2)g.enabled=true;}
      },true);
      card.querySelector<HTMLButtonElement>('[data-group-exception]')!.onclick=()=>changeGroup(i,(g,r)=>{
        if(g.roles.some(role=>!flowRoles(state).includes(role)))return;
        const flight=prompt('输入航班特例：如 CX* 或 CX937。同组具体航班优先，其次最长系列，最后通用。','CX*')?.trim();
        if(!flight)return;
        const scope=flight==='通用'?'*':flight;
        if(r.separationGroups!.some(row=>row.id===g.id&&row.flightNo===scope)){alert('同组已存在此航班范围，请直接修改对应设置。');return;}
        const details=container.querySelector<HTMLDetailsElement>(`#separation-${kind}-exceptions`);if(details)details.open=true;
        r.separationGroups!.push({...structuredClone(g),flightNo:scope});
        queueMicrotask(()=>showGroup({...g,flightNo:scope},true));
      },true);
      card.querySelector<HTMLButtonElement>('[data-group-delete]')!.onclick=()=>modify(kind,r=>{r.separationGroups!.splice(i,1);},true);
      card.querySelector<HTMLButtonElement>('[data-group-delete-all]')?.addEventListener('click',()=>{
        if(confirm('删除整组及其所有航班特例？保存并重新排班后生效。'))changeGroup(i,(g,r)=>{r.separationGroups=r.separationGroups!.filter(row=>row.id!==g.id);},true);
      });
    });
    container.querySelectorAll<HTMLElement>('[data-work-pair]').forEach(row => {
      const index=Number(row.dataset.workPair);
      row.querySelectorAll<HTMLInputElement|HTMLSelectElement>('[data-work-field]').forEach(input=>input.onchange=()=>modify(kind, rules=>{
        const key=input.dataset.workField!;Object.assign(rules.pairs[index],{[key]:key==='flightNo'&&input.value==='通用'?'*':input.value});
      }));
    });
    container.querySelector<HTMLButtonElement>('[data-work-add-pair]')!.onclick=()=>modify(kind, rules=>{
      const roles=flowRoles(state);if(roles.length<2)return;
      rules.pairs.push({flightNo:'*',firstRole:roles[0],secondRole:roles[1],scope:'same-flight',mode:'separate'});
    },true);
    container.querySelectorAll<HTMLButtonElement>('[data-work-delete-pair]').forEach(b=>b.onclick=()=>modify(kind,r=>{r.pairs.splice(Number(b.dataset.workDeletePair),1);},true));
  });
}
