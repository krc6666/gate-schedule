import {html, type State} from './workbench-model';

export type RoleCopySource = {id: 'A' | 'B'; name: string; revision: number; flights: {flightNo: string; roleNames: string[]}[]};
export type CrossGroupCopy = {kind: 'cross-group-copy'; targetGroup: 'A' | 'B'; sources: RoleCopySource[]};

export function crossGroupCopyBody(copy: CrossGroupCopy, state: State): string {
  const source = copy.sources[0];
  return `<p class="section-note">从其他组带入岗位设置，同名岗位保留本组资质。新加入本航班的岗位需重新勾选资质。</p>
    ${!source ? '<p class="wb-warning">当前账号没有可读取的其他班组，请由有两组权限的管理员操作。</p>' : ''}
    <div class="form-grid cross-group-copy-form">
      <label>来源班组<select id="cross-copy-source-group" aria-label="跨组复制来源班组" ${source ? '' : 'disabled'}>${copy.sources.map(g=>`<option value="${g.id}">${html(g.name)}</option>`).join('')}</select></label>
      <label>来源航班<select id="cross-copy-source-flight" aria-label="跨组复制来源航班"><option value="">选择来源航班</option>${(source?.flights ?? []).map(f=>`<option value="${html(f.flightNo)}">${html(f.flightNo)}</option>`).join('')}</select></label>
      <label>目标班组<strong id="cross-copy-target-group">${copy.targetGroup}组（当前组）</strong></label>
      <label>目标航班<select id="cross-copy-target-flight" aria-label="跨组复制目标航班"><option value="">选择目标航班</option>${state.flightLibrary.map(f=>`<option value="${html(f.flightNo)}">${html(f.flightNo)}</option>`).join('')}</select></label>
    </div><div id="cross-copy-summary" class="cross-copy-preview" role="status" aria-live="polite"></div>
    <p class="section-note">已有班表保留；当天要使用新设置，请在重新排班时载入最新岗位配置。</p>
    <details class="cross-copy-scope"><summary>具体复制哪些内容？</summary><p class="section-note">复制岗位清单、顺序、人数、工作环节、专岗、支援标记及航班岗位时段。不带入来源组人员；航班号、保障时间、通用岗位时间规则、接续及轮值设置仍使用当前组配置。</p></details>`;
}

