import type { Schedule } from './workbench-model';

/** Viewing numbers belong to this schedule's roster, never to a sorted projection. */
export function personnelNumbers(schedule: Schedule): ReadonlyMap<string, number> {
  return new Map(schedule.members.map((member, index) => [member.id, index + 1]));
}
