from __future__ import annotations

from .domain import ExternalSupportRequirement, Flight, Member, Rotation, Scenario, Task, parse_minutes, validate_balance_settings, default_team_leader_settings, validate_team_leader_settings


from .domain import default_half_rest_settings, validate_half_rest_settings, validate_priority_flight_roles, validate_coverage_priorities, validate_coverage_role_order, validate_work_flight_nos
from .domain import validate_support_settings, dedicated_support_threshold, validate_daily_role_limits


def _qualifications(item):
    from .domain import validate_qualification_names
    return validate_qualification_names(item['qualifiedMemberIds']) if 'qualifiedMemberIds' in item else None


def scenario_from_dict(data: dict) -> Scenario:
    if 'cumulativeForbiddenHandoffs' in data and type(data['cumulativeForbiddenHandoffs']) is not bool:
        raise ValueError('禁止衔接累加规则版本须为布尔值')
    if 'dedicatedOverlapProtection' in data and type(data['dedicatedOverlapProtection']) is not bool:
        raise ValueError('专岗重叠航班保护规则版本须为布尔值')
    if 'dedicatedSupportRetention' in data and type(data['dedicatedSupportRetention']) is not bool:
        raise ValueError('专岗留守规则版本须为布尔值')
    flights = tuple(
        Flight(
            id=item["id"],
            flight_no=item["flightNo"],
            service_date=item.get("serviceDate", data["serviceDate"]),
            window_start=parse_minutes(item["windowStart"]),
            window_end=parse_minutes(item["windowEnd"]),
            location_id=item.get("locationId"),
            category=item.get("category"),
            arrival_time=parse_minutes(item["arrivalTime"]) if item.get("arrivalTime") is not None else None,
            departure_time=parse_minutes(item["departureTime"]) if item.get("departureTime") is not None else None,
        )
        for item in data["flights"]
    )
    tasks = tuple(
        Task(
            id=item["id"],
            flight_id=item.get("flightId"),
            role_id=item["roleId"],
            start=parse_minutes(item["start"]),
            end=parse_minutes(item["end"]),
            required_count=item["requiredCount"],
            task_kind=item["taskKind"],
            location_id=item.get("locationId"),
            locked_member_ids=tuple(item.get("lockedMemberIds", ())),
            service_stage=item.get("serviceStage"),
            covered_flight_ids=tuple(item.get("coveredFlightIds", ())),
            timing_mode=item.get("timingMode", "exact"), concurrent=item.get("concurrent", False), exclusive_same_flight=item.get("exclusiveSameFlight", False),
            exclusive_flight_ids=tuple(item.get("exclusiveFlightIds", ())),
            qualified_member_ids=_qualifications(item),
        )
        for item in data["tasks"]
    )
    policy = data.get("releasePolicy", "flight")
    tasks, task_ids_by_original = _split_boarding_tasks_at_arrival_flight_ends(tasks, flights) if policy == "flight" else (tasks, {t.id: (t.id,) for t in tasks})
    tasks_by_id = {task.id: task for task in tasks}
    priority_roles = data.get("priorityRoleIds", [])
    balance = validate_balance_settings({
        "flightCountGap": data.get("flightCountGap"),
        "priorityEnabled": bool(data.get("priorityRoleIds", [])),
        "priorityRoleNames": priority_roles,
        "priorityAdjustments": [],
    }, [role for role in priority_roles if isinstance(role, str)] if isinstance(priority_roles, list) else [])
    leaders = validate_team_leader_settings(data.get("teamLeaderSettings", default_team_leader_settings()))
    validate_priority_flight_roles(data.get('priorityFlightRoles', []))
    validate_coverage_priorities(data.get('coveragePriorities', []))
    validate_coverage_role_order(data.get('coverageRoleOrder', []))
    return Scenario(
        service_date=data["serviceDate"],
        model_version=data.get("modelVersion", "phase-0"),
        regular_flight_required=data.get('regularFlightRequired', False),
        selected_flights_required=data.get('selectedFlightsRequired', False),
        flexible_task_release=data.get('flexibleTaskRelease', False),
        strict_task_intervals=data.get('strictTaskIntervals', False),
        support_settings=validate_support_settings(data.get('supportSettings')),
        dedicated_support_threshold=dedicated_support_threshold(data['dedicatedSupportThreshold']) if 'dedicatedSupportThreshold' in data else None,
        dedicated_support_retention=data.get('dedicatedSupportRetention', False),
        dedicated_overlap_protection=data.get('dedicatedOverlapProtection', False),
        cumulative_forbidden_handoffs=data.get('cumulativeForbiddenHandoffs', False),
        daily_role_limits=tuple(validate_daily_role_limits(data['dailyRoleLimits'])) if 'dailyRoleLimits' in data else None,
        minimum_transition_minutes=data.get("minimumTransitionMinutes", 0),
        release_policy=policy, phase_handoffs=tuple(tuple(pair) for pair in data.get("phaseHandoffs", ())),
        work_rules=data.get('workRules'), task_handoffs=tuple(data.get('taskHandoffs', ())),
        dedicated_flight_protection=data.get('dedicatedFlightProtection', False),
        flow_preferences=tuple(data['flowPreferences']) if 'flowPreferences' in data else None,
        flight_count_gap=balance["flightCountGap"], priority_role_ids=tuple(balance["priorityRoleNames"]),
        team_leader_last=leaders["lastUsed"], balance_exempt_team_leaders=leaders["exemptFlightCount"],
        balance_exempt_half_rest=validate_half_rest_settings(data.get("halfRestSettings", default_half_rest_settings()))["exemptFlightCount"],
        priority_flight_roles=tuple((p['flightNo'], p['roleName']) for p in data.get('priorityFlightRoles', [])),
        coverage_priorities=tuple((p['roleName'], p['priority']) for p in data.get('coveragePriorities', [])),
        coverage_role_order=tuple(data.get('coverageRoleOrder', [])),
        flights=flights,
        members=tuple(
            Member(
                id=item["id"],
                name=item["name"],
                eligible_role_ids=frozenset(item["eligibleRoleIds"]),
                available_from=parse_minutes(item["availableFrom"]),
                available_until=parse_minutes(item["availableUntil"]) if item.get("availableUntil") is not None else None,
                team_leader=item.get("teamLeader", False),
                status=item.get("status", "正常"), half_rest=item.get("halfRest"),
                work_flight_nos=validate_work_flight_nos(item.get('halfRest'), item.get('workFlightNos')),
            )
            for item in data["members"]
        ),
        tasks=tasks,
        rotations=tuple(
            Rotation(
                task_id=task_id,
                group_id=item["groupId"],
                segment_start=tasks_by_id[task_id].start if task_id != item["taskId"] else parse_minutes(item["segmentStart"]),
                segment_end=tasks_by_id[task_id].end if task_id != item["taskId"] else parse_minutes(item["segmentEnd"]),
                required_count=item["requiredCount"],
                candidate_member_ids=tuple(item["candidateMemberIds"]),
                rotation_index=item.get("rotationIndex"),
            )
            for item in data.get("rotations", ())
            for task_id in task_ids_by_original.get(item["taskId"], (item["taskId"],))
        ),
        external_support_requirements=tuple(
            ExternalSupportRequirement(
                task_id=task_id,
                count=item["count"],
                source_label=item["sourceLabel"],
                resolved_member_name=item.get("resolvedMemberName"),
            )
            for item in data.get("externalSupportRequirements", ())
            for task_id in task_ids_by_original.get(item["taskId"], (item["taskId"],))
        ),
    )