export function bindCrossGroupCopy(root: HTMLElement, copy: CrossGroupCopy, state: State, save: (action: string, payload: unknown) => Promise<boolean>): void {
  const group = root.querySelector<HTMLSelectElement>('#cross-copy-source-group')!;
  const source = root.querySelector<HTMLSelectElement>('#cross-copy-source-flight')!;
  const target = root.querySelector<HTMLSelectElement>('#cross-copy-target-flight')!;
  const button = root.querySelector<HTMLButtonElement>('#confirm-cross-group-copy')!;
  const summary = root.querySelector<HTMLElement>('#cross-copy-summary')!;
  let submitting = false;
  const update = () => {
    const flight = copy.sources.find(g=>g.id === group.value)?.flights.find(f=>f.flightNo === source.value);
    const targetFlight = state.flightLibrary.find(f=>f.flightNo === target.value);
    button.disabled = submitting || !flight || !targetFlight;
    button.textContent = submitting ? '正在复制…' : `复制到${copy.targetGroup}组`;
    if (!flight || !targetFlight) {
      summary.innerHTML = '<p class="section-note">请选择来源航班和目标航班，查看将要覆盖的岗位。</p>';
      return;
    }
    const before = targetFlight.roleNames ?? state.configuration.roleConfigs.map(r=>r.roleName);
    const added = flight.roleNames.filter(name=>!before.includes(name));
    const removed = before.filter(name=>!flight.roleNames.includes(name));
    const kept = flight.roleNames.filter(name=>before.includes(name));
    summary.innerHTML = `<strong>${html(group.value)}组 ${html(flight.flightNo)} → ${copy.targetGroup}组 ${html(targetFlight.flightNo)}</strong>
      <p>目标现有 ${before.length} 个岗位，复制后为 ${flight.roleNames.length} 个。</p>
      ${!flight.roleNames.length ? '<p class="text-danger">来源航班没有岗位，复制会清空目标航班的岗位清单。</p>' : ''}
      ${added.length ? `<p>新增（需选择资质）：${added.map(html).join('、')}</p>` : ''}
      ${removed.length ? `<p class="text-danger">移除：${removed.map(html).join('、')}</p>` : ''}
      ${kept.length ? `<p>保留本组资质：${kept.map(html).join('、')}</p>` : ''}`;
  };
  group.onchange = () => {
    const flights = copy.sources.find(g=>g.id === group.value)?.flights ?? [];
    source.innerHTML = '<option value="">选择来源航班</option>' + flights.map(f=>`<option value="${html(f.flightNo)}">${html(f.flightNo)}</option>`).join('');
    update();
  };
  source.onchange = () => {
    if (!target.value && state.flightLibrary.some(f=>f.flightNo === source.value)) target.value = source.value;
    update();
  };
  target.onchange = update;
  button.onclick = async () => {
    if (button.disabled || submitting) return;
    const selected = copy.sources.find(g=>g.id === group.value);
    if (!selected) return;
    const targetNo = target.value;
    const flight = selected.flights.find(f=>f.flightNo === source.value)!;
    const targetFlight = state.flightLibrary.find(f=>f.flightNo === targetNo)!;
    const before = targetFlight.roleNames ?? state.configuration.roleConfigs.map(r=>r.roleName);
    if (!confirm(`将 ${selected.name} ${source.value} 的岗位配置覆盖到 ${copy.targetGroup}组 ${targetNo}？\n目标岗位由 ${before.length} 个变为 ${flight.roleNames.length} 个。${!flight.roleNames.length ? '目标岗位清单将被清空。' : ''}\n保留本组同名岗位资质；新增岗位需选择资质。已有班表保留。`)) return;
    submitting = true; update();
    try {
      const success = await save('copy-other-group-flight-roles', {sourceGroup: selected.id, sourceNo: source.value,
        targetNo, expectedSourceRevision: selected.revision});
      if (success) {
        const targetDetails = root.querySelector<HTMLDetailsElement>(`#${CSS.escape('template-' + targetNo)}`);
        if (targetDetails) {
          targetDetails.open = true;
          const heading = targetDetails.querySelector<HTMLElement>('summary');
          const pending = flight.roleNames.filter(name=>!before.includes(name)
            || targetFlight.roles?.find(r=>r.roleName === name)?.qualifiedMemberIds?.length === 0);
          targetDetails.querySelector('[data-cross-copy-result]')?.remove();
          heading?.insertAdjacentHTML('afterend', `<div class="cross-copy-followup" data-cross-copy-result role="status">已从${html(selected.name)} ${html(source.value)}复制。${pending.length ? `待选择资质：<div class="button-row">${pending.map(name=>`<button type="button" class="btn btn-sm btn-outline-primary" data-copy-qualify="${html(name)}">${html(name)} · 选择资质</button>`).join('')}</div>` : '本组同名岗位资质已保留。'}</div>`);
          targetDetails.querySelectorAll<HTMLButtonElement>('[data-copy-qualify]').forEach(shortcut=>shortcut.onclick=()=>{
            const original = [...targetDetails.querySelectorAll<HTMLButtonElement>('[data-qualification]')]
              .find(b=>b.dataset.qualification === shortcut.dataset.copyQualify);
            original?.click();
          });
          heading?.setAttribute('tabindex', '-1');
          heading?.focus({preventScroll: true});
          targetDetails.scrollIntoView({block: 'start'});
        }
      }
    } finally { submitting = false; if (button.isConnected) update(); }
  };
  update();
}
