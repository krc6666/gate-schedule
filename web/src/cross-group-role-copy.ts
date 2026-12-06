import {html, type State} from './workbench-model';

export type RoleCopySource = {id: 'A' | 'B'; name: string; revision: number; flights: {flightNo: string; roleNames: string[]}[]};
export type CrossGroupCopy = {kind: 'cross-group-copy'; targetGroup: 'A' | 'B'; sources: RoleCopySource[]};

export function crossGroupCopyBody(copy: CrossGroupCopy, state: State): string {
  const source = copy.sources[0];
  return `<p class="section-note">将其他组一个航班的岗位设置复制到当前组。同名岗位保留当前组资质，新加入本航班的岗位需重新勾选资质；不复制来源组人员。</p>
    ${!source ? '<p class="wb-warning">当前账号没有可读取的其他班组，请由有两组权限的管理员操作。</p>' : ''}
    <div class="form-grid cross-group-copy-form">
      <label>来源班组<select id="cross-copy-source-group" aria-label="跨组复制来源班组" ${source ? '' : 'disabled'}>${copy.sources.map(g=>`<option value="${g.id}">${html(g.name)}</option>`).join('')}</select></label>
      <label>来源航班<select id="cross-copy-source-flight" aria-label="跨组复制来源航班"><option value="">选择来源航班</option>${(source?.flights ?? []).map(f=>`<option value="${html(f.flightNo)}">${html(f.flightNo)}</option>`).join('')}</select></label>
      <label>目标班组<strong id="cross-copy-target-group">${copy.targetGroup}组（当前组）</strong></label>
      <label>目标航班<select id="cross-copy-target-flight" aria-label="跨组复制目标航班"><option value="">选择目标航班</option>${state.flightLibrary.map(f=>`<option value="${html(f.flightNo)}">${html(f.flightNo)}</option>`).join('')}</select></label>
    </div><p id="cross-copy-summary" class="section-note" role="status" aria-live="polite"></p>
    <p class="section-note">覆盖所选目标航班的岗位清单、人数、工作环节、专岗和支援标记等。航班号、保障时间和已有班表保留；当天使用新设置需重新排班时载入最新岗位配置。岗位通用时间规则、接续及轮值设置仍使用当前组配置。</p>`;
}

export function bindCrossGroupCopy(root: HTMLElement, copy: CrossGroupCopy, save: (action: string, payload: unknown) => Promise<boolean>): void {
  const group = root.querySelector<HTMLSelectElement>('#cross-copy-source-group')!;
  const source = root.querySelector<HTMLSelectElement>('#cross-copy-source-flight')!;
  const target = root.querySelector<HTMLSelectElement>('#cross-copy-target-flight')!;
  const button = root.querySelector<HTMLButtonElement>('#confirm-cross-group-copy')!;
  const summary = root.querySelector<HTMLElement>('#cross-copy-summary')!;
  let submitting = false;
  const update = () => {
    button.disabled = submitting || !group.value || !source.value || !target.value;
    const flight = copy.sources.find(g=>g.id === group.value)?.flights.find(f=>f.flightNo === source.value);
    summary.textContent = flight ? `${group.value}组 ${flight.flightNo}：${flight.roleNames.join('、') || '无岗位（将清空目标航班岗位）'}${target.value ? ` → ${copy.targetGroup}组 ${target.value}` : ''}` : '请选择来源航班和目标航班。';
  };
  group.onchange = () => {
    const flights = copy.sources.find(g=>g.id === group.value)?.flights ?? [];
    source.innerHTML = '<option value="">选择来源航班</option>' + flights.map(f=>`<option value="${html(f.flightNo)}">${html(f.flightNo)}</option>`).join('');
    update();
  };
  source.onchange = target.onchange = update;
  button.onclick = async () => {
    if (button.disabled || submitting) return;
    const selected = copy.sources.find(g=>g.id === group.value);
    if (!selected) return;
    if (!confirm(`将 ${selected.name} ${source.value} 的岗位配置覆盖到 ${copy.targetGroup}组 ${target.value}？\n保留目标组同名岗位资质；新加入本航班的岗位需勾选资质。已有班表保留。`)) return;
    submitting = true; update();
    try {
      await save('copy-other-group-flight-roles', {sourceGroup: selected.id, sourceNo: source.value,
        targetNo: target.value, expectedSourceRevision: selected.revision});
    } finally { submitting = false; if (button.isConnected) update(); }
  };
  update();
}
