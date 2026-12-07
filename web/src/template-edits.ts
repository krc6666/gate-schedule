import type { FlightTemplate, State } from './workbench-model';

type Role = NonNullable<FlightTemplate['roles']>[number];
export type TemplateRoleEdit = Pick<Role, 'roleName'> & Partial<Pick<Role, 'requiredCount' | 'exclusiveSameFlight' | 'supportRole' | 'workModeOverride'>>;
type RoleEdit = {flightNo: string; role: TemplateRoleEdit};
type WeeklyEdit = {weekday: string; flights: FlightTemplate[]; remove?: boolean};
type Edit = RoleEdit | WeeklyEdit;
type Adapter = {
  current: () => State;
  save: (flight: FlightTemplate, revision: number) => Promise<State>;
  saveWeekly: (edit: WeeklyEdit, revision: number) => Promise<State>;
  adopted: (state: State) => void;
  changed: () => void;
};

function applyEdits(source: FlightTemplate, edits: RoleEdit[]): FlightTemplate {
  const flight = structuredClone(source);
  flight.roles ??= [];
  for (const edit of edits) {
    let role = flight.roles.find(r => r.roleName === edit.role.roleName);
    if (!role) { role = {roleName: edit.role.roleName, requiredCount: null}; flight.roles.push(role); }
    Object.assign(role, edit.role);
  }
  return flight;
}

/** Serialize inline field changes against the latest confirmed template.
 * Pending edits survive a failed write; a later reply cannot erase newer input.
 */
export class TemplateEdits {
  private edits: Edit[] = [];
  private running: Promise<boolean> | null = null;
  error = '';
  constructor(private adapter: Adapter) {}
  get pending(): boolean { return this.edits.length > 0; }
  view(state: State): State {
    if (!this.pending) return state;
    const weeklyFlightPresets = {...state.weeklyFlightPresets};
    const roles = this.edits.filter((edit): edit is RoleEdit => 'flightNo' in edit);
    for (const edit of this.edits) {
      if (!('weekday' in edit)) continue;
      if (edit.remove) delete weeklyFlightPresets[edit.weekday];
      else weeklyFlightPresets[edit.weekday] = edit.flights;
    }
    return {...state, weeklyFlightPresets, flightLibrary: state.flightLibrary.map(flight => {
      const edits = roles.filter(edit => edit.flightNo === flight.flightNo);
      return edits.length ? applyEdits(flight, edits) : flight;
    })};
  }
  add(flightNo: string, role: TemplateRoleEdit): void {
    this.edits.push({flightNo, role: {...role}});
    this.start();
  }
  addWeekly(weekday: string, flights: FlightTemplate[], remove?: boolean): void {
    this.edits.push({weekday, flights: structuredClone(flights), remove});
    this.start();
  }
  private start(): void {
    this.error = '';
    this.adapter.changed();
    void this.flush();
  }
  flush(): Promise<boolean> {
    if (this.running) return this.running;
    if (!this.pending) return Promise.resolve(true);
    this.error = '';
    this.running = this.save().finally(() => { this.running = null; this.adapter.changed(); });
    return this.running;
  }
  private async save(): Promise<boolean> {
    try {
      while (this.edits.length) {
        const first = this.edits[0];
        const current = this.adapter.current();
        let batch: Edit[], saved: State;
        if ('weekday' in first) {
          const weekly = this.edits.filter((edit): edit is WeeklyEdit => 'weekday' in edit && edit.weekday === first.weekday);
          batch = weekly;
          saved = await this.adapter.saveWeekly(weekly[weekly.length - 1], current.revision);
        } else {
          const roles = this.edits.filter((edit): edit is RoleEdit => 'flightNo' in edit && edit.flightNo === first.flightNo);
          batch = roles;
          const source = current.flightLibrary.find(f => f.flightNo === first.flightNo);
          if (!source) throw new Error('航班已改变，设置尚未保存，请核对后重试。');
          saved = await this.adapter.save(applyEdits(source, roles), current.revision);
        }
        this.edits = this.edits.filter(edit => !batch.includes(edit));
        this.adapter.adopted(saved);
        this.adapter.changed();
      }
      return true;
    } catch (error) {
      this.error = error instanceof Error ? error.message : '设置保存失败，请重试。';
      return false;
    }
  }
}
