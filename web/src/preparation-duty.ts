import {groupFetch} from './group-api';
import {dutySummaryHtml} from './duty-summary';
import {html, type State, type DutyStatistics} from './workbench-model';
import type {Preparation} from './day-preparation';

/** Read the target work date through the existing roster owner, without saving. */
export function bindPreparationDuty(root: HTMLElement, state: State, preparation: Preparation) {
  const content=root.querySelector<HTMLElement>('#prepare-duty-content')!;
  const controller=new AbortController();
  let request: {date:string; promise:Promise<DutyStatistics>} | undefined;
  const show=(data: DutyStatistics, date: string) => {
    const row=structuredClone(data.rows.find(r=>r.date===date)!);
    // Only preview the same-position swaps; the roster owner validates on confirmation.
    const values=[...row.dutyMemberIds,...row.standbyMemberIds];
    for(const change of preparation.dutyChanges ?? []){
      const target=change.slot==='duty-0' ? 0 : 1;
      const source=change.memberId ? values.indexOf(change.memberId) : -1;
      if(source>=0)[values[target],values[source]]=[values[source],values[target]];
      else values[target]=change.memberId;
    }
    row.dutyMemberIds=[values[0],values[1]];row.standbyMemberIds=values.slice(2);
    const candidates=data.people.filter(p=>p.available && p.dutyQualified);
    content.innerHTML=`<div class="prepare-duty-fields">${row.dutyMemberIds.map((id,i)=>{
      const selected=data.people.find(p=>p.memberId===id);
      return `<label>值班人员${i===0?'一':'二'}<select data-prepare-duty-slot="duty-${i}" aria-label="值班人员${i===0?'一':'二'}"><option value="">待安排</option>${id && !candidates.some(p=>p.memberId===id)?`<option value="${html(id)}" selected>${html(selected?.memberName ?? '原人员')}（需复核）</option>`:''}${candidates.map(p=>`<option value="${html(p.memberId)}" ${p.memberId===id?'selected':''}>${html(p.memberName)}</option>`).join('')}</select></label>`;
    }).join('')}</div>${dutySummaryHtml({...data,rows:[row]},state,date)}<p class="section-note">可直接换人；选择同排已有人员会交换位置。确认排班时核对资质并保存至月度轮值，取消不保存。${preparation.dutyChanges?.length ? '值班调整待确认；原月表尚未改变。' : ''}</p>`;
    content.dataset.loaded=date;
    content.querySelectorAll<HTMLSelectElement>('[data-prepare-duty-slot]').forEach(select=>select.onchange=()=>{
      (preparation.dutyChanges ??= []).push({slot:select.dataset.prepareDutySlot as 'duty-0'|'duty-1',memberId:select.value || null});
      show(data,date);
    });
  };
  const read=(): Promise<DutyStatistics> => {
    const date=preparation.day.serviceDate;
    if(request?.date===date)return request.promise;
    delete content.dataset.loaded;
    content.textContent='正在读取值班人员…';
    const promise=(async()=>{
      const response=await groupFetch(`/api/duty-statistics?serviceDate=${encodeURIComponent(date)}`,{signal:controller.signal});
      if(!response.ok)throw Error('值班人员读取失败，请重试。');
      const data: DutyStatistics=await response.json();
      if(data.revision!==state.revision || data.month!==date.slice(0,7))throw Error('轮值数据已改变，请取消窗口后重新打开。');
      if(!data.rows.some(r=>r.date===date))throw Error('未读取到所选日期的值班人员，请重试。');
      if(!controller.signal.aborted && preparation.day.serviceDate===date && content.isConnected){
        show(data,date);
      }
      return data;
    })();
    request={date,promise};
    promise.catch(error=>{
      if(controller.signal.aborted || preparation.day.serviceDate!==date || !content.isConnected)return;
      request=undefined;
      content.innerHTML=`<p role="alert">${html(error instanceof Error ? error.message : String(error))}</p><button type="button" class="btn btn-sm" data-retry-preparation-duty>重新读取值班人员</button>`;
      content.querySelector<HTMLButtonElement>('[data-retry-preparation-duty]')!.onclick=()=>void read().catch(()=>{});
    });
    return promise;
  };
  void read().catch(()=>{});
  return {read,dispose:()=>controller.abort()};
}
