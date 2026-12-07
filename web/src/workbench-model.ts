export type Person = { id: string; name: string; eligibleRoleNames: string[]; active: boolean; teamLeader?: boolean; status?: string; remark?: string };
export type DutyRow = { date: string; dutyMemberIds: [string | null, string | null]; standbyMemberIds: (string | null)[]; standbyDate: string; adjusted: boolean; issues: string[] };
export type DutyEveningPreference = { flightNo: string; roleName: string; enabled: boolean };
export type DutyRoster = { enabled: boolean; anchorDate: string; monthAnchors?: Record<string,string>; dutyMemberIds: string[]; standbyMemberIds: string[]; overrides: Pick<DutyRow, "date" | "dutyMemberIds" | "standbyMemberIds">[]; eveningPreferences?: DutyEveningPreference[]; secondEveningPreferences?: DutyEveningPreference[] };
export type DutyStatistics = { revision: number; month: string; rows: DutyRow[]; dutyDifference: number; standbyDifference: number; people: { memberId: string; memberName: string; dutyQualified: boolean; standbyQualified: boolean; available: boolean; dutyCount: number; standbyCount: number; dutyDates: string[]; standbyDates: string[] }[] };
export type TeamLeaderSettings = { lastUsed: boolean; exemptFlightCount: boolean };
export type Flight = { id: string; flightNo: string; windowStart: string; windowEnd: string; rawHeader?: string; arrivalTime?: string | null; departureTime?: string | null };
export type Cell = { qualifiedMemberNames?: string[]; workModeOverride?: string | null; exclusiveSameFlightOverride?: boolean | null; id: string; flightId: string; flightNo: string; roleName: string; rawValue: string; internalNames: string[]; externalLabels: string[]; semantics: string; workStart: string | null; workEnd: string | null; fixedMemberNames: string[]; requiredCountOverride: number | null };
export type HalfRest = "early-finish" | "late-start" | "selected-flights" | null;
export type Attendance = { halfRest?: HalfRest; workFlightNos?: string[]; memberName: string; participating: boolean; availableFrom: string | null; availableUntil: string | null };
export type RelativeTiming = { anchor: "arrival" | "departure"; offsetMinutes: number; durationMinutes: number };
export type RoleConfig = { roleName: string; requiredCount: number | null; workMode?: string; concurrent?: boolean; exclusiveSameFlight?: boolean; relativeTiming?: RelativeTiming | null; flightTimings?: Record<string, RelativeTiming | null> };
export const flowFlightScopes = {'same-flight':'本航班','later-overlap':'重叠时段中较晚结束的航班','earlier-overlap':'重叠时段中较早结束的航班'} as const;
export type FlowFlightScope = keyof typeof flowFlightScopes;
export type HandoffPreference = { flightNo: string; arrivalRole: string; boardingRoles: string[]; enabled: boolean; ordered?: boolean; mode?:'priority'|'chain'; id?:string; targetFlightScopes?:Record<string,FlowFlightScope>; targetFlightScopeList?:FlowFlightScope[] };
export type SeparationGroup = {id:string; name:string; flightNo:string; roles:string[]; enabled:boolean};
export type ForbiddenHandoff = {flightNo:string; sourceRole:string; targets:{role:string; flightScope:FlowFlightScope}[]; enabled:boolean};
// Empty secondRole means the first role prefers an independent worker.
export type StaffingPreference = {flightNo:string; firstRole:string; secondRole:string; enabled:boolean};
export type BaggageWindow = {startBeforeMinutes:number; endBeforeMinutes:number; rotationMinutes:number; remainderToleranceMinutes?:number; timeBasis?:'flight-window'|'departure-offsets';handoffMode?:'fixed'|'flexible';twoPersonSecondRole?:'大件2'|'大件3'};
export type BaggageCoverage = {requiredPeople:number; groups:{start:string; end:string; requiredPeople:number; flights:string[]; turns:{start:string;end:string;role?:string}[]}[]};
export type WorkRules = { compactWorkEnabled?:boolean; staffingBalanceFlights?:string[]; staffingBalanceEnabled?:boolean; staffingPreferences?:StaffingPreference[]; baggageEnabled?:boolean; baggageWindow?:BaggageWindow|null; forbiddenHandoffs?:ForbiddenHandoff[]; separationGroups?:SeparationGroup[]; pairs: {flightNo:string; firstRole:string; secondRole:string; scope:"same-flight"|"later-flight"|"after-baggage"; mode:"separate"|"sequence"|"concurrent"}[]; baggage: {flightNo:string; position:number; targetRoles:string[]; enabled:boolean}[] };
export type TaskHandoffOption = {key:string; sourceTaskId:string; targetTaskId:string; sourceLabel:string; targetLabel:string; position:number|null};
export type DisplayPreferences = { layout: "flights" | "matrix"; zoom: number; cellSize: number };
export type PriorityFlightRole = { flightNo: string; roleName: string };
export type CoveragePriority = "protect" | "normal" | "leave-empty";
export type BalanceSettings = { coverageRoleOrder?: string[]; coveragePriorities?: { roleName: string; priority: CoveragePriority }[]; flightCountGap: number | null; priorityEnabled: boolean; priorityRoleNames: string[]; priorityFlightRoles?: PriorityFlightRole[]; priorityAdjustments: { month: string; memberId: string; flightNo?: string; roleName: string; delta: number }[] };
export type PriorityStatistics = { revision: number; month: string; months: string[]; totals: { memberId: string; count: number }[]; scopedTotals?: {flightNo: string; roleName: string; totals: {memberId: string; count: number}[]}[]; legacyAdjustments?: (BalanceSettings['priorityAdjustments'][number] & {memberName: string})[]; roles: { flightNo?: string; roleName: string; members: { memberId: string; memberName: string; qualified: boolean; historyCount: number; adjustment: number; effectiveCount: number; dates: string[] }[] }[] };
export type RoleStatistics = { revision: number; month: string; months: string[]; members: { memberId: string; memberName: string; removed: boolean }[]; totals: { memberId: string; count: number }[]; roles: { roleName: string; members: { memberId: string; memberName: string; qualified: boolean; count: number; dates: string[] }[] }[] };
export type MemberFlights = { memberId: string; memberName: string; flightIds: string[]; flightNos: string[]; count: number };
export type FlightTemplate = Omit<Flight, "id"> & { roleNames?: string[]; roles?: { qualifiedMemberIds?: string[]; roleName: string; requiredCount: number | null; exclusiveSameFlight?: boolean; supportRole?: boolean; workModeOverride?: string | null; workStart?: string | null; workEnd?: string | null }[] };
export type Day = { flowPreferences?: HandoffPreference[]; workRules?:WorkRules; workRulesOverride?:boolean; taskHandoffs?:string[]; attendanceMode?: string; releasePolicy?: string; phaseHandoffs?: [string, string][]; serviceDate: string; title: string; flights: Flight[]; roleNames: string[]; cells: Cell[]; remarks: { rawText: string; kind: string }[]; roster: string[]; roleConfigs: RoleConfig[]; memberConfigs: { memberName: string; eligibleRoleNames: string[] }[]; memberAvailability: Attendance[]; extraOccupancies: { id: string; label: string; memberNames: string[]; start: string; end: string }[]; remarksReviewed: boolean; transitionMinutes: number };
export type Assignment = { taskId: string; memberId: string };
export type Issue = { code: string; message: string; taskId: string | null; memberId: string | null; relatedTaskIds?: string[]; severity?: 'warning' | 'error' };
export type Candidate = { id: string; name: string; available: boolean; manualAllowed?: boolean; reasons: string[]; issues: Issue[]; revision: number; status: "assigned" | "blocked" | "continuation" | "concurrent" | "available" | "unverified"; label: string; requiresConfiguration?: boolean };
export type EditFeedback = { hasWarnings: boolean; message: string; issues: Issue[] };
export type EditPreview = { valid: boolean; revision: number; issues: Issue[]; suggestions: string[] };
export type Task = { supportSelection?: boolean; timingMode?: string; timingLabel?: string; concurrent?: boolean; exclusiveSameFlight?: boolean; id: string; flightId: string | null; roleId: string; start: string; end: string; requiredCount: number; lockedMemberIds: string[]; qualifiedMemberIds: string[] };

