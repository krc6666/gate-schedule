"""Prepare configuration transfers in memory; workbook encoding is an output adapter."""
from copy import deepcopy
from datetime import date
from uuid import uuid4
from .domain import format_minutes, validate_display_preferences
from .excel_io import validate_complete_configuration, export_complete_configuration
from .day_document import imported_day_from_dict
from .io import scenario_from_dict
from .flight_configuration import remember_day, with_role_membership
from .excel_io import configuration_day
from .domain import validate_balance_settings
from .domain import validate_duty_roster
from .domain import personnel_status
from .domain import imported_required_count
from .domain import template_required_count
from .configuration_history import merge_history
from .domain import task_flight_ids
from dataclasses import dataclass
from .workspace_document import (
    WorkspaceError, normalize_document, with_configuration, validate_document,
    plan_scenario, apply_personnel_policy, sync_roster, role_configuration,
)


@dataclass(frozen=True)
class PreparedImport:
    state: dict
    preview: dict


@dataclass(frozen=True)
class PreparedExport:
    payload: dict

    def excel(self):
        return export_complete_configuration(self.payload, history_schedules=_history_views(self.payload['history']['state']))


def prepare_import(state, payload):
    """Build and validate a complete candidate; neither argument is modified."""
    state = normalize_document(deepcopy(state))
    expected = state['revision']
    preview = _apply_configuration(state, payload)
    from .current_schedule import synchronize
    synchronize(state)
    state['revision'] = expected + 1
    validate_document(state)
    return PreparedImport(state, {**preview, 'expectedRevision': expected})


