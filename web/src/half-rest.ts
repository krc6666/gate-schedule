import {html, type Attendance, type Day, type HalfRest, type State} from './workbench-model';

export const halfRestLabel = (mode: string | null | undefined) => mode === 'selected-flights' ? '按航班选择' : mode === 'late-start' ? '上午半休' : mode === 'early-finish' ? '下午半休' : '不半休';
export const halfRestDescription = (entry: {halfRest?: HalfRest; workFlightNos?: string[]}) => entry.halfRest === 'selected-flights' ? `勾选航班：${entry.workFlightNos?.join('、') || '未选择'}` : halfRestLabel(entry.halfRest);

export function setHalfRest(entry: Attendance, mode: HalfRest): void {
  entry.halfRest = mode;
  if (mode === 'selected-flights') entry.workFlightNos ??= [];
  else delete entry.workFlightNos;
}

// Shared by the preparation dialog and daily attendance editor.
export function workFlightSelector(day: Day, entry: Attendance, selected?: Set<string>, teamLeader = false): string {
  const flights = day.flights.filter(f => !selected || selected.has(f.id));
  return `<div class="work-flight-selector" data-work-flight-panel="${html(entry.memberName)}" data-team-leader="${teamLeader}" ${entry.halfRest ? '' : 'hidden'}><small data-retired-half-rest ${entry.halfRest && entry.halfRest !== 'selected-flights' ? '' : 'hidden'}>旧半休方式已取消，请重新勾选要上班的航班或取消半休。</small><span>勾选要上班的航班（每班必须安排岗位）</span><div class="button-row"><button type="button" class="btn btn-sm btn-outline-secondary" data-work-flight-all="${html(entry.memberName)}">全选</button><button type="button" class="btn btn-sm btn-outline-secondary" data-work-flight-clear="${html(entry.memberName)}">清空</button></div><div class="work-flight-options">${flights.map(f => `<label><input type="checkbox" data-work-flight-person="${html(entry.memberName)}" data-work-flight-no="${html(f.flightNo)}" ${entry.workFlightNos?.includes(f.flightNo) ? 'checked' : ''} ${entry.participating ? '' : 'disabled'} /><span>${html(f.flightNo)}<small>${html(f.windowStart)}—${html(f.windowEnd)}</small></span></label>`).join('') || '<small>请先选择当天航班。</small>'}</div><small data-work-flight-summary>${html(entry.workFlightNos?.filter(n=>flights.some(f=>f.flightNo===n)).join('、') || (teamLeader ? '未选择，分队长允许零航班' : '请至少勾选一个航班；普通人员每天至少一班'))}</small></div>`;
}

export function bindWorkFlights(root: HTMLElement, day: Day, changed: () => void = () => {}): void {
  root.querySelectorAll<HTMLInputElement>('[data-work-flight-person]').forEach(input => input.onchange = () => {
    const entry = day.memberAvailability.find(a => a.memberName === input.dataset.workFlightPerson);
    if (!entry?.participating || !entry.halfRest) return;
    setHalfRest(entry,'selected-flights');
    const choices = [...root.querySelectorAll<HTMLInputElement>('[data-work-flight-person]')].filter(i => i.dataset.workFlightPerson === entry.memberName);
    entry.workFlightNos = choices.filter(i=>i.checked).map(i=>i.dataset.workFlightNo!);
    syncHalfRest(root, day); changed();
  });
  root.querySelectorAll<HTMLButtonElement>('[data-work-flight-all],[data-work-flight-clear]').forEach(button => button.onclick = () => {
    const entry = day.memberAvailability.find(a=>a.memberName === (button.dataset.workFlightAll ?? button.dataset.workFlightClear));
    if (!entry?.participating || !entry.halfRest) return;
    setHalfRest(entry,'selected-flights');
    entry.workFlightNos = button.dataset.workFlightAll !== undefined ? [...root.querySelectorAll<HTMLInputElement>('[data-work-flight-person]')].filter(i=>i.dataset.workFlightPerson===entry.memberName).map(i=>i.dataset.workFlightNo!) : [];
    syncHalfRest(root, day); changed();
  });
}

export function halfRestSummary(day: Day, selected?: Set<string>): string {
  const flights = day.flights.filter(f=>!selected || selected.has(f.id));
  return day.memberAvailability.filter(a=>a.participating && a.halfRest).map(a=>
    `${a.memberName}（${a.halfRest === 'selected-flights' ? a.workFlightNos?.filter(n=>flights.some(f=>f.flightNo===n)).join('、') || '未选择航班' : halfRestLabel(a.halfRest)}）`
  ).join('；') || '无半休人员';
}

