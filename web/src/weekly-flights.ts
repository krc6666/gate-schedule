import { html, type State, type Day } from "./workbench-model";
import { weekdayOf } from "./day-preparation";

export const weekdays = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
export function weeklyFlightsHtml(day: Day | null, weekday: string): string {
  return `<details id="weekly-flights" class="workspace-section weekly-presets" open><summary>航班计划</summary><div class="weekday-tabs" role="tablist" aria-label="每周航班">${[1,2,3,4,5,6,0].map(i=>`<button role="tab" data-weekday="${i}" aria-selected="${String(i)===weekday}">${weekdays[i]}</button>`).join("")}</div><select id="weekly-day" aria-label="维护星期" hidden>${weekdays.map((name,i)=>`<option value="${i}" ${String(i)===weekday ? "selected" : ""}>${name}</option>`).join("")}</select><div id="weekly-flight-choices"></div><div class="button-row"><button id="apply-weekly-flights" class="btn btn-outline-primary">${day ? "用于当天排班" : "创建当天排班"}</button><button id="remove-weekly-flights" class="btn btn-outline-secondary">取消此星期预设</button></div><p id="weekly-note" class="section-note" aria-live="polite"></p></details>`;
}
export function bindWeeklyFlights(root: HTMLElement, current: ()=>State, day: Day | null, date: string,
  selection: {weekday: string},
  save: (weekday: string, flights: State["flightTemplates"], remove?: boolean)=>void,
  apply: (flights: State["flightTemplates"])=>void): void {
  const select=root.querySelector<HTMLSelectElement>("#weekly-day"); if (!select) return;
  const catalog=new Map(current().flightTemplates.map(f=>[f.flightNo,f]));
  // Durable templates own future choices; saved days keep their historical numbers and times.
  const renderChoices=()=>{
    selection.weekday=select.value;
    const chosen=current().weeklyFlightPresets?.[select.value] ?? (select.value===weekdayOf(date) ? day?.flights ?? [] : []);
    root.querySelectorAll<HTMLButtonElement>("[data-weekday]").forEach(b=>b.setAttribute("aria-selected",String(b.dataset.weekday===select.value)));
    root.querySelector("#weekly-flight-choices")!.innerHTML=`<div class="weekday-choices flight-cards">${[...catalog.values()].map(f=>`<label class="flight-card"><input type="checkbox" data-weekly-flight="${html(f.flightNo)}" ${chosen.some(t=>t.flightNo===f.flightNo) ? "checked" : ""} /><span><strong>${html(f.flightNo)}</strong><small>${html(f.windowStart)}—${html(f.windowEnd)}</small></span></label>`).join("") || "先在下方新增航班模板，或导入完整配置"}</div>`;
    const note=(count: number)=>{root.querySelector("#weekly-note")!.textContent=`${weekdays[Number(select.value)]} · 已勾选${count}班。勾选后自动保存，可直接切换星期；用于当天排班仍需主动点击。`;};
    note(chosen.filter(f=>catalog.has(f.flightNo)).length);
    const accessAllowed=!root.querySelector<HTMLButtonElement>('#remove-weekly-flights')!.disabled;
    root.querySelectorAll<HTMLInputElement>("[data-weekly-flight]").forEach(input=>{
      input.disabled=!accessAllowed;
      input.onchange=()=>{
        const flights=[...root.querySelectorAll<HTMLInputElement>("[data-weekly-flight]:checked")].map(i=>catalog.get(i.dataset.weeklyFlight!)!);
        save(select.value,flights);note(flights.length);
      };
    });
  };
  select.onchange=renderChoices; renderChoices();
  root.querySelectorAll<HTMLButtonElement>("[data-weekday]").forEach(b=>b.onclick=()=>{select.value=b.dataset.weekday!;renderChoices();});
  root.querySelector<HTMLButtonElement>("#remove-weekly-flights")!.onclick=()=>{save(select.value,[],true);renderChoices();};
  root.querySelector<HTMLButtonElement>("#apply-weekly-flights")!.onclick=()=>{
    const selected=[...root.querySelectorAll<HTMLInputElement>("[data-weekly-flight]:checked")].map(i=>catalog.get(i.dataset.weeklyFlight!)!);
    if (!selected.length) { root.querySelector("#weekly-note")!.textContent="请至少选择一个航班"; return; }
    if (!day || confirm("用所选航班替换当天选择？保存前可继续调整，原正式班表保留。")) apply(selected);
  };
}
