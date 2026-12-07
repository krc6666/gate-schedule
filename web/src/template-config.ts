import { html, type State, type FlightTemplate } from "./workbench-model";
import type { RoleTimingDraft } from './role-timing-draft';
import {flightTimingExceptions, bindFlightTimingExceptions} from './flight-timing-exceptions';
import type { TemplateRoleEdit } from './template-edits';

export function templatePositions(state: State): string {
  const options = state.flightLibrary.map(f => `<option value="${html(f.flightNo)}">${html(f.flightNo)}</option>`).join('');
  const copy = `<div class="position-copy-controls"><span class="position-copy-label">本组航班间复制：</span><select id="copy-source-flight" aria-label="复制来源航班" ${state.flightLibrary.length ? '' : 'disabled'}><option value="">选择来源航班</option>${options}</select><span>→ 覆盖</span><select id="copy-target-flight" aria-label="复制目标航班" ${state.flightLibrary.length < 2 ? 'disabled' : ''}><option value="">选择目标航班</option>${options}</select><button id="copy-flight-roles" class="btn btn-sm btn-outline-primary" disabled>复制岗位配置</button><span id="copy-positions-status" role="status" aria-live="polite"></span></div>`;
  const crossGroupCopy = `<div class="position-copy-controls"><button id="open-cross-group-copy" class="btn btn-sm btn-outline-secondary">从其他组复制岗位配置</button><span class="text-muted">跨组复制到当前组，与上方本组航班复制分开操作</span></div>`;
  return copy + crossGroupCopy + state.flightLibrary.map(f => {
    const names = f.roleNames ?? state.configuration.roleConfigs.map(r => r.roleName);
    return `<details class="position-rule-group" id="template-${html(f.flightNo)}"><summary><strong>${html(f.flightNo)}</strong><span>${html(f.windowStart)}—${html(f.windowEnd)} · ${names.length} 个岗位</span><span class="chevron">⌄</span></summary><div class="template-actions"><select data-add-template-source="${html(f.flightNo)}" aria-label="${html(f.flightNo)} 新增岗位分类"><option value="">选择岗位分类（可选）</option>${state.configuration.roleConfigs.map(r=>`<option value="${html(r.roleName)}">${html(r.roleName)}</option>`).join("")}</select><input data-add-template-name="${html(f.flightNo)}" list="template-role-catalog" placeholder="输入岗位名称；不填则自动命名" aria-label="${html(f.flightNo)} 新增岗位名称" /><button data-add-template-role="${html(f.flightNo)}" class="btn btn-sm btn-outline-primary">＋ 增加岗位</button></div><p class="section-note group-note">选择分类或输入名称即可增加一行；同名自动编号。分类沿用人数、性质和资质，新增后可调整。</p><p class="section-note group-note" data-template-add-feedback="${html(f.flightNo)}" role="status" aria-live="polite"></p><div class="table-responsive"><table class="data-table position-rule-table"><thead><tr><th>岗位</th><th>人数</th><th>性质 / 工作环节</th><th>资质人员</th><th>操作</th></tr></thead><tbody>${names.map(name => state.configuration.roleConfigs.find(r => r.roleName === name)!).map(role => {
      const override = f.roles?.find(r => r.roleName === role.roleName);
      const people = state.people.filter(p => override?.qualifiedMemberIds !== undefined ? override.qualifiedMemberIds.includes(p.id) : p.eligibleRoleNames.includes(role.roleName));
      const dedicated = `<label><input type="checkbox" data-template-exclusive="${html(f.flightNo)}" data-template-role="${html(role.roleName)}" ${override?.exclusiveSameFlight ? "checked" : ""} aria-label="${html(f.flightNo)} ${html(role.roleName)} 专人专岗" />专人专岗</label>`;
      const support = `<label title="支援模式开启时，优先安排已勾选的非留空支援岗，支援岗之间按已有档位和保岗顺序取舍。本岗人员在整组重叠航班中只能承担这一项，同航班接机后再登机也不能兼任；独立航班组可再安排。"><input type="checkbox" data-template-support="${html(f.flightNo)}" data-template-role="${html(role.roleName)}" ${override?.supportRole?'checked':''} aria-label="${html(f.flightNo)} ${html(role.roleName)} 支援岗" />支援岗</label>`;
      const currentMode = override?.workModeOverride ?? state.newRoleDefaults[role.roleName]?.workMode ?? role.workMode ?? "continuous";
      const modes = role.roleName === "大件行李拦截" ? "共享覆盖 / 可轮换" : `<select data-template-mode="${html(f.flightNo)}" data-template-role="${html(role.roleName)}" aria-label="${html(f.flightNo)} ${html(role.roleName)} 工作环节">${Object.entries(state.workModes).filter(([key]) => key !== "timed").map(([key, label]) => `<option value="${key}" ${currentMode === key ? "selected" : ""}>${html(label)}</option>`).join("")}</select>`;
      return `<tr><td class="role-name">${html(role.roleName)}</td><td><input class="number-input" type="number" min="0" data-template-demand="${html(f.flightNo)}" data-template-role="${html(role.roleName)}" value="${override?.requiredCount ?? ""}" placeholder="${role.requiredCount ?? "待配置"}" aria-label="${html(f.flightNo)} ${html(role.roleName)} 人数" /></td><td><div class="role-mode-controls">${modes}${dedicated}${support}</div></td><td><button class="qualified-button" data-qualification="${html(role.roleName)}" data-scope="base" data-qualification-flight="${html(f.flightNo)}" aria-label="${html(f.flightNo)} ${html(role.roleName)} 资质人员"><span>${html(people.map(p => p.name).join("、") || "选择资质人员")}</span><small>${people.length} 人 ⌄</small></button></td><td><button class="btn btn-sm btn-outline-danger" data-remove-template-role="${html(role.roleName)}" data-template-number="${html(f.flightNo)}">移除</button></td></tr>`;
    }).join("") || '<tr><td colspan="5" class="empty-cell">本航班尚无岗位，可在上方添加。</td></tr>'}</tbody></table></div></details>`;
  }).join("") + `<datalist id="template-role-catalog">${state.configuration.roleConfigs.map(r=>`<option value="${html(r.roleName)}"></option>`).join("")}</datalist>`;
}