export function needsRedWarning(issue: Issue, schedule: Schedule): boolean {
  if (issue.severity === 'warning') return false;
  return issue.code !== "coverage_shortfall" || schedule.tasks.some(task => task.exclusiveSameFlight && (task.id === issue.taskId || issue.relatedTaskIds?.includes(task.id)));
}
export type Segment = { automatic_enabled?: boolean; timing_mode?: string; timing_label?: string; task_id: string; start: number; end: number; members: string[] };
export type Schedule = { memberFlights: MemberFlights[]; flights: Flight[]; tasks: Task[]; members: { id: string; name: string; teamLeader?: boolean; halfRest?: HalfRest; workFlightNos?: string[] }[]; assignments: Assignment[]; matrix: Record<string, Record<string, Segment[]>>; memberPaths: Record<string, { timing_mode?: string; timing_label?: string; member_name: string; task_id: string; role_id: string; start: number; end: number }[]> };
export type Plan = {
  ruleDiagnostics?: RuleDiagnostic[]; formalRuleDiagnostics?: RuleDiagnostic[];
  templateSyncReview?: string[]; cellNotes?: Record<string,string[]>; formalCellNotes?: Record<string,string[]>; configurationStatus?: {stale:boolean;changed:string[]}; formalConfigurationStatus?: {stale:boolean;changed:string[]}; baggageCoverage?:BaggageCoverage; baggageRulePreview?:BaggageCoverage; taskHandoffOptions?:TaskHandoffOption[]; personnelStates?: Record<string,string>; formalIssues?: Issue[]; formalDay?: Day | null; formalCellDrafts?: Record<string,string>; flightColumns?: string[]; preparationNotice?: string | null; undoAvailable?: boolean; editFeedback?: EditFeedback; preparationDay: Day; needsPreparation: boolean; handoffOptions: { sourceId: string; targetId: string; sourceNo: string; targetNo: string }[]; cellDrafts?: Record<string, string>; id: string; day: Day; inputRevision: number; draft: Assignment[]; adopted: { inputRevision: number; assignments: Assignment[] } | null; schedule: Schedule | null; formalSchedule: Schedule | null; valid: boolean; issues: Issue[]; rotationMinutes: number; rotationEnabled: boolean; preview: unknown; message: string; memberIds: Record<string, string> };
