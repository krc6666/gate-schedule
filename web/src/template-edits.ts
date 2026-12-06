import type { FlightTemplate, State } from './workbench-model';

type Role = NonNullable<FlightTemplate['roles']>[number];
export type TemplateRoleEdit = Pick<Role, 'roleName'> & Partial<Pick<Role, 'requiredCount' | 'exclusiveSameFlight' | 'supportRole' | 'workModeOverride'>>;
type Edit = {flightNo: string; role: TemplateRoleEdit};
type Adapter = {
  current: () => State;
  save: (flight: FlightTemplate, revision: number) => Promise<State>;
  adopted: (state: State) => void;
  changed: () => void;
};

function applyEdits(source: FlightTemplate, edits: Edit[]): FlightTemplate {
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
    return {...state, flightLibrary: state.flightLibrary.map(flight => {
      const edits = this.edits.filter(edit => edit.flightNo === flight.flightNo);
      return edits.length ? applyEdits(flight, edits) : flight;
    })};
  }
  add(flightNo: string, role: TemplateRoleEdit): void {
    this.edits.push({flightNo, role: {...role}});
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
        const first = this.edits[0], batch = this.edits.filter(edit => edit.flightNo === first.flightNo);
        const current = this.adapter.current();
        const source = current.flightLibrary.find(f => f.flightNo === first.flightNo);
        if (!source) throw new Error('航班已改变，设置尚未保存，请核对后重试。');
        const flight = applyEdits(source, batch);
        const saved = await this.adapter.save(flight, current.revision);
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