export function roleTimingRules(state: State, draft: RoleTimingDraft = new Map()): string {
  const configured = state.configuration.roleConfigs.filter(role => role.relativeTiming != null).length;
  const rows = state.configuration.roleConfigs.map(role => {
    if (role.roleName === '大件行李拦截') {
      return `<tr><th>${html(role.roleName)}</th><td colspan="3">按“大件保障”规则确定工作窗口，再按轮换段安排人员。</td></tr>`;
    }
    const timing = role.relativeTiming ?? null;
    const start = draft.get(role.roleName)?.start ?? timing?.offsetMinutes ?? 0;
    const end = draft.get(role.roleName)?.end ?? (timing ? timing.offsetMinutes + timing.durationMinutes : '');
    const legacy = role.relativeTiming?.anchor === 'departure'
      ? `<small class="text-muted">现有旧设置仍以起飞时间为基准；修改该行并统一保存后改按航班表头开始。</small>` : '';
    return `<tr><th>${html(role.roleName)}${legacy}</th><td data-label="开始偏移（分钟）"><input class="number-input role-time-offset" type="number" step="1" data-role-time-start="${html(role.roleName)}" value="${html(start)}" aria-label="${html(role.roleName)} 相对航班开始的岗位开始偏移分钟" placeholder="0" /></td><td data-label="结束偏移（分钟）"><input class="number-input role-time-offset" type="number" step="1" data-role-time-end="${html(role.roleName)}" value="${html(end)}" aria-label="${html(role.roleName)} 相对航班开始的岗位结束偏移分钟" placeholder="完整航班时间" /></td><td><button class="btn btn-sm btn-outline-secondary" data-clear-role-timing="${html(role.roleName)}">清除</button></td></tr>`;
  }).join('');
  return `<details id="role-relative-timing-settings" class="workspace-section"><summary><strong>岗位工作起止时间</strong><small>${configured} 个岗位已设置 · 未设置按完整航班保障时间</small></summary><p class="section-note">按航班模板的“保障开始”（本规则按到达时间处理）填岗位开始与结束偏移分钟；偏移可为负数。开始默认0；结束留空表示使用完整航班保障时间，可以直接保存。填写结束时须晚于开始，单段不超过24小时。只有上一岗结束并满足走动预留后才能接下一航班。接续首选和备选顺序仍生效，但时间冲突不会为了保顺位而放行。设置后载入当天基础配置并重新排班生效。大件岗仍使用“大件保障”的专用时段与轮换规则。</p><div class="table-responsive"><table class="data-table role-timing-table"><thead><tr><th>岗位</th><th>开始偏移（分钟）</th><th>结束偏移（分钟）</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>${flightTimingExceptions(state,draft)}<div class="button-row"><button id="save-role-timings" class="btn btn-primary">保存岗位时间</button><span id="role-timings-status" class="text-muted" role="status">${draft.size ? "有未保存的岗位时间" : "岗位时间已保存"}</span></div><p class="section-note">可连续修改多个岗位，最后点击“保存岗位时间”统一保存。开始默认0，结束留空按完整航班时间保存；清除也在统一保存后生效。非法时段全部不保存并保留输入。</p></details>`;
}

