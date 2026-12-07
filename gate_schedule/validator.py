from __future__ import annotations

from collections import defaultdict

from .domain import Assignment, Scenario, ValidationIssue, has_task_qualification, task_pair_conflict, member_flight_participation, task_flight_ids, flight_balance_members
from .domain import MEMBER_STATUSES, member_available, HALF_REST_MODES, half_rest_period_violation, validate_priority_flight_roles, validate_coverage_priorities
from .domain import validate_coverage_role_order, coverage_order_weights, coverage_signature, task_coverage_priority
from .domain import flexible_baggage_task, baggage_pool_window
from .domain import minimum_flight_issues, selected_flight_issues
from .domain import unfilled_task_release_reason
from .domain import task_automatic_enabled


def validate_scenario(scenario: Scenario) -> list[ValidationIssue]:
    issues: list[ValidationIssue] = []
    from .domain import validate_daily_role_limits
    if scenario.daily_role_limits is not None:
        try:
            validate_daily_role_limits(list(scenario.daily_role_limits))
        except (ValueError, TypeError) as error:
            issues.append(ValidationIssue('invalid_daily_role_limits', str(error)))
    if type(scenario.dedicated_support_retention) is not bool:
        issues.append(ValidationIssue('invalid_dedicated_support_retention', '专岗留守规则版本须为布尔值'))
    if type(scenario.dedicated_overlap_protection) is not bool:
        issues.append(ValidationIssue('invalid_dedicated_overlap_protection', '专岗重叠航班保护规则版本须为布尔值'))
    if type(scenario.cumulative_forbidden_handoffs) is not bool:
        issues.append(ValidationIssue('invalid_cumulative_forbidden_handoffs', '禁止衔接累加规则版本须为布尔值'))
    if scenario.dedicated_support_threshold is not None:
        from .domain import dedicated_support_threshold
        try:
            dedicated_support_threshold(scenario.dedicated_support_threshold)
        except ValueError as error:
            issues.append(ValidationIssue('invalid_dedicated_support_threshold', str(error)))
    from .domain import validate_support_settings
    try:
        validate_support_settings(scenario.support_settings)
    except ValueError as error:
        issues.append(ValidationIssue('invalid_support_settings', str(error)))
    if type(scenario.regular_flight_required) is not bool:
        issues.append(ValidationIssue('invalid_regular_flight_rule', '普通人员至少一班规则版本无效'))
    if type(scenario.selected_flights_required) is not bool:
        issues.append(ValidationIssue('invalid_selected_flight_rule', '勾选航班逐班必排规则版本无效'))
    if type(scenario.flexible_task_release) is not bool:
        issues.append(ValidationIssue('invalid_task_release_rule', '非专岗灵活释放规则版本无效'))
    if type(scenario.strict_task_intervals) is not bool:
        issues.append(ValidationIssue('invalid_task_intervals', '岗位起止时间校验版本无效'))
    if type(scenario.dedicated_flight_protection) is not bool:
        issues.append(ValidationIssue('invalid_dedicated_protection', '专岗跨航班保护标记无效'))
    from .domain import work_rule_issues
    issues.extend(work_rule_issues(scenario))
    if type(scenario.balance_exempt_half_rest) is not bool or any(m.half_rest not in HALF_REST_MODES for m in scenario.members):
        issues.append(ValidationIssue("invalid_half_rest", "半休模式或航班数豁免设置无效"))
    from .domain import validate_work_flight_nos
    for member in scenario.members:
        try:
            validate_work_flight_nos(member.half_rest, member.work_flight_nos, (f.flight_no for f in scenario.flights))
        except ValueError as error:
            issues.append(ValidationIssue('invalid_work_flights', str(error), member_id=member.id))
    if any(type(v) is not bool for v in (scenario.team_leader_last, scenario.balance_exempt_team_leaders)) or any(type(m.team_leader) is not bool for m in scenario.members):
        issues.append(ValidationIssue("invalid_team_leader", "分队长标记与规则开关必须是布尔值"))
    member_ids = [member.id for member in scenario.members]
    if any(m.status not in MEMBER_STATUSES for m in scenario.members):
        issues.append(ValidationIssue("invalid_personnel_status", "人员状态无效"))
    task_ids = [task.id for task in scenario.tasks]
    flight_ids = [flight.id for flight in scenario.flights]
    if len(member_ids) != len(set(member_ids)):
        issues.append(ValidationIssue("duplicate_member", "人员编号重复"))
    if len(task_ids) != len(set(task_ids)):
        issues.append(ValidationIssue("duplicate_task", "任务编号重复"))
    if len(flight_ids) != len(set(flight_ids)):
        issues.append(ValidationIssue("duplicate_flight", "航班编号重复"))
    if type(scenario.minimum_transition_minutes) is not int or scenario.minimum_transition_minutes < 0:
        issues.append(ValidationIssue("invalid_transition_minutes", "跨航班走动预留必须是非负整数分钟"))
    if scenario.flight_count_gap is not None and (type(scenario.flight_count_gap) is not int or scenario.flight_count_gap < 0):
        issues.append(ValidationIssue("invalid_flight_count_gap", "当天航班数最大差距必须为空或非负整数"))
    priority_roles = scenario.priority_role_ids
    try:
        if not isinstance(scenario.coverage_role_order, (tuple, list)):
            raise ValueError('顺序必须是列表')
        validate_coverage_role_order(list(scenario.coverage_role_order))
    except (ValueError, TypeError):
        issues.append(ValidationIssue('invalid_coverage_order', '同档保岗顺序无效'))
    try:
        validate_coverage_priorities([{'roleName': r, 'priority': p} for r, p in scenario.coverage_priorities])
    except (ValueError, TypeError):
        issues.append(ValidationIssue('invalid_coverage_priority', '保岗优先级无效'))
    try:
        validate_priority_flight_roles([{'flightNo': f, 'roleName': r} for f, r in scenario.priority_flight_roles])
    except (ValueError, TypeError):
        issues.append(ValidationIssue('invalid_priority_flights', '航班重点岗位无效'))
    if (not isinstance(priority_roles, (tuple, list))
            or any(not isinstance(role, str) or not role or role != role.strip() for role in priority_roles)
            or len(priority_roles) != len(set(priority_roles))):
        issues.append(ValidationIssue("invalid_priority_roles", "重点岗位必须为不重复的有效岗位名称"))
    known_members = set(member_ids)
    known_flights = set(flight_ids)
    if scenario.release_policy not in ("flight", "task"):
        issues.append(ValidationIssue("invalid_release_policy", "支援释放规则无效"))
    seen_handoffs = set()
    for pair in scenario.phase_handoffs:
        if len(pair) != 2 or any(not isinstance(p, str) or p not in known_flights for p in pair) or pair[0] == pair[1] or pair in seen_handoffs:
            issues.append(ValidationIssue("invalid_phase_handoff", "航班衔接引用未知航班、自身或重复关系"))
        else:
            seen_handoffs.add(pair)
    flights = {flight.id: flight for flight in scenario.flights}
    known_tasks = set(task_ids)
    rotations_by_task: dict[str, list] = defaultdict(list)
    for rotation in scenario.rotations:
        rotations_by_task[rotation.task_id].append(rotation)
    for task in scenario.tasks:
        if task.qualified_member_ids is not None:
            from .domain import validate_qualification_names
            try:
                validate_qualification_names(task.qualified_member_ids)
            except ValueError as error:
                issues.append(ValidationIssue('invalid_task_qualifications', str(error), task.id))
        if task.timing_mode not in ("exact", "phase") or type(task.concurrent) is not bool or type(task.exclusive_same_flight) is not bool or (task.timing_mode == "phase" and (task.flight_id is None or scenario.release_policy != "task")):
            issues.append(ValidationIssue("invalid_task_mode", f"任务 {task.id} 的环节或兼任性质无效", task.id))
        envelope = flights.get(task.flight_id)
        expected_envelope = baggage_pool_window(scenario,task) if flexible_baggage_task(scenario,task) else ((envelope.window_start,envelope.window_end) if envelope else None)
        if task.timing_mode == "phase" and expected_envelope and (task.start, task.end) != expected_envelope:
            issues.append(ValidationIssue("invalid_phase_envelope", f"任务 {task.id} 的环节范围必须保留完整航班窗口，不能伪造实际起止", task.id))
        if task.end <= task.start:
            issues.append(ValidationIssue("invalid_time", f"任务 {task.id} 的结束时间必须晚于开始时间", task.id))
        if task.required_count < 1:
            issues.append(ValidationIssue("invalid_required_count", f"任务 {task.id} 的内部人数必须至少为 1", task.id))
        if task.service_stage is not None and task.service_stage not in ("arrival", "boarding"):
            issues.append(ValidationIssue("invalid_task_stage", f"任务 {task.id} 的工作类型无效", task.id))
        if task.service_stage is not None and task.flight_id is None:
            issues.append(ValidationIssue("task_stage_requires_flight", f"任务 {task.id} 标记了接机或登机，但没有关联航班", task.id))
        if task.flight_id is not None and task.flight_id not in known_flights:
            issues.append(ValidationIssue("unknown_flight", f"任务 {task.id} 引用了未知航班 {task.flight_id}", task.id))
        if any(identity not in known_flights for identity in task.covered_flight_ids) or len(task.covered_flight_ids) != len(set(task.covered_flight_ids)):
            issues.append(ValidationIssue("invalid_covered_flights", f"任务 {task.id} 的共享覆盖航班无效", task.id))
        if (len(task.exclusive_flight_ids) != len(set(task.exclusive_flight_ids))
                or set(task.exclusive_flight_ids) - set(task_flight_ids(task))
                or (task.exclusive_flight_ids and not task.exclusive_same_flight)):
            issues.append(ValidationIssue("invalid_exclusive_flights", f"任务 {task.id} 的专人专岗航班范围无效", task.id))
        for member_id in task.locked_member_ids:
            if member_id not in known_members:
                issues.append(ValidationIssue("unknown_locked_member", f"任务 {task.id} 锁定了未知人员 {member_id}", task.id, member_id))
        if len(task.locked_member_ids) > task.required_count:
            issues.append(ValidationIssue("too_many_locks", f"任务 {task.id} 的锁定人数超过内部需求", task.id))
        rotation_count = len(rotations_by_task.get(task.id, ()))
        if task.task_kind == "rotation" and rotation_count != 1:
            issues.append(ValidationIssue("rotation_definition", f"轮换任务 {task.id} 必须有且只有一个明确轮换定义", task.id))
        if task.task_kind != "rotation" and rotation_count:
            issues.append(ValidationIssue("unexpected_rotation", f"非轮换任务 {task.id} 不应附带轮换定义", task.id))
    for rotation in scenario.rotations:
        task = next((item for item in scenario.tasks if item.id == rotation.task_id), None)
        if task is None or task.task_kind != "rotation":
            issues.append(ValidationIssue("invalid_rotation_task", f"轮换引用了非轮换任务 {rotation.task_id}", rotation.task_id))
            continue
        consistent = ((task.start <= rotation.segment_start < rotation.segment_end <= task.end
                       and rotation.required_count == task.required_count) if flexible_baggage_task(scenario,task)
                      else (rotation.segment_start,rotation.segment_end,rotation.required_count) == (task.start,task.end,task.required_count))
        if not consistent:
            issues.append(ValidationIssue("rotation_mismatch", f"轮换 {rotation.task_id} 与任务时段或人数不一致", rotation.task_id))
        for member_id in rotation.candidate_member_ids:
            if member_id not in known_members:
                issues.append(ValidationIssue("unknown_rotation_member", f"轮换 {rotation.task_id} 引用了未知人员 {member_id}", rotation.task_id, member_id))
    flexible_groups = defaultdict(list)
    for rotation in scenario.rotations:
        task = next((t for t in scenario.tasks if t.id == rotation.task_id), None)
        if task and flexible_baggage_task(scenario,task):
            flexible_groups[rotation.group_id].append((rotation,task))
    for turns in flexible_groups.values():
        turns.sort(key=lambda pair:pair[0].segment_start)
        first,last=turns[0],turns[-1]
        if (first[0].segment_start != first[1].start or last[0].segment_end != last[1].end
                or any(left[0].segment_end != right[0].segment_start for left,right in zip(turns,turns[1:]))
                or any((t.start,t.end,set(task_flight_ids(t))) != (first[1].start,first[1].end,set(task_flight_ids(first[1]))) for _,t in turns)):
            issues.append(ValidationIssue('invalid_baggage_pool','灵活大件池的参考轮次须完整连续覆盖同一共享保障范围',first[1].id))
    for requirement in scenario.external_support_requirements:
        if requirement.task_id not in known_tasks:
            issues.append(ValidationIssue("unknown_external_task", f"外援缺口引用了未知任务 {requirement.task_id}", requirement.task_id))
        if requirement.count < 1 or not requirement.source_label:
            issues.append(ValidationIssue("invalid_external_requirement", f"任务 {requirement.task_id} 的外援缺口无效", requirement.task_id))
    return issues


