import type { Cell, Day, Flight, State } from "./workbench-model";

type BaseRotation = Pick<State["configuration"], "rotationEnabled" | "rotationMinutes">;
export type Preparation = { mode: "archive" | "reschedule"; day: Day; selected: Set<string>; weeklyNotice?: string; supportMode: boolean; rotation?: BaseRotation; requiredCounts?: "latest" | "day"; configurationSource?: "latest" | "day"; dutyChanges?: {slot: "duty-0" | "duty-1"; memberId: string | null}[] };

export const weekdayOf = (date: string) => String(new Date(`${date}T12:00:00Z`).getUTCDay());

// 只调整准备窗口的勾选，不裁剪可选航班，也不写当天或星期模板。
export function selectPreparationWeeklyFlights(preparation: Preparation, state: State, date = preparation.day.serviceDate): void {
  const parsed = new Date(`${date}T12:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    preparation.weeklyNotice = "请填写有效日期；当前航班选择保留。";
    return;
  }
  const weekday = weekdayOf(date);
  const label = `星期${"日一二三四五六"[Number(weekday)]}`;
  const preset = state.weeklyFlightPresets[weekday];
  if (preset === undefined) {
    preparation.weeklyNotice = `${label}尚未设置航班模板，保留原选择；可手动勾选，或到航班页维护。`;
    return;
  }
  const flightNos = new Set(preset.map(f => f.flightNo));
  preparation.selected = new Set(preparation.day.flights.filter(f => flightNos.has(f.flightNo)).map(f => f.id));
  preparation.weeklyNotice = preset.length
    ? `默认按${label}模板勾选 ${preparation.selected.size} 个航班，可手动增减；改日期或恢复预设会重新勾选。`
    : `${label}模板设为无航班，默认不勾选；仍可手动添加。`;
}

export function newCell(flight: Flight, roleName: string): Cell {
  return { id: crypto.randomUUID(), flightId: flight.id, flightNo: flight.flightNo, roleName, rawValue: "", internalNames: [], externalLabels: [], semantics: "empty", workStart: null, workEnd: null, fixedMemberNames: [], requiredCountOverride: null, exclusiveSameFlightOverride: false };
}

function addTemplates(day: Day, templates: State["flightTemplates"]): void {
  for (const template of templates) {
    if (day.flights.some(f => f.flightNo === template.flightNo)) continue;
    const flight: Flight = { ...template, id: crypto.randomUUID() };
    day.flights.push(flight);
    day.cells.push(...day.roleNames.map(role => newCell(flight, role)));
  }
}

function templateRequiredCount(template: State["flightLibrary"][number], roleName: string): number | null {
  if (template.roleNames && !template.roleNames.includes(roleName)) return 0;
  return template.roles?.find(r => r.roleName === roleName)?.requiredCount ?? null;
}

// 这里只准备可编辑输入；领域归一化和最终校验仍由Python负责。
function applyConfiguration(day: Day, state: State, policy: "keep-day" | "latest"): void {
  const previousCounts = new Map(day.roleConfigs.map(r => [r.roleName, r.requiredCount]));
  const previousExclusive = new Map(day.roleConfigs.map(r => [r.roleName, r.exclusiveSameFlight ?? false]));
  for (const person of state.people.filter(p => p.active)) {
    if (!day.roster.includes(person.name)) day.roster.push(person.name);
    let member = day.memberConfigs.find(m => m.memberName === person.name);
    if (!member) { member = { memberName: person.name, eligibleRoleNames: [...person.eligibleRoleNames] }; day.memberConfigs.push(member); }
    else if (policy === "latest") member.eligibleRoleNames = [...person.eligibleRoleNames];
    if (!day.memberAvailability.some(a => a.memberName === person.name)) day.memberAvailability.push({ memberName: person.name, participating: (person.status ?? "正常") === "正常", availableFrom: null, availableUntil: null });
  }
  for (const entry of day.memberAvailability) if (!state.people.some(p => p.active && (p.status ?? "正常") === "正常" && p.name === entry.memberName)) entry.participating = false;
  const defaults = state.configuration.roleConfigs.map(r => structuredClone(state.newRoleDefaults[r.roleName] ?? r));
  day.roleConfigs = policy === "latest" ? defaults : [...day.roleConfigs, ...defaults.filter(r => !day.roleConfigs.some(existing => existing.roleName === r.roleName))];
  for (const role of day.roleConfigs) {
    if (!day.roleNames.includes(role.roleName)) day.roleNames.push(role.roleName);
    for (const flight of day.flights) if (!day.cells.some(c => c.flightId === flight.id && c.roleName === role.roleName)) {
      const cell = newCell(flight, role.roleName);
      const template = state.flightLibrary.find(f => f.flightNo === flight.flightNo);
      if (template?.roleNames && !template.roleNames.includes(role.roleName)) cell.requiredCountOverride = 0;
      day.cells.push(cell);
    }
  }
  if (policy === "keep-day") return;
  day.transitionMinutes = state.configuration.transitionMinutes;
  for (const flight of day.flights) {
    const template = state.flightLibrary.find(f => f.flightNo === flight.flightNo);
    if (!template) {
      for (const cell of day.cells.filter(c => c.flightId === flight.id)) {
        if (cell.requiredCountOverride === null) cell.requiredCountOverride = previousCounts.get(cell.roleName) ?? null;
        cell.exclusiveSameFlightOverride ??= previousExclusive.get(cell.roleName) ?? false;
      }
      continue;
    }
    flight.windowStart = template.windowStart; flight.windowEnd = template.windowEnd;
    for (const cell of day.cells.filter(c => c.flightId === flight.id)) {
      const role = template.roles?.find(r => r.roleName === cell.roleName);
      const included = !template.roleNames || template.roleNames.includes(cell.roleName);
      cell.requiredCountOverride = templateRequiredCount(template, cell.roleName);
      cell.workModeOverride = included ? role?.workModeOverride ?? null : null;
      cell.workStart = included ? role?.workStart ?? null : null; cell.workEnd = included ? role?.workEnd ?? null : null;
      cell.exclusiveSameFlightOverride = included ? role?.exclusiveSameFlight ?? false : false;
      if (role?.qualifiedMemberIds !== undefined) cell.qualifiedMemberNames = state.people.filter(p=>role.qualifiedMemberIds!.includes(p.id)).map(p=>p.name);
      else delete cell.qualifiedMemberNames;
    }
  }
}

export function startPreparation(source: Day, state: State, mode: Preparation["mode"], previousStates: Record<string, string> = {}): Preparation {
  const day = structuredClone(source);
  for (const person of state.people) {
    if (previousStates[person.id] && (person.status ?? "正常") === "正常") {
      const entry = day.memberAvailability.find(a => a.memberName === person.name);
      if (entry) entry.participating = true;
    }
  }
  if (mode === "archive") {
    const date = new Date(`${day.serviceDate}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + 2);
    day.serviceDate = date.toISOString().slice(0, 10);
    day.memberAvailability.forEach(a => { a.availableFrom = null; a.availableUntil = null; a.halfRest = null; delete a.workFlightNos; });
    // Actual flight times belong to the new service date and must be entered
    // before confirmation; do not infer them from yesterday or the envelope.
    day.flights.forEach(f => { f.arrivalTime = null; f.departureTime = null; });
  }
  const selected = new Set(day.flights.map(f => f.id));
  addTemplates(day, state.flightTemplates);
  const preparation: Preparation = { mode, day, selected, supportMode: state.supportMode ?? false };
  if (mode === "archive") {
    loadPreparationConfiguration(preparation, state);
    selectPreparationWeeklyFlights(preparation, state);
  }
  else {
    applyConfiguration(day, state, "keep-day");
    setPreparationRequiredCounts(preparation, state, source, "latest");
    loadPreparationConfiguration(preparation, state);
  }
  return preparation;
}

