from __future__ import annotations

from functools import lru_cache

FLOW_FLIGHT_SCOPES = {
    'same-flight':'本航班',
    'later-overlap':'重叠时段中较晚结束的航班',
    'earlier-overlap':'重叠时段中较早结束的航班',
}
CROSS_FLIGHT_SCOPES = frozenset(FLOW_FLIGHT_SCOPES) - {'same-flight'}
FLOW_FLIGHT_SCOPE_LABELS = {**{label:scope for scope,label in FLOW_FLIGHT_SCOPES.items()},
    '重叠且晚结束的其他航班':'later-overlap','重叠且早结束的其他航班':'earlier-overlap'}


DUTY_SLOT_COUNT = 2
STANDBY_SLOT_COUNT = 2


def duty_members(record):
    """Read a roster/archive's own duty facts; legacy archives stay single-person."""
    if 'dutyMemberIds' in record:
        return tuple(i for i in record['dutyMemberIds'] if i is not None)
    identity = record.get('dutyMemberId')
    return (identity,) if identity is not None else ()


def normalize_duty_roster(value):
    """Explicit read upgrade only: preserve old manual duty and standby, add a vacancy."""
    from copy import deepcopy
    result = deepcopy(value)
    if isinstance(result, dict) and isinstance(result.get('overrides'), list):
        for row in result['overrides']:
            if isinstance(row, dict) and set(row) == {'date', 'dutyMemberId', 'standbyMemberIds'}:
                row['dutyMemberIds'] = [row.pop('dutyMemberId'), None]
    return result


def validate_duty_roster(value, member_ids=None):
    """Portable monthly roster inputs. Leave/status is checked on resolved rows."""
    from datetime import date
    from copy import deepcopy
    fields = {"enabled", "anchorDate", "dutyMemberIds", "standbyMemberIds", "overrides"}
    if not isinstance(value, dict) or not fields <= set(value) or set(value) - fields - {'eveningPreferences', 'secondEveningPreferences', 'monthAnchors'} or type(value["enabled"]) is not bool:
        raise ValueError("值班备勤设置字段不完整")
    def iso(text):
        if not isinstance(text, str) or date.fromisoformat(text).isoformat() != text:
            raise ValueError("轮值日期必须为YYYY-MM-DD")
        return date.fromisoformat(text)
    anchor = iso(value["anchorDate"])
    months = value.get('monthAnchors', {})
    if not isinstance(months, dict):
        raise ValueError('按月工作班日期必须为月份与本月日期的对应表')
    for month, reference in months.items():
        if not isinstance(month, str) or len(month) != 7 or iso(reference).strftime('%Y-%m') != month:
            raise ValueError('按月工作班日期必须属于对应月份')
    for key in ("dutyMemberIds", "standbyMemberIds"):
        ids = value[key]
        if not isinstance(ids, list) or any(not isinstance(i, str) or not i for i in ids) or len(ids) != len(set(ids)) or member_ids is not None and set(ids)-set(member_ids):
            raise ValueError("轮值资质名单包含重复或未知人员")
    rows = value["overrides"]
    if not isinstance(rows, list):
        raise ValueError("人工轮值必须为列表")
    seen = set()
    for row in rows:
        if not isinstance(row, dict) or set(row) != {"date", "dutyMemberIds", "standbyMemberIds"}:
            raise ValueError("人工轮值须保留两名值班位置，请刷新页面或使用新版轮值预览")
        day = iso(row["date"])
        # A realigned month keeps old manual rows on their original dates.
        # Only update_slot can create a current row, using resolved work dates.
        if row["date"] in seen or (row['date'][:7] not in months and (day-anchor).days % 2):
            raise ValueError("轮值日期重复或不属于基准工作班，请先恢复相关人工安排")
        seen.add(row["date"])
        standby = row["standbyMemberIds"]
        if not isinstance(standby, list) or len(standby) != STANDBY_SLOT_COUNT:
            raise ValueError("每班必须保留两个次日备勤位置")
        duty = row['dutyMemberIds']
        if not isinstance(duty, list) or len(duty) != DUTY_SLOT_COUNT:
            raise ValueError('每班必须保留两个值班位置')
        ids = [*duty, *standby]
        if any(i is not None and (not isinstance(i, str) or not i) for i in ids):
            raise ValueError("轮值人员ID无效")
        occupied = [i for i in ids if i is not None]
        if len(occupied) != len(set(occupied)) or member_ids is not None and set(occupied)-set(member_ids):
            raise ValueError("两名值班与两名备勤不能重复或引用未知人员")
    for preferences in duty_evening_preferences_by_slot(value):
        validate_duty_evening_preferences(preferences)
    return deepcopy(value)


def duty_month_anchor(settings, month):
    """One month can follow its actual work date without changing other months."""
    return settings.get('monthAnchors', {}).get(month, settings['anchorDate'])


def duty_evening_preferences_by_slot(settings):
    """The old common list becomes position one; missing position two inherits it.

    Keep the field optional on read so legacy cloud documents remain unchanged.
    An explicit empty second list means no preference for position two.
    """
    first = settings.get('eveningPreferences', [])
    return first, settings.get('secondEveningPreferences', first)


def validate_duty_evening_preferences(value):
    """Ordered alternatives for each duty member, never mandatory assignments."""
    if not isinstance(value, (list, tuple)):
        raise ValueError('值班晚间岗位优先项必须为列表')
    seen = set()
    for row in value:
        if not isinstance(row, dict) or set(row) != {'flightNo', 'roleName', 'enabled'}:
            raise ValueError('值班晚间岗位优先项字段无效')
        if (type(row['enabled']) is not bool
                or not isinstance(row['flightNo'], str) or not row['flightNo'].strip()
                or row['flightNo'] != row['flightNo'].strip()
                or not isinstance(row['roleName'], str) or row['roleName'] != row['roleName'].strip()):
            raise ValueError('值班晚间岗位须填写完整航班号、有效岗位及启用状态；岗位留空表示任意岗位')
        key = (row['flightNo'].upper(), row['roleName'])
        if key in seen:
            raise ValueError('值班晚间岗位优先项重复')
        seen.add(key)
    return value


def duty_evening_task_groups(scenario, preferences):
    """Selected flight/role is the evening scope; shared turns match real coverage.

    A match means at least one turn, not every turn or every alternative.
    Missing flights/roles stay portable and simply cannot match on that day.
    """
    validate_duty_evening_preferences(preferences)
    flight_nos = {f.id: f.flight_no.upper() for f in scenario.flights}
    return tuple((row, tuple(t.id for t in scenario.tasks if t.required_count > 0
        and (not row['roleName'] or t.role_id == row['roleName'])
        and any(flight_nos.get(f) == row['flightNo'].upper() for f in task_flight_ids(t))))
        for row in preferences if row['enabled'])


def validate_weekly_flights(value):
    """Optional weekday templates: Sunday=0. No personnel or duty facts carried."""
    if not isinstance(value, dict) or set(value) - set("0123456"):
        raise ValueError("每周航班的星期必须为0（星期日）至6（星期六）")
    for weekday, flights in value.items():
        if not isinstance(flights, list):
            raise ValueError("每周航班必须为列表")
        seen = set()
        for flight in flights:
            if not isinstance(flight, dict) or set(flight) != {"flightNo", "windowStart", "windowEnd"}:
                raise ValueError("常用航班只能包含航班号和明确保障起止，不可夹带人员安排")
            number = flight["flightNo"]
            if not isinstance(number, str) or not number.strip() or number != number.strip() or number in seen:
                raise ValueError("常用航班号为空或重复")
            seen.add(number)
            if not all(isinstance(flight[k], str) for k in ("windowStart", "windowEnd")) or parse_minutes(flight["windowEnd"]) <= parse_minutes(flight["windowStart"]):
                raise ValueError("常用航班保障时间无效，次日请明确填写")
    return value

from dataclasses import dataclass, field, replace
from typing import Literal
import re


def parse_minutes(value: int | str) -> int:
    """Minutes from the service date; date offsets are explicit, not clock guesses."""
    if type(value) is int:
        return value
    if not isinstance(value, str):
        raise TypeError("时间需要钟点或分钟数")
    match = re.fullmatch(r"(?:(前日)|前第(\d+)日|(次日)|第(\d+)日)?\s*(\d{2}):(\d{2})", value.strip())
    if not match:
        raise ValueError(f"时间格式无效：{value}；使用23:05、前日23:40或次日00:05")
    previous, previous_days, tomorrow, days, hours, minutes = match.groups()
    if int(hours) > 23 or int(minutes) > 59:
        raise ValueError(f"钟点无效：{value}")
    day_offset = -(1 if previous else int(previous_days or 0)) if previous or previous_days else (1 if tomorrow else int(days or 0))
    return day_offset * 1440 + int(hours) * 60 + int(minutes)


def format_minutes(value: int) -> str:
    value = parse_minutes(value)
    days, clock = divmod(value, 1440)
    prefix = "" if days == 0 else "次日" if days == 1 else f"第{days}日" if days > 1 else "前日" if days == -1 else f"前第{-days}日"
    return f"{prefix}{clock // 60:02d}:{clock % 60:02d}"


def default_relaxed_shift_settings():
    return {'earlyDepartureCutoffTime': '12:00', 'afternoonRestStartTime': '12:00',
            'afternoonRestEndTime': '18:00', 'lateShiftEndTime': '23:00', 'lateFlightNos': [],
            'earlyDepartureBalanceEnabled': True, 'earlyDepartureMaxDifference': 1,
            'afternoonRestBalanceEnabled': True, 'afternoonRestMaxDifference': 1}


def validate_relaxed_shift_settings(value, base=None):
    from copy import deepcopy
    defaults = default_relaxed_shift_settings()
    balance_keys = {k for k in defaults if k.endswith(('Enabled', 'Difference'))}
    if not isinstance(value, dict) or set(value) - set(defaults) - {'statisticsFlightNos'} or set(defaults) - balance_keys - set(value):
        raise ValueError('轻松班次设置字段不完整')
    value = {**defaults, **(base or {}), **value}
    for key in balance_keys:
        if key.endswith('Enabled'):
            if type(value[key]) is not bool:
                raise ValueError('轻松班次均衡开关须为是或否')
        elif type(value[key]) is not int or not 0 <= value[key] <= 31:
            raise ValueError('轻松班次目标差距须为0至31的整数')
    for key in set(value) - {'lateFlightNos', 'statisticsFlightNos'} - balance_keys:
        if not isinstance(value[key], str) or not re.fullmatch(r'\d{2}:\d{2}', value[key]):
            raise ValueError('轻松班次时间须为当日HH:MM')
        parse_minutes(value[key])
    if parse_minutes(value['afternoonRestStartTime']) >= parse_minutes(value['afternoonRestEndTime']):
        raise ValueError('下午无航班统计结束必须晚于开始')
    numbers = value['lateFlightNos']
    if not isinstance(numbers, list) or any(not isinstance(n, str) or not n.strip() or n != n.strip() for n in numbers) or len(numbers) != len(set(numbers)):
        raise ValueError('末班航班号不能为空或重复')
    if 'statisticsFlightNos' in value:
        numbers = value['statisticsFlightNos']
        if not isinstance(numbers, list) or any(not isinstance(n, str) or not n.strip() or n != n.strip() for n in numbers) or len(numbers) != len(set(numbers)):
            raise ValueError('统计航班号不能为空或重复')
    return deepcopy(value)


def relaxed_shift_task_groups(scenario, settings):
    """Shared classification for display facts and the optimization compiler."""
    settings = validate_relaxed_shift_settings(settings)
    flights = {f.id: f for f in scenario.flights}
    work = tuple(t for t in scenario.tasks if t.required_count > 0 and task_flight_ids(t))
    cutoff = parse_minutes(settings['earlyDepartureCutoffTime'])
    start, end = (parse_minutes(settings[k]) for k in ('afternoonRestStartTime', 'afternoonRestEndTime'))
    late_end = parse_minutes(settings['lateShiftEndTime'])
    late = set(settings['lateFlightNos'])
    return work, {
        'earlyDeparture': frozenset(t.id for t in work if t.end >= cutoff or any(
            flights[i].window_end > late_end or flights[i].flight_no in late for i in task_flight_ids(t))),
        'afternoonRest': frozenset(t.id for t in work if t.start < end and t.end > start),
    }


def relaxed_shift_facts(scenario, assignments, settings, duty_member_ids=()):
    """One fact per regular person/day from assigned flight tasks, never attendance alone."""
    settings = validate_relaxed_shift_settings(settings)
    work_tasks, blockers = relaxed_shift_task_groups(scenario, settings)
    tasks = {t.id: t for t in work_tasks}
    flights = {f.id: f for f in scenario.flights}
    occupied = {}
    for assignment in assignments:
        task = tasks.get(assignment.task_id)
        if task and task.required_count > 0 and task_flight_ids(task):
            occupied.setdefault(assignment.member_id, {})[task.id] = task
    selected_late = set(settings['lateFlightNos'])
    result = []
    for member in scenario.members:
        work = list(occupied.get(member.id, {}).values())
        if not work or member.team_leader or member.status != '正常':
            continue
        worked_flights = {identity for t in work for identity in task_flight_ids(t)}
        late = sorted({flights[i].flight_no for i in worked_flights if flights[i].flight_no in selected_late})
        last = max(work, key=lambda t: (t.end, t.start, t.id))
        last_numbers = sorted({flights[i].flight_no for i in task_flight_ids(last)})
        afternoon_off = not any(t.start > 720 for t in work)
        result.append({'memberId': member.id, 'memberName': member.name,
            'lastFlightNo': ' / '.join(last_numbers), 'lastEndTime': format_minutes(last.end),
            'lastFlightNos': last_numbers,
            'morningFree': not (any(t.start < 720 and t.end > 0 for t in work)
                or any(flights[i].window_start < 720 and flights[i].window_end > 0 for i in worked_flights)),
            'afternoonOff': afternoon_off,
            'afternoonFree': not afternoon_off and not any(t.id in blockers['afternoonRest'] for t in work)
                and any(t.start >= parse_minutes(settings['afternoonRestEndTime']) for t in work),
            'earlyDeparture': member.id not in duty_member_ids and not any(t.id in blockers['earlyDeparture'] for t in work),
            'afternoonRest': not any(t.id in blockers['afternoonRest'] for t in work),
            'lateFlightNos': late})
    return result


TaskKind = Literal["fixed", "mobile", "rotation", "support"]
TaskServiceStage = Literal["arrival", "boarding"]
ImportedCellSemantics = Literal["empty", "single", "simultaneous", "rotation", "external", "ambiguous"]

# Common rows from the owner's scheduling facts; demand and qualifications stay explicit.
GATE_ROLE_NAMES = ("督导", "入境申报", "接机1", "接机2", "大件行李拦截", "登机主验", "登机核验", "登机查验（VIP/F/优先通道）", "登机人证核对/队伍秩序维护", "特服")


@dataclass(frozen=True)
class Flight:
    id: str
    flight_no: str
    service_date: str
    window_start: int
    window_end: int
    location_id: str | None = None
    category: str | None = None
    arrival_time: int | None = None
    departure_time: int | None = None


@dataclass(frozen=True)
class Member:
    id: str
    name: str
    eligible_role_ids: frozenset[str]
    available_from: int
    available_until: int | None = None
    team_leader: bool = False
    status: str = "正常"
    half_rest: str | None = None
    work_flight_nos: tuple[str, ...] | None = None


def has_role_qualification(member: Member, role_id: str) -> bool:
    return role_id in member.eligible_role_ids


@dataclass(frozen=True)
class Task:
    id: str
    flight_id: str | None
    role_id: str
    start: int
    end: int
    required_count: int
    task_kind: TaskKind
    location_id: str | None = None
    locked_member_ids: tuple[str, ...] = ()
    service_stage: TaskServiceStage | None = None
    covered_flight_ids: tuple[str, ...] = ()
    timing_mode: str = "exact"
    concurrent: bool = False
    exclusive_same_flight: bool = False
    exclusive_flight_ids: tuple[str, ...] = ()
    qualified_member_ids: tuple[str, ...] | None = None


def has_task_qualification(member: Member, task: Task) -> bool:
    """Explicit flight-task lists replace the legacy role-wide qualification."""
    return (member.id in task.qualified_member_ids if task.qualified_member_ids is not None
            else has_role_qualification(member, task.role_id))


def validate_qualification_names(value):
    if (not isinstance(value, (list, tuple)) or any(not isinstance(n, str) or not n or n != n.strip() for n in value)
            or len(value) != len(set(value))):
        raise ValueError('航班岗位资质名单须为不重复的有效人员列表')
    return tuple(value)


def imported_cell_qualifications(day, cell):
    if cell.qualified_member_names is not None:
        return cell.qualified_member_names
    return tuple(c.member_name for c in day.member_configs if cell.role_name in c.eligible_role_names)


@dataclass(frozen=True)
class Rotation:
    task_id: str
    group_id: str
    segment_start: int
    segment_end: int
    required_count: int
    candidate_member_ids: tuple[str, ...]
    rotation_index: int | None = None


@dataclass(frozen=True)
class ExternalSupportRequirement:
    task_id: str
    count: int
    source_label: str
    resolved_member_name: str | None = None


@dataclass(frozen=True)
class ImportedFlight:
    id: str
    flight_no: str
    window_start: str
    window_end: str
    raw_header: str = ""
    arrival_time: str | None = None
    departure_time: str | None = None


def validate_relative_timing(value):
    if value is None:
        return None
    if (not isinstance(value, dict) or set(value) != {'anchor', 'offsetMinutes', 'durationMinutes'}
            or value['anchor'] not in {'arrival', 'departure'}
            or type(value['offsetMinutes']) is not int
            or type(value['durationMinutes']) is not int or not 1 <= value['durationMinutes'] <= 1440):
        raise ValueError('相对岗位时间须明确起降基准、整数偏移和1至1440分钟持续时长')
    return dict(value)


def validate_flight_timings(value):
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ValueError('航班岗位时间特例必须按明确航班号保存')
    for flight_no, timing in value.items():
        if (not isinstance(flight_no, str) or not flight_no or '*' in flight_no
                or flight_no != ''.join(flight_no.split()).upper()):
            raise ValueError('航班岗位时间特例请填写完整航班号，不支持通用或系列')
        validate_relative_timing(timing)
    return value


@dataclass(frozen=True)
class BaggageRotationSettings:
    enabled: bool = True
    interval_minutes: int = 60

    def __post_init__(self) -> None:
        if type(self.enabled) is not bool:
            raise ValueError("大件岗轮换开关必须是布尔值")
        if type(self.interval_minutes) is not int or not 1 <= self.interval_minutes <= 24 * 60:
            raise ValueError("大件岗轮换时长必须在 1 至 1440 分钟之间")


@dataclass(frozen=True)
class BaggageRotationSegment:
    start: str
    end: str