def scenario_to_dict(scenario: Scenario) -> dict:
    return {
        **({'regularFlightRequired': True} if scenario.regular_flight_required else {}),
        **({'selectedFlightsRequired': True} if scenario.selected_flights_required else {}),
        **({'flexibleTaskRelease': True} if scenario.flexible_task_release else {}),
        **({'strictTaskIntervals': True} if scenario.strict_task_intervals else {}),
        **({'supportSettings': scenario.support_settings} if scenario.support_settings is not None else {}),
        **({'dedicatedSupportThreshold': scenario.dedicated_support_threshold} if scenario.dedicated_support_threshold is not None else {}),
        **({'dailyRoleLimits': list(scenario.daily_role_limits)} if scenario.daily_role_limits is not None else {}),
        **({'dedicatedSupportRetention': True} if scenario.dedicated_support_retention else {}),
        **({'dedicatedOverlapProtection': True} if scenario.dedicated_overlap_protection else {}),
        **({'cumulativeForbiddenHandoffs': True} if scenario.cumulative_forbidden_handoffs else {}),
        **({'workRules': scenario.work_rules} if scenario.work_rules is not None else {}),
        **({'taskHandoffs': list(scenario.task_handoffs)} if scenario.task_handoffs else {}),
        **({'dedicatedFlightProtection': True} if scenario.dedicated_flight_protection else {}),
        **({'flowPreferences': list(scenario.flow_preferences)} if scenario.flow_preferences is not None else {}),
        **({'priorityFlightRoles': [{'flightNo': f, 'roleName': r} for f, r in scenario.priority_flight_roles]} if scenario.priority_flight_roles else {}),
        **({'coveragePriorities': [{'roleName': r, 'priority': p} for r, p in scenario.coverage_priorities]} if scenario.coverage_priorities else {}),
        **({'coverageRoleOrder': list(scenario.coverage_role_order)} if scenario.coverage_role_order else {}),
        "serviceDate": scenario.service_date,
        "modelVersion": scenario.model_version,
        "minimumTransitionMinutes": scenario.minimum_transition_minutes,
        "releasePolicy": scenario.release_policy, "phaseHandoffs": [list(pair) for pair in scenario.phase_handoffs],
        "flightCountGap": scenario.flight_count_gap, "priorityRoleIds": list(scenario.priority_role_ids),
        "teamLeaderSettings": {"lastUsed": scenario.team_leader_last, "exemptFlightCount": scenario.balance_exempt_team_leaders},
        "halfRestSettings": {"exemptFlightCount": scenario.balance_exempt_half_rest},
        "flights": [
            {"id": item.id, "flightNo": item.flight_no, "serviceDate": item.service_date,
             "windowStart": item.window_start, "windowEnd": item.window_end,
             "locationId": item.location_id, "category": item.category,
             **({'arrivalTime': item.arrival_time} if item.arrival_time is not None else {}),
             **({'departureTime': item.departure_time} if item.departure_time is not None else {})}
            for item in scenario.flights
        ],
        "members": [
            {"id": item.id, "name": item.name, "eligibleRoleIds": sorted(item.eligible_role_ids),
             "availableFrom": item.available_from, "availableUntil": item.available_until, "teamLeader": item.team_leader, "status": item.status, "halfRest": item.half_rest,
             **({'workFlightNos': list(item.work_flight_nos)} if item.work_flight_nos is not None else {})}
            for item in scenario.members
        ],
        "tasks": [
            {"id": item.id, "flightId": item.flight_id, "roleId": item.role_id, "start": item.start, "end": item.end,
             "requiredCount": item.required_count, "taskKind": item.task_kind, "locationId": item.location_id,
             "lockedMemberIds": list(item.locked_member_ids), "serviceStage": item.service_stage,
             "coveredFlightIds": list(item.covered_flight_ids), "timingMode": item.timing_mode, "concurrent": item.concurrent, **({"exclusiveSameFlight": True} if item.exclusive_same_flight else {}),
             **({"exclusiveFlightIds": list(item.exclusive_flight_ids)} if item.exclusive_flight_ids else {}),
             **({'qualifiedMemberIds': list(item.qualified_member_ids)} if item.qualified_member_ids is not None else {})}
            for item in scenario.tasks
        ],
        "rotations": [
            {"taskId": item.task_id, "groupId": item.group_id, "segmentStart": item.segment_start,
             "segmentEnd": item.segment_end, "requiredCount": item.required_count,
             "candidateMemberIds": list(item.candidate_member_ids), "rotationIndex": item.rotation_index} for item in scenario.rotations
        ],
        "externalSupportRequirements": [
            {"taskId": item.task_id, "count": item.count, "sourceLabel": item.source_label,
             "resolvedMemberName": item.resolved_member_name} for item in scenario.external_support_requirements
        ],
    }