export function bindTemplateConfig(root: HTMLElement, state: State, save: (action: string, payload: unknown) => Promise<boolean>, timing?: {draft: RoleTimingDraft; changed: () => void; save: () => Promise<boolean>}, editRole?: (flightNo: string, role: TemplateRoleEdit) => void): void {
  bindFlightTimingExceptions(root,state,timing);
  const source = root.querySelector<HTMLSelectElement>('#copy-source-flight');
  const target = root.querySelector<HTMLSelectElement>('#copy-target-flight');
  const copy = root.querySelector<HTMLButtonElement>('#copy-flight-roles');
  if (source && target && copy) {
    if (state.flightLibrary.length) source.value = state.flightLibrary[0].flightNo;
    const updateCopy = () => { copy.disabled = !source.value || !target.value || source.value === target.value; };
    source.onchange = target.onchange = updateCopy;
    copy.onclick = async () => {
      if (!source.value || !target.value || source.value === target.value) return;
      const sourceNo = source.value, targetNo = target.value;
      const flight = state.flightLibrary.find(f => f.flightNo === targetNo);
      if (!flight) return;
      const names = flight.roleNames ?? state.configuration.roleConfigs.map(r => r.roleName);
      if (names.length && !confirm(`将 ${sourceNo} 的岗位配置复制到 ${targetNo}，覆盖 ${targetNo} 现有岗位配置（含资质人员）？`)) return;
      const success = await save('copy-flight-roles', { sourceNo, targetNos: [targetNo] });
      // Saving redraws the workbench; preserve the choices for retry or the next copy.
      const currentSource = root.querySelector<HTMLSelectElement>('#copy-source-flight');
      const currentTarget = root.querySelector<HTMLSelectElement>('#copy-target-flight');
      if (currentSource && currentTarget) {
        currentSource.value = sourceNo; currentTarget.value = targetNo;
        currentTarget.dispatchEvent(new Event('change'));
      }
      const feedback = root.querySelector<HTMLElement>('#copy-positions-status');
      if (feedback) feedback.textContent = success ? `已将 ${sourceNo} 的岗位配置复制到 ${targetNo}` : '复制未保存，请重试。';
    };
    updateCopy();
  }
  root.querySelectorAll<HTMLInputElement>('[data-template-support]').forEach(input=>input.onchange=()=>{
    if (editRole) { editRole(input.dataset.templateSupport!, {roleName: input.dataset.templateRole!, supportRole: input.checked}); return; }
    const flight=structuredClone(state.flightLibrary.find(f=>f.flightNo===input.dataset.templateSupport)!);
    const role=flight.roles?.find(r=>r.roleName===input.dataset.templateRole);
    if(!role)return;
    role.supportRole=input.checked;
    void save('save-flight-template',flight);
  });
  root.querySelectorAll<HTMLSelectElement>("[data-template-mode]").forEach(input => input.onchange = () => {
    if (editRole) { editRole(input.dataset.templateMode!, {roleName: input.dataset.templateRole!, workModeOverride: input.value}); return; }
    const flight = structuredClone(state.flightLibrary.find(f => f.flightNo === input.dataset.templateMode)!);
    const role = flight.roles?.find(r => r.roleName === input.dataset.templateRole);
    if (!role) return;
    role.workModeOverride = input.value;
    void save("save-flight-template", flight);
  });
  const rememberTiming = (roleName: string) => {
    if (!timing) return;
    const start=root.querySelector<HTMLInputElement>(`[data-role-time-start="${CSS.escape(roleName)}"]`)!;
    const end=root.querySelector<HTMLInputElement>(`[data-role-time-end="${CSS.escape(roleName)}"]`)!;
    const role=state.configuration.roleConfigs.find(item=>item.roleName===roleName)!;
    const saved=role.relativeTiming;
    if ((start.value || '0')===String(saved?.offsetMinutes ?? 0) && end.value===String(saved ? saved.offsetMinutes+saved.durationMinutes : '')) timing.draft.delete(roleName);
    else timing.draft.set(roleName,{start:start.value,end:end.value});
    root.querySelector('#role-timings-status')!.textContent=timing.draft.size ? '有未保存的岗位时间' : '岗位时间已保存';
    timing.changed();
  };
  root.querySelectorAll<HTMLInputElement>('[data-role-time-start],[data-role-time-end]').forEach(input=>{
    input.oninput=input.onchange=()=>rememberTiming(input.dataset.roleTimeStart ?? input.dataset.roleTimeEnd!);
  });
  const saveTimings=root.querySelector<HTMLButtonElement>('#save-role-timings');
  if (saveTimings) saveTimings.onclick=()=>{void timing?.save();};
  root.querySelectorAll<HTMLButtonElement>('[data-clear-role-timing]').forEach(button=>button.onclick=()=>{
    const roleName=button.dataset.clearRoleTiming!;
    root.querySelector<HTMLInputElement>(`[data-role-time-start="${CSS.escape(roleName)}"]`)!.value='0';
    root.querySelector<HTMLInputElement>(`[data-role-time-end="${CSS.escape(roleName)}"]`)!.value='';
    rememberTiming(roleName);
  });
  root.querySelectorAll<HTMLInputElement>("[data-template-exclusive]").forEach(input => input.onchange = () => {
    if (editRole) { editRole(input.dataset.templateExclusive!, {roleName: input.dataset.templateRole!, exclusiveSameFlight: input.checked}); return; }
    const flight = structuredClone(state.flightLibrary.find(f => f.flightNo === input.dataset.templateExclusive)!);
    const role = flight.roles?.find(r => r.roleName === input.dataset.templateRole);
    if (!role) return;
    role.exclusiveSameFlight = input.checked;
    void save("save-flight-template", flight);
  });
  root.querySelectorAll<HTMLInputElement>("[data-template-demand]").forEach(input => input.onchange = () => {
    if (editRole) { editRole(input.dataset.templateDemand!, {roleName: input.dataset.templateRole!, requiredCount: input.value === '' ? null : Number(input.value)}); return; }
    const flight = structuredClone(state.flightLibrary.find(f => f.flightNo === input.dataset.templateDemand)!);
    flight.roles ??= [];
    let role = flight.roles.find(r => r.roleName === input.dataset.templateRole);
    if (!role) { role = { roleName: input.dataset.templateRole!, requiredCount: null }; flight.roles.push(role); }
    role.requiredCount = input.value === "" ? null : Number(input.value);
    void save("save-flight-template", flight);
  });
  root.querySelectorAll<HTMLButtonElement>("[data-add-template-role]").forEach(button => button.onclick = async () => {
    const flightNo=button.dataset.addTemplateRole!;
    const input=[...root.querySelectorAll<HTMLInputElement>("[data-add-template-name]")].find(el=>el.dataset.addTemplateName===flightNo)!;
    const source=[...root.querySelectorAll<HTMLSelectElement>("[data-add-template-source]")].find(el=>el.dataset.addTemplateSource===flightNo)!;
    const sourceRoleName=source.value;
    const roleName=input.value;
    const previous=state.flightLibrary.find(f=>f.flightNo===flightNo)!.roleNames ?? state.configuration.roleConfigs.map(r=>r.roleName);
    const success=await save("add-template-role", {flightNo,roleName,sourceRoleName});
    const feedback=[...root.querySelectorAll<HTMLElement>("[data-template-add-feedback]")].find(el=>el.dataset.templateAddFeedback===flightNo)!;
    const currentSource=[...root.querySelectorAll<HTMLSelectElement>("[data-add-template-source]")].find(el=>el.dataset.addTemplateSource===flightNo)!;
    currentSource.value=sourceRoleName;
    if (!success) {
      [...root.querySelectorAll<HTMLInputElement>("[data-add-template-name]")].find(el=>el.dataset.addTemplateName===flightNo)!.value=roleName;
      feedback.setAttribute("role","alert"); feedback.textContent=root.querySelector(".app-message")?.textContent ?? "未增加岗位，请检查输入。"; return;
    }
    const added=[...root.querySelectorAll<HTMLInputElement>("[data-template-demand]")].find(el=>el.dataset.templateDemand===flightNo&&!previous.includes(el.dataset.templateRole!));
    if (added) {
      feedback.textContent=`已新增“${added.dataset.templateRole}”一行，请核对人数、性质和资质。${sourceRoleName === "大件行李拦截" ? "新增行独立保障；共享轮换仍由原大件岗位管理。" : ""}`;
      added.focus({preventScroll:true});
      added.closest("tr")!.scrollIntoView({block:"nearest"});
    }
  });
  root.querySelectorAll<HTMLSelectElement>("[data-add-template-source]").forEach(input => input.onchange = () => {
    const feedback=[...root.querySelectorAll<HTMLElement>("[data-template-add-feedback]")].find(el=>el.dataset.templateAddFeedback===input.dataset.addTemplateSource)!;
    feedback.setAttribute("role","status");
    feedback.textContent=input.value === "大件行李拦截" ? "新增行独立保障；共享轮换仍由原大件岗位管理。" : "";
  });
  root.querySelectorAll<HTMLInputElement>("[data-add-template-name]").forEach(input => input.onkeydown = event => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    [...root.querySelectorAll<HTMLButtonElement>("[data-add-template-role]")].find(button=>button.dataset.addTemplateRole===input.dataset.addTemplateName)?.click();
  });
  root.querySelectorAll<HTMLButtonElement>("[data-remove-template-role]").forEach(button => button.onclick = () => {
    const flight=structuredClone(state.flightLibrary.find(f=>f.flightNo===button.dataset.templateNumber)!);
    const role=button.dataset.removeTemplateRole!;
    if(!confirm(`从 ${flight.flightNo} 移除“${role}”？其他航班、人员资质和已有班表保留；需要时可再添加。`)) return;
    flight.roleNames=(flight.roleNames ?? state.configuration.roleConfigs.map(r=>r.roleName)).filter(name=>name!==role);
    void save("save-flight-template", flight);
  });
}

export function templateForm(flight?: FlightTemplate): string {
  return `<form id="template-form" class="form-grid"><label>航班号<input id="template-number" value="${html(flight?.flightNo)}" required /></label><label>保障开始<input id="template-start" value="${html(flight?.windowStart)}" placeholder="例如10:10" required /></label><label>保障结束<input id="template-end" value="${html(flight?.windowEnd)}" placeholder="跨日写次日01:10" required /></label></form>`;
}

export function flightLibraryHtml(state: State): string {
  return `<details id="flight-library" class="workspace-section"><summary>航班模板（${state.flightLibrary.length}）<button id="new-flight-template" class="btn btn-sm btn-primary">＋ 新增航班</button></summary><p class="section-note">长期维护航班与保障窗口。人员安排、当天出勤和固定人员不写入模板。</p><div class="flight-template-list">${state.flightLibrary.map(f=>`<article><strong>${html(f.flightNo)}</strong><span>${html(f.windowStart)}—${html(f.windowEnd)}</span><button data-edit-template="${html(f.flightNo)}" class="btn btn-sm btn-outline-secondary">编辑</button></article>`).join("")}</div></details>`;
}