@dataclass(frozen=True)
class FlightHandoffSuggestion:
    source_flight_no: str
    target_flight_no: str
    suggested_from: str
    suggested_until: str
    candidate_names: tuple[str, ...]
    boarding_roles: tuple[str, ...]


@dataclass(frozen=True)
class ImportedCell:
    id: str
    role_name: str
    flight_id: str
    flight_no: str
    raw_value: str
    internal_names: tuple[str, ...]
    external_labels: tuple[str, ...]
    semantics: ImportedCellSemantics
    work_start: str | None = None
    work_end: str | None = None
    required_count_override: int | None = None
    fixed_member_names: tuple[str, ...] = ()
    work_mode_override: str | None = None
    exclusive_same_flight_override: bool | None = None
    qualified_member_names: tuple[str, ...] | None = None

    def __post_init__(self):
        if self.qualified_member_names is not None:
            validate_qualification_names(self.qualified_member_names)
        if self.work_mode_override is not None and self.work_mode_override not in WORK_MODES:
            raise ValueError(f"{self.flight_no} / {self.role_name} 的工作方式例外无效")
        if self.exclusive_same_flight_override is not None and type(self.exclusive_same_flight_override) is not bool:
            raise ValueError(f"{self.flight_no} / {self.role_name} 的专人专岗设置无效")


@dataclass(frozen=True)
class ImportedRemark:
    kind: Literal["support", "arrival", "other"]
    raw_text: str
    people: tuple[str, ...] = ()
    time: str | None = None


@dataclass(frozen=True)
class ImportedRoleConfig:
    role_name: str
    required_count: int | None = None
    work_mode: str = "timed"
    concurrent: bool = False
    exclusive_same_flight: bool = False
    relative_timing: dict | None = None
    flight_timings: dict | None = None

    def __post_init__(self):
        if self.work_mode not in WORK_MODES or type(self.concurrent) is not bool or type(self.exclusive_same_flight) is not bool:
            raise ValueError(f"岗位 {self.role_name} 的工作环节、兼任或专岗专人开关无效")
        validate_relative_timing(self.relative_timing)
        validate_flight_timings(self.flight_timings)
        if self.role_name == '大件行李拦截' and self.flight_timings:
            raise ValueError('大件岗请使用大件保障专用时段')


def role_flight_timing(config, flight_no):
    if config is None:
        return None
    key = ''.join(flight_no.split()).upper()
    return (config.flight_timings or {}).get(key, config.relative_timing)


@dataclass(frozen=True)
class ImportedMemberConfig:
    member_name: str
    eligible_role_names: tuple[str, ...] = ()


@dataclass(frozen=True)
class ImportedMemberAvailability:
    member_name: str
    participating: bool = False
    available_from: str | None = None
    available_until: str | None = None
    half_rest: str | None = None
    work_flight_nos: tuple[str, ...] | None = None

    def __post_init__(self):
        if self.half_rest not in HALF_REST_MODES:
            raise ValueError("半休方式必须为不半休、上午半休、下午半休或按航班选择")
        object.__setattr__(self, 'work_flight_nos', validate_work_flight_nos(self.half_rest, self.work_flight_nos))


@dataclass(frozen=True)
class ImportedOccupancy:
    id: str
    label: str
    member_names: tuple[str, ...]
    start: str
    end: str


@dataclass(frozen=True)
class ImportedDay:
    service_date: str
    title: str
    flights: tuple[ImportedFlight, ...]
    role_names: tuple[str, ...]
    cells: tuple[ImportedCell, ...]
    remarks: tuple[ImportedRemark, ...]
    role_configs: tuple[ImportedRoleConfig, ...] = ()
    member_configs: tuple[ImportedMemberConfig, ...] = ()
    member_availability: tuple[ImportedMemberAvailability, ...] = ()
    extra_occupancies: tuple[ImportedOccupancy, ...] = ()
    remarks_reviewed: bool = False
    transition_minutes: int = 0
    roster: tuple[str, ...] = ()
    release_policy: str = "flight"
    phase_handoffs: tuple[tuple[str, str], ...] = ()
    attendance_mode: str = "bounded"
    work_rules: dict | None = None
    work_rules_override: bool = False
    task_handoffs: tuple[str, ...] = ()
    dedicated_flight_protection: bool = True
    flow_preferences: tuple[dict, ...] | None = None
    strict_task_intervals: bool = False

    def __post_init__(self):
        if self.attendance_mode not in {"bounded", "duty"}:
            raise ValueError("当天出勤方式无效")
        if (type(self.work_rules_override) is not bool or type(self.dedicated_flight_protection) is not bool
                or type(self.strict_task_intervals) is not bool
                or (self.work_rules_override and self.work_rules is None)
                or any(not isinstance(k,str) for k in self.task_handoffs)):
            raise ValueError('当天岗位搭配覆盖或衔接确认无效')
        if self.work_rules is not None:
            validate_work_rules(self.work_rules)
        if self.flow_preferences is not None:
            validate_handoff_preferences(list(self.flow_preferences))


def imported_member_names(day: ImportedDay) -> tuple[str, ...]:
    names = [name for cell in day.cells for name in cell.internal_names]
    names.extend(name for remark in day.remarks for name in remark.people)
    names.extend(day.roster)
    return tuple(dict.fromkeys(names))


def template_required_count(template: dict | None, role_name: str) -> int | None:
    """Initial demand for a new day cell; existing day exceptions are separate."""
    if template is None:
        return None
    if 'roleNames' in template and role_name not in template['roleNames']:
        return 0
    return next((r.get('requiredCount') for r in template.get('roles', [])
                 if r['roleName'] == role_name), None)


def imported_required_count(day: ImportedDay, cell: ImportedCell) -> int | None:
    if cell.required_count_override is not None:
        return cell.required_count_override
    return next((config.required_count for config in day.role_configs if config.role_name == cell.role_name), None)


def imported_work_mode(day: ImportedDay, cell: ImportedCell) -> str:
    return cell.work_mode_override or next((r.work_mode for r in day.role_configs if r.role_name == cell.role_name), "timed")


def imported_exclusive_same_flight(day: ImportedDay, cell: ImportedCell) -> bool:
    if cell.exclusive_same_flight_override is not None:
        return cell.exclusive_same_flight_override
    return next((role.exclusive_same_flight for role in day.role_configs if role.role_name == cell.role_name), False)


def imported_concurrent(day: ImportedDay, cell: ImportedCell) -> bool:
    if cell.exclusive_same_flight_override is not None:
        return not cell.exclusive_same_flight_override
    return next((role.concurrent for role in day.role_configs if role.role_name == cell.role_name), False)


def imported_task_timing(day: ImportedDay, cell: ImportedCell):
    """Resolve explicit actual times, relative rules, then the phase envelope."""
    mode = imported_work_mode(day, cell)
    config = next((r for r in day.role_configs if r.role_name == cell.role_name), None)
    flight = next((f for f in day.flights if f.id == cell.flight_id), None)
    if flight is None:
        return None, ValidationIssue('unknown_flight', f'{cell.flight_no} 引用未知航班', cell.id)
    window = (day.work_rules or {}).get('baggageWindow')
    if day.strict_task_intervals:
        # Baggage keeps its dedicated window owner. Ordinary role timings use
        # the visible flight start as arrival and otherwise occupy the full
        # schedule window until a relative interval is configured.
        if cell.role_name == '大件行李拦截' and window is not None:
            if window.get('timeBasis') == 'flight-window':
                return (parse_minutes(flight.window_start), parse_minutes(flight.window_end), 'exact'), None
            start = parse_minutes(flight.window_end) - window['startBeforeMinutes']
            end = parse_minutes(flight.departure_time or flight.window_end) - window['endBeforeMinutes']
            if end <= start:
                return None, ValidationIssue('invalid_baggage_window', f'{cell.flight_no} 大件截载必须晚于开检，请核对模板结束、起飞和提前分钟', cell.id)
            return (start, end, 'exact'), None
        explicit = mode == 'timed' and (cell.work_start is not None or cell.work_end is not None)
        if explicit:
            if not cell.work_start or not cell.work_end:
                return None, ValidationIssue('missing_work_time', f'{cell.role_name} / {cell.flight_no} 请填写完整岗位起止', cell.id)
            return (parse_minutes(cell.work_start), parse_minutes(cell.work_end), 'exact'), None
        relative = role_flight_timing(config, cell.flight_no)
        if relative is not None:
            base = flight.window_start if relative['anchor'] == 'arrival' else flight.departure_time
            if base is None:
                return None, ValidationIssue('missing_relative_anchor', f'{cell.role_name} / {cell.flight_no} 缺少相对时间起降基准', cell.id)
            start = parse_minutes(base) + relative['offsetMinutes']
            return (start, start + relative['durationMinutes'], 'exact'), None
        return (parse_minutes(flight.window_start), parse_minutes(flight.window_end), 'phase'), None
    if cell.role_name == '大件行李拦截' and window is not None:
        if window.get('timeBasis') == 'flight-window':
            return (parse_minutes(flight.window_start), parse_minutes(flight.window_end), 'exact'), None
        start = parse_minutes(flight.window_end) - window['startBeforeMinutes']
        end = parse_minutes(flight.departure_time or flight.window_end) - window['endBeforeMinutes']
        if end <= start:
            return None, ValidationIssue('invalid_baggage_window', f'{cell.flight_no} 大件截载必须晚于开检，请核对模板结束、起飞和提前分钟', cell.id)
        return (start, end, 'exact'), None
    if day.flow_preferences is not None:
        start, end = flow_flight_window(flight)
        return (start, end, 'phase'), None
    relative = role_flight_timing(config, cell.flight_no)
    if cell.role_name == '大件行李拦截' and relative is None:
        # Old baggage cells can retain obsolete ordinary-cell times. Shared
        # coverage has always used flight windows unless a new rule opts in.
        return (parse_minutes(flight.window_start), parse_minutes(flight.window_end), 'phase'), None
    explicit = mode == 'timed' and (cell.work_start is not None or cell.work_end is not None)
    if explicit:
        if not cell.work_start or not cell.work_end:
            return None, ValidationIssue('missing_work_time', f'{cell.role_name} / {cell.flight_no} 请填写完整岗位起止', cell.id)
        start, end = parse_minutes(cell.work_start), parse_minutes(cell.work_end)
        return (start, end, 'exact'), None
    if relative is not None:
        base = flight.departure_time if relative['anchor'] == 'departure' else flight.arrival_time
        if base is None:
            return None, ValidationIssue('missing_relative_anchor', f'{cell.role_name} / {cell.flight_no} 缺少相对时间起降基准', cell.id)
        start = parse_minutes(base) + relative['offsetMinutes']
        return (start, start + relative['durationMinutes'], 'exact'), None
    if mode == 'timed' and cell.role_name != '大件行李拦截':
        return None, ValidationIssue('missing_work_time', f'{cell.role_name} / {cell.flight_no} 尚未填写岗位起止时间', cell.id)
    return (parse_minutes(flight.window_start), parse_minutes(flight.window_end), 'phase'), None


@dataclass(frozen=True)
class Scenario:
    service_date: str
    flights: tuple[Flight, ...]
    members: tuple[Member, ...]
    tasks: tuple[Task, ...]
    rotations: tuple[Rotation, ...] = ()
    external_support_requirements: tuple[ExternalSupportRequirement, ...] = ()
    model_version: str = "phase-0"
    minimum_transition_minutes: int = 0
    release_policy: str = "flight"
    phase_handoffs: tuple[tuple[str, str], ...] = ()
    work_rules: dict | None = None
    task_handoffs: tuple[str, ...] = ()
    flow_preferences: tuple[dict, ...] | None = None
    flight_count_gap: int | None = None
    priority_role_ids: tuple[str, ...] = ()
    team_leader_last: bool = True
    balance_exempt_team_leaders: bool = True
    balance_exempt_half_rest: bool = True
    priority_flight_roles: tuple[tuple[str, str], ...] = ()
    coverage_priorities: tuple[tuple[str, str], ...] = ()
    dedicated_flight_protection: bool = True
    coverage_role_order: tuple[str, ...] = ()
    # Missing rule versions belong to pre-rule examples and historical snapshots.
    # Current workspaces always supply True; this is not a user setting.
    regular_flight_required: bool = False
    selected_flights_required: bool = False
    flexible_task_release: bool = False
    strict_task_intervals: bool = False
    support_settings: dict | None = None
    # None belongs to historical snapshots, which keep full-flight protection.
    dedicated_support_threshold: int | None = None
    # Internal rule version; historical snapshots keep their original contract.
    dedicated_support_retention: bool = False
    # Protect overlapping flight windows even when actual tasks do not overlap.
    # Missing versions keep the historical task-window-only contract.
    dedicated_overlap_protection: bool = False
    cumulative_forbidden_handoffs: bool = False
    daily_role_limits: tuple[dict, ...] | None = None


@dataclass(frozen=True, order=True)
class Assignment:
    task_id: str
    member_id: str


def task_flight_ids(task: Task) -> tuple[str, ...]:
    """Actual flight identities served by one task; shared coverage takes precedence."""
    return tuple(dict.fromkeys(task.covered_flight_ids)) if task.covered_flight_ids else ((task.flight_id,) if task.flight_id is not None else ())


def task_work_interval(task: Task) -> tuple[int, int] | None:
    """Only explicitly timed tasks describe actual occupied minutes, including extra work."""
    return (task.start, task.end) if task.timing_mode == 'exact' else None


def work_time_segments(tasks):
    """Partition real intervals once; overlapping/shared work contributes busy minutes once."""
    intervals = {task.id: task_work_interval(task) for task in tasks}
    intervals = {key: value for key, value in intervals.items() if value is not None}
    points = sorted({point for interval in intervals.values() for point in interval})
    return tuple((start, end, tuple(key for key, (a, b) in intervals.items() if a <= start and b >= end))
                 for start, end in zip(points, points[1:])
                 if any(a <= start and b >= end for a, b in intervals.values()))


def member_work_minutes(scenario, assignments):
    """Actual (first-to-last span, internal waiting) per person; unknown timing is omitted."""
    tasks = {task.id: task for task in scenario.tasks}
    result = {}
    for member in scenario.members:
        selected = {a.task_id for a in assignments if a.member_id == member.id}
        intervals = [task_work_interval(tasks[key]) for key in selected]
        intervals = [interval for interval in intervals if interval is not None]
        span = max(b for a, b in intervals) - min(a for a, b in intervals) if intervals else 0
        busy = sum(b-a for a,b,_ in work_time_segments([tasks[key] for key in selected]))
        result[member.id] = (span, span-busy)
    return result


def task_dedicated_flight_ids(task: Task) -> tuple[str, ...]:
    return (task.exclusive_flight_ids or task_flight_ids(task)) if task.exclusive_same_flight else ()


def validate_support_settings(value):
    """A missing snapshot preserves the pre-support-mode contract."""
    if value is None:
        return None
    if (not isinstance(value, dict) or set(value) - {'enabled', 'roles', 'allowSameFlightHandoffs', 'selections'}
            or not {'enabled', 'roles'} <= set(value)
            or type(value['enabled']) is not bool or not isinstance(value['roles'], list)
            or ('allowSameFlightHandoffs' in value and type(value['allowSameFlightHandoffs']) is not bool)):
        raise ValueError('支援模式须有明确开关和岗位列表')
    seen = set()
    for row in value['roles']:
        if (not isinstance(row, dict) or set(row) != {'flightNo', 'roleName'}
                or any(not isinstance(v, str) or not v.strip() or v != v.strip() for v in row.values())):
            raise ValueError('支援岗位须明确航班和岗位名称')
        key = (row['flightNo'], row['roleName'])
        if key in seen:
            raise ValueError('同航班支援岗位不能重复')
        seen.add(key)
    if 'selections' in value:
        selections = value['selections']
        if (not isinstance(selections, dict) or any(
                not isinstance(task_id, str) or not task_id.strip() or task_id != task_id.strip()
                or not isinstance(ids, list)
                or any(not isinstance(identity, str) or not identity.strip() or identity != identity.strip() for identity in ids)
                or len(ids) != len(set(ids)) for task_id, ids in selections.items())):
            raise ValueError('支援人选须按实际岗位保存不重复的人员ID列表')
    return value


def support_configuration(enabled=False, library=()):
    return validate_support_settings({'enabled': enabled, 'allowSameFlightHandoffs': False, 'roles': [
        {'flightNo': flight['flightNo'], 'roleName': role['roleName']}
        for flight in library for role in flight.get('roles', ())
        if role.get('supportRole', False) and role['roleName'] in flight.get('roleNames', ())]})


def overlapping_flight_groups(scenario):
    """Strict overlap is transitive; touching windows begin a new group."""
    groups = []
    for flight in sorted(scenario.flights, key=lambda f: (f.window_start, f.window_end, f.id)):
        if not groups or flight.window_start >= groups[-1][1]:
            groups.append([flight.window_start, flight.window_end, {flight.id}])
        else:
            groups[-1][1] = max(groups[-1][1], flight.window_end)
            groups[-1][2].add(flight.id)
    return groups


def dedicated_support_threshold(value=2):
    """Single owner of the maintained default and explicit value validation."""
    if type(value) is not int or value < 0:
        raise ValueError('重叠航班专人专岗支援阈值须为非负整数')
    return value


def dedicated_group_support_permitted(scenario, identity, other):
    """Waive only the extra protection, within this flight's connected group."""
    if scenario.dedicated_support_threshold is None:
        return False
    other_flights = set(task_flight_ids(other))
    return bool(other_flights) and any(
        identity in identities and len(identities) > scenario.dedicated_support_threshold
        and other_flights <= identities
        for _, _, identities in overlapping_flight_groups(scenario))


def dedicated_support_retention_scopes(scenario):
    """Source dedicated tasks and real other-flight tasks for each triggered flight."""
    if not scenario.dedicated_support_retention or scenario.dedicated_support_threshold is None:
        return ()
    scopes = []
    for _, _, identities in overlapping_flight_groups(scenario):
        if len(identities) <= scenario.dedicated_support_threshold:
            continue
        for identity in sorted(identities):
            sources = tuple(t.id for t in scenario.tasks if identity in task_dedicated_flight_ids(t))
            others = tuple(t.id for t in scenario.tasks if (identities - {identity}).intersection(task_flight_ids(t)))
            if sources and others:
                scopes.append((identity, sources, others))
    return tuple(scopes)


def dedicated_support_retention_issues(scenario, assignments):
    """Check actual distinct people, independently of solver witnesses or slot counts."""
    issues = []
    flights = {f.id: f.flight_no for f in scenario.flights}
    members = {m.id: m.name for m in scenario.members}
    for identity, sources, others in dedicated_support_retention_scopes(scenario):
        source_members = {a.member_id for a in assignments if a.task_id in sources and a.member_id in members}
        outgoing_members = {a.member_id for a in assignments if a.task_id in others}
        if source_members and not source_members - outgoing_members:
            related = tuple(dict.fromkeys((*sources, *(a.task_id for a in assignments
                if a.member_id in source_members and a.task_id in others))))
            names = '、'.join(members[m] for m in sorted(source_members))
            issues.append(ValidationIssue('dedicated_support_retention',
                f'{flights[identity]}至少须留一名专岗人员不参与同组其他航班；当前专岗人员（{names}）全部跨班支援',
                related_task_ids=related))
    return issues