def _split_boarding_tasks_at_arrival_flight_ends(
    tasks: tuple[Task, ...], flights: tuple[Flight, ...]
) -> tuple[tuple[Task, ...], dict[str, tuple[str, ...]]]:
    flights_by_id = {flight.id: flight for flight in flights}
    arrival_flight_ends = {
        task.flight_id: flights_by_id[task.flight_id].window_end
        for task in tasks
        if task.service_stage == "arrival" and task.flight_id in flights_by_id
    }
    expanded: list[Task] = []
    task_ids_by_original: dict[str, tuple[str, ...]] = {}
    for task in tasks:
        destination = flights_by_id.get(task.flight_id)
        cut_points = sorted({
            flight_end
            for source_flight_id, flight_end in arrival_flight_ends.items()
            if task.service_stage == "boarding"
            and task.flight_id is not None
            and source_flight_id != task.flight_id
            and task.start < flight_end < task.end
            and destination is not None
            and destination.window_end > flight_end
        })
        boundaries = [task.start, *cut_points, task.end]
        if not cut_points:
            expanded.append(task)
            task_ids_by_original[task.id] = (task.id,)
            continue
        segment_ids = []
        for index, (start, end) in enumerate(zip(boundaries, boundaries[1:]), start=1):
            task_id = f"{task.id}::segment-{index}"
            segment_ids.append(task_id)
            expanded.append(
                Task(
                    id=task_id,
                    flight_id=task.flight_id,
                    role_id=task.role_id,
                    start=start,
                    end=end,
                    required_count=task.required_count,
                    task_kind=task.task_kind,
                    location_id=task.location_id,
                    locked_member_ids=task.locked_member_ids,
                    service_stage=task.service_stage,
                    covered_flight_ids=task.covered_flight_ids,
                    timing_mode=task.timing_mode, concurrent=task.concurrent, exclusive_same_flight=task.exclusive_same_flight,
                    exclusive_flight_ids=task.exclusive_flight_ids,
                    qualified_member_ids=task.qualified_member_ids,
                )
            )
        task_ids_by_original[task.id] = tuple(segment_ids)
    return tuple(expanded), task_ids_by_original