def _validate_schedule_rules(scenario: Scenario, assignments: tuple[Assignment, ...]) -> list[ValidationIssue]:
    issues = validate_scenario(scenario)
    if any(i.code in {'invalid_daily_role_limits', 'invalid_support_settings'} for i in issues):
        return issues
    from .domain import support_selection_issues
    issues.extend(support_selection_issues(scenario, assignments))
    issues.extend(minimum_flight_issues(scenario, assignments))
    issues.extend(selected_flight_issues(scenario, assignments))
    from .domain import dedicated_support_retention_issues
    issues.extend(dedicated_support_retention_issues(scenario, assignments))
    from .domain import daily_role_limit_issues
    issues.extend(daily_role_limit_issues(scenario, assignments))
    tasks = {task.id: task for task in scenario.tasks}
    members = {member.id: member for member in scenario.members}
    flights = {flight.id: flight for flight in scenario.flights}
    rotations_by_task = {rotation.task_id: rotation for rotation in scenario.rotations}
    assignments_by_task: dict[str, list[str]] = defaultdict(list)
    assignments_by_member: dict[str, list[str]] = defaultdict(list)

    for assignment in assignments:
        task = tasks.get(assignment.task_id)
        member = members.get(assignment.member_id)
        if task is None:
            issues.append(ValidationIssue("unknown_task", f"分配引用了未知任务 {assignment.task_id}", assignment.task_id, assignment.member_id))
            continue
        if member is None:
            issues.append(ValidationIssue("unknown_member", f"任务 {task.id} 分配给未知人员 {assignment.member_id}", task.id, assignment.member_id))
            continue
        assignments_by_task[task.id].append(member.id)
        if not member_available(member):
            issues.append(ValidationIssue("personnel_unavailable", f"人员 {member.id} 当前状态为{member.status}，不能安排任务", task.id, member.id))
        half_rest_issue = half_rest_period_violation(member, task, scenario)
        if half_rest_issue:
            issues.append(ValidationIssue("half_rest_period", half_rest_issue, task.id, member.id))
        assignments_by_member[member.id].append(task.id)
        if assignments_by_task[task.id].count(member.id) > 1:
            issues.append(ValidationIssue("duplicate_assignment", f"人员 {member.id} 被重复分配到任务 {task.id}", task.id, member.id))
        if not has_task_qualification(member, task):
            issues.append(ValidationIssue("ineligible", f"人员 {member.id} 不具备岗位 {task.role_id} 资格", task.id, member.id))
        rotation = rotations_by_task.get(task.id)
        if rotation is not None and member.id not in rotation.candidate_member_ids:
            issues.append(ValidationIssue("rotation_candidate", f"人员 {member.id} 不在轮换任务 {task.id} 的候选池内", task.id, member.id))
        if member.available_from > task.start or (member.available_until is not None and member.available_until < task.end):
            issues.append(ValidationIssue("member_unavailable", f"人员 {member.id} 不在任务 {task.id} 的可用时间内", task.id, member.id))

    for task in scenario.tasks:
        assigned = assignments_by_task[task.id]
        if len(assigned) < task.required_count and task_automatic_enabled(scenario, task):
            reason = unfilled_task_release_reason(scenario, task, assignments)
            from .domain import daily_role_limit_shortfall_reason
            reason = daily_role_limit_shortfall_reason(scenario, task, assignments) or reason
            message = f"任务 {task.id} 缺少 {task.required_count - len(assigned)} 名内部人员"
            issues.append(ValidationIssue("coverage_shortfall", message + ('；' + reason if reason else ''), task.id))
        if len(assigned) > task.required_count:
            issues.append(ValidationIssue("coverage_exceeded", f"任务 {task.id} 超出内部人数需求", task.id))
        for member_id in task.locked_member_ids:
            if member_id not in assigned and task_automatic_enabled(scenario, task):
                issues.append(ValidationIssue("lock_missing", f"任务 {task.id} 未保持锁定人员 {member_id}", task.id, member_id))

    for member_id, task_ids in assignments_by_member.items():
        for index, first_id in enumerate(task_ids):
            first = tasks[first_id]
            for second_id in task_ids[index + 1 :]:
                second = tasks[second_id]
                conflict = task_pair_conflict(scenario, first, second)
                if conflict:
                    code, reason = conflict
                    issues.append(ValidationIssue(code, f"人员 {member_id}：{reason}", first_id, member_id, (first_id, second_id)))

    rotation_groups: dict[str, list] = defaultdict(list)
    for rotation in scenario.rotations:
        rotation_groups[rotation.group_id].append(rotation)
    for group_id, segments in rotation_groups.items():
        ordered = sorted(segments, key=lambda item: item.segment_start)
        for first, second in zip(ordered, ordered[1:]):
            if first.segment_end != second.segment_start:
                issues.append(ValidationIssue("rotation_gap", f"轮换组 {group_id} 的 {first.task_id} 与 {second.task_id} 未连续覆盖", first.task_id))
    if type(scenario.flight_count_gap) is int and scenario.flight_count_gap >= 0:
        participation = member_flight_participation(scenario, assignments)
        counts = [len(participation[m.id]) for m in flight_balance_members(scenario)]
        maximum, minimum = (max(counts), min(counts)) if counts else (0, 0)
        if maximum - minimum > scenario.flight_count_gap:
            related = tuple(dict.fromkeys(a.task_id for a in assignments
                                          if a.task_id in tasks and task_flight_ids(tasks[a.task_id])))
            issues.append(ValidationIssue("flight_count_spread",
                f"当天参与航班最多{maximum}班、最少{minimum}班，差{maximum - minimum}，超过上限{scenario.flight_count_gap}；请整体调整人员安排",
                related_task_ids=related))
    return issues