def task_support_flight_ids(scenario, task):
    """Selected support work belongs to a flight-role pair, including shared work."""
    settings = scenario.support_settings
    if not settings or not settings['enabled']:
        return ()
    chosen = {(r['flightNo'], r['roleName']) for r in settings['roles']}
    flights = {f.id: f.flight_no for f in scenario.flights}
    return tuple(identity for identity in task_flight_ids(task)
                 if (flights.get(identity), task.role_id) in chosen)


def support_selected_member_ids(scenario, task):
    """None is the legacy/ordinary contract; empty means explicitly unstaffed.

    Existing fixed names are explicit choices too. Never infer choices from an
    automatic draft, and never turn a choice into a qualification.
    """
    settings = scenario.support_settings
    if not settings or 'selections' not in settings or not task_support_flight_ids(scenario, task):
        return None
    return tuple(settings['selections'].get(task.id, task.locked_member_ids))


def with_support_selections(scenario, assignments, task_ids):
    """Apply an explicit human edit on a private scenario, including clearing."""
    settings = scenario.support_settings
    if not settings or 'selections' not in settings or not settings['enabled']:
        return scenario
    selections = {key: list(ids) for key, ids in settings['selections'].items()}
    affected = set(task_ids)
    for task in scenario.tasks:
        if task.id in affected and task_support_flight_ids(scenario, task):
            selections[task.id] = list(dict.fromkeys(a.member_id for a in assignments if a.task_id == task.id))
    return replace(scenario, support_settings={**settings, 'selections': selections})


def support_selection_issues(scenario, assignments):
    issues = []
    for task in scenario.tasks:
        selected = support_selected_member_ids(scenario, task)
        if selected is None:
            continue
        actual = {a.member_id for a in assignments if a.task_id == task.id}
        for identity in actual - set(selected):
            issues.append(ValidationIssue('support_not_selected',
                f'支援岗位 {task.id} 安排了未手动指定的人员 {identity}，请在本格选择人员', task.id, identity))
        for identity in set(selected) - actual:
            issues.append(ValidationIssue('support_selection_missing',
                f'支援岗位 {task.id} 未保持指定人员 {identity}，请检查人选或清空该位置', task.id, identity))
    return issues


def retained_support_selections(before, after):
    """Positional shared IDs may be reused for a different flight or turn."""
    old_tasks = {t.id: t for t in before.tasks} if before else {}
    old_flights = {f.id: f.flight_no for f in before.flights} if before else {}
    new_flights = {f.id: f.flight_no for f in after.flights} if after else {}
    def identity(task, flights):
        return (task.role_id, tuple(flights.get(key) for key in task_flight_ids(task)),
                (task.start, task.end) if task.covered_flight_ids or task.id.startswith('imported-baggage-') else None)
    unchanged = {t.id for t in after.tasks if t.id in old_tasks
                 and identity(t, new_flights) == identity(old_tasks[t.id], old_flights)} if after else set()
    settings = before.support_settings if before else None
    return {key: list(ids) for key, ids in (settings or {}).get('selections', {}).items() if key in unchanged}


def support_group_conflict(scenario, first, second):
    settings = scenario.support_settings
    if not settings or not settings['enabled'] or first.id == second.id:
        return None
    first_flights, second_flights = task_flight_ids(first), task_flight_ids(second)
    if settings.get('allowSameFlightHandoffs', False) and len(first_flights) == 1 and first_flights == second_flights:
        return None  # Only this restriction is waived; ordinary handoff rules still apply.
    rotations = {r.task_id: r for r in scenario.rotations}
    a, b = rotations.get(first.id), rotations.get(second.id)
    if (a and b and a.group_id == b.group_id and a.rotation_index is not None
            and a.rotation_index == b.rotation_index):
        return None  # Fragments of one shared turn are one actual job.
    for source, other in ((first, second), (second, first)):
        selected = set(task_support_flight_ids(scenario, source))
        if not selected:
            continue
        for start, end, identities in overlapping_flight_groups(scenario):
            if selected.intersection(identities) and (
                    identities.intersection(task_flight_ids(other))
                    or not task_flight_ids(other) and start < other.end and other.start < end):
                numbers = '、'.join(f.flight_no for f in scenario.flights if f.id in identities)
                if settings.get('allowSameFlightHandoffs', False):
                    return 'support_group_exclusive', f'支援模式：{source.role_id} 人员可在同一航班内正常衔接，不能再承担整组重叠航班（{numbers}）中其他航班的岗位或其他明确占用'
                return 'support_group_exclusive', f'支援模式：{source.role_id} 已固定人员，在整组重叠航班（{numbers}）中只能承担一个任务，不能再兼任其他岗位'
    return None


COVERAGE_PRIORITIES = {'protect': '优先保岗', 'normal': '正常安排', 'leave-empty': '缺人时优先留空'}


def validate_coverage_priorities(items, role_names=None):
    if not isinstance(items, list):
        raise ValueError('保岗优先级必须为列表')
    seen = set()
    for item in items:
        if (not isinstance(item, dict) or set(item) != {'roleName', 'priority'}
                or any(not isinstance(v, str) or not v or v != v.strip() for v in item.values())
                or item['priority'] not in COVERAGE_PRIORITIES):
            raise ValueError('保岗优先级需明确岗位及有效档位')
        role = item['roleName']
        if role in seen or role_names is not None and role not in role_names:
            raise ValueError('保岗优先级重复或引用未知岗位')
        seen.add(role)


def task_automatic_enabled(scenario: Scenario, task: Task) -> bool:
    """Manual baggage turns remain real work when automatic staffing is off."""
    return (task.role_id != '大件行李拦截' or (scenario.work_rules or {}).get('baggageEnabled', True)
            or bool(support_selected_member_ids(scenario, task)))


def task_coverage_priority(scenario: Scenario, task: Task) -> str:
    """One role policy applies across flights, shared tasks and rotation segments."""
    return dict(scenario.coverage_priorities).get(task.role_id, 'normal')


def validate_coverage_role_order(items, role_names=None):
    if (not isinstance(items, list)
            or any(not isinstance(role, str) or not role or role != role.strip() for role in items)
            or len(items) != len(set(items))
            or role_names is not None and not set(items) <= set(role_names)):
        raise ValueError('同档保岗顺序必须是不重复的有效岗位列表')


def coverage_order_weights(scenario: Scenario) -> dict[str, int]:
    """Bounded, additive preference within each tier; never a staffing constraint.

    Omitted roles tie with the last listed role. Empty/one-role tiers have no
    preference. Callers must retain the existing coverage objectives first.
    """
    priorities = dict(scenario.coverage_priorities)
    weights = {}
    for tier in COVERAGE_PRIORITIES:
        roles = [role for role in scenario.coverage_role_order if priorities.get(role, 'normal') == tier]
        weights.update((role, len(roles) - index - 1) for index, role in enumerate(roles))
    return weights


def coverage_signature(scenario: Scenario, assignments) -> tuple[int, ...]:
    """Staffed counts of the existing coverage goals, including shared tasks once."""
    counts = {}
    for assignment in assignments:
        counts[assignment.task_id] = counts.get(assignment.task_id, 0) + 1
    return tuple(sum(counts.get(t.id, 0) for t in group) for group in coverage_task_groups(scenario))


def coverage_task_groups(scenario: Scenario) -> tuple[tuple[Task, ...], ...]:
    """Selected support coverage/order first, then dedicated/flight-end coverage.

    Shared rotation segments represent one position even across flight columns.
    Flight envelopes determine urgency; a task's precise end cannot reorder its flight.
    Explicit leave-empty policy remains outside the support promotion.
    """
    ends = {f.id: f.window_end for f in scenario.flights}
    by_end = {}
    for task in scenario.tasks:
        if not task_automatic_enabled(scenario, task):
            continue
        end = min((ends[f] for f in task_flight_ids(task)), default=task.end)
        by_end.setdefault(end, []).append(task)
    groups = []
    support = tuple(t for t in scenario.tasks
                    if task_automatic_enabled(scenario, t) and task_support_flight_ids(scenario, t))
    weights = coverage_order_weights(scenario)
    for priority in COVERAGE_PRIORITIES:
        if priority == 'leave-empty':
            continue
        tier = tuple(t for t in support if task_coverage_priority(scenario, t) == priority)
        if not tier:
            continue
        groups.append(tier)
        # Keep as many support positions as possible, then keep the maintained
        # role order within that tier, before staffing ordinary flight work.
        for weight in sorted({weights.get(t.role_id, 0) for t in tier}, reverse=True):
            ordered = tuple(t for t in tier if weights.get(t.role_id, 0) == weight)
            if weight and ordered != tier:
                groups.append(ordered)
    dedicated = tuple(t for t in scenario.tasks if t.exclusive_same_flight and task_automatic_enabled(scenario, t))
    if dedicated:
        groups.append(dedicated)
    for end in sorted(by_end):
        for priority in COVERAGE_PRIORITIES:
            group = tuple(t for t in by_end[end] if task_coverage_priority(scenario, t) == priority)
            if group and group != dedicated:
                groups.append(group)
    return tuple(groups)


def coverage_shortage_windows(scenario: Scenario):
    """Overlapping staffing windows, with ordinary and leave-empty tasks.

    A shared baggage block connects all of its flights. Actual blocks can
    extend a flight window; touching endpoints alone do not share a shortage.
    This is an automatic staffing preference, never an assignment prohibition.
    """
    flights = {f.id: f for f in scenario.flights}
    intervals = []
    for task in scenario.tasks:
        if not task_automatic_enabled(scenario, task):
            continue
        related = [flights[f] for f in task_flight_ids(task) if f in flights]
        intervals.append((min([task.start] + [f.window_start for f in related]),
                          max([task.end] + [f.window_end for f in related]), task))
    windows = []
    for start, end, task in sorted(intervals, key=lambda item: (item[0], item[1], item[2].id)):
        if windows and start < windows[-1][0]:
            windows[-1][0] = max(windows[-1][0], end)
            windows[-1][1].append(task)
        else:
            windows.append([end, [task]])
    return tuple((tuple(t for t in tasks if task_coverage_priority(scenario, t) != 'leave-empty'),
                  tuple(t for t in tasks if task_coverage_priority(scenario, t) == 'leave-empty'))
                 for _, tasks in windows)


def coverage_optimization_groups(scenario: Scenario):
    """Keep dedicated precedence, then ordinary coverage, then leave-empty."""
    ordinary, leave_empty = [], []
    for group in coverage_task_groups(scenario):
        if all(t.exclusive_same_flight for t in group):
            ordinary.append(group)
            continue
        for selected, target in ((False, ordinary), (True, leave_empty)):
            tasks = tuple(t for t in group
                          if (task_coverage_priority(scenario, t) == 'leave-empty') == selected)
            if tasks:
                target.append(tasks)
    return tuple(ordinary), tuple(leave_empty)


def single_switch_role_settings(role):
    """Normalize newly maintained input, never archived role/task snapshots."""
    exclusive = role.get('exclusiveSameFlight', False)
    if type(exclusive) is not bool or ('concurrent' in role and type(role['concurrent']) is not bool):
        raise ValueError('专岗专人开关必须为布尔值')
    return {**role, 'concurrent': not exclusive}


def member_flight_participation(scenario: Scenario, assignments) -> dict[str, frozenset[str]]:
    """All participating members, including zero-flight staff, with deduplicated flights."""
    result = {member.id: set() for member in scenario.members}
    tasks = {task.id: task for task in scenario.tasks}
    known_flights = {flight.id for flight in scenario.flights}
    for assignment in assignments:
        task = tasks.get(assignment.task_id)
        if task is not None and assignment.member_id in result:
            result[assignment.member_id].update(known_flights.intersection(task_flight_ids(task)))
    return {identity: frozenset(flights) for identity, flights in result.items()}


def required_flight_members(scenario: Scenario) -> tuple[Member, ...]:
    """Every normal attending regular worker; qualification never exempts them."""
    return tuple(m for m in scenario.members if member_available(m) and not m.team_leader) if scenario.regular_flight_required else ()


def minimum_flight_issues(scenario: Scenario, assignments) -> list[ValidationIssue]:
    participation = member_flight_participation(scenario, assignments)
    return [ValidationIssue('member_without_flight', f'{m.name}：当天参加排班，必须至少安排一个实际航班；当前为0班', member_id=m.id)
            for m in required_flight_members(scenario) if not participation[m.id]]


def required_selected_flights(scenario: Scenario) -> tuple[tuple[Member, Flight], ...]:
    """Each checked flight is an actual duty, including for a team leader."""
    if not scenario.selected_flights_required:
        return ()
    return tuple((member, flight) for member in scenario.members
                 if member_available(member) and member.half_rest == 'selected-flights'
                 for flight in scenario.flights if flight.flight_no in (member.work_flight_nos or ()))


def selected_flight_issues(scenario: Scenario, assignments) -> list[ValidationIssue]:
    participation = member_flight_participation(scenario, assignments)
    return [ValidationIssue('selected_flight_missing',
            f'{member.name}：已勾选{flight.flight_no}，必须在该航班安排至少一个实际岗位；当前未安排', member_id=member.id)
            for member, flight in required_selected_flights(scenario) if flight.id not in participation[member.id]]


def member_role_flight_counts(scenario: Scenario, assignments, role_ids=None) -> dict[tuple[str, str], int]:
    """Count each member/role/flight once, regardless of compatible duties or segments."""
    roles = tuple(dict.fromkeys(role_ids if role_ids is not None else (task.role_id for task in scenario.tasks)))
    result = {(member.id, role): set() for member in scenario.members for role in roles}
    for member_id, flight_id, role in member_flight_role_participation(scenario, assignments):
        key = member_id, role
        if key in result:
            result[key].add(flight_id)
    return {key: len(flights) for key, flights in result.items()}


def validate_daily_role_limits(items, role_names=None):
    if not isinstance(items, list):
        raise ValueError('每日岗位次数上限必须为列表')
    seen = set()
    for row in items:
        if not isinstance(row, dict) or set(row) != {'roleName', 'enabled', 'maxCount'}:
            raise ValueError('每日岗位次数上限字段不完整或未知')
        role = row['roleName']
        if not isinstance(role, str) or not role.strip() or role != role.strip() or role in seen:
            raise ValueError('每日岗位次数上限的岗位为空或重复')
        if role_names is not None and role not in role_names:
            raise ValueError('每日岗位次数上限引用未知岗位')
        if type(row['enabled']) is not bool or type(row['maxCount']) is not int or row['maxCount'] < 1:
            raise ValueError('每日岗位次数上限须填写启用开关和至少1次的整数')
        seen.add(role)
    return [dict(row) for row in items]


def daily_role_duty_groups(scenario, role):
    """One actual duty: split flight/role once; each shared task/rotation once."""
    groups = {}
    for task in scenario.tasks:
        flights = task_flight_ids(task)
        if task.role_id != role or not flights:
            continue
        key = ('task', task.id) if task.task_kind == 'rotation' or len(flights) > 1 else ('flight', flights[0])
        groups.setdefault(key, []).append(task.id)
    return tuple(tuple(ids) for ids in groups.values())


def daily_role_limit_issues(scenario, assignments):
    assigned = {(a.member_id, a.task_id) for a in assignments}
    issues = []
    for row in scenario.daily_role_limits or ():
        if not row['enabled']:
            continue
        groups = daily_role_duty_groups(scenario, row['roleName'])
        for member in scenario.members:
            duties = [ids for ids in groups if any((member.id, t) in assigned for t in ids)]
            if len(duties) > row['maxCount']:
                related = tuple(t for ids in duties for t in ids if (member.id, t) in assigned)
                issues.append(ValidationIssue('daily_role_limit_exceeded',
                    f"{member.name}：{row['roleName']}当天已担任{len(duties)}次，超过每日上限{row['maxCount']}次",
                    member_id=member.id, related_task_ids=related))
    return issues


def daily_role_limit_shortfall_reason(scenario, task, assignments):
    row = next((r for r in scenario.daily_role_limits or () if r['enabled'] and r['roleName'] == task.role_id), None)
    if row is None:
        return None
    eligible = [m for m in scenario.members if eligible_task_member(scenario, m, task)]
    if not eligible:
        return None
    if all(any(i.member_id == m.id for i in daily_role_limit_issues(scenario, (*assignments, Assignment(task.id,m.id)))) for m in eligible):
        return f"可用人员已达到{task.role_id}每日上限{row['maxCount']}次，不能重复补岗"
    return None


def member_flight_role_participation(scenario: Scenario, assignments) -> frozenset[tuple[str, str, str]]:
    """Actual member/flight-id/role facts; split and shared tasks count once."""
    tasks = {task.id: task for task in scenario.tasks}
    members = {member.id for member in scenario.members}
    flights = {flight.id for flight in scenario.flights}
    return frozenset((a.member_id, flight_id, tasks[a.task_id].role_id)
        for a in assignments if a.member_id in members and a.task_id in tasks
        for flight_id in task_flight_ids(tasks[a.task_id]) if flight_id in flights)


def default_balance_settings() -> dict:
    return {"flightCountGap": None, "priorityEnabled": False,
            "priorityRoleNames": [], "priorityAdjustments": []}


def default_team_leader_settings() -> dict:
    return {"lastUsed": True, "exemptFlightCount": True}


def validate_team_leader_settings(value) -> dict:
    if not isinstance(value, dict) or set(value) != set(default_team_leader_settings()) or any(type(v) is not bool for v in value.values()):
        raise ValueError("分队长设置需完整填写最后使用、航班数豁免两个布尔开关")
    return dict(value)


def flight_balance_members(scenario: Scenario) -> tuple[Member, ...]:
    """One owner for the hard flight-count comparison population."""
    return tuple(m for m in scenario.members if member_available(m)
                 and not (scenario.balance_exempt_team_leaders and m.team_leader)
                 and not (scenario.balance_exempt_half_rest and m.half_rest))


# Retired values are accepted only to read and validate saved archives.
ACTIVE_HALF_REST_MODES = (None, "selected-flights")
HALF_REST_MODES = (*ACTIVE_HALF_REST_MODES, "early-finish", "late-start")
HALF_REST_LABELS = {None: "不半休", "early-finish": "下午半休", "late-start": "上午半休", "selected-flights": "按航班选择"}


def half_rest_preparation_issues(scenario: Scenario) -> list[ValidationIssue]:
    return [ValidationIssue('retired_half_rest', f'{m.name}：旧半休方式已取消，请重新勾选可工作航班或取消半休', member_id=m.id)
            for m in scenario.members if m.half_rest not in ACTIVE_HALF_REST_MODES] + [
        ValidationIssue('empty_work_flights', f'{m.name}：普通人员当天至少安排一个航班，请至少勾选一个可工作航班', member_id=m.id)
        for m in required_flight_members(scenario) if m.half_rest == 'selected-flights' and not m.work_flight_nos]