// 只选择人数来源；不重载当天资质、环节、时间或出勤。
export function setPreparationRequiredCounts(preparation: Preparation, state: State, source: Day, policy: "latest" | "day"): void {
  const day = preparation.day;
  const previousCounts = new Map(day.roleConfigs.map(r => [r.roleName, r.requiredCount]));
  const roles = policy === "latest" ? state.configuration.roleConfigs : source.roleConfigs;
  for (const role of day.roleConfigs) {
    const configured = roles.find(r => r.roleName === role.roleName);
    if (configured) role.requiredCount = configured.requiredCount;
  }
  for (const cell of day.cells) {
    if (policy === "day") {
      const original = source.cells.find(c => c.flightId === cell.flightId && c.roleName === cell.roleName);
      if (original) cell.requiredCountOverride = original.requiredCountOverride;
      continue;
    }
    const template = state.flightLibrary.find(f => f.flightNo === cell.flightNo);
    if (!template) {
      // 仅当天存在的航班无长期来源，不让基础人数变化改写其原需求。
      if (cell.requiredCountOverride === null) cell.requiredCountOverride = previousCounts.get(cell.roleName) ?? null;
      continue;
    }
    cell.requiredCountOverride = templateRequiredCount(template, cell.roleName);
  }
  preparation.requiredCounts = policy;
}

export function loadPreparationConfiguration(preparation: Preparation, state: State): void {
  applyConfiguration(preparation.day, state, "latest");
  preparation.requiredCounts = "latest";
  const { rotationEnabled, rotationMinutes } = state.configuration;
  preparation.rotation = { rotationEnabled, rotationMinutes };
  preparation.configurationSource = 'latest';
}

