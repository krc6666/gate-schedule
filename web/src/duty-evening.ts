import { html, type State, type DutyRoster } from './workbench-model';

export function dutyEveningHtml(): string {
  return `<fieldset id="duty-evening-settings"><legend>值班人员晚间岗位优先</legend><p class="section-note">当天两名值班人员分别按顺序优先安排到下列航班，先争取两人都有留守岗位，首选排不开时尝试备选。岗位留空表示该航班任意可用岗位，选择岗位则优先安排该岗；不限制晚上几点，不强制包揽所有选项。轮换岗位以至少安排一轮为目标。资格、时间冲突和岗位覆盖仍优先。保存后重新排班生效。</p><datalist id="duty-evening-flights"></datalist><div id="duty-evening-rows"></div><button id="add-duty-evening" type="button" class="btn btn-sm btn-outline-secondary">新增优先项</button></fieldset>`;
}

export function bindDutyEvening(root: HTMLElement, state: State, settings: DutyRoster, changed: () => void): void {
  const container=root.querySelector<HTMLElement>('#duty-evening-rows')!;
  const flights=[...new Set([...state.flightLibrary,...state.flightTemplates,...Object.values(state.weeklyFlightPresets).flat(),...Object.values(state.plans).flatMap(p=>p.day.flights)].map(f=>f.flightNo))];
  root.querySelector('#duty-evening-flights')!.innerHTML=flights.map(f=>`<option value="${html(f)}"></option>`).join('');
  const render=()=>{
    const rows=settings.eveningPreferences??[];
    container.innerHTML=rows.length?rows.map((row,i)=>{
      const roles=[...new Set([...state.configuration.roleConfigs.map(r=>r.roleName),...(row.roleName?[row.roleName]:[])])];
      return `<div class="duty-evening-row" data-duty-evening-row="${i}"><strong>第${i+1}优先</strong><label>航班号<input data-duty-evening-flight list="duty-evening-flights" value="${html(row.flightNo)}" placeholder="选择或填写完整航班号" /></label><label>岗位<select data-duty-evening-role><option value="">任意岗位（仅指定航班）</option>${roles.map(r=>`<option value="${html(r)}" ${r===row.roleName?'selected':''}>${html(r)}</option>`).join('')}</select></label><label><input data-duty-evening-enabled type="checkbox" ${row.enabled?'checked':''} />启用</label><div class="button-row"><button type="button" class="btn btn-sm" data-duty-evening-up ${i===0?'disabled':''} aria-label="第${i+1}项上移">上移</button><button type="button" class="btn btn-sm" data-duty-evening-down ${i===rows.length-1?'disabled':''} aria-label="第${i+1}项下移">下移</button><button type="button" class="btn btn-sm" data-duty-evening-delete aria-label="删除第${i+1}项">删除</button></div></div>`;
    }).join(''):'<p class="section-note">尚未设置，不额外指定值班人员的晚间岗位。</p>';
    container.querySelectorAll<HTMLElement>('[data-duty-evening-row]').forEach(el=>{
      const i=Number(el.dataset.dutyEveningRow),row=rows[i];
      const flight=el.querySelector<HTMLInputElement>('[data-duty-evening-flight]')!;
      flight.onchange=()=>{row.flightNo=flight.value.trim().toUpperCase();flight.value=row.flightNo;changed();};
      const role=el.querySelector<HTMLSelectElement>('[data-duty-evening-role]')!;
      role.onchange=()=>{row.roleName=role.value;changed();};
      const enabled=el.querySelector<HTMLInputElement>('[data-duty-evening-enabled]')!;
      enabled.onchange=()=>{row.enabled=enabled.checked;changed();};
      for(const [selector,delta] of [['up',-1],['down',1]] as const)el.querySelector<HTMLButtonElement>(`[data-duty-evening-${selector}]`)!.onclick=()=>{
        [rows[i],rows[i+delta]]=[rows[i+delta],rows[i]];changed();render();
      };
      el.querySelector<HTMLButtonElement>('[data-duty-evening-delete]')!.onclick=()=>{rows.splice(i,1);changed();render();};
    });
  };
  root.querySelector<HTMLButtonElement>('#add-duty-evening')!.onclick=()=>{
    (settings.eveningPreferences??=[]).push({flightNo:'',roleName:'',enabled:true});changed();render();
    container.querySelector<HTMLInputElement>('[data-duty-evening-row]:last-child input')?.focus();
  };
  render();
}