def validate_work_flight_nos(mode, values, flight_nos=None):
    if values is None and mode != 'selected-flights':
        return None
    if (mode != 'selected-flights' or not isinstance(values, (list, tuple))
            or any(not isinstance(n, str) or not n.strip() or n != n.strip() for n in values)
            or len(values) != len(set(values))):
        raise ValueError('按航班半休须提供不重复的可工作航班列表')
    if flight_nos is not None and set(values) - set(flight_nos):
        raise ValueError('可工作航班不在当天航班中')
    return tuple(values)


def default_half_rest_settings():
    return {"exemptFlightCount": True}


def validate_half_rest_settings(value):
    if not isinstance(value, dict) or set(value) != {"exemptFlightCount"} or type(value['exemptFlightCount']) is not bool:
        raise ValueError("半休设置需填写航班数豁免布尔开关")
    return dict(value)


def half_rest_period_violation(member: Member, task: Task, scenario=None) -> str | None:
    """Check operational morning by task start, matching check-in's 06:00–12:00 rule."""
    morning = 360 <= task.start % 1440 < 720
    if member.half_rest == 'selected-flights' and task_flight_ids(task):
        flights = {f.id: f.flight_no for f in scenario.flights} if scenario else {}
        if any(flights.get(identity) not in (member.work_flight_nos or ()) for identity in task_flight_ids(task)):
            return '此人员未勾选本任务覆盖的全部航班，不能安排'
    if member.half_rest == "late-start" and morning:
        return "上午半休人员不得安排06:00至12:00前开始的岗位"
    if member.half_rest == "early-finish" and not morning:
        return "下午半休人员只能安排06:00至12:00前开始的岗位"
    return None


PERSONNEL_STATUSES = ("正常", "病假", "休假")
MEMBER_STATUSES = (*PERSONNEL_STATUSES, "停用", "已删除")


def validate_personnel_details(status, remark):
    if status not in PERSONNEL_STATUSES or not isinstance(remark, str):
        raise ValueError("人员状态必须为正常、病假或休假，备注必须为文本")


def personnel_status(person) -> str:
    """Effective availability, including legacy enablement and retained deletion identity."""
    return "已删除" if person.get("deleted", False) else "停用" if not person["active"] else person.get("status", "正常")


def personnel_states(people) -> dict[str, str]:
    return {p["id"]: personnel_status(p) for p in people if personnel_status(p) != "正常"}


def member_available(member: Member) -> bool:
    return member.status == "正常"


def scarce_role_groups(scenario: Scenario) -> tuple[tuple[str, ...], ...]:
    """Relatively scarce demanded roles, fewest attending qualified people first."""
    roles = {task.role_id for task in scenario.tasks if task.required_count > 0 and task_flight_ids(task)}
    counts = {role: sum(member_available(member) and any(has_task_qualification(member, task)
                        for task in scenario.tasks if task.role_id == role and task_flight_ids(task))
                        for member in scenario.members) for role in roles}
    broadest = max(counts.values(), default=0)
    return tuple(tuple(sorted(role for role in roles if counts[role] == count))
                 for count in sorted(set(counts.values())) if count < broadest)


def validate_priority_flight_roles(items, role_names=None):
    if not isinstance(items, list):
        raise ValueError('航班重点岗位必须为列表')
    seen = set()
    for item in items:
        if (not isinstance(item, dict) or set(item) != {'flightNo', 'roleName'}
                or any(not isinstance(v, str) or not v or v != v.strip() for v in item.values())):
            raise ValueError('重点岗位必须明确填写航班号和岗位')
        pair = item['flightNo'], item['roleName']
        if pair in seen or role_names is not None and pair[1] not in role_names:
            raise ValueError('航班重点岗位重复或引用未知岗位')
        seen.add(pair)


def validate_balance_settings(value, role_names, member_ids=None) -> dict:
    """One configuration contract for editable balance rules and monthly corrections."""
    from copy import deepcopy
    from datetime import date
    import re

    required = set(default_balance_settings())
    if not isinstance(value, dict) or not required <= set(value) or set(value) - required - {'priorityFlightRoles', 'coveragePriorities', 'coverageRoleOrder'}:
        raise ValueError("重点轮换与航班数设置字段不完整或未知")
    gap = value["flightCountGap"]
    if gap is not None and (type(gap) is not int or gap < 0):
        raise ValueError("当天航班数最大差距必须为空或非负整数")
    if type(value["priorityEnabled"]) is not bool:
        raise ValueError("重点岗位轮换开关必须是布尔值")
    roles = value["priorityRoleNames"]
    catalog = set(role_names)
    if 'coveragePriorities' in value:
        validate_coverage_priorities(value['coveragePriorities'], catalog)
    if 'coverageRoleOrder' in value:
        validate_coverage_role_order(value['coverageRoleOrder'], catalog)
    if 'priorityFlightRoles' in value:
        validate_priority_flight_roles(value['priorityFlightRoles'], catalog)
    if (not isinstance(roles, list)
            or any(not isinstance(role, str) or not role or role != role.strip() or role not in catalog for role in roles)
            or len(roles) != len(set(roles))):
        raise ValueError("重点岗位名单必须为不重复的现有岗位")
    adjustments = value["priorityAdjustments"]
    if not isinstance(adjustments, list):
        raise ValueError("重点岗位次数修正必须为列表")
    known_members = set(member_ids) if member_ids is not None else None
    seen = set()
    for adjustment in adjustments:
        if not isinstance(adjustment, dict) or set(adjustment) not in ({"month", "memberId", "roleName", "delta"}, {"month", "memberId", "roleName", "delta", "flightNo"}):
            raise ValueError("重点岗位次数修正字段不完整或未知")
        month, member, role, delta = (adjustment[key] for key in ("month", "memberId", "roleName", "delta"))
        if not isinstance(month, str) or re.fullmatch(r"[0-9]{4}-[0-9]{2}", month) is None:
            raise ValueError("重点岗位次数修正月份必须为有效的YYYY-MM")
        try:
            date.fromisoformat(month + "-01")
        except ValueError as error:
            raise ValueError("重点岗位次数修正月份无效") from error
        if not isinstance(member, str) or not member or member != member.strip() or known_members is not None and member not in known_members:
            raise ValueError("重点岗位次数修正人员无效")
        if not isinstance(role, str) or role not in catalog:
            raise ValueError("重点岗位次数修正引用了不存在的岗位")
        if type(delta) is not int:
            raise ValueError("重点岗位次数修正必须是整数")
        flight = adjustment.get('flightNo')
        if 'flightNo' in adjustment and (not isinstance(flight, str) or not flight or flight != flight.strip()):
            raise ValueError('重点次数修正航班号无效')
        key = (month, member, flight, role)
        if key in seen:
            raise ValueError("同月同人同航班同岗的次数修正不能重复")
        seen.add(key)
    return deepcopy(value)


@dataclass(frozen=True)
class Personnel:
    id: str
    name: str
    eligible_role_names: tuple[str, ...] = ()
    active: bool = True
    team_leader: bool = False
    status: str = "正常"
    remark: str = ""


@dataclass(frozen=True)
class ValidationIssue:
    code: str
    message: str
    task_id: str | None = None
    member_id: str | None = None
    related_task_ids: tuple[str, ...] = ()

    @property
    def severity(self):
        return 'warning' if self.code in {'coverage_order_unmet','continuation_chain_unmet','task_release_time_unverified'} else 'error'


@dataclass(frozen=True)
class SolveResult:
    status: Literal["OPTIMAL", "FEASIBLE", "INFEASIBLE", "TIMED_OUT", "MODEL_INVALID"]
    assignments: tuple[Assignment, ...] = ()
    external_support_by_task: dict[str, int] = field(default_factory=dict)
    diagnostics: tuple[str, ...] = ()


def draft_blocking_issues(issues):
    """Shortfalls and soft preference notices never waive a hard violation."""
    return [issue for issue in issues if issue.code != "coverage_shortfall" and issue.severity != 'warning']


WORK_MODES = {"timed": "特殊实际时段", "arrival": "接机环节", "boarding": "登机环节", "continuous": "全程保障"}


def validate_flight_scope(value):
    """Existing exact numbers, global *, or one explicit trailing prefix star."""
    if not isinstance(value, str) or not value.strip() or value != value.strip():
        raise ValueError('适用航班不能为空或含首尾空格')
    if '*' in value and value != '*' and (value.count('*') != 1 or not value.endswith('*') or not value[:-1].isascii() or not value[:-1].isalnum()):
        raise ValueError('航班系列请填写如CX*，只支持字母数字前缀和一个末尾星号')
    return value


def applicable_flight_rule(rows, flight_no):
    """Choose one row: exact > longest prefix > global, including disabled rows.

    Callers first filter by their own role/pair/rotation key. No merging here.
    """
    def priority(row):
        scope = row['flightNo']
        if scope == '*':
            return 0
        if flight_no and scope == flight_no:
            return len(flight_no) + 1
        if flight_no and scope.endswith('*') and flight_no.startswith(scope[:-1]):
            return len(scope) - 1
        return -1
    return max((r for r in rows if priority(r) >= 0), key=priority, default=None)


def validate_handoff_preferences(preferences, role_names=None, flight_numbers=None):
    """Stored source/ordered-target rules; qualification remains independent."""
    if not isinstance(preferences, list):
        raise ValueError("岗位接续偏好必须为列表")
    seen = set()
    for item in preferences:
        required = {"flightNo", "arrivalRole", "boardingRoles", "enabled"}
        if not isinstance(item, dict) or not required <= set(item) or set(item) - required - {"ordered", "targetFlightScopes", "targetFlightScopeList", "mode", "id"}:
            raise ValueError("岗位接续偏好字段不完整或未知")
        if not isinstance(item.get('mode','priority'),str) or item.get('mode','priority') not in {'priority','chain'}:
            raise ValueError('请选择候选目标优先或同人多岗接续')
        if 'id' in item and (item.get('mode')!='chain' or not isinstance(item['id'],str) or not item['id'].strip() or item['id']!=item['id'].strip()):
            raise ValueError('接续组合编号须为非空文本且仅用于同人多岗接续')
        if any(not isinstance(item[k], str) or not item[k].strip() or item[k] != item[k].strip() for k in ("flightNo", "arrivalRole")):
            raise ValueError("接续优先级的航班号和来源岗位不能为空或含首尾空格")
        targets = item["boardingRoles"]
        if not isinstance(targets, list) or (not targets and item['enabled'] is not False) or any(not isinstance(r, str) or not r.strip() or r != r.strip() for r in targets):
            raise ValueError("请选择有效的目标岗位")
        if type(item["enabled"]) is not bool:
            raise ValueError("接续偏好启用开关必须为布尔值")
        if "ordered" in item and type(item["ordered"]) is not bool:
            raise ValueError("按顺序优先开关必须为布尔值")
        scopes = item.get('targetFlightScopes', {})
        if not isinstance(scopes,dict) or set(scopes)-set(targets) or any(not isinstance(v,str) or v not in FLOW_FLIGHT_SCOPES for v in scopes.values()):
            raise ValueError('接续航班范围无效，须对应已选目标岗位')
        scope_list = item.get('targetFlightScopeList')
        if scope_list is not None and (not isinstance(scope_list,list) or len(scope_list)!=len(targets) or any(not isinstance(v,str) or v not in FLOW_FLIGHT_SCOPES for v in scope_list)):
            raise ValueError('接续航班范围列表须与目标岗位逐项对应')
        if len(targets)!=len(set(targets)) and (scope_list is None or item.get('mode','priority')=='chain'):
            raise ValueError('重复目标岗位须分别指定接续航班范围')
        scopes_for_role = lambda role: [scope_list[i] if scope_list is not None else scopes.get(target, 'standard')
                                        for i,target in enumerate(targets) if target==role]
        if item['arrivalRole'] in targets and any(scope not in CROSS_FLIGHT_SCOPES for scope in scopes_for_role(item['arrivalRole'])):
            raise ValueError('同名岗位接续须明确选择重叠时段中较早或较晚结束的航班，不能接本航班自身')
        if role_names is not None and unknown_flow_rule_roles({item["arrivalRole"], *targets}, role_names):
            raise ValueError("接续偏好引用了不存在的岗位，请核对配置中的岗位名称")
        validate_flight_scope(item['flightNo'])
        if flight_numbers is not None and '*' not in item["flightNo"] and item["flightNo"] not in flight_numbers:
            raise ValueError("接续偏好引用了不存在的航班，请核对航班模板")
        key = (item["flightNo"], item.get('mode','priority'),item.get('id',item['arrivalRole']))
        if key in seen:
            raise ValueError("同一范围的组合编号不能重复；候选目标规则的来源不能重复")
        seen.add(key)
    return preferences


def applicable_handoff_preference(preferences, flight_no, arrival_role):
    """An explicit flight/source exception replaces the shared path, even off."""
    return applicable_flight_rule((p for p in preferences if p['arrivalRole'] == arrival_role), flight_no)


def simplify_handoff_preferences(preferences):
    """Explicitly turn retired groups into normal reusable source links.

    Preview only; the caller chooses whether to save the returned rules.
    Conflicting scopes or disabled ordinary rules must never be overwritten.
    Archived group snapshots continue to use their original contract.
    """
    from copy import deepcopy
    validate_handoff_preferences(preferences)
    groups=[r for r in preferences if r.get('mode')=='chain']
    for group in groups:
        identity=group.get('id',group['arrivalRole'])
        if group['flightNo']!='*' and any(
                r['flightNo']=='*' and r.get('id',r['arrivalRole'])==identity for r in groups):
            raise ValueError('旧组合含覆盖通用的航班特例，请核对后分别维护普通来源规则，原设置保留')
    result=[deepcopy(r) for r in preferences if r.get('mode')!='chain']
    by_source={(r['flightNo'],r['arrivalRole']):r for r in result}
    for group in preferences:
        if group.get('mode')!='chain' or not group['enabled']:
            continue
        source=group['arrivalRole'];number=group['flightNo']
        for target in group['boardingRoles']:
            scope=group.get('targetFlightScopes',{}).get(target)
            if scope is None:
                raise ValueError(f'{source} → {target} 的旧范围未明确，请先核对后手工整理，原设置保留')
            if number is None:
                raise ValueError('旧组合跨班后的来源航班无法确定，请分别维护这些来源规则，原设置保留')
            row=by_source.get((number,source))
            if row is None:
                row=dict(flightNo=number,arrivalRole=source,boardingRoles=[],enabled=True,ordered=True,targetFlightScopes={})
                result.append(row);by_source[number,source]=row
            elif not row['enabled']:
                raise ValueError(f'{source} 的现有规则已停用，不能用旧组合自动启用，原设置保留')
            if target in row['boardingRoles']:
                if row.get('targetFlightScopes',{}).get(target)!=scope:
                    raise ValueError(f'{source} → {target} 的范围与现有规则不同，原设置保留')
            else:
                row['boardingRoles'].append(target)
                row.setdefault('targetFlightScopes',{})[target]=scope
            source=target
            if scope in CROSS_FLIGHT_SCOPES and number!='*':number=None
    validate_handoff_preferences(result)
    return result


def preferred_handoff(preferences, flight_no, arrival_role, boarding_role):
    item = applicable_handoff_preference(preferences, flight_no, arrival_role)
    return bool(item and item['enabled'] and boarding_role in item['boardingRoles'])


def handoff_rank(preferences, flight_no, arrival_role, boarding_role):
    """Lower ranks win after preferred coverage; legacy sets have no ordering."""
    item = applicable_handoff_preference(preferences, flight_no, arrival_role)
    if item and item['enabled'] and item.get('ordered', False) and boarding_role in item['boardingRoles']:
        return item['boardingRoles'].index(boarding_role)
    return 0


def handoff_target_scopes(row, role):
    """Return explicit scopes for every occurrence of a target role."""
    if role not in row['boardingRoles']:
        return ()
    scope_list = row.get('targetFlightScopeList')
    if scope_list is not None:
        return tuple(scope_list[i] for i,target in enumerate(row['boardingRoles']) if target==role)
    return (row.get('targetFlightScopes', {}).get(role, 'standard'),)


def general_handoff_preferences(preferences):
    """Owner-confirmed legacy merge; explicit shared settings retain their order."""
    from copy import deepcopy
    validate_handoff_preferences(preferences)
    groups = {}
    for item in preferences:
        groups.setdefault(item["arrivalRole"], []).append(item)
    result = []
    for source, items in groups.items():
        shared = next((p for p in items if p["flightNo"] == "*"), None)
        if shared is not None:
            result.append(deepcopy(shared))
            continue
        active = [p for p in items if p["enabled"]]
        targets = list(dict.fromkeys(r for p in (active or items) for r in p["boardingRoles"]))
        result.append({"flightNo": "*", "arrivalRole": source, "boardingRoles": targets, "enabled": bool(active), "ordered": False})
    return result


def default_handoff_preferences(flight_numbers, role_names):
    """Owner-authorized historical suggestions, editable and never hard constraints."""
    order = "登机人证核对/队伍秩序维护"
    vip = "登机查验（VIP/F/优先通道）"
    main, check = "登机主验", "登机核验"
    paths = {
        "CX937": ((order, vip), (check, vip)), "CX931": ((order, vip), (check, vip)),
        "MF8683": ((main, check), (main, check)), "TW616": ((main, check), (main, check)),
        "AK151": ((order,), (main, check)), "TR121": ((order,), (main,)),
        "FD573": ((order, check), (main, check)), "AE218": ((order, check), (main, check)),
        "KE0166": ((main, check, order), (main, check)), "KE166": ((main, check, order), (main, check)),
    }
    result = []
    for number in flight_numbers:
        for source, targets in zip(("接机1", "接机2"), paths.get(number, ())):
            targets = [r for r in targets if r in role_names]
            if source in role_names and targets:
                result.append({"flightNo": number, "arrivalRole": source, "boardingRoles": targets, "enabled": True})
    return result


def validate_display_preferences(value):
    if (not isinstance(value, dict) or set(value) - {"layout", "zoom", "cellSize"}
            or not {"layout", "zoom"} <= value.keys()
            or value["layout"] not in {"flights", "matrix"}
            or type(value["zoom"]) is not int or not 70 <= value["zoom"] <= 140):
        raise ValueError("表格设置需为按航班/原保障表，大小为70至140")
    cell_size = value.get("cellSize", 100)
    if type(cell_size) is not int or not 80 <= cell_size <= 400:
        raise ValueError("格内字体大小须为80至400")
    return {"layout": value["layout"], "zoom": value["zoom"], "cellSize": cell_size}