def _apply_configuration(state, payload):
    data = validate_complete_configuration(payload)
    retained_chain_count=0
    original_people = {p['id'] for p in state['people']}
    history_summary = {key: 0 for key in ('historyDayCount', 'historyPlanCount', 'newHistoryPlanCount', 'retainedHistoryPlanCount')}
    if 'history' in data:
        history = with_configuration(deepcopy(data['history']['state']))
        if 'dutyRoster' in history:
            from .domain import normalize_duty_roster
            history['dutyRoster'] = normalize_duty_roster(history['dutyRoster'])
        validate_document(history)
        history_summary = merge_history(state, history)
    day = deepcopy(data["day"])
    existing_flags = {r["roleName"]: r.get("exclusiveSameFlight", False) for r in state["configuration"]["roleConfigs"]}
    for role in day["roleConfigs"]:
        if "exclusiveSameFlight" not in role and existing_flags.get(role["roleName"], False):
            role["exclusiveSameFlight"] = True
        existing_role = next((r for r in state['configuration']['roleConfigs'] if r['roleName'] == role['roleName']), {})
        for field in ('relativeTiming', 'flightTimings'):
            if field not in role and field in existing_role:
                role[field] = deepcopy(existing_role[field])
    # The imported plan and maintained defaults must use the same retained flags.
    data["day"] = deepcopy(day)
    by_name = {p["name"]: p for p in state["people"] if not p.get("deleted", False)}
    inactive = [p["name"] for p in by_name.values() if not p["active"] and not data.get("peopleActive", {}).get(p["name"], False) and any(a["memberName"] == p["name"] and a["participating"] for a in day["memberAvailability"])]
    if inactive:
        raise WorkspaceError("这些人员已停用，不能通过Excel自动启用或参加排班：" + "、".join(inactive))
    added, removed, new_people = 0, 0, len({p['id'] for p in state['people']} - original_people)
    roles = set(day["roleNames"])
    for member in day["memberConfigs"]:
        name = member["memberName"]
        if name not in by_name and name in data.get('peopleIds', {}):
            person = next((p for p in state['people'] if p['id'] == data['peopleIds'][name] and not p.get('deleted', False)), None)
            if person is not None:
                by_name.pop(person['name'], None)
                person['name'] = name
                by_name[name] = person
        if name not in by_name:
            identity = data.get("peopleIds", {}).get(name, str(uuid4()))
            if any(p["id"] == identity for p in state["people"]):
                raise WorkspaceError("导入人员ID已属于另一位人员，原数据未改变")
            person = {"id": identity, "name": name, "eligibleRoleNames": [], "active": True}
            by_name[name] = person
            state["people"].append(person)
            new_people += 1
        person = by_name[name]
        current = set(person["eligibleRoleNames"]) & roles
        incoming = set(member["eligibleRoleNames"])
        added += len(incoming - current)
        removed += len(current - incoming)
        person["eligibleRoleNames"] = [r for r in person["eligibleRoleNames"] if r not in roles] + list(member["eligibleRoleNames"])
    config = state["configuration"]
    incoming_roles = {r["roleName"]: {**r, "workMode": r.get("workMode", "timed"), "concurrent": r.get("concurrent", False)} for r in day["roleConfigs"]}
    for role in incoming_roles.values():
        if role.get('relativeTiming') is None:
            role.pop('relativeTiming', None)
        if not role.get('flightTimings'):
            role.pop('flightTimings', None)
    for role in day["roleNames"]:
        incoming_roles.setdefault(role, {"roleName": role, "requiredCount": None})
    existing = {r["roleName"]: r for r in config["roleConfigs"]}
    existing.update(incoming_roles)
    config["roleConfigs"] = list(existing.values())
    config.update(rotationEnabled=data["rotationEnabled"], rotationMinutes=data["rotationMinutes"], transitionMinutes=day["transitionMinutes"])
    for key in ("handoffPreferences", "displayPreferences", "workRules", "supportMode", "dedicatedSupportThreshold", "dailyRoleLimits"):
        if key in data:
            incoming = deepcopy(data[key])
            if key == "displayPreferences":
                if "cellSize" not in payload.get(key, {}):
                    incoming["cellSize"] = state["displayPreferences"]["cellSize"]
                incoming = validate_display_preferences(incoming)
                data[key] = deepcopy(incoming)
            if key == 'handoffPreferences':
                rule_key=lambda r:(r['flightNo'],r.get('mode','priority'),r.get('id',r['arrivalRole']))
                previous={rule_key(r):r for r in state['handoffPreferences']}
                for row in incoming:
                    old=previous.get(rule_key(row),{})
                    if 'targetFlightScopes' not in row and 'targetFlightScopes' in old:
                        row['targetFlightScopes']={r:s for r,s in old['targetFlightScopes'].items() if r in row['boardingRoles']}
                    if 'targetFlightScopeList' not in row and 'targetFlightScopeList' in old:
                        row['targetFlightScopeList']=deepcopy(old['targetFlightScopeList'])
                # A nonempty old candidate-only sheet cannot describe or
                # delete independently identified multi-role groups. Empty
                # remains an explicit clear; a mode-bearing list is complete.
                if incoming and not any('mode' in r for r in incoming):
                    retained=[deepcopy(r) for r in state['handoffPreferences'] if r.get('mode')=='chain']
                    retained_chain_count=len(retained)
                    incoming.extend(retained)
            if key == 'workRules':
                for field in ('separationGroups','forbiddenHandoffs','staffingPreferences','staffingBalanceEnabled','staffingBalanceFlights','compactWorkEnabled','baggageWindow','baggageEnabled'):
                    if field not in incoming and field in state.get('workRules', {}):
                        incoming[field] = deepcopy(state['workRules'][field])
                window = incoming.get('baggageWindow')
                previous_window = state.get('workRules', {}).get('baggageWindow')
                if window is not None and 'timeBasis' not in window:
                    window['timeBasis'] = (previous_window or {}).get('timeBasis', 'flight-window')
                if window is not None and 'handoffMode' not in window:
                    window['handoffMode'] = (previous_window or {}).get('handoffMode', 'flexible')
                if window is not None and 'twoPersonSecondRole' not in window and 'twoPersonSecondRole' in (previous_window or {}):
                    window['twoPersonSecondRole'] = previous_window['twoPersonSecondRole']
                if (window is not None and previous_window is not None
                        and 'remainderToleranceMinutes' not in window
                        and 'remainderToleranceMinutes' in previous_window):
                    window['remainderToleranceMinutes'] = previous_window['remainderToleranceMinutes']
            state[key] = incoming
    if "balanceSettings" in data:
        settings = deepcopy(data["balanceSettings"])
        settings.setdefault('priorityFlightRoles', deepcopy(state['balanceSettings'].get('priorityFlightRoles', [])))
        if 'coveragePriorities' in state['balanceSettings']:
            settings.setdefault('coveragePriorities', deepcopy(state['balanceSettings']['coveragePriorities']))
        if 'coverageRoleOrder' in state['balanceSettings']:
            settings.setdefault('coverageRoleOrder', deepcopy(state['balanceSettings']['coverageRoleOrder']))
        identities = {identity: by_name[name]["id"] for name, identity in data.get("peopleIds", {}).items()}
        for adjustment in settings["priorityAdjustments"]:
            adjustment["memberId"] = identities.get(adjustment["memberId"], adjustment["memberId"])
        state["balanceSettings"] = validate_balance_settings(settings, [r["roleName"] for r in config["roleConfigs"]], {p["id"] for p in state["people"]})
    if "peopleActive" in data:
        for person in state["people"]:
            if not person.get("deleted", False) and person["name"] in data["peopleActive"]:
                person["active"] = data["peopleActive"][person["name"]]
    if "peopleTeamLeaders" in data:
        for person in state["people"]:
            if not person.get("deleted", False) and person["name"] in data["peopleTeamLeaders"]:
                person["teamLeader"] = data["peopleTeamLeaders"][person["name"]]
    for key, field in (("peopleStatus", "status"), ("peopleRemarks", "remark")):
        if key in data:
            for name, value in data[key].items():
                by_name[name][field] = value
    if "relaxedShiftSettings" in data:
        state["relaxedShiftSettings"].update(deepcopy(data["relaxedShiftSettings"]))
    if "halfRestSettings" in data:
        state["halfRestSettings"] = deepcopy(data["halfRestSettings"])
    if "teamLeaderSettings" in data:
        state["teamLeaderSettings"] = deepcopy(data["teamLeaderSettings"])
    if "dutyRoster" in data:
        from .domain import normalize_duty_roster
        incoming = normalize_duty_roster(data['dutyRoster'])
        if 'monthAnchors' not in incoming and 'monthAnchors' in state['dutyRoster']:
            incoming['monthAnchors'] = deepcopy(state['dutyRoster']['monthAnchors'])
        for key in ('eveningPreferences', 'secondEveningPreferences'):
            if key not in incoming and key in state['dutyRoster']:
                incoming[key] = deepcopy(state['dutyRoster'][key])
        identity_map = {identity: by_name[name]['id'] for name, identity in data.get('peopleIds', {}).items()}
        for key in ('dutyMemberIds', 'standbyMemberIds'):
            incoming[key] = [identity_map.get(i, i) for i in incoming[key]]
        for row in incoming['overrides']:
            row['dutyMemberIds'] = [identity_map.get(i,i) for i in row['dutyMemberIds']]
            row['standbyMemberIds'] = [identity_map.get(i,i) for i in row['standbyMemberIds']]
        state['dutyRoster'] = validate_duty_roster(incoming, {p['id'] for p in state['people']})
    if "weeklyFlightPresets" in data:
        state["weeklyFlightPresets"] = deepcopy(data["weeklyFlightPresets"])
    if "flightLibrary" in data:
        previous_templates = {f["flightNo"]: f for f in state["flightLibrary"]}
        state["flightLibrary"] = deepcopy(data["flightLibrary"])
        identity_map = {identity: by_name[name]['id'] for name, identity in data.get('peopleIds', {}).items()}
        for flight in state["flightLibrary"]:
            previous = previous_templates.get(flight['flightNo'], {})
            if 'previousFlightNos' not in flight and 'previousFlightNos' in previous:
                flight['previousFlightNos'] = deepcopy(previous['previousFlightNos'])
            if "roleNames" not in flight and flight["flightNo"] in previous_templates:
                flight["roleNames"] = deepcopy(previous_templates[flight["flightNo"]]["roleNames"])
            previous_roles = {role['roleName']: role for role in previous_templates.get(flight['flightNo'], {}).get('roles', [])}
            for role in flight.get('roles', []):
                previous = previous_roles.get(role['roleName'], {})
                if 'qualifiedMemberIds' in role:
                    role['qualifiedMemberIds'] = [identity_map.get(i, i) for i in role['qualifiedMemberIds']]
                elif 'qualifiedMemberIds' in previous:
                    role['qualifiedMemberIds'] = deepcopy(previous['qualifiedMemberIds'])
                if 'exclusiveSameFlight' not in role and 'exclusiveSameFlight' in previous:
                    role['exclusiveSameFlight'] = previous['exclusiveSameFlight']
                if 'supportRole' not in role and 'supportRole' in previous:
                    role['supportRole'] = previous['supportRole']
    else:
        remember_day(state, day)
    with_role_membership(state)
    day = configuration_day(data)
    daily_settings = data.get("dayOverrides", {}).get("settings", {})
    # Imported history/undo snapshots remain lossless. This maintained input is
    # the current result for its date; the UI never exposes retained copies as
    # alternative schedules.
    from .workspace_workflow import plan_for_date
    existing = plan_for_date(state, day['serviceDate'])
    from .flight_configuration import apply_day_qualifications
    default_day = deepcopy(day)
    apply_day_qualifications(state, default_day)
    default_cells = {(c['flightNo'], c['roleName']): c for c in default_day['cells']}
    previous_cells = {(c['flightNo'], c['roleName']): c for c in existing['day']['cells']} if existing else {}
    for cell in day['cells']:
        key = cell['flightNo'], cell['roleName']
        previous = previous_cells.get(key, {})
        source = previous if 'qualifiedMemberNames' in previous else default_cells[key]
        if 'qualifiedMemberNames' not in cell and 'qualifiedMemberNames' in source:
            cell['qualifiedMemberNames'] = deepcopy(source['qualifiedMemberNames'])
    if day.get('workRulesOverride') and existing and existing['day'].get('workRulesOverride'):
        previous = existing['day'].get('workRules') or {}
        if 'compactWorkEnabled' in previous:
            day.setdefault('workRules', {}).setdefault('compactWorkEnabled', previous['compactWorkEnabled'])
    plan_id = existing['id'] if existing else str(uuid4())
    plan = {"id": plan_id, "day": day, "inputRevision": 0, "draft": [], "adopted": None, "rotationMinutes": data["rotationMinutes"], "rotationEnabled": data["rotationEnabled"], "memberIds": {}, "preview": None, "configurationSource": data["source"], "message": "完整Excel配置已载入，当天输入已更新，可直接自动排班。归档记录保留。"}
    plan["balanceSettings"] = deepcopy(state["balanceSettings"])
    plan['dedicatedSupportThreshold'] = state['dedicatedSupportThreshold']
    plan['dailyRoleLimits'] = deepcopy(state.get('dailyRoleLimits', []))
    plan['dedicatedSupportRetention'] = True
    plan['dedicatedOverlapProtection'] = True
    plan['cumulativeForbiddenHandoffs'] = True
    if existing:
        plan['adopted'] = deepcopy(existing.get('adopted'))
    apply_personnel_policy(plan, state)
    sync_roster(plan, state["people"], refresh=False)
    plan["rotationEnabled"] = daily_settings.get("rotationEnabled", plan["rotationEnabled"])
    plan["rotationMinutes"] = daily_settings.get("rotationMinutes", plan["rotationMinutes"])
    if 'history' in data:
        source_state = data['history']['state']
        source = source_state['plans'].get(source_state.get('selectedPlanId'))
        if source and source['day']['serviceDate'] == day['serviceDate']:
            # Keep task/cell identities and personnel on a self-export. Latest
            # template values are then applied once by the current owner.
            preserved = deepcopy(existing or source)
            previous_scenario, _ = plan_scenario(preserved)
            preserved.update(id=plan_id, adopted=deepcopy(plan['adopted']))
            # Visible maintenance tables own the imported input. Reuse saved
            # identities so current people/notes continue to refer to its cells.
            flight_ids = {f['flightNo']: f['id'] for f in preserved['day']['flights']}
            cell_ids = {(c['flightNo'], c['roleName']): c['id'] for c in preserved['day']['cells']}
            flight_mapping = {f['id']: flight_ids.get(f['flightNo'], f['id']) for f in day['flights']}
            imported_day = deepcopy(day)
            for flight in imported_day['flights']:
                flight['id'] = flight_mapping[flight['id']]
            for cell in imported_day['cells']:
                cell['id'] = cell_ids.get((cell['flightNo'], cell['roleName']), cell['id'])
                cell['flightId'] = flight_mapping[cell['flightId']]
            imported_day['phaseHandoffs'] = [[flight_mapping.get(identity, identity) for identity in pair]
                                             for pair in imported_day.get('phaseHandoffs', [])]
            preserved['day'] = imported_day
            preserved['rotationEnabled'] = plan['rotationEnabled']
            preserved['rotationMinutes'] = plan['rotationMinutes']
            if existing is None:
                preserved['memberIds'] = deepcopy(plan['memberIds'])
                identities = {source['memberIds'].get(name): identity for name, identity in plan['memberIds'].items()}
                for assignment in preserved['draft']:
                    assignment['memberId'] = identities.get(assignment['memberId'], assignment['memberId'])
            plan = preserved
            sync_roster(plan, state['people'], refresh=False)
            from .current_schedule import reconcile_assignments
            reconcile_assignments(plan, previous_scenario)
        if source and source['day']['serviceDate'] == day['serviceDate'] and source.get('cellNotes'):
            labels = {c['id']: (c['flightNo'], c['roleName']) for c in source['day']['cells']}
            targets = {(c['flightNo'], c['roleName']): c['id'] for c in plan['day']['cells']}
            plan['cellNotes'] = {targets[labels[key]]: deepcopy(text) for key, text in source['cellNotes'].items()
                                 if labels.get(key) in targets}
        if (source and not source['draft'] and source.get('lastEdit')
                and source['day']['serviceDate'] == day['serviceDate']):
            # Preserve an explicitly empty current result, without treating a
            # never-scheduled input as a replacement for its date's formal.
            # History keeps the original feedback/undo; the maintained input
            # may have different cells and must not inherit stale task IDs.
            plan['lastEdit'] = {'taskIds': [], 'cellIds': []}
    from .current_schedule import remember_templates
    remember_templates(state, plan)
    state["plans"][plan_id] = plan
    state["selectedPlanId"] = plan_id
    return {"payload": data, **history_summary, "newPeopleCount": new_people, "newQualificationCount": added, "removedQualificationCount": removed, "peopleCount": len(day["roster"]), "flightCount": len(day["flights"]), "serviceDate": day["serviceDate"], "handoffPreferenceCount": len(state["handoffPreferences"]),**({'retainedChainCount':retained_chain_count} if retained_chain_count else {})}


