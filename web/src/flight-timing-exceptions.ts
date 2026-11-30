import {html, type State} from './workbench-model';
import type {RoleTimingDraft, RoleTimingInput} from './role-timing-draft';

const identity=(role:string, flight:string)=>JSON.stringify([role,flight]);

function entries(state:State, draft:RoleTimingDraft) {
  const rows=new Map<string,RoleTimingInput>();
  for(const role of state.configuration.roleConfigs)for(const [flightNo,rule] of Object.entries(role.flightTimings ?? {})){
    rows.set(identity(role.roleName,flightNo),{roleName:role.roleName,flightNo,start:String(rule?.offsetMinutes ?? 0),end:rule ? String(rule.offsetMinutes+rule.durationMinutes) : ''});
  }
  for(const [key,input] of draft)if(input.flightNo){
    if(input.inherit)rows.delete(key);else rows.set(key,input);
  }
  return rows;
}

function content(state:State,draft:RoleTimingDraft):string {
  const rows=entries(state,draft);
  return `<details id="flight-timing-exception-details" ${rows.size || [...draft.values()].some(r=>r.flightNo) ? 'open' : ''}><summary><strong>航班特例</strong><small>${rows.size} 条 · 未设置的岗位继承通用时间</small></summary>
    <p class="section-note">填写完整航班号后选择岗位，只覆盖这一航班的这一岗位，各日期均适用。开始默认0，结束留空表示完整航班保障时间；删除特例才恢复通用设置。修改后统一点击下方“保存岗位时间”，再载入当天基础配置并重新排班。</p>
    <div class="button-row"><label>航班号 <input id="flight-timing-number" list="flight-timing-numbers" placeholder="如 CX937" aria-label="岗位时间特例航班号" /></label><label>岗位 <select id="flight-timing-role" aria-label="岗位时间特例岗位"><option value="">请选择岗位</option>${state.configuration.roleConfigs.filter(r=>r.roleName!=='大件行李拦截').map(r=>`<option value="${html(r.roleName)}">${html(r.roleName)}</option>`).join('')}</select></label><button type="button" id="add-flight-timing" class="btn btn-outline-secondary">＋ 增加航班特例</button></div>
    <datalist id="flight-timing-numbers">${(state.flightLibrary ?? []).map(f=>`<option value="${html(f.flightNo)}"></option>`).join('')}</datalist><p id="flight-timing-feedback" class="section-note" role="status"></p>
    <div class="table-responsive"><table class="data-table role-timing-table"><thead><tr><th>航班 / 岗位</th><th>开始偏移（分钟）</th><th>结束偏移（分钟）</th><th>操作</th></tr></thead><tbody>${[...rows].map(([key,input])=>{
      const legacy=state.configuration.roleConfigs.find(r=>r.roleName===input.roleName)?.flightTimings?.[input.flightNo!]?.anchor==='departure' && !draft.has(key);
      return `<tr data-flight-timing-row="${html(key)}"><th>${html(input.flightNo)} / ${html(input.roleName)}${legacy?'<small class="text-muted">旧设置以起飞为基准，修改后按保障开始。</small>':''}</th><td data-label="开始偏移（分钟）"><input type="number" step="1" class="number-input" data-flight-timing-start value="${html(input.start)}" aria-label="${html(input.flightNo)} ${html(input.roleName)} 开始偏移" /></td><td data-label="结束偏移（分钟）"><input type="number" step="1" class="number-input" data-flight-timing-end value="${html(input.end)}" placeholder="完整航班时间" aria-label="${html(input.flightNo)} ${html(input.roleName)} 结束偏移" /></td><td><button type="button" class="btn btn-sm btn-outline-danger" data-delete-flight-timing>删除特例</button></td></tr>`;
    }).join('') || '<tr><td colspan="4">暂无航班特例，所有航班沿用通用设置。</td></tr>'}</tbody></table></div></details>`;
}

export function flightTimingExceptions(state:State,draft:RoleTimingDraft):string {
  return `<div id="flight-timing-exceptions">${content(state,draft)}</div>`;
}

export function bindFlightTimingExceptions(root:HTMLElement,state:State,timing?:{draft:RoleTimingDraft;changed:()=>void}):void {
  const container=root.querySelector<HTMLElement>('#flight-timing-exceptions');
  if(!container || !timing)return;
  const {draft}=timing;
  const changed=()=>{
    root.querySelector('#role-timings-status')!.textContent=draft.size ? '有未保存的岗位时间' : '岗位时间已保存';
    timing.changed();
  };
  const redraw=()=>{container.innerHTML=content(state,draft);bindFlightTimingExceptions(root,state,timing);changed();};
  container.querySelector<HTMLButtonElement>('#add-flight-timing')!.onclick=()=>{
    const flight=container.querySelector<HTMLInputElement>('#flight-timing-number')!.value.replace(/\s/g,'').toUpperCase();
    const role=container.querySelector<HTMLSelectElement>('#flight-timing-role')!.value;
    const feedback=container.querySelector<HTMLElement>('#flight-timing-feedback')!;
    if(!flight || flight.includes('*') || !role){feedback.textContent='请填写完整航班号并选择岗位，不支持通用或系列。';return;}
    const key=identity(role,flight);
    if(entries(state,draft).has(key)){feedback.textContent='该航班与岗位已有特例，请直接修改下方对应行。';return;}
    const base=state.configuration.roleConfigs.find(r=>r.roleName===role)!.relativeTiming;
    draft.set(key,{roleName:role,flightNo:flight,start:String(base?.anchor==='arrival' ? base.offsetMinutes : 0),end:base?.anchor==='arrival' ? String(base.offsetMinutes+base.durationMinutes) : ''});
    redraw();
    container.querySelector<HTMLDetailsElement>('details')!.open=true;
    container.querySelector<HTMLInputElement>(`[data-flight-timing-row="${CSS.escape(key)}"] [data-flight-timing-end]`)?.focus();
  };
  container.querySelectorAll<HTMLElement>('[data-flight-timing-row]').forEach(row=>{
    const key=row.dataset.flightTimingRow!, input=entries(state,draft).get(key)!;
    const start=row.querySelector<HTMLInputElement>('[data-flight-timing-start]')!,end=row.querySelector<HTMLInputElement>('[data-flight-timing-end]')!;
    const remember=()=>{draft.set(key,{...input,start:start.value,end:end.value});changed();};
    start.oninput=start.onchange=end.oninput=end.onchange=remember;
    row.querySelector<HTMLButtonElement>('[data-delete-flight-timing]')!.onclick=()=>{
      const role=state.configuration.roleConfigs.find(r=>r.roleName===input.roleName)!;
      if(Object.hasOwn(role.flightTimings ?? {},input.flightNo!))draft.set(key,{...input,inherit:true});
      else draft.delete(key);
      redraw();
    };
  });
}