def validate_schedule(scenario: Scenario, assignments: tuple[Assignment, ...]) -> list[ValidationIssue]:
    """Independent hard validation plus bounded, explainable preference witnesses.

    A notice proves only one legal improvement at unchanged existing coverage,
    not that all multi-person rearrangements have been searched or optimized.
    """
    assignments = tuple(assignments)
    issues = _validate_schedule_rules(scenario, assignments)
    if any(i.code != 'coverage_shortfall' and i.severity != 'warning' for i in issues):
        return issues
    from .domain import continuation_chain_notices
    issues.extend(continuation_chain_notices(scenario,assignments))
    if not scenario.coverage_role_order:
        return issues
    weights = coverage_order_weights(scenario)
    tasks = {t.id: t for t in scenario.tasks}
    by_task = defaultdict(list)
    for a in assignments:
        by_task[a.task_id].append(a.member_id)
    signature = coverage_signature(scenario, assignments)
    for target in scenario.tasks:
        if not task_automatic_enabled(scenario, target):
            continue
        weight = weights.get(target.role_id, 0)
        if not weight or len(by_task[target.id]) >= target.required_count:
            continue
        for source_assignment in assignments:
            source = tasks[source_assignment.task_id]
            if (weights.get(source.role_id, 0) >= weight
                    or task_coverage_priority(scenario, source) != task_coverage_priority(scenario, target)
                    or source_assignment.member_id in by_task[target.id]):
                continue
            trial = tuple(a for a in assignments if a != source_assignment) + (Assignment(target.id, source_assignment.member_id),)
            if coverage_signature(scenario, trial) != signature:
                continue
            if any(i.code != 'coverage_shortfall' and i.severity != 'warning' for i in _validate_schedule_rules(scenario, trial)):
                continue
            issues.append(ValidationIssue('coverage_order_unmet',
                f'顺序偏好未满足：{target.id} 排在 {source.id} 前且仍缺人；可将 {source_assignment.member_id} 从后者调至前者，保持原有覆盖目标及硬规则。仅作提醒，可保留人工安排并归档。',
                target.id, source_assignment.member_id, (target.id, source.id)))
            break
    return issues