def normalize_saved_scenario(raw: dict, assignments: list[dict]) -> tuple[dict, list[dict], dict]:
    """Migrate old assignments through the exact same normalization as new inputs."""
    normalized = scenario_from_dict(raw)
    original_tasks = tuple(Task(
        id=t["id"], flight_id=t.get("flightId"), role_id=t["roleId"],
        start=parse_minutes(t["start"]), end=parse_minutes(t["end"]),
        required_count=t["requiredCount"], task_kind=t["taskKind"],
        location_id=t.get("locationId"), locked_member_ids=tuple(t.get("lockedMemberIds", ())), service_stage=t.get("serviceStage"),
        covered_flight_ids=tuple(t.get("coveredFlightIds", ())), timing_mode=t.get("timingMode", "exact"), concurrent=t.get("concurrent", False), exclusive_same_flight=t.get("exclusiveSameFlight", False),
        exclusive_flight_ids=tuple(t.get("exclusiveFlightIds", ())),
        qualified_member_ids=_qualifications(t),
    ) for t in raw["tasks"])
    _, mapping = _split_boarding_tasks_at_arrival_flight_ends(original_tasks, normalized.flights) if normalized.release_policy == "flight" else (original_tasks, {t.id: (t.id,) for t in original_tasks})
    migrated = []
    for item in assignments:
        if item["taskId"] not in mapping:
            raise ValueError(f"旧分配引用未知任务：{item['taskId']}")
        migrated.extend({"taskId": task_id, "memberId": item["memberId"]} for task_id in mapping[item["taskId"]])
    return scenario_to_dict(normalized), migrated, {key: list(value) for key, value in mapping.items()}
