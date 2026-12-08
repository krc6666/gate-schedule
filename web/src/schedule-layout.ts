import { html, time, type Segment, type Flight, type Schedule, type Assignment } from "./workbench-model";

/** Count actual identities in this flight's projected tasks, including shared work. */
export function flightPersonnelIds(schedule: Schedule, assignments: Assignment[] = schedule.assignments): Record<string, string[]> {
  return Object.fromEntries(schedule.flights.map(flight => {
    const tasks = new Set(Object.values(schedule.matrix).flatMap(row => (row[flight.flightNo] ?? []).map(s => s.task_id)));
    return [flight.flightNo, [...new Set(assignments.filter(a => tasks.has(a.taskId)).map(a => a.memberId))]];
  }));
}

export function flightPersonnelCounts(schedule: Schedule, assignments: Assignment[] = schedule.assignments): Record<string, number> {
  return Object.fromEntries(Object.entries(flightPersonnelIds(schedule, assignments)).map(([no, ids]) => [no, ids.length]));
}

/** Transient inspection only: highlight assignments in this flight and unique roster entries. */
export function bindFlightHighlight(root: HTMLElement, schedule: Schedule, assignments: Assignment[] = schedule.assignments): () => void {
  const people = flightPersonnelIds(schedule, assignments);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(timer);
    root.querySelectorAll('.flight-person-highlight,.flight-highlight-active').forEach(el => el.classList.remove('flight-person-highlight', 'flight-highlight-active'));
  };
  root.querySelectorAll<HTMLElement>('.schedule-sheet [data-highlight-flight]').forEach(header => {
    const no = header.dataset.highlightFlight!;
    const tasks = new Set(Object.values(schedule.matrix).flatMap(row => (row[no] ?? []).map(s => s.task_id)));
    header.dataset.highlightTasks = JSON.stringify([...tasks]);
    const target = header.closest('th')!;
    target.addEventListener('pointerenter', () => {
      clear();
      timer = setTimeout(() => {
        const ids = new Set(people[no] ?? []);
        const seen = new Set<string>();
        header.classList.add('flight-highlight-active');
        root.querySelectorAll<HTMLElement>('.schedule-sheet [data-flight-member], [data-schedule-palette] [data-palette-member]').forEach(el => {
          const member = el.dataset.flightMember ?? el.dataset.paletteMember!;
          const palette = el.hasAttribute('data-palette-member');
          const relevant = palette || (JSON.parse(el.dataset.taskIds!) as string[]).some(id => tasks.has(id));
          const highlight = ids.has(member) && relevant && (palette || !seen.has(member));
          el.classList.toggle('flight-person-highlight', highlight);
          if (highlight && !palette) seen.add(member);
        });
      }, 2000);
    }, {signal: controller.signal});
    target.addEventListener('pointerleave', clear, {signal: controller.signal});
    target.addEventListener('pointercancel', clear, {signal: controller.signal});
  });
  window.addEventListener('blur', clear, {signal: controller.signal});
  return () => { controller.abort(); clear(); };
}

/** Use the actual projected intervals; keep separate segments and omit day prefixes. */
export function cellWorkTime(segments: Segment[]): string {
  return [...new Set(segments.map(s => `${time(s.start).slice(-5)}—${time(s.end).slice(-5)}`))].join("\n");
}

export function flightHeader(column: string, flights: Flight[], personnelCount?: number): string {
  const flight = flights.find(f => f.flightNo === column);
  const time = flight?.windowStart && flight.windowEnd ? `<span class="flight-time">${html(flight.windowStart)}–${html(flight.windowEnd)}</span>` : "";
  const count = personnelCount === undefined ? "" : `<span class="flight-personnel-count" aria-label="${html(column)} ${personnelCount}人">${personnelCount}人</span>`;
  return `<div class="schedule-flight-head" data-highlight-flight="${html(column)}"><div class="flight-heading-line"><strong class="flight-number">${html(column)}</strong>${count}</div>${time}</div>`;
}

// Decode the explicit service-date offset printed in the flight header. This
// is a display comparison, not a calculation of baggage working/rotation time.
function headerMinutes(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const match = /^(?:(前日)|前第(\d+)日|(次日)|第(\d+)日)?\s*(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [, previous, previousDays, tomorrow, days, hours, minutes] = match;
  if (+hours > 23 || +minutes > 59) return null;
  const offset = previous || previousDays ? -(previous ? 1 : +previousDays) : tomorrow ? 1 : +(days ?? 0);
  const result = offset * 1440 + +hours * 60 + +minutes;
  return Number.isSafeInteger(result) ? result : null;
}

/** Shared tasks may span columns only within a common flight-header window. */
export function sharedBaggageGroups(columns: string[], matrix: Record<string, Segment[]>, flights: Flight[]): { columns: string[]; segments: Segment[] }[] {
  const groups: { columns: string[]; segments: Segment[] }[] = [];
  const windows = new Map(flights.map(f => [f.flightNo, [headerMinutes(f.windowStart), headerMinutes(f.windowEnd)] as const]));
  let commonWindow: [number, number] | null = null;
  for (const column of columns) {
    const segments = matrix[column] ?? [];
    const previous = groups.at(-1);
    const bounds = windows.get(column);
    const window: [number, number] | null = bounds && bounds[0] !== null && bounds[1] !== null && bounds[0] < bounds[1] ? [bounds[0], bounds[1]] : null;
    const overlap: [number, number] | null = commonWindow && window ? [Math.max(commonWindow[0], window[0]), Math.min(commonWindow[1], window[1])] : null;
    if (previous && overlap && overlap[0] < overlap[1] && segments.some(s => previous.segments.some(p => p.task_id === s.task_id))) {
      commonWindow = overlap;
      previous.columns.push(column);
      const ids = new Set(previous.segments.map(s => s.task_id));
      previous.segments.push(...segments.filter(s => !ids.has(s.task_id)));
      previous.segments.sort((a,b) => a.start - b.start || a.end - b.end);
    } else {
      commonWindow = window;
      groups.push({ columns: [column], segments: [...segments].sort((a,b) => a.start - b.start || a.end - b.end) });
    }
  }
  return groups;
}

export function flightGrid(rows: string, columns: string[], flights: Flight[], counts: Record<string, number> = {}): string {
  return `<colgroup><col class="schedule-role-column">${columns.map(()=>'<col class="schedule-person-column">').join("")}</colgroup><thead><tr><th scope="col">岗位</th>${columns.map(c=>`<th scope="col">${flightHeader(c, flights, counts[c])}</th>`).join("")}</tr></thead><tbody>${rows}</tbody>`;
}

/** Every layout keeps actions inside the corresponding flight's personnel cell. */
export function scheduleActionCell(element: HTMLElement): HTMLElement | null {
  return element.closest<HTMLElement>("[data-drop-ids]");
}