export function useDayPreparationConfiguration(preparation: Preparation, state: State, source: Day): void {
  const day = preparation.day;
  day.roleConfigs = [...structuredClone(source.roleConfigs),
    ...day.roleConfigs.filter(r=>!source.roleConfigs.some(old=>old.roleName===r.roleName))];
  day.transitionMinutes = source.transitionMinutes;
  for (const member of day.memberConfigs) {
    const original = source.memberConfigs.find(m => m.memberName === member.memberName);
    if (original) member.eligibleRoleNames = [...original.eligibleRoleNames];
  }
  for (const flight of day.flights) {
    const original = source.flights.find(f => f.id === flight.id);
    if (original) { flight.windowStart = original.windowStart; flight.windowEnd = original.windowEnd; }
  }
  for (const cell of day.cells) {
    const original = source.cells.find(c => c.flightId === cell.flightId && c.roleName === cell.roleName);
    if (original) {
      if (original.qualifiedMemberNames !== undefined) cell.qualifiedMemberNames = [...original.qualifiedMemberNames];
      else delete cell.qualifiedMemberNames;
      cell.workModeOverride = original.workModeOverride;
      cell.workStart = original.workStart; cell.workEnd = original.workEnd;
      if (original.exclusiveSameFlightOverride == null) delete cell.exclusiveSameFlightOverride;
      else cell.exclusiveSameFlightOverride = original.exclusiveSameFlightOverride;
    }
  }
  preparation.rotation = undefined;
  preparation.configurationSource = 'day';
  setPreparationRequiredCounts(preparation, state, source, preparation.requiredCounts ?? 'latest');
}

function retainFlights(day: Day, selected: Set<string>): void {
  day.flights = day.flights.filter(f => selected.has(f.id));
  const flightNos = new Set(day.flights.map(f=>f.flightNo));
  day.memberAvailability.forEach(a=>{if(a.workFlightNos)a.workFlightNos=a.workFlightNos.filter(n=>flightNos.has(n));});
  day.cells = day.cells.filter(c => selected.has(c.flightId));
}

function retainHandoffs(day: Day): void {
  if (day.phaseHandoffs) day.phaseHandoffs = day.phaseHandoffs.filter(([a, b]) => day.flights.some(f => f.id === a) && day.flights.some(f => f.id === b));
}

export function applyWeeklyFlights(day: Day, state: State, templates: State["flightTemplates"]): void {
  addTemplates(day, templates);
  const chosen = new Set(templates.map(f => f.flightNo));
  retainFlights(day, new Set(day.flights.filter(f => chosen.has(f.flightNo)).map(f => f.id)));
  // 沿用周计划填入当天时补齐空衔接列表的行为。
  day.phaseHandoffs ??= [];
  retainHandoffs(day);
  applyConfiguration(day, state, "latest");
}

export function copyPreparationAttendance(preparation: Preparation, source: Day): void {
  preparation.day.memberAvailability = structuredClone(source.memberAvailability);
  if (preparation.mode === "archive") preparation.day.memberAvailability.forEach(a => { a.halfRest = null; delete a.workFlightNos; });
}

// 保留准备副本，计算失败或取消请求后仍可修改重试。
export function confirmPreparation(preparation: Preparation, serviceDate: string, copyTimes: boolean, people: State['people'] = []): Day {
  const day = structuredClone(preparation.day);
  day.serviceDate = serviceDate;
  retainFlights(day, preparation.selected);
  if (!day.serviceDate) throw new Error("请填写排班日期");
  if (preparation.mode !== "archive" && !day.flights.length) throw new Error("请至少选择一个航班");
  if (preparation.mode !== "archive" && !day.memberAvailability.some(a => a.participating)) throw new Error("请选择当天参加人员");
  const retired = day.memberAvailability.find(a => a.participating && a.halfRest && a.halfRest !== 'selected-flights');
  if (retired) throw new Error(`${retired.memberName}：旧半休方式已取消，请重新勾选可工作航班或取消半休`);
  const empty = day.memberAvailability.find(a => a.participating && a.halfRest === 'selected-flights' && !a.workFlightNos?.length
    && !people.find(p=>p.name===a.memberName)?.teamLeader);
  if (empty) throw new Error(`${empty.memberName}：普通人员当天至少安排一个航班，请至少勾选一个可工作航班`);
  if (preparation.mode === "archive") {
    day.title = `${day.serviceDate} 保障计划`;
    for (const c of day.cells) {
      c.rawValue = ""; c.internalNames = []; c.externalLabels = []; c.semantics = "empty"; c.fixedMemberNames = [];
      if (!copyTimes) { c.workStart = null; c.workEnd = null; }
    }
    day.extraOccupancies = []; day.remarks = []; day.remarksReviewed = true;
    day.taskHandoffs = []; day.workRulesOverride = false; delete day.workRules;
  }
  retainHandoffs(day);
  if (preparation.mode === "archive" && day.phaseHandoffs && !copyTimes) day.phaseHandoffs = [];
  return day;
}
