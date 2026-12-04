import { html, needsRedWarning, type State, type Plan, type Schedule, type DisplayPreferences } from "./workbench-model";
import { flightHeader } from "./schedule-layout";
import { personnelNumbers } from "./schedule-personnel";

const controlIcon = (name: "minus" | "plus" | "reset" | "zoomIn" | "zoomOut") => {
  const path: Record<typeof name, string> = {
    minus: '<path d="M5 12h14"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    reset: '<path d="M3 12a9 9 0 1 0 2.64-6.36L3 8m0-5v5h5"/>',
    zoomIn: '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5m-10-13v6m-3-3h6"/>',
    zoomOut: '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5m-13-10h6"/>',
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${path[name]}</svg>`;
};

function previousBoard(previous: Plan): string {
  const schedule = previous.formalSchedule!;
  const day = previous.formalDay;
  const columns = [...schedule.flights.map(f => f.flightNo), ...(Object.values(schedule.matrix).some(cells => cells["支援"]?.length) ? ["支援"] : [])];
  const roles = [...new Set([...(day?.roleNames ?? []), ...Object.keys(schedule.matrix)])];
  if (!columns.length || !roles.length) return '<p class="text-muted previous-empty">上一班归档尚无航班岗位记录。</p>';
  const rows = roles.map(role => `<tr><th scope="row" class="previous-role">${html(role)}</th>${columns.map(column => {
    const segments = schedule.matrix[role]?.[column] ?? [];
    const cell = day?.cells.find(c => c.roleName === role && c.flightNo === column);
    const pending = cell && previous.formalCellDrafts?.[cell.id];
    const groups = segments.map(segment => {
      const task = schedule.tasks.find(t => t.id === segment.task_id);
      return [...segment.members, ...Array(Math.max(0, (segment.automatic_enabled === false ? 0 : task?.requiredCount ?? 0) - segment.members.length)).fill("待安排")].join(" / ");
    }).filter(Boolean).filter((names, index, all) => !index || names !== all[index - 1]);
    const text = pending ? `${pending}（待完善）` : groups.join(" / ") || (segments.length ? "" : cell?.rawValue ? `${cell.rawValue}（待配置）` : cell && (cell.requiredCountOverride ?? day?.roleConfigs.find(r => r.roleName === role)?.requiredCount) !== 0 ? "待配置" : "");
    const issues = (previous.formalIssues ?? []).filter(issue => (!!cell && issue.taskId === cell.id) || segments.some(s => s.task_id === issue.taskId || issue.relatedTaskIds?.includes(s.task_id)));
    const conflict = issues.some(issue => needsRedWarning(issue, schedule));
    const vacancy = issues.some(issue => issue.code === "coverage_shortfall" || issue.severity === 'warning');
    return `<td class="previous-person${conflict ? " previous-cell-conflict" : vacancy ? " previous-cell-vacancy" : ""}" title="${html(issues.map(i => i.message).join("；"))}">${html(text)}${issues.length ? '<span class="previous-warning" aria-label="归档问题"> !</span>' : ""}</td>`;
  }).join("")}</tr>`).join("");
  return `<div class="wb-scroll previous-board" tabindex="0" role="region" aria-label="上一班完整班表，可横向滚动"><table class="previous-schedule-grid" style="min-width:${Math.max(420, 140 + columns.length * 150)}px"><caption class="visually-hidden">${html(day?.serviceDate ?? previous.day.serviceDate)} 上一班班表</caption><colgroup><col class="previous-role-column">${columns.map(() => '<col class="previous-person-column">').join("")}</colgroup><thead><tr><th scope="col">岗位</th>${columns.map(column => `<th scope="col">${flightHeader(column, schedule.flights)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function previousComparison(previous: Plan | undefined): string {
  return `<section id="previous-comparison" class="wb-card previous-schedule-comparison" aria-label="上一班班表对照"><div class="previous-comparison-heading"><div><h3 class="schedule-panel-heading">上一班班表</h3>${previous ? `<span>${html(previous.formalDay?.serviceDate ?? previous.day.serviceDate)} · ${previous.formalSchedule!.flights.length} 个航班</span>` : ""}</div>${previous ? `<span>${previous.formalIssues?.length ? "带问题归档 · " : ""}只读对照</span>` : ""}</div>${previous ? previousBoard(previous) : '<p class="text-muted previous-empty">当前日期之前还没有已采用的归档班表。</p>'}</section>`;
}
export function scheduleExtras(state: State, p: Plan, schedule: Schedule | null): string {
  if (!schedule) return "";
  const previous = Object.values(state.plans).filter(other => other.day.serviceDate < p.day.serviceDate && other.formalSchedule)
    .sort((a,b)=>b.day.serviceDate.localeCompare(a.day.serviceDate) || b.id.localeCompare(a.id))[0];
  const numbers = personnelNumbers(schedule);
  const rows = (schedule.memberFlights ?? []).map(member =>
    `<tr data-personnel-member="${html(member.memberId)}"><td class="personnel-number" ${numbers.has(member.memberId) ? `data-personnel-number="${numbers.get(member.memberId)}"` : ''}>${numbers.get(member.memberId) ?? '—'}</td><th><button class="issue-jump" data-highlight-person="${html(member.memberId)}">${html(member.memberName)}</button></th><td>${member.count}</td><td>${html(member.flightNos.join("、") || "尚无安排")}</td></tr>`
  );
  return `<details id="schedule-display-settings" class="sheet-zoom"><summary class="btn btn-sm btn-outline-secondary">显示</summary><div class="schedule-display-menu"><div class="schedule-size-control" role="group" aria-label="表格缩放"><span>表格缩放</span><button type="button" data-display-adjust="zoom:-10" title="缩小排班表" aria-label="缩小排班表">${controlIcon("zoomOut")}</button><output data-display-value="zoom" aria-label="当前表格比例">100%</output><button type="button" data-display-adjust="zoom:reset" title="恢复表格大小100%" aria-label="恢复表格大小100%">${controlIcon("reset")}</button><button type="button" data-display-adjust="zoom:+10" title="放大排班表" aria-label="放大排班表">${controlIcon("zoomIn")}</button></div><div class="schedule-size-control" role="group" aria-label="格内字体"><span>格内字体</span><button type="button" data-display-adjust="cellSize:-10" title="缩小格内字体" aria-label="缩小格内字体">${controlIcon("minus")}</button><output data-display-value="cellSize" aria-label="当前格内字体比例">100%</output><button type="button" data-display-adjust="cellSize:reset" title="恢复格内字体100%" aria-label="恢复格内字体100%">${controlIcon("reset")}</button><button type="button" data-display-adjust="cellSize:+10" title="放大格内字体" aria-label="放大格内字体">${controlIcon("plus")}</button></div><small>保持格子大小，姓名按每格空间放大；放满后不再增大。</small></div></details><section id="people-overview" class="wb-card"><h3 class="schedule-panel-heading">人员安排概览（${schedule.members.length}人）</h3><p class="text-muted">同一航班只统计一次；点击姓名定位原班表。</p><div class="wb-scroll"><table class="wb-table"><thead><tr><th>编号</th><th>姓名</th><th>航班数</th><th>参与航班</th></tr></thead><tbody>${rows.join("")}</tbody></table></div></section>${previousComparison(previous)}`;
}
export function bindScheduleExtras(root: HTMLElement, preferences: DisplayPreferences, save: (preferences: DisplayPreferences) => void): void {
  const personCells = (memberId: string) => [...new Set(
    [...root.querySelectorAll<HTMLElement>(".wb-matrix [data-drag-member]")]
      .filter(el => el.dataset.dragMember === memberId)
      .map(el => el.closest("td")!)
  )];
  const palette = root.querySelector<HTMLElement>("[data-schedule-palette]");
  if (palette) {
    const clearHover = () => root.querySelectorAll(".person-hovered").forEach(el => el.classList.remove("person-hovered"));
    palette.onpointerover = event => {
      if (event.pointerType === "touch") return;
      const person = (event.target as Element).closest<HTMLElement>("[data-palette-member]");
      if (!person || person.contains(event.relatedTarget as Node | null)) return;
      clearHover();
      personCells(person.dataset.paletteMember!).forEach(cell => cell.classList.add("person-hovered"));
    };
    palette.onpointerout = event => {
      const person = (event.target as Element).closest("[data-palette-member]");
      if (person && !person.contains(event.relatedTarget as Node | null)) clearHover();
    };
    palette.onpointerleave = clearHover;
    palette.onpointercancel = clearHover;
  }
  const zoomControl = root.querySelector(".sheet-zoom");
  const toolbar = root.querySelector(".toolbar-meta");
  if (zoomControl && toolbar) toolbar.append(zoomControl);
  const details = root.querySelector<HTMLDetailsElement>("#schedule-display-settings");
  if (!details) return;
  const table = root.querySelector<HTMLTableElement>("[data-zoom-sheet] table");
  // Measure the original grid before enlarging text. Names must not resize it.
  if (table) {
    table.style.setProperty("--schedule-cell-font-scale", "1");
    const rows = [...table.rows];
    const heights = rows.map(row => row.getBoundingClientRect().height);
    const fullRow = rows.find(row => [...row.cells].every(cell => cell.colSpan === 1) && row.cells.length === Math.max(...rows.map(r => r.cells.length)));
    const widths = fullRow ? [...fullRow.cells].map(cell => cell.getBoundingClientRect().width) : [];
    const width = table.getBoundingClientRect().width;
    if (widths.length) {
      const columns = document.createElement("colgroup");
      widths.forEach(width => { const col = document.createElement("col"); col.style.width = `${width}px`; columns.append(col); });
      table.querySelector("colgroup")?.remove();
      table.prepend(columns);
    }
    table.style.width = table.style.minWidth = `${width}px`;
    rows.forEach((row, i) => { row.style.height = `${heights[i]}px`; });
    table.classList.add("schedule-fixed-cells");
  }
  const fitNames = (cellSize: number) => {
    table?.querySelectorAll<HTMLElement>(".schedule-cell").forEach(cell => {
      let low = 1, high = 26 * cellSize / 100;
      // Each cell uses its own largest complete font, rather than the busiest cell's.
      for (let i = 0; i < 10; i++) {
        const size = (low + high) / 2;
        cell.style.fontSize = `${size}px`;
        if (cell.scrollWidth <= cell.clientWidth && cell.scrollHeight <= cell.clientHeight) low = size;
        else high = size;
      }
      cell.style.fontSize = `${Math.floor(low * 10) / 10}px`;
      while (low > 1 && (cell.scrollWidth > cell.clientWidth || cell.scrollHeight > cell.clientHeight)) {
        low = Math.max(1, low - .2);
        cell.style.fontSize = `${Math.floor(low * 10) / 10}px`;
      }
    });
  };
  const apply = (value: DisplayPreferences) => {
    const zoom = Math.min(140, Math.max(70, value.zoom));
    const cellSize = Math.min(400, Math.max(80, value.cellSize ?? 100));
    details.querySelector('[data-display-value="zoom"]')!.textContent = `${zoom}%`;
    details.querySelector('[data-display-value="cellSize"]')!.textContent = `${cellSize}%`;
    if (table) { table.style.setProperty("zoom", String(zoom / 100)); table.style.setProperty("--schedule-cell-font-scale", String(cellSize / 100)); }
    fitNames(cellSize);
    details.querySelector<HTMLButtonElement>('[data-display-adjust="zoom:-10"]')!.disabled = zoom <= 70;
    details.querySelector<HTMLButtonElement>('[data-display-adjust="zoom:+10"]')!.disabled = zoom >= 140;
    details.querySelector<HTMLButtonElement>('[data-display-adjust="cellSize:-10"]')!.disabled = cellSize <= 80;
    details.querySelector<HTMLButtonElement>('[data-display-adjust="cellSize:+10"]')!.disabled = cellSize >= 400;
  };
  apply(preferences);
  details.querySelectorAll<HTMLButtonElement>("[data-display-adjust]").forEach(button => button.onclick = () => {
    const [key, action] = button.dataset.displayAdjust!.split(":") as ["zoom" | "cellSize", string];
    const current = key === "zoom" ? preferences.zoom : preferences.cellSize ?? 100;
    const nextValue = action === "reset" ? 100 : current + Number(action);
    const next = { ...preferences, [key]: Math.min(key === "zoom" ? 140 : 400, Math.max(key === "zoom" ? 70 : 80, nextValue)) };
    apply(next); save(next);
  });
  root.querySelectorAll<HTMLButtonElement>("[data-highlight-person]").forEach(b=>b.onclick=()=>{
    root.querySelectorAll(".person-focused").forEach(el=>el.classList.remove("person-focused"));
    const cells=personCells(b.dataset.highlightPerson!);
    cells.forEach(c=>c.classList.add("person-focused")); cells[0]?.scrollIntoView({block:"center",inline:"center",behavior:"smooth"});
  });
}