def phase_role_config(config: ImportedRoleConfig) -> ImportedRoleConfig:
    """Owner-confirmed starting choices for an explicitly created phase plan.

    Unclassified roles conservatively occupy the whole envelope until edited.
    History never authorizes compatibility.
    """
    from dataclasses import replace
    if config.role_name.startswith("接机"):
        return replace(config, work_mode="arrival")
    if config.role_name.startswith("登机"):
        return replace(config, work_mode="boarding")
    if config.role_name == "督导":
        return replace(config, work_mode="continuous", concurrent=True)
    return replace(config, work_mode="continuous") if config.work_mode == "timed" else config


def prepare_regular_day(day: ImportedDay, implicit_roles: tuple[str, ...], configured_natures: tuple[str, ...] = ()) -> ImportedDay:
    """Prepare routine scheduling; explicit special-time choices are never replaced."""
    from dataclasses import replace
    configs = {r.role_name: r for r in day.role_configs}
    prepared = []
    for role in day.role_names:
        original = configs.get(role, ImportedRoleConfig(role))
        config = phase_role_config(original) if role in implicit_roles else original
        if role in configured_natures:
            config = replace(config, concurrent=original.concurrent)
        prepared.append(config)
    return replace(day, release_policy="task", attendance_mode="duty", role_configs=tuple(prepared))


def compile_attendance_bounds(day: ImportedDay):
    """Resolve this day's entries, scanning its default start only when first needed.

    Keep the resolver local to one conversion or validation. It must never be
    reused for a different day or after changing that day's rule inputs.
    """
    default_start = None

    def resolve(entry: ImportedMemberAvailability):
        nonlocal default_start
        start, end = entry.available_from, entry.available_until
        if start in (None, "") and end in (None, ""):
            if day.attendance_mode == "duty" or not entry.participating:
                if default_start is None:
                    starts = [0]
                    for cell in day.cells:
                        if imported_required_count(day, cell) in (None, 0):
                            continue
                        try:
                            timing, issue = imported_task_timing(day, cell)
                            if not issue:
                                starts.append(timing[0])
                        except (ValueError, TypeError):
                            pass  # Invalid task inputs are reported by their own validator.
                    for occupancy in day.extra_occupancies:
                        try:
                            starts.append(parse_minutes(occupancy.start))
                        except (ValueError, TypeError):
                            pass
                    default_start = min(starts)
                return (default_start, None), None
        if not start or not end:
            return None, ValidationIssue("incomplete_availability", f"人员 {entry.member_name} 请填写完整的到岗和离岗时间，或清空两项取消特殊限制")
        try:
            bounds = parse_minutes(start), parse_minutes(end)
        except (TypeError, ValueError):
            return None, ValidationIssue("invalid_availability", f"人员 {entry.member_name} 的到岗或离岗时间无效")
        if bounds[1] <= bounds[0]:
            return None, ValidationIssue("availability_order", f"人员 {entry.member_name} 的离岗时间必须晚于到岗时间")
        return bounds, None

    return resolve


def phase_handoff_options(day: ImportedDay) -> list[dict]:
    options = []
    for source in day.flights:
        for target in day.flights:
            if source.id == target.id:
                continue
            try:
                ss, se = parse_minutes(source.window_start), parse_minutes(source.window_end)
                ts, te = parse_minutes(target.window_start), parse_minutes(target.window_end)
            except (ValueError, TypeError):
                continue
            if (ss <= ts and ss < te and ts < se) or (source.id, target.id) in day.phase_handoffs:
                options.append({"sourceId": source.id, "targetId": target.id, "sourceNo": source.flight_no, "targetNo": target.flight_no})
    return options


def task_timing_label(task: Task, scenario: Scenario | None = None) -> str:
    nature = " · 专人专岗" if task.exclusive_same_flight else " · 可兼任" if task.concurrent else ""
    reused = '（接续沿用大件3）' if scenario and task_handoff_roles(scenario,task) != task_rule_roles(scenario,task) else ''
    if scenario and flexible_baggage_task(scenario,task):
        rotation=next(r for r in scenario.rotations if r.task_id==task.id)
        return f'{task_rule_roles(scenario,task)[0]}{reused} · 灵活交接（参考 {format_minutes(rotation.segment_start)}—{format_minutes(rotation.segment_end)}）' + nature
    if task.timing_mode == "phase":
        return {"arrival": "接机环节", "boarding": "登机环节"}.get(task.service_stage, "全程保障") + nature
    turn = f'{task_rule_roles(scenario,task)[0]}{reused} · ' if scenario and task.role_id=='大件行李拦截' else ''
    return turn + f"{format_minutes(task.start)}—{format_minutes(task.end)}" + nature


def empty_work_rules():
    return {'pairs': [], 'baggage': []}


def default_baggage_window():
    return dict(startBeforeMinutes=180,endBeforeMinutes=60,rotationMinutes=60,remainderToleranceMinutes=15,timeBasis='flight-window',handoffMode='flexible',twoPersonSecondRole='大件2')


def flexible_baggage_task(scenario, task):
    window=(scenario.work_rules or {}).get('baggageWindow') or {}
    return (task.role_id == '大件行李拦截' and task.task_kind == 'rotation'
            and task.timing_mode == 'phase' and window.get('handoffMode') == 'flexible')


def baggage_pool_window(scenario, task):
    rotation = next((r for r in scenario.rotations if r.task_id == task.id), None)
    turns = [r for r in scenario.rotations if rotation and r.group_id == rotation.group_id]
    return (min(r.segment_start for r in turns), max(r.segment_end for r in turns)) if turns else (task.start,task.end)


def unchanged_task_ids(before: Scenario | None, after: Scenario | None) -> set[str]:
    """A reused identifier alone never proves that an assignment still fits."""
    previous = {task.id: task for task in before.tasks} if before else {}
    return {task.id for task in after.tasks if previous.get(task.id) == task} if after else set()


def baggage_turn_bounds(start: int, end: int, interval: int, tolerance: int | None = None) -> tuple[tuple[int, int], ...]:
    """An explicit tolerance decides whether a remainder needs another person."""
    if end <= start or interval <= 0:
        raise ValueError('大件保障窗口与轮值时长必须为正')
    full, remainder = divmod(end - start, interval)
    count = max(1, full + int(tolerance is not None and remainder > tolerance))
    return tuple((start + index * interval,
                  end if index == count - 1 else start + (index + 1) * interval)
                 for index in range(count))


def baggage_coverage_summary(scenario):
    """Project actual generated turns, without recomputing their timing in UI."""
    tasks={t.id:t for t in scenario.tasks}
    flights={f.id:f.flight_no for f in scenario.flights}
    groups={}
    for rotation in scenario.rotations:
        if rotation.task_id in tasks and tasks[rotation.task_id].role_id=='大件行李拦截':
            groups.setdefault(rotation.group_id,[]).append(rotation)
    result=[]
    for rotations in groups.values():
        turns={}
        covered=[]
        for rotation in sorted(rotations,key=lambda r:r.segment_start):
            index=rotation.rotation_index if rotation.rotation_index is not None else rotation.task_id
            bounds=turns.setdefault(index,[rotation.segment_start,rotation.segment_end,task_rule_roles(scenario,tasks[rotation.task_id])[0]])
            bounds[0]=min(bounds[0],rotation.segment_start);bounds[1]=max(bounds[1],rotation.segment_end)
            covered.extend(task_flight_ids(tasks[rotation.task_id]))
        result.append(dict(start=format_minutes(min(r.segment_start for r in rotations)),
            end=format_minutes(max(r.segment_end for r in rotations)),requiredPeople=len(turns),
            flights=[flights[f] for f in dict.fromkeys(covered) if f in flights],
            turns=[dict(start=format_minutes(a),end=format_minutes(b),role=role) for a,b,role in turns.values()]))
    return dict(requiredPeople=sum(g['requiredPeople'] for g in result),groups=result)


def baggage_rotation_conflict(scenario,first,second):
    """One distinct person per turn of a merged pool; fragments stay one turn."""
    if (scenario.work_rules or {}).get('baggageWindow') is None:
        return None
    if first.role_id!='大件行李拦截' or second.role_id!='大件行李拦截':
        return None
    rotations={r.task_id:r for r in scenario.rotations}
    a,b=rotations.get(first.id),rotations.get(second.id)
    if (a and b and a.group_id==b.group_id
            and (a.rotation_index if a.rotation_index is not None else a.task_id)
                != (b.rotation_index if b.rotation_index is not None else b.task_id)):
        return 'baggage_rotation_person', '同一段大件合并保障每轮必须安排不同人员，一人只能承担一轮'
    return None


def validate_baggage_window(value):
    """Opt-in baggage timing; absence never changes an archived contract."""
    if value is None:
        return None
    required = {'startBeforeMinutes','endBeforeMinutes','rotationMinutes'}
    if (not isinstance(value, dict) or not required <= set(value) or set(value) - required - {'remainderToleranceMinutes','timeBasis','handoffMode','twoPersonSecondRole'}
            or any(type(n) is not int for k,n in value.items() if k not in {'timeBasis','handoffMode','twoPersonSecondRole'})
            or not 0 <= value['endBeforeMinutes'] < value['startBeforeMinutes'] <= 1440
            or not 1 <= value['rotationMinutes'] <= 1440):
        raise ValueError('大件保障规则需0至1440分钟提前量，开检提前大于截载提前，轮值1至1440分钟')
    if 'timeBasis' in value and value['timeBasis'] not in {'flight-window','departure-offsets'}:
        raise ValueError('请选择大件按航班保障窗口或按提前量计算')
    if 'handoffMode' in value and value['handoffMode'] not in {'fixed','flexible'}:
        raise ValueError('大件交接方式须为固定轮换或按接续灵活交接')
    if 'twoPersonSecondRole' in value and value['twoPersonSecondRole'] not in ('大件2','大件3'):
        raise ValueError('两人大件第2人的接续设置须选择大件2或大件3')
    if 'remainderToleranceMinutes' in value and not 0 <= value['remainderToleranceMinutes'] <= 1440:
        raise ValueError('大件尾段宽限须为0至1440分钟的整数')
    return value


def validate_work_rules(value, role_names=None):
    if not isinstance(value, dict) or not {'pairs', 'baggage'} <= set(value) or set(value) - {'pairs','baggage','separationGroups','forbiddenHandoffs','staffingPreferences','staffingBalanceEnabled','staffingBalanceFlights','compactWorkEnabled','baggageWindow','baggageEnabled'} or any(not isinstance(value[k], list) for k in value if k not in {'baggageWindow','baggageEnabled','staffingBalanceEnabled','compactWorkEnabled'}):
        raise ValueError('岗位搭配设置须包含岗位关系和大件轮次去向')
    if 'compactWorkEnabled' in value and type(value['compactWorkEnabled']) is not bool:
        raise ValueError('工作安排紧凑开关必须是布尔值')
    if 'staffingBalanceEnabled' in value and type(value['staffingBalanceEnabled']) is not bool:
        raise ValueError('通用人员分担开关必须是布尔值')
    if 'staffingBalanceFlights' in value:
        flights=value['staffingBalanceFlights']
        if flights!=['*'] and (any(not isinstance(f,str) or not re.fullmatch(r'[A-Z0-9]+',f) for f in flights) or len(flights)!=len(set(flights))):
            raise ValueError('人员分担航班须为不重复的具体航班号列表')
    if 'baggageEnabled' in value and type(value['baggageEnabled']) is not bool:
        raise ValueError('大件行李拦截启用开关必须是布尔值')
    validate_baggage_window(value.get('baggageWindow'))
    seen_staffing = set()
    for row in value.get('staffingPreferences', []):
        if not isinstance(row, dict) or set(row) != {'flightNo','firstRole','secondRole','enabled'}:
            raise ValueError('优先分人字段不完整或未知')
        if (any(not isinstance(row[k], str) or not row[k].strip() or row[k] != row[k].strip()
                for k in ('flightNo','firstRole')) or not isinstance(row['secondRole'],str)
                or row['secondRole'] != row['secondRole'].strip() or type(row['enabled']) is not bool
                or row['firstRole'] == row['secondRole']):
            raise ValueError('优先分人须选择一个岗位或两个不同岗位、有效航班范围及布尔开关')
        validate_flight_scope(row['flightNo'])
        roles = tuple(r for r in (row['firstRole'], row['secondRole']) if r)
        if role_names is not None and unknown_flow_rule_roles(roles, role_names):
            raise ValueError('优先分人引用未知岗位')
        key = (row['flightNo'].upper(), *sorted(roles))
        if key in seen_staffing:
            raise ValueError('同一航班范围、同一岗位组合的优先分人设置重复')
        seen_staffing.add(key)
    seen_forbidden = set()
    for row in value.get('forbiddenHandoffs', []):
        if not isinstance(row,dict) or set(row) != {'flightNo','sourceRole','targets','enabled'}:
            raise ValueError('禁止衔接字段不完整或未知')
        if any(not isinstance(row[k],str) or not row[k].strip() or row[k]!=row[k].strip() for k in ('flightNo','sourceRole')) or type(row['enabled']) is not bool:
            raise ValueError('禁止衔接的来源航班、岗位或开关无效')
        validate_flight_scope(row['flightNo'])
        if not isinstance(row['targets'],list) or (row['enabled'] and not row['targets']):
            raise ValueError('启用的禁止衔接至少需要一个目标')
        targets=set()
        for target in row['targets']:
            if (not isinstance(target,dict) or set(target)!={'role','flightScope'}
                    or not isinstance(target['role'],str) or not target['role'].strip() or target['role']!=target['role'].strip()
                    or not isinstance(target['flightScope'],str) or target['flightScope'] not in FLOW_FLIGHT_SCOPES
                    or target['role']==row['sourceRole'] and target['flightScope']=='same-flight'):
                raise ValueError('禁止衔接目标岗位或航班范围无效')
            key=(target['role'],target['flightScope'])
            if key in targets:
                raise ValueError('禁止衔接同一目标岗位及航班范围重复')
            targets.add(key)
        if role_names is not None and unknown_flow_rule_roles({row['sourceRole'],*(t['role'] for t in row['targets'])}, role_names):
            raise ValueError('禁止衔接引用未知岗位')
        key=(row['flightNo'],row['sourceRole'])
        if key in seen_forbidden:
            raise ValueError('同来源航班、同来源岗位的禁止衔接设置重复')
        seen_forbidden.add(key)
    seen_groups = set()
    for row in value.get('separationGroups', []):
        if not isinstance(row, dict) or set(row) != {'id','name','flightNo','roles','enabled'}:
            raise ValueError('岗位分人组字段不完整或未知')
        if any(not isinstance(row[k],str) or not row[k].strip() or row[k] != row[k].strip() for k in ('id','name','flightNo')):
            raise ValueError('分人组名称、身份和适用航班不能为空或含首尾空格')
        validate_flight_scope(row['flightNo'])
        roles = row['roles']
        if type(row['enabled']) is not bool or not isinstance(roles,list) or any(not isinstance(r,str) or not r.strip() or r!=r.strip() for r in roles) or len(roles)!=len(set(roles)):
            raise ValueError('分人组开关或岗位列表无效，岗位不能重复')
        if row['enabled'] and len(roles) < 2:
            raise ValueError('启用的分人组至少需要两个岗位')
        if role_names is not None and unknown_flow_rule_roles(roles, role_names):
            raise ValueError('分人组引用未知岗位')
        key = (row['id'],row['flightNo'])
        if key in seen_groups:
            raise ValueError('同一分人组在同一航班范围的设置重复')
        seen_groups.add(key)
    seen = set()
    for row in value['pairs']:
        if not isinstance(row, dict) or set(row) != {'flightNo', 'firstRole', 'secondRole', 'scope', 'mode'}:
            raise ValueError('岗位搭配字段不完整或未知')
        if any(not isinstance(row[k], str) or not row[k].strip() or row[k] != row[k].strip() for k in row):
            raise ValueError('岗位搭配名称不能为空或含首尾空格')
        validate_flight_scope(row['flightNo'])
        if row['scope'] not in {'same-flight', 'later-flight', 'after-baggage'} or row['mode'] not in {'separate', 'sequence', 'concurrent'}:
            raise ValueError('岗位搭配范围或方式无效')
        if row['firstRole'] == row['secondRole'] or (row['scope'] != 'same-flight' and row['mode'] == 'concurrent') or (row['scope'] == 'after-baggage' and row['firstRole'] != '大件行李拦截'):
            raise ValueError('不能设置同岗搭配或跨航班同时兼做')
        roles = (row['firstRole'], row['secondRole'])
        if role_names is not None and set(roles) - set(role_names):
            raise ValueError('岗位搭配引用未知岗位')
        key = (row['flightNo'], row['scope'], *(sorted(roles) if row['scope'] == 'same-flight' else roles))
        if key in seen:
            raise ValueError('同一作用范围的岗位搭配重复')
        seen.add(key)
    seen = set()
    for row in value['baggage']:
        if not isinstance(row, dict) or set(row) != {'flightNo', 'position', 'targetRoles', 'enabled'}:
            raise ValueError('大件轮次去向字段不完整或未知')
        if not isinstance(row['flightNo'], str) or not row['flightNo'].strip() or row['flightNo'] != row['flightNo'].strip() or type(row['position']) is not int or row['position'] < 1 or type(row['enabled']) is not bool:
            raise ValueError('大件去向航班、轮次或开关无效')
        validate_flight_scope(row['flightNo'])
        roles = row['targetRoles']
        if not isinstance(roles, list) or any(not isinstance(r,str) or not r.strip() or r != r.strip() or r == '大件行李拦截' for r in roles) or len(roles) != len(set(roles)) or (row['enabled'] and not roles):
            raise ValueError('启用的大件去向须选择不重复的后续岗位')
        if role_names is not None and set(roles) - set(role_names):
            raise ValueError('大件去向引用未知岗位')
        key = (row['flightNo'],row['position'])
        if key in seen:
            raise ValueError('大件同航班同轮次去向重复')
        seen.add(key)
    return value