def _history_views(state):
    result = {}
    for identity, plan in state['plans'].items():
        versions = {}
        scenario, _ = plan_scenario(plan)
        if scenario:
            versions['当前'] = (scenario, plan['draft'])
        if plan.get('adopted') and plan['adopted'].get('scenario'):
            formal = plan['adopted']
            versions['归档'] = (scenario_from_dict(formal['scenario']), formal['assignments'])
        result[identity] = {}
        for version, (scenario, assignments) in versions.items():
            flights = {f.id: f.flight_no for f in scenario.flights}
            result[identity][version] = {'serviceDate': scenario.service_date,
                'members': [{'id': m.id, 'name': m.name} for m in scenario.members],
                'tasks': [{'id': t.id, 'roleId': t.role_id, 'flightNos': [flights[f] for f in task_flight_ids(t)],
                           'start': format_minutes(t.start), 'end': format_minutes(t.end)} for t in scenario.tasks],
                'assignments': assignments}
    return result


def prepare_export(state, plan_id=None, service_date=None):
    state = normalize_document(deepcopy(state))
    from .current_schedule import synchronize
    synchronize(state)
    history = {"formatVersion": 2, "state": deepcopy(state)}
    state["people"] = [p for p in state["people"] if not p.get("deleted", False)]
    current_ids = {p["id"] for p in state["people"]}
    for key in ('dutyMemberIds', 'standbyMemberIds'):
        state['dutyRoster'][key] = [i for i in state['dutyRoster'][key] if i in current_ids]
    for row in state['dutyRoster']['overrides']:
        row['dutyMemberIds'] = [i if i in current_ids else None for i in row['dutyMemberIds']]
        row['standbyMemberIds'] = [i if i in current_ids else None for i in row['standbyMemberIds']]
    state["balanceSettings"]["priorityAdjustments"] = [a for a in state["balanceSettings"]["priorityAdjustments"] if a["memberId"] in current_ids]
    plan_id = plan_id or state['selectedPlanId']
    if plan_id is not None and plan_id not in state['plans']:
        raise WorkspaceError('当天计划不存在，请刷新页面')
    history['state']['selectedPlanId'] = plan_id
    if plan_id is None:
        day = {'serviceDate': service_date or date.today().isoformat(), 'title': '登机口配置',
            'roleNames': [r['roleName'] for r in state['configuration']['roleConfigs']],
            'flights': [], 'cells': [], 'remarks': [], 'roster': [], 'memberConfigs': [],
            'memberAvailability': [], 'roleConfigs': deepcopy(state['configuration']['roleConfigs']),
            'extraOccupancies': [], 'remarksReviewed': True, 'releasePolicy': 'task', 'attendanceMode': 'duty',
            'transitionMinutes': state['configuration']['transitionMinutes']}
        plan = {'day': day, 'memberIds': {}, 'rotationEnabled': state['configuration']['rotationEnabled'],
                'rotationMinutes': state['configuration']['rotationMinutes']}
    else:
        plan = state['plans'][plan_id]
    # Export latest maintained configuration, even if today's draft was not rerun.
    export_plan = deepcopy(plan)
    sync_roster(export_plan, state["people"], refresh=True)
    day = export_plan["day"]
    saved_day = deepcopy(day)
    # refresh above only normalizes stable identities; daily qualifications remain explicit.
    renames = {name: next((p["name"] for p in state["people"] if p["id"] == identity), name) for name, identity in plan.get("memberIds", {}).items()}
    saved_day["memberConfigs"] = [{**deepcopy(m), "memberName": renames.get(m["memberName"], m["memberName"])} for m in plan["day"]["memberConfigs"]]
    config = state["configuration"]
    day["roleNames"] = list(dict.fromkeys([*day["roleNames"], *(r["roleName"] for r in config["roleConfigs"])]))
    roles = {r["roleName"]: r for r in day["roleConfigs"]}
    roles.update({r["roleName"]: role_configuration(r) for r in config["roleConfigs"]})
    day["roleConfigs"] = list(roles.values())
    day["roster"] = [p["name"] for p in state["people"]]
    day["memberConfigs"] = [{"memberName": p["name"], "eligibleRoleNames": [r for r in p["eligibleRoleNames"] if r in day["roleNames"]]} for p in state["people"]]
    available = {a["memberName"]: a for a in day["memberAvailability"]}
    day["memberAvailability"] = [{**available.get(p["name"], {"memberName": p["name"], "participating": False, "availableFrom": None, "availableUntil": None}), **({"participating": False} if personnel_status(p) != "正常" else {})} for p in state["people"]]
    # Configuration represents today's maintained roster; retired identities
    # remain only in the original plans and full backups, never active locks.
    live_names = set(day["roster"])
    previous_cells = {c.id: c for c in imported_day_from_dict(day).cells}
    source_day = imported_day_from_dict(day)
    for cell in day["cells"]:
        if set(cell["internalNames"]) - live_names:
            demand = imported_required_count(source_day, previous_cells[cell["id"]])
            if cell.get("requiredCountOverride") is None and demand is not None:
                cell["requiredCountOverride"] = demand
            cell["internalNames"] = [n for n in cell["internalNames"] if n in live_names]
            cell["rawValue"] = "/".join([*cell["internalNames"], *cell["externalLabels"]])
            if len(cell["internalNames"]) < 2:
                cell["semantics"] = "external" if cell["externalLabels"] else "single" if cell["internalNames"] else "empty"
        cell["fixedMemberNames"] = [n for n in cell.get("fixedMemberNames", []) if n in live_names]
        if 'qualifiedMemberNames' in cell:
            cell['qualifiedMemberNames'] = [n for n in cell['qualifiedMemberNames'] if n in live_names]
    for entry in day["extraOccupancies"]:
        entry["memberNames"] = [n for n in entry["memberNames"] if n in live_names]
    day["extraOccupancies"] = [entry for entry in day["extraOccupancies"] if entry["memberNames"]]
    for entry in day["remarks"]:
        entry["people"] = [n for n in entry.get("people", []) if n in live_names]
    templates = {f['flightNo']: f for f in state['flightLibrary']}
    for cell in day['cells']:
        template = templates.get(cell['flightNo'], {})
        rule = next((r for r in template.get('roles', []) if r['roleName'] == cell['roleName']), {})
        if 'qualifiedMemberIds' in rule and 'qualifiedMemberNames' not in cell:
            # Preserve an older day's legacy snapshot when the maintained template
            # has since acquired an independent list.
            cell['qualifiedMemberNames'] = [m['memberName'] for m in saved_day['memberConfigs']
                                             if cell['roleName'] in m['eligibleRoleNames'] and m['memberName'] in live_names]
    for flight in day["flights"]:
        for role in day["roleNames"]:
            if not any(c["flightId"] == flight["id"] and c["roleName"] == role for c in day["cells"]):
                template = templates.get(flight['flightNo'], {})
                template_role = next((item for item in template.get('roles', []) if item['roleName'] == role), {})
                day["cells"].append({"id": str(uuid4()), "flightId": flight["id"], "flightNo": flight["flightNo"], "roleName": role, "rawValue": "", "internalNames": [], "externalLabels": [], "semantics": "empty", "fixedMemberNames": [], "requiredCountOverride": template_required_count(template, role), "workStart": None, "workEnd": None, "exclusiveSameFlightOverride": template_role.get('exclusiveSameFlight', False), "workModeOverride": template_role.get('workModeOverride')})
                if 'qualifiedMemberIds' in template_role:
                    selected = set(template_role['qualifiedMemberIds'])
                    day['cells'][-1]['qualifiedMemberNames'] = [p['name'] for p in state['people'] if p['id'] in selected and not p.get('deleted')]
    day["transitionMinutes"] = config["transitionMinutes"]
    saved_roles = {r["roleName"]: role_configuration(r) for r in saved_day["roleConfigs"]}
    for name, role in saved_roles.items():
        if next((r.get("exclusiveSameFlight", False) for r in day["roleConfigs"] if r["roleName"] == name), False) and "exclusiveSameFlight" not in role:
            role["exclusiveSameFlight"] = False
    latest_roles = {r["roleName"]: r for r in day["roleConfigs"]}
    for name, role in saved_roles.items():
        if 'flightTimings' in latest_roles[name] and 'flightTimings' not in role:
            role['flightTimings'] = {}
        if 'relativeTiming' in latest_roles[name] and 'relativeTiming' not in role:
            role['relativeTiming'] = None
    latest_members = {m["memberName"]: set(m["eligibleRoleNames"]) for m in day["memberConfigs"]}
    qualifications = [{"memberName": m["memberName"], "roleName": role, "qualified": role in m["eligibleRoleNames"]}
                      for m in saved_day["memberConfigs"] if m["memberName"] in latest_members for role in plan["day"]["roleNames"]
                      if (role in m["eligibleRoleNames"]) != (role in latest_members[m["memberName"]])]
    daily_settings = {"rotationEnabled": plan["rotationEnabled"], "rotationMinutes": plan["rotationMinutes"], "transitionMinutes": saved_day["transitionMinutes"]}
    base_settings = {k: config[k] for k in daily_settings}
    overrides = {"roleConfigs": [r for name, r in saved_roles.items() if r != latest_roles[name]], "qualifications": qualifications, "settings": daily_settings if daily_settings != base_settings else {}}
    payload = {"history": history, "day": day, "dayOverrides": overrides, "peopleStatus": {p["name"]: p.get("status", "正常") for p in state["people"]}, "peopleRemarks": {p["name"]: p.get("remark", "") for p in state["people"]}, "peopleActive": {p["name"]: p["active"] for p in state["people"]}, "peopleTeamLeaders": {p["name"]: p.get("teamLeader", False) for p in state["people"]}, "teamLeaderSettings": state["teamLeaderSettings"], "halfRestSettings": state["halfRestSettings"], "relaxedShiftSettings": state["relaxedShiftSettings"], "dutyRoster": state["dutyRoster"], "peopleIds": {p["name"]: p["id"] for p in state["people"]}, "balanceSettings": state["balanceSettings"], "handoffPreferences": state["handoffPreferences"], "displayPreferences": state["displayPreferences"], "flightLibrary": state["flightLibrary"], "weeklyFlightPresets": state.get("weeklyFlightPresets", {}), "rotationEnabled": config["rotationEnabled"], "rotationMinutes": config["rotationMinutes"], "source": plan.get("configurationSource", "当前最新长期配置，含当天航班与例外")}
    from .domain import empty_work_rules
    payload['workRules'] = deepcopy(state.get('workRules',empty_work_rules()))
    payload['supportMode'] = state.get('supportMode', False)
    payload['dedicatedSupportThreshold'] = state['dedicatedSupportThreshold']
    payload['dailyRoleLimits'] = deepcopy(state.get('dailyRoleLimits', []))
    # A complete export explicitly writes disabled switches. Old imported files
    # may omit them, so materialize the domain values only on this export path.
    flags = {r.role_name: r.exclusive_same_flight for r in imported_day_from_dict(payload['day']).role_configs}
    for role in payload['day']['roleConfigs']:
        role['exclusiveSameFlight'] = flags[role['roleName']]
        role.setdefault('relativeTiming', None)
        role.setdefault('flightTimings', {})
    return PreparedExport(validate_complete_configuration(payload))