import type { RelaxedSettings, RelaxedSummary } from "./relaxed-shifts";
export type RuleDiagnostic = {key:string;scope:string;sourceRole:string;ruleId?:string|null;route:string;details:{code:string;kind:'blocked'|'conditional';title:string;source:string;target:string;reason:string;effect:string;suggestion:string}[]};
export type DailyRoleLimit = {roleName:string;enabled:boolean;maxCount:number};
export type State = { dutyMonthNeedsAlignment?: boolean; dailyRoleLimits?: DailyRoleLimit[]; dedicatedSupportThreshold: number; supportMode?: boolean; handoffSimplification?: {original:HandoffPreference[];preferences?:HandoffPreference[];error?:string}; flowRuleRoles?:string[]; baggageWindowDefaults?:BaggageWindow; groupedWorkRules?:WorkRules; workRules?:WorkRules; suggestedWorkRules?:WorkRules; historyPlanIds?: string[]; coveragePolicy?: { choices: Record<CoveragePriority, string> }; groupId?: "A" | "B"; relaxedShiftSummary?: RelaxedSummary; formalRelaxedShiftSummary?: RelaxedSummary | null; relaxedShiftSettings: RelaxedSettings; halfRestSettings: { exemptFlightCount: boolean }; dutyRoster: DutyRoster; personnelStatuses: string[]; teamLeaderSettings: TeamLeaderSettings; balanceSettings: BalanceSettings; priorityStatistics: PriorityStatistics; handoffPreferences: HandoffPreference[]; suggestedHandoffPreferences: HandoffPreference[]; displayPreferences: DisplayPreferences; flightLibrary: FlightTemplate[]; weeklyFlightPresets: Record<string, Omit<Flight,"id">[]>; flightTemplates: Omit<Flight,"id">[]; newRoleDefaults: Record<string,RoleConfig>; workModes: Record<string, string>; revision: number; people: Person[]; plans: Record<string, Plan>; selectedPlanId: string | null; migrationReport: unknown[]; configuration: Configuration; trialInfo?: { label: string; source: string; assumptions: string[] } };


