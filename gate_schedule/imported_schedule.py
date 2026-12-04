from __future__ import annotations

from .domain import Flight, ImportedDay, Member, Rotation, Scenario, Task, ValidationIssue, imported_member_names, imported_required_count, imported_work_mode, imported_exclusive_same_flight, imported_concurrent, imported_task_timing, parse_minutes, compile_attendance_bounds, flow_flight_window, baggage_turn_bounds
from .io import scenario_from_dict, scenario_to_dict
from .validator import validate_scenario


def _minutes(value: str) -> int:
    return parse_minutes(value)


def imported_day_to_scenario(day: ImportedDay, baggage_interval_minutes: int = 60, baggage_rotation_enabled: bool = True) -> tuple[Scenario, list[ValidationIssue]]:
    issues: list[ValidationIssue] = []
    if any(remark.kind == "support" for remark in day.remarks) and not day.remarks_reviewed:
        issues.append(ValidationIssue("support_remark_unreviewed", "请先核对 0910 支援备注，并把需要占用的时间填入额外占用"))
    flights = tuple(Flight(flight.id, flight.flight_no, day.service_date, _minutes(flight.window_start), _minutes(flight.window_end), arrival_time=_minutes(flight.arrival_time) if flight.arrival_time is not None else None, departure_time=_minutes(flight.departure_time) if flight.departure_time is not None else None) for flight in day.flights)
    if day.flow_preferences is not None and not day.strict_task_intervals:
        from dataclasses import replace
        flights = tuple(replace(f, window_start=flow_flight_window(f)[0], window_end=flow_flight_window(f)[1]) for f in flights)
    flights_by_no = {flight.flight_no: flight for flight in flights}
    config_by_member = {item.member_name: item for item in day.member_configs}
    for cell in day.cells:
        if cell.qualified_member_names is not None and set(cell.qualified_member_names) - set(config_by_member):
            issues.append(ValidationIssue('unknown_qualification_member', f'{cell.flight_no} / {cell.role_name} 资质名单含未知人员，请核对人员资料', cell.id))
    availability_by_member = {item.member_name: item for item in day.member_availability}
    required_member_names = {
        name for cell in day.cells
        if imported_required_count(day, cell) not in (None, 0)
        for name in cell.internal_names
    }
    required_member_names.update(name for occupancy in day.extra_occupancies for name in occupancy.member_names)
    member_names = imported_member_names(day)
    member_names = tuple(dict.fromkeys((*member_names, *(name for occupancy in day.extra_occupancies for name in occupancy.member_names))))
    members: list[Member] = []
    resolve_attendance = compile_attendance_bounds(day)
    for name in member_names:
        config = config_by_member.get(name)
        availability = availability_by_member.get(name)
        if name not in required_member_names and (availability is None or not availability.participating):
            continue
        if config is None:
            issues.append(ValidationIssue("missing_member_config", f"人员 {name} 尚未设置可做岗位"))
            continue
        if availability is None:
            issues.append(ValidationIssue("missing_member_availability", f"人员 {name} 尚未填写当天出勤"))
            continue
        if not availability.participating:
            continue
        bounds, issue = resolve_attendance(availability)
        if issue:
            issues.append(issue)
            continue
        extra_roles = {f"额外占用：{item.label}" for item in day.extra_occupancies if name in item.member_names}
        members.append(Member(name, name, frozenset((*config.eligible_role_names, *extra_roles)), *bounds, half_rest=availability.half_rest,
                              work_flight_nos=tuple(availability.work_flight_nos) if availability.work_flight_nos is not None else None))
    tasks: list[Task] = []
    rotations: list[Rotation] = []
    baggage_cells = []
    role_configs = {r.role_name: r for r in day.role_configs}
    for cell in day.cells:
        count = imported_required_count(day, cell)
        if count == 0:
            continue
        if count is None:
            issues.append(ValidationIssue("missing_required_count", f"{cell.role_name} / {cell.flight_no} 尚未设置同时需要人数", cell.id))
            if day.flow_preferences is None and cell.role_name != "大件行李拦截" and imported_work_mode(day, cell) == "timed" and (not cell.work_start or not cell.work_end):
                issues.append(ValidationIssue("missing_work_time", f"{cell.role_name} / {cell.flight_no} 尚未填写岗位起止时间", cell.id))
            continue
        if cell.role_name == "大件行李拦截":
            timing, issue = imported_task_timing(day, cell)
            if issue:
                issues.append(issue)
                continue
            baggage_cells.append((cell, count, timing[0], timing[1]))
            continue
        config = role_configs.get(cell.role_name)
        mode = imported_work_mode(day, cell)
        timing, issue = imported_task_timing(day, cell)
        if issue:
            issues.append(issue)
            continue
        start, end, timing_mode = timing
        if timing_mode == 'exact':
            mode = 'timed'
        if cell.flight_no not in flights_by_no:
            issues.append(ValidationIssue("unknown_flight", f"岗位单元格引用了未知航班：{cell.flight_no}", cell.id))
            continue
        stage = ("arrival" if cell.role_name.startswith("接机") else "boarding" if cell.role_name.startswith("登机") else None) if mode == "timed" else mode if mode in {"arrival", "boarding"} else None
        tasks.append(Task(
            id=f"imported-{cell.id}",
            flight_id=flights_by_no[cell.flight_no].id,
            role_id=cell.role_name,
            start=start,
            end=end,
            required_count=count,
            task_kind="mobile",
            locked_member_ids=cell.fixed_member_names,
            service_stage=stage,
            timing_mode=timing_mode,
            concurrent=imported_concurrent(day, cell),
            exclusive_same_flight=imported_exclusive_same_flight(day, cell),
        ))
    if baggage_cells:
        merged: list[list[int]] = []
        for _, _, start, end in sorted(baggage_cells, key=lambda item: item[2]):
            if end <= start:
                issues.append(ValidationIssue("invalid_work_time", "大件行李拦截的结束时间必须晚于开始时间"))
                continue
            if merged and start <= merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], end)
            else:
                merged.append([start, end])
        eligible_baggage = tuple(member.id for member in members if "大件行李拦截" in member.eligible_role_ids)
        for group_index, (window_start, window_end) in enumerate(merged, start=1):
            group_cells = [item for item in baggage_cells if item[2] < window_end and window_start < item[3]]
            baggage_window = (day.work_rules or {}).get('baggageWindow')
            if baggage_window is not None:
                flexible = day.flow_preferences is not None and baggage_window.get('handoffMode') == 'flexible'
                # A turn remains one assignment, including flight boundaries
                # and the final remainder. Do not silently split it into people.
                for rotation_index, (start, end) in enumerate(baggage_turn_bounds(window_start, window_end, baggage_window['rotationMinutes'], baggage_window.get('remainderToleranceMinutes'))):
                    active = [item for item in group_cells if item[2] < end and start < item[3]]
                    if any(item[1] != 1 for item in active):
                        issues.append(ValidationIssue('invalid_baggage_count', '大件行李拦截每轮只需1人，轮换人数由保障窗口计算'))
                    fixed_names = tuple(dict.fromkeys(name for item in active for name in item[0].fixed_member_names))
                    if len(fixed_names) > 1:
                        issues.append(ValidationIssue('too_many_fixed_members', '大件同一轮涉及多个不同固定人员，请调整固定安排，不能将一轮拆成多人'))
                    task_id = f'imported-baggage-{group_index}-{rotation_index + 1}'
                    tasks.append(Task(
                        id=task_id, flight_id=flights_by_no[active[0][0].flight_no].id,
                        role_id='大件行李拦截', start=window_start if flexible else start,
                        end=window_end if flexible else end, required_count=1,
                        task_kind='rotation', locked_member_ids=fixed_names,
                        timing_mode='phase' if flexible else 'exact',
                        exclusive_same_flight=any(imported_exclusive_same_flight(day,item[0]) for item in (group_cells if flexible else active)),
                        exclusive_flight_ids=tuple(dict.fromkeys(item[0].flight_id for item in (group_cells if flexible else active) if imported_exclusive_same_flight(day,item[0]))),
                        covered_flight_ids=tuple(dict.fromkeys(item[0].flight_id for item in (group_cells if flexible else active))),
                    ))
                    rotations.append(Rotation(task_id, f'baggage-{group_index}', start, end, 1, eligible_baggage, rotation_index))
                continue
            boundaries = sorted({value for item in group_cells for value in (item[2], item[3]) if window_start < value < window_end})
            atomic_profiles = []
            for start, end in zip([window_start, *boundaries], [*boundaries, window_end]):
                active = [item for item in group_cells if item[2] <= start and item[3] >= end]
                if not active:
                    issues.append(ValidationIssue("baggage_coverage_gap", "大件行李拦截的合并时段出现空档"))
                    continue
                required_count = max(item[1] for item in active)
                if required_count != 1:
                    issues.append(ValidationIssue("invalid_baggage_count", "大件行李拦截当前确认每段只需 1 人"))
                    continue
                fixed_names = tuple(dict.fromkeys(name for item in active for name in item[0].fixed_member_names))
                if len(fixed_names) > required_count:
                    issues.append(ValidationIssue("too_many_fixed_members", "大件行李拦截某一轮换时段的固定人数超过同时需求"))
                profile = (start, end, required_count, fixed_names, active[0][0])
                if atomic_profiles and atomic_profiles[-1][2:4] == profile[2:4]:
                    previous = atomic_profiles[-1]
                    atomic_profiles[-1] = (previous[0], end, *previous[2:])
                else:
                    atomic_profiles.append(profile)

            segment_index = 0
            for profile_start, profile_end, required_count, fixed_names, source_cell in atomic_profiles:
                segment_start = profile_start
                while segment_start < profile_end:
                    if baggage_rotation_enabled:
                        rotation_index = (segment_start - window_start) // baggage_interval_minutes
                        rotation_end = window_start + (rotation_index + 1) * baggage_interval_minutes
                    else:
                        rotation_index = 0
                        rotation_end = profile_end
                    segment_end = min(rotation_end, profile_end)
                    task_id = f"imported-baggage-{group_index}-{segment_index + 1}"
                    tasks.append(Task(
                        id=task_id,
                        flight_id=flights_by_no[source_cell.flight_no].id,
                        role_id="大件行李拦截",
                        start=segment_start,
                        end=segment_end,
                        required_count=required_count,
                        task_kind="rotation" if baggage_rotation_enabled else "mobile",
                        locked_member_ids=fixed_names,
                        exclusive_same_flight=any(imported_exclusive_same_flight(day,item[0]) for item in group_cells if item[2] < segment_end and segment_start < item[3]),
                        exclusive_flight_ids=tuple(dict.fromkeys(item[0].flight_id for item in group_cells if item[2] < segment_end and segment_start < item[3] and imported_exclusive_same_flight(day,item[0]))),
                        covered_flight_ids=tuple(dict.fromkeys(item[0].flight_id for item in group_cells if item[2] < segment_end and segment_start < item[3])),
                    ))
                    if baggage_rotation_enabled:
                        rotations.append(Rotation(task_id, f"baggage-{group_index}", segment_start, segment_end, required_count, eligible_baggage, rotation_index))
                    segment_start = segment_end
                    segment_index += 1
    for occupancy in day.extra_occupancies:
        try:
            start, end = _minutes(occupancy.start), _minutes(occupancy.end)
        except ValueError:
            continue
        for name in occupancy.member_names:
            tasks.append(Task(
                id=f"occupancy-{occupancy.id}-{name}",
                flight_id=None,
                role_id=f"额外占用：{occupancy.label}",
                start=start,
                end=end,
                required_count=1,
                task_kind="fixed",
                locked_member_ids=(name,),
            ))
    scenario = Scenario(
        day.service_date, flights, tuple(members), tuple(tasks), rotations=tuple(rotations), model_version="imported-day-v1",
        minimum_transition_minutes=day.transition_minutes,
        release_policy=day.release_policy, phase_handoffs=day.phase_handoffs,
        work_rules=day.work_rules, task_handoffs=day.task_handoffs if day.flow_preferences is None else (),
        flow_preferences=day.flow_preferences,
        dedicated_flight_protection=day.dedicated_flight_protection,
        strict_task_intervals=day.strict_task_intervals,
    )
    # Task identity and covered flights are authoritative, including shared baggage.
    from dataclasses import replace
    from .domain import imported_cell_qualifications, task_flight_ids
    compiled = []
    for task in scenario.tasks:
        cells = [c for c in day.cells if c.role_name == task.role_id and c.flight_id in task_flight_ids(task)]
        if any(c.qualified_member_names is not None for c in cells):
            selected = set(imported_cell_qualifications(day, cells[0]))
            for cell in cells[1:]:
                selected.intersection_update(imported_cell_qualifications(day, cell))
            task = replace(task, qualified_member_ids=tuple(sorted(selected)))
        compiled.append(task)
    compiled_by_id = {t.id: t for t in compiled}
    scenario = replace(scenario, tasks=tuple(compiled), rotations=tuple(
        replace(r, candidate_member_ids=tuple(n for n in compiled_by_id[r.task_id].qualified_member_ids if n in {m.id for m in scenario.members}))
        if compiled_by_id[r.task_id].qualified_member_ids is not None else r for r in scenario.rotations))
    # 与 JSON 读取和恢复共用衔接拆段，确保求解和保存使用相同任务身份。
    scenario = scenario_from_dict(scenario_to_dict(scenario))
    issues.extend(validate_scenario(scenario))
    return scenario, issues