export function halfRestSelector(day: Day, people: State['people'], selected?: Set<string>, expanded = false): string {
  const candidates = people.filter(p=>p.active && (p.status??'正常')==='正常' && day.roster.includes(p.name));
  const count=day.memberAvailability.filter(a=>a.participating && a.halfRest).length;
  return `<details id="half-rest-selector" class="half-rest-selector" ${expanded ? 'open' : ''}><summary class="btn btn-sm btn-outline-secondary">半休人员 <span data-half-rest-count>${count||''}</span></summary><p data-half-rest-summary class="section-note">${html(halfRestSummary(day,selected))}</p><div class="half-rest-menu" role="group" aria-label="半休人员多选">${candidates.map(p=>{
    const entry=day.memberAvailability.find(a=>a.memberName===p.name) ?? {memberName:p.name,participating:false,availableFrom:null,availableUntil:null};
    return `<div class="half-rest-option"><div class="half-rest-person"><label><input type="checkbox" data-half-rest-person="${html(p.name)}" aria-label="${html(p.name)}设为半休" ${entry.halfRest&&entry.participating?'checked':''} ${entry.participating?'':'disabled'} /><span>${html(p.name)}</span></label><span>按航班选择</span></div>${workFlightSelector(day,entry,selected,!!p.teamLeader)}</div>`;
  }).join('')||'<p>请先选择正常启用的当天人员。</p>'}</div><p class="section-note">每个勾选航班都必须安排至少一个岗位，未勾选航班不排。勾1、2就必须上1、2；勾4、5、6就必须上4、5、6。普通人员至少勾选一班；分队长可不选，但选了也须逐班安排。其他人手不足的岗位允许留空并提示；若勾选航班无法安排，会说明姓名和航班并保留原表。共享岗位覆盖的航班须全部勾选。确认重新排班后生效，取消保留原表。</p></details>`;
}

export function syncHalfRest(root: HTMLElement, day: Day): void {
  root.querySelectorAll<HTMLInputElement>('[data-half-rest-person]').forEach(input=>{
    const entry=day.memberAvailability.find(a=>a.memberName===input.dataset.halfRestPerson);
    input.disabled=!entry?.participating;input.checked=!!(entry?.participating&&entry.halfRest);
  });
  root.querySelectorAll<HTMLElement>('[data-work-flight-panel]').forEach(panel=>{
    const entry=day.memberAvailability.find(a=>a.memberName===panel.dataset.workFlightPanel);
    panel.hidden=!entry?.halfRest;
    panel.querySelector<HTMLElement>('[data-retired-half-rest]')!.hidden=!entry?.halfRest || entry.halfRest==='selected-flights';
    panel.querySelectorAll<HTMLInputElement>('input').forEach(input=>{input.disabled=!entry?.participating;input.checked=entry?.workFlightNos?.includes(input.dataset.workFlightNo!)??false;});
    panel.querySelectorAll<HTMLButtonElement>('button').forEach(button=>button.disabled=!entry?.participating);
    panel.querySelector('[data-work-flight-summary]')!.textContent=entry?.workFlightNos?.filter(n=>[...panel.querySelectorAll<HTMLInputElement>('input')].some(i=>i.dataset.workFlightNo===n)).join('、')||(panel.dataset.teamLeader==='true'?'未选择，分队长允许零航班':'请至少勾选一个航班；普通人员每天至少一班');
  });
  const count=root.querySelector('[data-half-rest-count]');
  if(count)count.textContent=String(day.memberAvailability.filter(a=>a.participating&&a.halfRest).length||'');
  const summary=root.querySelector('[data-half-rest-summary]');
  if(summary) {
    const checks=[...root.querySelectorAll<HTMLInputElement>('[data-prepare-flight]')];
    summary.textContent=halfRestSummary(day,checks.length ? new Set(checks.filter(i=>i.checked).map(i=>i.dataset.prepareFlight!)) : undefined);
  }
}

export function bindHalfRest(root: HTMLElement, day: Day): void {
  bindWorkFlights(root,day);
  root.querySelectorAll<HTMLInputElement>('[data-half-rest-person]').forEach(input=>input.onchange=()=>{
    const name=input.dataset.halfRestPerson;
    const entry=day.memberAvailability.find(a=>a.memberName===name);
    if(!entry?.participating)return;
    setHalfRest(entry,input.checked?'selected-flights':null);
    syncHalfRest(root,day);
  });
}