export type Configuration = { roleConfigs: RoleConfig[]; rotationMinutes: number; rotationEnabled: boolean; transitionMinutes: number };
export type QualificationImport = { payload: { people: string[]; roles: { roleName: string; memberNames: string[] }[]; source: string }; expectedRevision: number; newPeopleCount: number; existingPeopleCount: number; newQualificationCount: number; inactivePeople: string[] };
export type CompleteConfigurationImport = { scopeLabel?: string; retainedChainCount?:number; historyDayCount?: number; historyPlanCount?: number; newHistoryPlanCount?: number; retainedHistoryPlanCount?: number; payload: { peopleIds?: Record<string,string>; flightLibrary?: FlightTemplate[]; relaxedShiftSettings?: RelaxedSettings; halfRestSettings?: State["halfRestSettings"]; teamLeaderSettings?: TeamLeaderSettings; peopleTeamLeaders?: Record<string,boolean>; peopleStatus?: Record<string,string>; peopleRemarks?: Record<string,string>; balanceSettings?: BalanceSettings; handoffPreferences?: HandoffPreference[]; displayPreferences?: DisplayPreferences; peopleActive?: Record<string, boolean>; day: Day; rotationEnabled: boolean; rotationMinutes: number; source: string }; expectedRevision: number; newPeopleCount: number; newQualificationCount: number; removedQualificationCount: number; peopleCount: number; flightCount: number; serviceDate: string };

export const html = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
export const time = (value: number) => {
  const day = Math.floor(value / 1440), clock = ((value % 1440) + 1440) % 1440;
  const prefix = day < 0 ? day === -1 ? "前日" : `前第${-day}日` : day === 0 ? "" : day === 1 ? "次日" : `第${day}日`;
  return `${prefix}${String(Math.floor(clock / 60)).padStart(2, "0")}:${String(clock % 60).padStart(2, "0")}`;
};

export const flowRoles = (state:State):string[] => state.flowRuleRoles ?? state.configuration.roleConfigs.map(r=>r.roleName);

export const flowRoleOptions = (roles: string[], selected: string, excluded: string[] = []): string =>
  roles.filter(role => role === selected || !excluded.includes(role)).map(role => `<option value="${html(role)}" ${role === selected ? 'selected' : ''}>${html(role)}</option>`).join('')
  + (selected && !roles.includes(selected) ? `<option value="${html(selected)}" selected disabled>${html(selected)}（不在当前岗位目录）</option>` : '');

export const flowRoleNotice = (roles: string[], referenced: string[]): string => {
  const unavailable = [...new Set(referenced.filter(role => !roles.includes(role)))];
  return unavailable.length ? `<p class="section-note inactive-rule-note" data-flow-unavailable>不在当前岗位目录：${unavailable.map(html).join('、')}。原引用保留，请明确替换或移除；不会自动更改旧配置或班表。</p>` : '';
};