def staffing_concentration_costs(task_count):
    """Two real duties allow a normal continuation; further concentration grows.

    This is a soft workload comparison, not a handoff count or a hard limit.
    The caller counts each real task once in one staffing window.
    """
    return tuple(max(0, n-2) * max(0, n-1) // 2 for n in range(task_count+1))


def staffing_balance_scopes(scenario):
    """Only selected real duties form participation/concentration windows.

    Missing selection retains legacy all-flight behavior; explicit [] selects
    none. A shared real duty belongs once if it covers any selected flight.
    Unselected duties cannot join or bridge these staffing windows.
    """
    rules=scenario.work_rules or {}
    if not rules.get('staffingBalanceEnabled',False):
        return ()
    selected=rules.get('staffingBalanceFlights')
    identities={f.id for f in scenario.flights if selected is None or selected==['*'] or f.flight_no in selected}
    tasks=tuple(t for t in scenario.tasks if t.required_count>0 and identities.intersection(task_flight_ids(t)))
    return tuple(tuple((*ordinary,*leave_empty)) for ordinary,leave_empty in
                 coverage_shortage_windows(replace(scenario,tasks=tasks)))


def staffing_preference_scopes(scenario, *, include_general=True):
    """Opt-in general participation or selected duties in local staffing windows.

    This describes a soft preference, never permission to share a person.
    Resolve each single role or unordered pair before checking its switch.
    Shared duties retain every real covered flight, not just the display column.
    """
    rows = (scenario.work_rules or {}).get('staffingPreferences', [])
    general_scopes = staffing_balance_scopes(scenario) if include_general else ()
    if not rows:
        return tuple((tasks,()) for tasks in general_scopes)
    by_roles = {}
    for row in rows:
        by_roles.setdefault(tuple(sorted(r for r in (row['firstRole'], row['secondRole']) if r)), []).append(row)
    pairs, single_tasks = set(), set()
    for flight in scenario.flights:
        tasks = [t for t in scenario.tasks if t.required_count > 0
                 and flight.id in task_flight_ids(t) and task_automatic_enabled(scenario, t)]
        for roles, choices in by_roles.items():
            row = applicable_flight_rule(choices, flight.flight_no)
            if not row or not row['enabled']:
                continue
            for first in tasks:
                if roles[0] not in task_rule_roles(scenario, first):
                    continue
                if len(roles) == 1:
                    single_tasks.add(first.id)
                    continue
                for second in tasks:
                    if first.id != second.id and roles[1] in task_rule_roles(scenario, second):
                        pairs.add(tuple(sorted((first.id, second.id))))
    result = []
    flight_work = replace(scenario, tasks=tuple(t for t in scenario.tasks if t.required_count > 0 and task_flight_ids(t)))
    for ordinary, leave_empty in coverage_shortage_windows(flight_work):
        tasks = tuple(t for t in (*ordinary, *leave_empty) if task_flight_ids(t) and t.required_count > 0)
        identities = {t.id for t in tasks}
        matched = {pair for pair in pairs if set(pair) <= identities}
        selected = single_tasks & identities
        # Single-post preferences compare against every flight duty in this
        # window, including another flight, without reaching into a later day.
        matched.update(tuple(sorted((first, second))) for first in selected
                       for second in identities if first != second)
        if matched or selected:
            result.append((tasks, tuple(sorted(matched))))
    for tasks in general_scopes:
        if not any({t.id for t in tasks}=={t.id for t in existing} for existing,_ in result):
            result.append((tasks,()))
    return tuple(result)


def forbidden_handoff_conflict(scenario, first, second):
    """A prohibition forbids sharing a person, even through another flow path.

    Scope belongs to the source flight. Check every covered flight of shared
    tasks. Current plans accumulate prohibitions; saved legacy plans retain
    their original override contract until explicitly solved again.
    """
    rows=(scenario.work_rules or {}).get('forbiddenHandoffs', [])
    if not rows:
        return None
    flights={f.id:f for f in scenario.flights}
    for source,target in ((first,second),(second,first)):
        for identity in flow_source_flight_ids(scenario,source):
            flight=flights.get(identity)
            if flight is None:
                continue
            role=task_rule_roles(scenario,source)[0]
            if scenario.cumulative_forbidden_handoffs:
                names=(role,'大件行李拦截') if is_baggage_turn_role(role) else (role,)
                applicable=(row for row in rows if row['sourceRole'] in names
                            and applicable_flight_rule((row,),flight.flight_no) is not None)
            else:
                row=flow_source_rule(rows,'sourceRole',role,flight.flight_no)
                applicable=(row,) if row else ()
            for row in applicable:
                if not row['enabled']:
                    continue
                for entry in row['targets']:
                    if entry['role'] not in task_rule_roles(scenario,target):
                        continue
                    if flow_flight_scope_matches(scenario,source,target,entry['flightScope'],source_flight_id=identity):
                        scope=FLOW_FLIGHT_SCOPES[entry['flightScope']]
                        return 'forbidden_handoff',f'{flight.flight_no} 已设置禁止衔接：{source.role_id} 与{scope}的 {target.role_id} 不能由同一人承担'
    return None


def separation_group_conflict(scenario, first, second):
    """Choose scope per stable group identity before checking its membership."""
    shared = set(task_flight_ids(first)) & set(task_flight_ids(second))
    if not shared:
        return None
    rows = (scenario.work_rules or {}).get('separationGroups', [])
    for flight in scenario.flights:
        if flight.id not in shared:
            continue
        for identity in dict.fromkeys(r['id'] for r in rows):
            row = applicable_flight_rule((r for r in rows if r['id']==identity), flight.flight_no)
            if (row and row['enabled']
                    and any(a != b and a in row['roles'] and b in row['roles']
                            for a in task_rule_roles(scenario,first) for b in task_rule_roles(scenario,second))):
                return 'role_separation', f"{flight.flight_no} 的分人组“{row['name']}”要求 {first.role_id} 与 {second.role_id} 由不同人员承担"
    return None


def grouped_work_rules(value):
    """Explicit editor conversion, never applied to saved formal snapshots.

    Pair exceptions that permit sharing become disabled group exceptions.
    Converted pairs retain sequence permission under the hard group: an empty
    pairs list enables legacy implicit concurrency for unrelated duties, so
    removing the last pair would silently broaden the existing contract.
    """
    from copy import deepcopy
    import json
    validate_work_rules(value)
    result = deepcopy(value)
    pairs = result['pairs']
    keys = {tuple(sorted((r['firstRole'],r['secondRole']))) for r in pairs if r['scope']=='same-flight' and r['mode']=='separate'}
    if not keys:
        return result
    groups = result.setdefault('separationGroups', [])
    for roles in sorted(keys):
        base = 'pair:' + json.dumps(roles,ensure_ascii=False,separators=(',',':'))
        identity = base
        suffix = 2
        while any(r['id']==identity for r in groups):
            identity=f'{base}:{suffix}';suffix+=1
        for row in pairs:
            if row['scope']=='same-flight' and tuple(sorted((row['firstRole'],row['secondRole'])))==roles:
                groups.append(dict(id=identity,name=' / '.join(roles),flightNo=row['flightNo'],roles=list(roles),enabled=row['mode']=='separate'))
    result['pairs']=[{**r,'mode':'sequence'} if r['scope']=='same-flight' and r['mode']=='separate' else r for r in pairs]
    return result


def suggested_work_rules(role_names):
    # Explicit owner-confirmed preset; never inferred from historical names.
    boarding = ['登机查验（VIP/F/优先通道）', '登机人证核对/队伍秩序维护']
    pairs = [('接机1','接机2','same-flight','separate'), (*boarding,'same-flight','separate')]
    pairs += [('入境申报', r, scope, mode) for r in boarding for scope,mode in [('same-flight','separate'),('later-flight','sequence')]]
    pairs += [('大件行李拦截',r,'after-baggage','sequence') for r in ['入境申报',*boarding]]
    result = empty_work_rules()
    result['pairs'] = [dict(flightNo='*',firstRole=a,secondRole=b,scope=s,mode=m) for a,b,s,m in pairs if a in role_names and b in role_names]
    # Rotation numbers and one-hour examples are not fixed business routing.
    # Optional preferences are maintained explicitly by the owner.
    return result


def work_pair_rule(scenario, source, target, scope):
    rows = (scenario.work_rules or {}).get('pairs', [])
    if not rows:
        return None
    flights = {f.id: f for f in scenario.flights}
    owner_id = target.flight_id if scope == 'after-baggage' else source.flight_id
    number = flights[owner_id].flight_no if owner_id in flights else None
    matches = [r for r in rows if r['scope'] == scope
        and ((r['firstRole'],r['secondRole']) == (source.role_id,target.role_id)
             or scope == 'same-flight' and (r['firstRole'],r['secondRole']) == (target.role_id,source.role_id))]
    return applicable_flight_rule(matches, number)


def baggage_position(scenario, task):
    rotation = next((r for r in scenario.rotations if r.task_id == task.id),None)
    return rotation.rotation_index + 1 if rotation and rotation.rotation_index is not None else None


def is_baggage_turn_role(role):
    import re
    return isinstance(role,str) and re.fullmatch(r'大件[1-9][0-9]*',role) is not None


def unknown_flow_rule_roles(roles, role_names):
    catalog=set(role_names)
    return {role for role in roles if role not in catalog
            and not ('大件行李拦截' in catalog and is_baggage_turn_role(role))}


def task_rule_roles(scenario, task):
    """Most specific rule identity first; qualifications keep the physical role."""
    if task.role_id != '大件行李拦截':
        return (task.role_id,)
    return (f'大件{baggage_position(scenario,task) or 1}', task.role_id)


def task_handoff_roles(scenario, task):
    """Continuation identity only; physical turn rules and skills stay intact."""
    roles = task_rule_roles(scenario, task)
    window=(scenario.work_rules or {}).get('baggageWindow') or {}
    if window.get('twoPersonSecondRole','大件2') != '大件3' or roles[0] != '大件2':
        return roles
    rotation = next((r for r in scenario.rotations if r.task_id == task.id), None)
    if rotation:
        turns = {r.rotation_index if r.rotation_index is not None else r.task_id
                 for r in scenario.rotations if r.group_id == rotation.group_id}
        if len(turns) == 2:
            return ('大件3', task.role_id)
    return roles


def flow_source_rule(rows, field, role, flight_no):
    names=(role,'大件行李拦截') if is_baggage_turn_role(role) else (role,)
    for name in names:
        row=applicable_flight_rule((r for r in rows if r[field]==name),flight_no)
        if row is not None:
            return row
    return None


def flow_rule_roles(role_names, preferences=(), rule_sets=(), scenarios=(), *, role_configs=()):
    """All maintained roles may describe cross-flight rules, including dedicated ones.

    Dedicated means no other role on that same flight. It does not remove the
    role from cross-flight configuration; task_pair_conflict owns legality.
    """
    result=list(dict.fromkeys(role_names))
    if '大件行李拦截' not in result:
        return result
    extra={f'大件{i}' for i in range(1,4)}
    for row in preferences:
        extra.update((row['arrivalRole'],*row['boardingRoles']))
    for rules in rule_sets:
        for row in (rules or {}).get('separationGroups',[]):extra.update(row['roles'])
        for row in (rules or {}).get('forbiddenHandoffs',[]):extra.update((row['sourceRole'],*(t['role'] for t in row['targets'])))
        for row in (rules or {}).get('staffingPreferences',[]):extra.update((row['firstRole'],row['secondRole']))
    for scenario in scenarios:
        if scenario:
            for task in scenario.tasks:
                if task.role_id=='大件行李拦截':extra.add(task_rule_roles(scenario,task)[0])
    return list(dict.fromkeys((*result,*sorted((r for r in extra if is_baggage_turn_role(r)),key=lambda r:(len(r[2:]),r[2:])))))


def baggage_targets(scenario, source, target):
    position = baggage_position(scenario,source)
    number = next((f.flight_no for f in scenario.flights if f.id == target.flight_id),None)
    rows = [r for r in (scenario.work_rules or empty_work_rules())['baggage'] if r['position'] == position]
    row = applicable_flight_rule(rows, number)
    return row['targetRoles'] if row and row['enabled'] else []


def flow_flight_window(flight):
    """Whole-flight envelope, never an inferred duration or task start."""
    arrival = getattr(flight, 'arrival_time', None)
    departure = getattr(flight, 'departure_time', None)
    return (parse_minutes(arrival if arrival is not None else flight.window_start),
            parse_minutes(departure if departure is not None else flight.window_end))


def flow_preference(scenario, source):
    number = next((f.flight_no for f in scenario.flights if f.id == source.flight_id), None)
    return flow_source_rule(tuple(r for r in scenario.flow_preferences or () if r.get('mode')!='chain'),
                            'arrivalRole', task_handoff_roles(scenario,source)[0], number)


def flow_chain_paths(scenario):
    """Concrete ordered task identities for explicitly maintained multi-role groups.

    Matching uses flight scopes, never guessed working minutes. This does not
    establish legality: every pair still crosses task_pair_conflict, including
    non-adjacent steps. Cache only immutable domain facts, not assignments.
    """
    return tuple((index,path) for index,_,paths in flow_chain_instances(scenario) for path in paths)


def flow_chain_instances(scenario, *, check_time=True):
    rows=tuple((r['flightNo'],r['arrivalRole'],tuple(r['boardingRoles']),r['enabled'],
                tuple(sorted(r.get('targetFlightScopes',{}).items())),
                tuple(r['targetFlightScopeList']) if 'targetFlightScopeList' in r else None,
                r.get('mode','priority'),r.get('id'))
               for r in scenario.flow_preferences or ())
    if not any(r[6]=='chain' and r[3] for r in rows):
        return ()
    second_role=((scenario.work_rules or {}).get('baggageWindow') or {}).get('twoPersonSecondRole','大件2')
    return _flow_chain_instances(scenario.flights,scenario.tasks,scenario.rotations,rows,second_role,check_time)


@lru_cache(maxsize=64)
def _flow_chain_instances(flights,tasks,rotations,rows,second_role,check_time=True):
    preferences=tuple(dict(flightNo=f,arrivalRole=s,boardingRoles=list(t),enabled=e,
                          targetFlightScopes=dict(scopes),**({'targetFlightScopeList':list(scope_list)} if scope_list is not None else {}),
                          mode=mode,**({'id':identity} if identity else {}))
                      for f,s,t,e,scopes,scope_list,mode,identity in rows)
    scene=Scenario('',flights,(),tasks,rotations=rotations,flow_preferences=preferences,
                   work_rules={'baggageWindow':{'twoPersonSecondRole':second_role}})
    groups={}
    for row in preferences:
        if row['mode']=='chain':groups.setdefault(row.get('id',row['arrivalRole']),[]).append(row)
    result=[];numbers={f.id:f.flight_no for f in flights}
    for group in groups.values():
        for source in tasks:
            if source.required_count<1:continue
            row=flow_source_rule(group,'arrivalRole',task_handoff_roles(scene,source)[0],numbers.get(source.flight_id))
            if not row or not row['enabled'] or not row['boardingRoles']:
                continue
            index=next(i for i,r in enumerate(preferences) if r is row)
            paths=[(source,)];prefixes=[]
            for role in row['boardingRoles']:
                next_paths=[]
                for path in paths:
                    for target in tasks:
                        if target.required_count<1 or target in path or role not in task_handoff_roles(scene,target):
                            continue
                        if not flow_target_scope_allows(scene,path[-1],target,row,role):
                            continue
                        if check_time and path[-1].timing_mode==target.timing_mode=='exact' and path[-1].end>target.start:
                            continue
                        next_paths.append((*path,target))
                paths=next_paths
                prefixes.extend(paths)
            result.append((index,source,tuple(prefixes)))
    return tuple(result)


def flow_target_rank(scenario, source, target):
    row = flow_preference(scenario, source)
    if row and row['enabled'] and row.get('mode')!='chain':
        for index,role in enumerate(row['boardingRoles']):
            if role in task_handoff_roles(scenario,target) and flow_target_scope_allows(scenario, source, target, row,role):
                return index
    if any(any(a.id==source.id and b.id==target.id for a,b in zip(path,path[1:]))
           for _,path in flow_chain_paths(scenario)):
        return 0
    return None


def continuation_chain_notices(scenario, assignments):
    """Explain incomplete same-person groups without making them hard rules."""
    by_task={}
    for a in assignments:
        by_task.setdefault(a.task_id,set()).add(a.member_id)
    members={m.id:m for m in scenario.members}
    task_by_id={t.id:t for t in scenario.tasks}
    result=[]
    for index,source,paths in flow_chain_instances(scenario):
        row=scenario.flow_preferences[index]
        choices=[p for p in paths if len(p)==len(row['boardingRoles'])+1]
        for member_id in by_task.get(source.id,()):
            if any(all(member_id in by_task.get(t.id,()) for t in p) for p in choices):
                continue
            reason='本次没有匹配整组岗位及航班范围的完整任务，请核对需求与接续范围'
            if choices:
                path=max(choices,key=lambda p:sum(member_id in by_task.get(t.id,()) for t in p))
                target=next(t for t in path if member_id not in by_task.get(t.id,()))
                member=members.get(member_id)
                if member and not has_task_qualification(member,target):
                    reason=f'{target.role_id} 缺少资格'
                elif target.locked_member_ids and member_id not in target.locked_member_ids:
                    reason=f'{target.role_id} 已固定其他人员'
                else:
                    conflicts=[task_pair_conflict(scenario,task_by_id[a.task_id],target)
                               for a in assignments if a.member_id==member_id and a.task_id in task_by_id]
                    conflict=next((c for c in conflicts if c),None)
                    reason=conflict[1] if conflict else f'{target.role_id} 未排为同一人；可能受保岗、优先留空或其他安排影响'
            result.append(ValidationIssue('continuation_chain_unmet',
                f'同人多岗接续未接齐：{" → ".join([row["arrivalRole"],*row["boardingRoles"]])}；{reason}。仅作提醒，可保留合法部分或人工安排。',
                source.id,member_id))
    return result


def continuation_rule_diagnostics(scenario):
    """Explain configured routes using the existing conflict owners, without editing.

    These are rule interactions for the selected day, not a claim that a named
    person can take the route or that the whole schedule is infeasible.
    """
    rows=scenario.flow_preferences or ()
    tasks=[t for t in scenario.tasks if t.required_count>0 and task_automatic_enabled(scenario,t)]
    task_ids={t.id for t in tasks}
    edges=[]
    for source in tasks:
        row=flow_preference(scenario,source)
        if not row or not row['enabled'] or row.get('mode')=='chain':
            continue
        index=next(i for i,r in enumerate(rows) if r is row)
        for target in tasks:
            if source.id!=target.id and any(role in task_handoff_roles(scenario,target)
                    and flow_target_scope_allows(scenario,source,target,row,role) for role in row['boardingRoles']):
                edges.append((index,source,target))
    # Inspect intended paths before time filtering, including non-adjacent hard
    # prohibitions. Normal solver path selection retains its default filtering.
    for index,_,paths in flow_chain_instances(scenario,check_time=False):
        for path in paths:
            if all(t.id in task_ids for t in path):
                edges.extend((index,a,b) for i,a in enumerate(path) for b in path[i+1:])
    flights={f.id:f.flight_no for f in scenario.flights}
    retention=dedicated_support_retention_scopes(scenario)
    labels={
        'exclusive_same_flight':'专人专岗阻止接续', 'dedicated_flight_overlap':'专岗跨班限制',
        'forbidden_handoff':'禁止衔接阻止接续', 'role_separation':'必须分人阻止接续',
        'overlap':'岗位时间冲突', 'insufficient_transition':'走动时间不足',
        'continuation_direction':'接续时间顺序不符', 'dedicated_support_retention':'专岗留守限制',
        'support_group_exclusive':'支援岗位限制',
    }
    def label(task):
        numbers=' / '.join(flights[i] for i in task_flight_ids(task) if i in flights) or '支援'
        return f'{numbers} {task_handoff_roles(scenario,task)[0]}（{format_minutes(task.start)}—{format_minutes(task.end)}）'
    groups={}
    seen=set()
    for index,source,target in edges:
        conflict=task_pair_conflict(scenario,source,target)
        kind='blocked'
        if conflict is None and not flow_continuation_direction(scenario,source,target):
            conflict=('continuation_direction','目标岗位开始时来源岗位尚未结束，不能按此先后顺序接续')
        if conflict is None:
            identities=[identity for identity,sources,others in retention
                        if source.id in sources and target.id in others or target.id in sources and source.id in others]
            if identities:
                kind='conditional'
                conflict=('dedicated_support_retention',
                    f'{"、".join(flights[i] for i in identities)} 超过专岗支援阈值后仍至少留一名专岗人员；仅其余可抽调人员能跨班接续，不能让全部专岗人员都外出支援')
        if conflict is None:
            continue
        code,reason=conflict
        left,right=label(source),label(target)
        key=(index,left,right,code)
        if key in seen:
            continue
        seen.add(key)
        row=rows[index]
        group=groups.setdefault(index,dict(key=str(index),scope=row['flightNo'],sourceRole=row['arrivalRole'],
            ruleId=row.get('id'),route=' → '.join([row['arrivalRole'],*row['boardingRoles']]) if row.get('mode')=='chain'
                else row['arrivalRole']+' → '+' / '.join(row['boardingRoles']),details=[]))
        if code in {'exclusive_same_flight','dedicated_flight_overlap','dedicated_support_retention'}:
            suggestion='核对该航班岗位的专人专岗及专岗支援阈值；保留专岗时调整接续去向。'
        elif code in {'overlap','insufficient_transition','continuation_direction'}:
            suggestion='核对来源与目标岗位的实际起止时间及走动预留，或选择其他接续目标。'
        else:
            suggestion='核对禁止衔接、必须分人或支援限制；保留限制时调整接续去向。'
        group['details'].append(dict(code=code,kind=kind,title=labels.get(code,'接续受到限制'),source=left,target=right,
            reason=reason,effect='这条接续有条件限制，并非所有人员都能接。' if kind=='conditional'
                else '这两个岗位不能按该路线由同一人接续；排班仍执行上述限制。',suggestion=suggestion))
    return list(groups.values())


def flow_source_flight_ids(scenario, source):
    """A baggage turn selects destinations for its whole shared rotation pool.

    This is a rule scope, not an expansion of the turn's actual occupied block
    or covered-flight identities used by separation and conflict checks.
    """
    if source.role_id != '大件行李拦截':
        return task_flight_ids(source)
    rotation = next((r for r in scenario.rotations if r.task_id == source.id), None)
    if rotation is None:
        return task_flight_ids(source)
    task_ids = {r.task_id for r in scenario.rotations if r.group_id == rotation.group_id}
    return tuple(dict.fromkeys(identity for task in scenario.tasks if task.id in task_ids
                               for identity in task_flight_ids(task)))


def flow_flight_scope_matches(scenario, source, target, scope, *, source_flight_id=None):
    """Match saved directional scopes using flight windows, not task duration.

    Prohibitions may select one covered source flight before matching. Actual
    occupied blocks and qualifications are checked independently by callers.
    """
    source_ids=(source_flight_id,) if source_flight_id is not None else flow_source_flight_ids(scenario,source)
    target_ids=task_flight_ids(target)
    if scope=='same-flight':
        return bool(set(source_ids)&set(target_ids))
    if scope not in CROSS_FLIGHT_SCOPES:
        return False
    flights={f.id:f for f in scenario.flights}
    for identity in source_ids:
        for other in target_ids:
            if identity==other or identity not in flights or other not in flights:
                continue
            first,second=flights[identity],flights[other]
            if first.window_start>=second.window_end or second.window_start>=first.window_end:
                continue
            if (second.window_end<first.window_end if scope=='earlier-overlap' else second.window_end>first.window_end):
                return True
    return False


def flow_target_scope_allows(scenario, source, target, row, role=None):
    """Explicit target scope filters paths; missing scope retains old behavior."""
    target_role = role or target.role_id
    scopes = handoff_target_scopes(row, target_role)
    if not scopes:
        return False
    shared = set(task_flight_ids(source)) & set(task_flight_ids(target))
    for scope in scopes:
        if scope=='same-flight' and shared:
            return True
        if (scope in CROSS_FLIGHT_SCOPES and source.role_id == '大件行李拦截'
                and len(flow_source_flight_ids(scenario,source)) > 1
                and flow_flight_scope_matches(scenario,source,target,scope)):
            return True
        if scope=='later-overlap' and not shared and _later_flight_target(scenario,source,target):
            return True  # Preserve the original task-path contract for old snapshots.
        if scope=='earlier-overlap' and not shared and flow_flight_scope_matches(scenario,source,target,scope):
            return True
        if scope=='standard':
            flights = {f.id:f for f in scenario.flights}
            if bool(shared) or not any(flights[a].window_start < flights[b].window_end and flights[b].window_start < flights[a].window_end
                    for a in task_flight_ids(source) for b in task_flight_ids(target) if a in flights and b in flights):
                return True
    return False


def flow_overlap_permitted(scenario, source, target):
    """Only an explicit direct ordinary-process route may bridge overlap.

    Real rotation/support blocks and shared pools never
    acquire this permission from a transitive path or a default setting.
    """
    if (set(task_flight_ids(source)) & set(task_flight_ids(target))
            or len(task_flight_ids(source)) != 1 or len(task_flight_ids(target)) != 1
            or source.task_kind != 'mobile' or target.task_kind != 'mobile'
            or (not scenario.strict_task_intervals
                and (source.timing_mode != 'phase' or target.timing_mode != 'phase'))):
        return False
    row = flow_preference(scenario,source)
    if (row and row['enabled'] and target.role_id in row['boardingRoles']
        and any(scope in CROSS_FLIGHT_SCOPES for scope in handoff_target_scopes(row,target.role_id))
        and flow_target_scope_allows(scenario,source,target,row)):
        return True
    for index,path in flow_chain_paths(scenario):
        if not any(a.id==source.id and b.id==target.id for a,b in zip(path,path[1:])):
            continue
        if _later_flight_target(scenario,source,target):
            return True  # The existing archived-group later-flight contract.
        row=scenario.flow_preferences[index]
        if any('earlier-overlap' in handoff_target_scopes(row,role)
               and flow_target_scope_allows(scenario,source,target,row,role)
               for role in task_handoff_roles(scenario,target)):
            return True
    return False


def flow_roles_connected(scenario, source, target):
    """Transitive process permission; pairwise hard separation still wins.

    A route A -> B -> C permits A/C coexistence. It does not permit B/D just
    because both appear as alternatives after A. Cycles terminate here; the
    solver separately forbids choosing cyclic route edges for one person.
    """
    if any(any(t.id==source.id for t in path[:i]) for _,path in flow_chain_paths(scenario)
           for i,t in enumerate(path) if t.id==target.id):
        return True
    pending, visited = [source], set()
    while pending:
        current = pending.pop()
        if current.id in visited:
            continue
        visited.add(current.id)
        row = flow_preference(scenario,current)
        if row and row['enabled'] and row.get('mode')!='chain':
            for candidate in scenario.tasks:
                if candidate.id in visited or candidate.required_count < 1:
                    continue
                for role in row['boardingRoles']:
                    if role not in task_handoff_roles(scenario,candidate) or not flow_target_scope_allows(scenario,current,candidate,row,role):
                        continue
                    if not flow_continuation_direction(scenario,current,candidate):
                        continue
                    if (current.role_id == '大件行李拦截' and current.timing_mode == 'exact'
                            and candidate.timing_mode == 'phase' and current.end >= candidate.end
                            and any(scope in CROSS_FLIGHT_SCOPES for scope in handoff_target_scopes(row,role))
                            and len(flow_source_flight_ids(scenario,current)) > 1):
                        continue
                    if candidate.id == target.id:
                        return True
                    pending.append(candidate)
                    break
    return False


def task_handoff_key(source, target, service_date):
    import json
    return json.dumps([[t.id,t.flight_id,t.role_id,t.start,t.end,t.timing_mode,t.task_kind,list(t.covered_flight_ids),t.required_count,service_date] for t in (source,target)],ensure_ascii=False,separators=(',',':'))


def _later_flight_target(scenario, source, target):
    flights = {f.id:f for f in scenario.flights}
    if source.flight_id not in flights or target.flight_id not in flights or source.flight_id == target.flight_id:
        return False
    source_flight, target_flight = flights[source.flight_id], flights[target.flight_id]
    windows_overlap = (source_flight.window_start < target_flight.window_end
                       and target_flight.window_start < source_flight.window_end)
    task_intervals_overlap = source.start < target.end and target.start < source.end
    overlap = windows_overlap if scenario.strict_task_intervals else task_intervals_overlap
    return overlap and source_flight.window_end < target_flight.window_end


def task_handoff_possible(scenario, source, target):
    if target.timing_mode != 'phase' or not target.flight_id or source.id == target.id or source.role_id == target.role_id:
        return False
    shared = set(task_flight_ids(source)) & set(task_flight_ids(target))
    if any(shared.intersection(task_dedicated_flight_ids(task)) for task in (source, target)):
        return False
    if source.role_id == '大件行李拦截':
        rule = work_pair_rule(scenario,source,target,'after-baggage')
        if not rule or rule['mode'] != 'sequence' or not source.start < source.end < target.end:
            return False
        # A rotation may have fragments due to fixed/coverage changes; release
        # only after the final fragment of that actual rotation position.
        rotation = next((r for r in scenario.rotations if r.task_id == source.id),None)
        return bool(rotation and not any(r.group_id == rotation.group_id and r.rotation_index == rotation.rotation_index and r.segment_end > source.end for r in scenario.rotations))
    rule = work_pair_rule(scenario,source,target,'later-flight')
    return bool(rule and rule['mode'] == 'sequence' and _later_flight_target(scenario,source,target))


def task_handoff_options(scenario):
    if scenario.flow_preferences is not None:
        return []
    if not (scenario.work_rules or {}).get('pairs'):
        return []
    flights = {f.id:f.flight_no for f in scenario.flights}
    return [dict(key=task_handoff_key(a,b,scenario.service_date),sourceTaskId=a.id,targetTaskId=b.id,
        sourceLabel=(f'大件第{baggage_position(scenario,a)}轮（{format_minutes(a.start)}—{format_minutes(a.end)}）结束' if a.role_id == '大件行李拦截' else f'{flights.get(a.flight_id,"")} {a.role_id}完成'),
        targetLabel=f'{flights.get(b.flight_id,"")} {b.role_id}',position=baggage_position(scenario,a))
        for a in scenario.tasks for b in scenario.tasks if task_handoff_possible(scenario,a,b)]


def confirmed_task_handoff(scenario, source, target):
    if not scenario.task_handoffs:
        return False
    if task_handoff_possible(scenario,source,target) and task_handoff_key(source,target,scenario.service_date) in scenario.task_handoffs:
        return True
    if source.role_id != '大件行李拦截':
        return False
    rotation = next((r for r in scenario.rotations if r.task_id == source.id),None)
    if rotation is None:
        return False
    # Coverage/fixed changes may split a single rotation. Its final-segment
    # confirmation releases every earlier fragment of that same rotation only.
    final_ids = {r.task_id for r in scenario.rotations if r.group_id == rotation.group_id
        and r.rotation_index == rotation.rotation_index and r.segment_end > source.end}
    return any(t.id in final_ids and task_handoff_possible(scenario,t,target)
        and task_handoff_key(t,target,scenario.service_date) in scenario.task_handoffs for t in scenario.tasks)


def work_rule_issues(scenario):
    try:
        if scenario.flow_preferences is not None:
            validate_handoff_preferences(list(scenario.flow_preferences))
        if scenario.work_rules is not None:
            validate_work_rules(scenario.work_rules)
        if len(scenario.task_handoffs) != len(set(scenario.task_handoffs)) or any(not isinstance(k,str) for k in scenario.task_handoffs):
            raise ValueError('当天衔接确认重复或无效')
        if scenario.task_handoffs:
            allowed = {o['key'] for o in task_handoff_options(scenario)}
            if set(scenario.task_handoffs) - allowed:
                raise ValueError('航班、岗位或大件轮次已改变，原接岗确认失效，请在规则页清除失效确认并重新确认')
    except (ValueError,TypeError,KeyError):
        return [ValidationIssue('invalid_work_rules','岗位搭配或当天接岗确认失效，请在规则页核对并清除失效确认')]
    return []


def flexible_release_pair(scenario, first, second):
    """Ordinary non-dedicated work releases on completion, not flight end.

    Fixed support and fixed rotation blocks retain their actual occupancy.
    Explicit separation/prohibitions are checked by task_pair_conflict first.
    """
    return (scenario.flexible_task_release
            and not first.exclusive_same_flight and not second.exclusive_same_flight
            and all(t.task_kind == 'mobile' or flexible_baggage_task(scenario, t)
                    for t in (first, second)))


def eligible_task_member(scenario, member, task):
    rotation = next((r for r in scenario.rotations if r.task_id == task.id), None)
    selected = support_selected_member_ids(scenario, task)
    return ((selected is None or member.id in selected)
            and member_available(member) and has_task_qualification(member, task)
            and half_rest_period_violation(member, task, scenario) is None
            and member.available_from <= task.start
            and (member.available_until is None or member.available_until >= task.end)
            and (rotation is None or member.id in rotation.candidate_member_ids))


def unfilled_task_release_reason(scenario, task, assignments):
    """Explain unresolved release time only when no free eligible member exists."""
    tasks = {t.id: t for t in scenario.tasks}
    uncertain = False
    for member in scenario.members:
        if not eligible_task_member(scenario, member, task):
            continue
        occupied = [tasks[a.task_id] for a in assignments
                    if a.member_id == member.id and a.task_id in tasks]
        if any(t.id == task.id for t in occupied):
            continue
        conflicts = [task_pair_conflict(scenario, t, task) for t in occupied]
        conflicts = [c for c in conflicts if c]
        if not conflicts:
            return None
        uncertain |= any(code == 'phase_release_unknown' for code, _ in conflicts)
    return '因缺乏实际岗位释放时间，跨航班时间冲突' if uncertain else None


def current_schedule_issues(issues):
    """Retire the flow-time notice without rewriting stored archive evidence."""
    return [issue for issue in issues if issue['code'] != 'task_release_time_unverified']


def task_pair_conflict(scenario: Scenario, first: Task, second: Task) -> tuple[str, str] | None:
    """One owner for time/phase/concurrency facts; callers never infer minutes.

    A phase interval is an envelope, not a fabricated actual working interval.
    Same-flight concurrent duties do not occupy an additional ordinary position.
    Pairwise checking keeps that permission from spreading to two ordinary duties.
    """
    support_conflict = support_group_conflict(scenario, first, second)
    if support_conflict:
        return support_conflict
    shared_flights = set(task_flight_ids(first)).intersection(task_flight_ids(second))
    rotation_conflict=baggage_rotation_conflict(scenario,first,second)
    if rotation_conflict:
        return rotation_conflict
    forbidden = forbidden_handoff_conflict(scenario,first,second)
    if forbidden:
        return forbidden
    group_conflict = separation_group_conflict(scenario, first, second)
    if group_conflict:
        return group_conflict
    dedicated = next((task for task in (first, second)
                      if shared_flights.intersection(task_dedicated_flight_ids(task))), None)
    if dedicated and first.role_id != second.role_id:
        numbers = "、".join(f.flight_no for f in scenario.flights
                           if f.id in shared_flights.intersection(task_dedicated_flight_ids(dedicated)))
        return "exclusive_same_flight", f"{numbers} 的 {dedicated.role_id} 已开启同航班专岗专人，不能由同一人兼做该航班其他岗位"
    if scenario.flexible_task_release or scenario.dedicated_overlap_protection:
        flights = {f.id: f for f in scenario.flights}
        for dedicated, other in ((first, second), (second, first)):
            for identity in task_dedicated_flight_ids(dedicated):
                flight = flights.get(identity)
                if flight is None:
                    continue
                other_ids = task_flight_ids(other)
                overlapping_flight = scenario.dedicated_overlap_protection and any(
                    target != identity and target in flights
                    and flight.window_start < flights[target].window_end
                    and flights[target].window_start < flight.window_end
                    for target in other_ids)
                occupied_window = (scenario.flexible_task_release and identity not in other_ids
                                   and flight.window_start < other.end and other.start < flight.window_end)
                if overlapping_flight or occupied_window:
                    if dedicated_group_support_permitted(scenario, identity, other):
                        continue
                    if overlapping_flight:
                        return 'dedicated_flight_overlap', f'{flight.flight_no} 的 {dedicated.role_id} 为专岗，不能兼做保障时段重叠航班的岗位；超过支援阈值后每班至少留一名专岗人员，其余才可支援'
                    return 'dedicated_flight_overlap', f'{flight.flight_no} 的 {dedicated.role_id} 为专岗，须保障到航班结束，不能在该时段安排其他岗位'
    rule = work_pair_rule(scenario,first,second,'same-flight') if shared_flights else None
    if rule and rule['mode'] == 'separate':
        return 'role_separation', f'{first.role_id} 与 {second.role_id} 已设置必须分人，不能安排同一人员'
    if scenario.strict_task_intervals and not shared_flights:
        separation = _flow_hard_separation_conflict(scenario, first, second)
        if separation:
            return separation
        return _task_interval_conflict(scenario, first, second)
    if scenario.flow_preferences is not None or scenario.flexible_task_release:
        return _flow_task_pair_conflict(scenario, first, second, shared_flights, rule)
    return _legacy_task_pair_conflict(scenario, first, second, shared_flights, rule)


def _ordinary_rule_pair_permitted(first, second, rule):
    if rule and not ({first.task_kind,second.task_kind} & {'rotation','support'}):
        if rule['mode'] == 'concurrent':
            return True
        if first.timing_mode == second.timing_mode == 'phase':
            return True
    return False


def _ordinary_phase_pair_permitted(scenario, first, second, same_flight):
    if not (scenario.work_rules or {}).get('pairs') and same_flight and (first.concurrent or second.concurrent) and not ({first.task_kind, second.task_kind} & {"rotation", "support"}):
        return True
    arrival, boarding = (first, second) if first.service_stage == "arrival" and second.service_stage == "boarding" else (second, first) if second.service_stage == "arrival" and first.service_stage == "boarding" else (None, None)
    return first.timing_mode == second.timing_mode == 'phase' and arrival is not None and same_flight


def _flow_hard_separation_conflict(scenario, first, second):
    shared_flights = set(task_flight_ids(first)).intersection(task_flight_ids(second))
    for source, target in ((first, second), (second, first)):
        later_rule = work_pair_rule(scenario, source, target, 'later-flight') if not shared_flights else None
        if later_rule and later_rule['mode'] == 'separate' and _later_flight_target(scenario, source, target):
            return 'role_separation', '与其他航班后续岗位已设置必须分人'
        if source.role_id == '大件行李拦截':
            baggage_rule = work_pair_rule(scenario, source, target, 'after-baggage')
            if baggage_rule and baggage_rule['mode'] == 'separate':
                return 'role_separation', '大件轮换与后续岗位已设置必须分人'
    return None


def _flow_task_pair_conflict(scenario, first, second, shared_flights, rule):
    flights = {f.id: f for f in scenario.flights}
    separation = _flow_hard_separation_conflict(scenario, first, second)
    if separation:
        return separation
    if flexible_release_pair(scenario, first, second):
        return None
    if not shared_flights and first.flight_id and second.flight_id:
        if scenario.flexible_task_release:
            return _task_interval_conflict(scenario, first, second)
        if flow_overlap_permitted(scenario,first,second) or flow_overlap_permitted(scenario,second,first):
            if scenario.minimum_transition_minutes:
                label='重叠航班' if any('earlier-overlap' in (row.get('targetFlightScopeList') or row.get('targetFlightScopes',{}).values())
                    for row in scenario.flow_preferences or ()) else '晚结束航班'
                return 'phase_transition_unknown', f'已允许支援{label}，但没有实际交接时刻可核对走动预留，请现场核对'
            return None
        for a in task_flight_ids(first):
            for b in task_flight_ids(second):
                if a in flights and b in flights:
                    left, right = flights[a], flights[b]
                    if left.window_start < right.window_end and right.window_start < left.window_end:
                        return 'overlap', '两航班整体保障窗口重叠冲突，不能自动跨班顺延；请核对现场安排后手动微调'
                    gap = max(left.window_start, right.window_start) - min(left.window_end, right.window_end)
                    if gap < scenario.minimum_transition_minutes:
                        return 'insufficient_transition', '两航班整体保障窗口之间的走动预留不足'
    # Only ordinary process tasks may use an envelope as a relationship.
    # Two actual rotation/fixed/support blocks still collide by minutes.
    if (shared_flights and first.role_id != second.role_id
            and 'phase' in (first.timing_mode, second.timing_mode)
            and first.task_kind in {'mobile', 'rotation'} and second.task_kind in {'mobile', 'rotation'}
            and (flow_roles_connected(scenario, first, second) or flow_roles_connected(scenario, second, first))):
        return None
    same_flight = first.flight_id is not None and first.flight_id == second.flight_id
    if (_ordinary_rule_pair_permitted(first, second, rule)
            or _ordinary_phase_pair_permitted(scenario, first, second, same_flight)):
        return None
    return _task_interval_conflict(scenario, first, second)


def _legacy_task_pair_conflict(scenario, first, second, shared_flights, rule):
    overlaps = first.start < second.end and second.start < first.end
    same_flight = first.flight_id is not None and first.flight_id == second.flight_id
    if _ordinary_rule_pair_permitted(first, second, rule):
        return None
    for source,target in ((first,second),(second,first)):
        later = work_pair_rule(scenario,source,target,'later-flight') if not shared_flights else None
        if later and later['mode'] == 'separate' and _later_flight_target(scenario,source,target):
            return 'role_separation',f'{source.role_id} 与其他航班的 {target.role_id} 已设置必须分人'
        baggage = work_pair_rule(scenario,source,target,'after-baggage') if source.role_id == '大件行李拦截' else None
        if baggage and baggage['mode'] == 'separate' and baggage_position(scenario,source) is not None and source.end < target.end:
            return 'role_separation',f'大件轮换与后续的 {target.role_id} 已设置必须分人'
        if confirmed_task_handoff(scenario,source,target):
            if scenario.minimum_transition_minutes and source.flight_id != target.flight_id:
                return 'phase_transition_unknown','接岗已确认，但尚无实际交接时刻核对走动分钟，请填写特殊实际时段'
            return None
    if _ordinary_phase_pair_permitted(scenario, first, second, same_flight):
        return None
    arrival, boarding = (first, second) if first.service_stage == "arrival" and second.service_stage == "boarding" else (second, first) if second.service_stage == "arrival" and first.service_stage == "boarding" else (None, None)
    if first.timing_mode == second.timing_mode == "phase" and arrival is not None:
        if overlaps and (arrival.flight_id, boarding.flight_id) in scenario.phase_handoffs:
            if scenario.minimum_transition_minutes:
                return "phase_transition_unknown", "跨航班衔接已确认，但尚无实际交接时刻来核对走动分钟；请为这两个岗位填写特殊实际时段"
            return None
        if overlaps:
            return "phase_handoff_unconfirmed", "重叠航班的接机后登机衔接尚未确认；请在规则中确认人员确实能接上，或填写特殊实际时段"
    return _task_interval_conflict(scenario, first, second)


def _task_interval_conflict(scenario, first, second):
    overlaps = first.start < second.end and second.start < first.end
    same_flight = first.flight_id is not None and first.flight_id == second.flight_id
    arrival, boarding = (first, second) if first.service_stage == "arrival" and second.service_stage == "boarding" else (second, first) if second.service_stage == "arrival" and first.service_stage == "boarding" else (None, None)
    if overlaps:
        if (scenario.flexible_task_release and not scenario.strict_task_intervals and not same_flight
                and 'phase' in (first.timing_mode, second.timing_mode)):
            return 'phase_release_unknown', '因缺乏实际岗位释放时间，跨航班时间冲突；请核对岗位交接与明确占用时段'
        suffix = ("（岗位未单独设置时段，按航班完整保障窗口占用）"
                  if scenario.strict_task_intervals and "phase" in (first.timing_mode, second.timing_mode)
                  else "（环节范围尚未证明可以衔接；可补特殊实际时段）"
                  if "phase" in (first.timing_mode, second.timing_mode) else "")
        return "overlap", f"任务 {first.id} 与 {second.id} 冲突{suffix}"
    if not same_flight and first.flight_id and second.flight_id and scenario.minimum_transition_minutes:
        gap = min(abs(first.start - second.end), abs(second.start - first.end))
        if gap < scenario.minimum_transition_minutes:
            return "insufficient_transition", f"两航班之间仅有 {gap} 分钟，少于走动预留 {scenario.minimum_transition_minutes} 分钟"
    # Retain old adopted snapshots' explicit historical contract. New plans use task release.
    if scenario.release_policy == "flight" and arrival is not None and not same_flight:
        source = next((f for f in scenario.flights if f.id == arrival.flight_id), None)
        if source and boarding.start < source.window_end:
            return "cross_flight_before_release", f"旧方案要求等接机航班 {source.flight_no} 整体结束才能支援；可另建环节方案使用本人任务完成规则"
    return None


def preferred_mobile_handoffs(scenario):
    """Ordered, legal task continuations eligible for the general flow preference."""
    result = []
    for source in scenario.tasks:
        if source.required_count < 1:
            continue
        for target in scenario.tasks:
            if source.id == target.id:
                continue
            if not source.flight_id or not target.flight_id or source.task_kind not in {'mobile', 'rotation'} or target.task_kind not in {'mobile', 'rotation'}:
                continue
            if scenario.flow_preferences is not None:
                if not flow_continuation_direction(scenario, source, target):
                    continue
                if flow_target_rank(scenario, source, target) is not None and task_pair_conflict(scenario, source, target) is None:
                    result.append((source, target))
                continue
            if source.role_id == target.role_id:
                continue
            if source.timing_mode == target.timing_mode == 'exact':
                if source.end > target.start:
                    continue
            elif not (source.service_stage == 'arrival' and target.service_stage == 'boarding'
                      or confirmed_task_handoff(scenario, source, target)):
                continue
            if task_pair_conflict(scenario, source, target) is None:
                result.append((source, target))
    return tuple(result)


def flow_continuation_direction(scenario, source, target):
    """Task direction only; permission and hard conflicts are checked separately."""
    shared = set(task_flight_ids(source)) & set(task_flight_ids(target))
    if scenario.strict_task_intervals and not shared:
        # A real rotation can continue after its own end as well. Saved target
        # scopes and the independent pair check still filter this edge.
        return source.end <= target.start
    flights = {f.id: f for f in scenario.flights}
    if not shared and any(flights[a].window_end > flights[b].window_start
            for a in task_flight_ids(source) for b in task_flight_ids(target)
            if a in flights and b in flights):
        return flow_overlap_permitted(scenario,source,target)
    return not (source.timing_mode == target.timing_mode == 'exact' and source.end > target.start)


def task_candidate_relationship(scenario, existing, target):
    """Explain a legal candidate using the same facts as flow matching.

    This describes a relationship, never a free time interval. The caller
    still runs the independent full schedule validation for the actual slot.
    """
    allowed = [task for task in existing if task_pair_conflict(scenario, task, target) is None]
    if scenario.flow_preferences is not None:
        if any(task.id != target.id and task.role_id != target.role_id
                and task.task_kind in {'mobile', 'rotation'} and target.task_kind in {'mobile', 'rotation'}
                and flow_continuation_direction(scenario, task, target)
                and flow_roles_connected(scenario, task, target) for task in allowed):
            return 'continuation'
    else:
        if any(confirmed_task_handoff(scenario, task, target) for task in allowed):
            return 'continuation'
        if target.service_stage == 'boarding' and any(
                task.service_stage == 'arrival' and (
                    task.flight_id is not None and task.flight_id == target.flight_id
                    or task.end <= target.start
                    or task.timing_mode == target.timing_mode == 'phase'
                    and task.start < target.end and target.start < task.end
                    and (task.flight_id, target.flight_id) in scenario.phase_handoffs)
                for task in allowed):
            return 'continuation'
    if any(target.flight_id is not None and task.flight_id == target.flight_id
            and task.start < target.end and target.start < task.end
            and (task.concurrent or target.concurrent) for task in allowed):
        return 'concurrent'
    return 'available'


def validate_imported_day(day: ImportedDay) -> list[ValidationIssue]:
    issues: list[ValidationIssue] = []
    all_internal_names = {name for item in day.cells for name in item.internal_names}
    known_names = set(imported_member_names(day))
    if type(day.transition_minutes) is not int or day.transition_minutes < 0 or day.transition_minutes > 180:
        issues.append(ValidationIssue("invalid_transition_minutes", "跨航班走动预留必须在 0 到 180 分钟之间"))
    if type(day.remarks_reviewed) is not bool:
        issues.append(ValidationIssue("invalid_remarks_reviewed", "支援备注核对状态无效"))
    if len(day.role_names) != len(set(day.role_names)):
        issues.append(ValidationIssue("duplicate_imported_role", "日表岗位名称重复"))
    flights_by_id = {flight.id: flight for flight in day.flights}
    seen_cells: set[tuple[str, str]] = set()
    for flight in day.flights:
        try:
            start = parse_minutes(flight.window_start)
            end = parse_minutes(flight.window_end)
            for base in (flight.arrival_time, flight.departure_time):
                if base is not None:
                    parse_minutes(base)
        except (ValueError, TypeError):
            issues.append(ValidationIssue("invalid_flight_window", f"航班 {flight.flight_no} 的起止时间无效", flight.id))
            continue
        if end <= start:
            issues.append(ValidationIssue("invalid_flight_window", f"航班 {flight.flight_no} 的结束时间必须晚于开始时间", flight.id))
    for cell in day.cells:
        flight = flights_by_id.get(cell.flight_id)
        if flight is None or flight.flight_no != cell.flight_no:
            issues.append(ValidationIssue("unknown_cell_flight", f"{cell.role_name} / {cell.flight_no} 引用了不存在的航班", cell.id))
        if cell.role_name not in day.role_names:
            issues.append(ValidationIssue("unknown_cell_role", f"日表单元格引用了不存在的岗位：{cell.role_name}", cell.id))
        cell_key = (cell.flight_id, cell.role_name)
        if cell_key in seen_cells:
            issues.append(ValidationIssue("duplicate_imported_cell", f"{cell.role_name} / {cell.flight_no} 重复", cell.id))
        seen_cells.add(cell_key)
        if cell.required_count_override is not None and (type(cell.required_count_override) is not int or cell.required_count_override < 0):
            issues.append(ValidationIssue("invalid_count_override", f"{cell.role_name} / {cell.flight_no} 的例外人数必须是 0 或正整数", cell.id))
        if cell.work_mode_override is not None and cell.work_mode_override not in WORK_MODES:
            issues.append(ValidationIssue("invalid_work_mode", f"{cell.role_name} 工作方式例外无效", cell.id))
        if day.flow_preferences is not None or imported_work_mode(day, cell) != "timed":
            pass
        elif (cell.work_start is None) != (cell.work_end is None):
            issues.append(ValidationIssue("incomplete_work_time", f"{cell.role_name} / {cell.flight_no} 的开始和结束时间需要一起填写", cell.id))
        elif cell.work_start is not None and cell.work_end is not None:
            try:
                start_time = parse_minutes(cell.work_start)
                end_time = parse_minutes(cell.work_end)
            except (TypeError, ValueError):
                issues.append(ValidationIssue("invalid_work_time", f"{cell.role_name} / {cell.flight_no} 的岗位时间格式无效", cell.id))
            else:
                if end_time <= start_time:
                    issues.append(ValidationIssue("work_time_order", f"{cell.role_name} / {cell.flight_no} 的结束时间必须晚于开始时间", cell.id))
        if cell.semantics == "ambiguous":
            issues.append(ValidationIssue("ambiguous_slash", f"{cell.role_name} / {cell.flight_no} 的斜杠语义待确认", cell.id))
        if cell.semantics in {"simultaneous", "rotation"} and len(cell.internal_names) < 2:
            issues.append(ValidationIssue("insufficient_people", f"{cell.role_name} / {cell.flight_no} 需要至少两名内部人员", cell.id))
        if cell.semantics == "external" and not cell.external_labels:
            issues.append(ValidationIssue("external_missing", f"{cell.role_name} / {cell.flight_no} 缺少外援标签", cell.id))
        if len(cell.internal_names) != len(set(cell.internal_names)):
            issues.append(ValidationIssue("duplicate_imported_person", f"{cell.role_name} / {cell.flight_no} 有重复人员", cell.id))
        if len(cell.fixed_member_names) != len(set(cell.fixed_member_names)):
            issues.append(ValidationIssue("duplicate_fixed_member", f"{cell.role_name} / {cell.flight_no} 的固定人员重复", cell.id))
        if cell.fixed_member_names and imported_required_count(day, cell) == 0:
            issues.append(ValidationIssue("fixed_member_on_disabled_role", f"{cell.role_name} / {cell.flight_no} 已设为不需要人员，不能再固定人员", cell.id))
        for name in cell.fixed_member_names:
            if name not in all_internal_names and name not in day.roster:
                issues.append(ValidationIssue("unknown_fixed_member", f"固定人员不在日表名单中：{name}", cell.id))
            elif name not in cell.internal_names and name not in day.roster:
                issues.append(ValidationIssue("fixed_member_not_in_cell", f"{cell.role_name} / {cell.flight_no} 的固定人员必须来自本单元格原名单", cell.id))
    for flight in day.flights:
        for role in day.role_names:
            if (flight.id, role) not in seen_cells:
                issues.append(ValidationIssue("missing_imported_cell", f"{role} / {flight.flight_no} 缺少岗位格，请补齐需求资料"))
    seen_roles: set[str] = set()
    for config in day.role_configs:
        if config.role_name not in day.role_names:
            issues.append(ValidationIssue("unknown_role_config", f"岗位配置中的岗位不存在：{config.role_name}"))
        if config.role_name in seen_roles:
            issues.append(ValidationIssue("duplicate_role_config", f"岗位配置重复：{config.role_name}"))
        if config.required_count is not None and (type(config.required_count) is not int or config.required_count < 0):
            issues.append(ValidationIssue("invalid_required_count", f"岗位 {config.role_name} 的同时需要人数必须是 0 或正整数"))
        seen_roles.add(config.role_name)
    seen_occupancies: set[str] = set()
    for occupancy in day.extra_occupancies:
        if not occupancy.id or occupancy.id in seen_occupancies:
            issues.append(ValidationIssue("duplicate_occupancy", "额外占用编号为空或重复"))
        if not occupancy.label.strip():
            issues.append(ValidationIssue("empty_occupancy_label", "额外占用需要填写事项"))
        if not occupancy.member_names or len(occupancy.member_names) != len(set(occupancy.member_names)):
            issues.append(ValidationIssue("invalid_occupancy_members", "额外占用需要选择不重复的人员"))
        for name in occupancy.member_names:
            if name not in known_names:
                issues.append(ValidationIssue("unknown_occupancy_member", f"额外占用中的人员不在日表名单中：{name}"))
        try:
            start = parse_minutes(occupancy.start)
            end = parse_minutes(occupancy.end)
        except (TypeError, ValueError):
            issues.append(ValidationIssue("invalid_occupancy_time", f"额外占用 {occupancy.label} 的开始或结束时间无效"))
        else:
            if end <= start:
                issues.append(ValidationIssue("occupancy_time_order", f"额外占用 {occupancy.label} 的结束时间必须晚于开始时间"))
        seen_occupancies.add(occupancy.id)
    seen_members: set[str] = set()
    for config in day.member_configs:
        if config.member_name not in known_names:
            issues.append(ValidationIssue("unknown_member_config", f"人员配置中的人员不在日表名单中：{config.member_name}"))
        if config.member_name in seen_members:
            issues.append(ValidationIssue("duplicate_member_config", f"人员配置重复：{config.member_name}"))
        if len(config.eligible_role_names) != len(set(config.eligible_role_names)):
            issues.append(ValidationIssue("duplicate_member_role", f"人员 {config.member_name} 的可做岗位重复"))
        for role_name in config.eligible_role_names:
            if role_name not in day.role_names:
                issues.append(ValidationIssue("unknown_member_role", f"人员 {config.member_name} 的可做岗位不存在：{role_name}"))
        seen_members.add(config.member_name)
    resolve_attendance = compile_attendance_bounds(day)
    seen_attendance: set[str] = set()
    for entry in day.member_availability:
        try:
            validate_work_flight_nos(entry.half_rest, entry.work_flight_nos, (f.flight_no for f in day.flights))
        except ValueError as error:
            issues.append(ValidationIssue('invalid_work_flights', str(error)))
        if entry.member_name not in known_names:
            issues.append(ValidationIssue("unknown_attendance_member", f"出勤人员不在日表名单中：{entry.member_name}"))
        if entry.member_name in seen_attendance:
            issues.append(ValidationIssue("duplicate_attendance_member", f"出勤人员重复：{entry.member_name}"))
        if type(entry.participating) is not bool:
            issues.append(ValidationIssue("invalid_participation", f"人员 {entry.member_name} 的参加排班选项无效"))
        _, issue = resolve_attendance(entry)
        if issue:
            issues.append(issue)
        seen_attendance.add(entry.member_name)
    return issues
