"""Persistent flight templates; personnel and past assignments never live here."""
from copy import deepcopy
from uuid import uuid4
from .domain import ImportedRoleConfig, WORK_MODES, validate_weekly_flights, parse_minutes, template_required_count


def validate_library(library):
    if not isinstance(library, list):
        raise ValueError("航班模板必须为列表")
    validate_weekly_flights({"0": [{k: f[k] for k in ("flightNo", "windowStart", "windowEnd")} for f in library]})
    for flight in library:
        if set(flight) - {"flightNo", "windowStart", "windowEnd", "roles", "roleNames", "previousFlightNos"}:
            raise ValueError("航班模板不能包含旧人员、固定安排或出勤")
        aliases = flight.get('previousFlightNos', [])
        if (not isinstance(aliases, list) or any(not isinstance(n, str) or not n.strip() or n != n.strip() for n in aliases)
                or len(aliases) != len(set(aliases)) or flight['flightNo'] in aliases):
            raise ValueError('航班曾用号必须为不重复的有效航班号列表')
        if "roleNames" in flight:
            names = flight["roleNames"]
            if not isinstance(names, list) or any(not isinstance(n, str) or not n.strip() or n != n.strip() for n in names) or len(names) != len(set(names)):
                raise ValueError("本航班岗位必须为不重复的岗位名称列表")
        roles = flight.get("roles", [])
        if not isinstance(roles, list) or len(roles) != len({r["roleName"] for r in roles}):
            raise ValueError("模板岗位重复或无效")
        for role in roles:
            if set(role) - {"roleName", "requiredCount", "workModeOverride", "workStart", "workEnd", "exclusiveSameFlight", "supportRole", "qualifiedMemberIds"}:
                raise ValueError("模板岗位字段无效")
            if 'qualifiedMemberIds' in role:
                from .domain import validate_qualification_names
                validate_qualification_names(role['qualifiedMemberIds'])
            if not isinstance(role["roleName"], str) or not role["roleName"].strip():
                raise ValueError("模板岗位名称不能为空")
            count = role.get("requiredCount")
            if count is not None and (type(count) is not int or count < 0):
                raise ValueError("模板人数必须为空、0或正整数")
            if role.get("workModeOverride") is not None and role["workModeOverride"] not in WORK_MODES:
                raise ValueError("模板岗位方式无效")
            if "exclusiveSameFlight" in role and type(role["exclusiveSameFlight"]) is not bool:
                raise ValueError("模板岗位专人专岗必须为明确的是或否")
            if 'supportRole' in role and type(role['supportRole']) is not bool:
                raise ValueError('模板支援岗必须为明确的是或否')
            for key in ("workStart", "workEnd"):
                if role.get(key):
                    parse_minutes(role[key])
            if role.get("workStart") and role.get("workEnd") and parse_minutes(role["workEnd"]) <= parse_minutes(role["workStart"]):
                raise ValueError("模板特殊时段无效")
            for key in ("requiredCount", "workModeOverride", "workStart", "workEnd"):
                role.setdefault(key, None)
    return library


def with_role_membership(state):
    """Materialize old role-wide flags once; current templates own their values."""
    configs = {r["roleName"]: r for r in state["configuration"]["roleConfigs"]}
    names = list(configs)
    for flight in state["flightLibrary"]:
        flight.setdefault("roleNames", list(names))
        if set(flight["roleNames"]) - set(names):
            raise ValueError("本航班岗位引用了不存在的通用岗位")
        roles = {role["roleName"]: role for role in flight.get("roles", [])}
        for name in flight["roleNames"]:
            if name not in roles:
                role = {"roleName": name, "requiredCount": None, "workModeOverride": None, "workStart": None, "workEnd": None}
                flight.setdefault("roles", []).append(role)
                roles[name] = role
            role = roles[name]
            role.setdefault("exclusiveSameFlight", configs.get(name, {}).get("exclusiveSameFlight", False))
            role.setdefault('supportRole', False)


def seed_library(state):
    if "flightLibrary" in state:
        return
    catalog = {}
    for plan in sorted(state["plans"].values(), key=lambda p: p["day"]["serviceDate"]):
        day = plan["day"]
        defaults = {r["roleName"]: r for r in day["roleConfigs"]}
        for flight in day["flights"]:
            roles = []
            for cell in day["cells"]:
                if cell["flightId"] != flight["id"]:
                    continue
                roles.append({"roleName": cell["roleName"], "requiredCount": cell.get("requiredCountOverride") if cell.get("requiredCountOverride") is not None else defaults.get(cell["roleName"], {}).get("requiredCount"),
                              "workModeOverride": cell.get("workModeOverride"), "workStart": cell.get("workStart"), "workEnd": cell.get("workEnd"),
                              "exclusiveSameFlight": cell.get("exclusiveSameFlightOverride", defaults.get(cell["roleName"], {}).get("exclusiveSameFlight", False))})
            catalog[flight["flightNo"]] = {k: flight[k] for k in ("flightNo", "windowStart", "windowEnd")}
            catalog[flight["flightNo"]]["roles"] = roles
    for flights in state.get("weeklyFlightPresets", {}).values():
        for flight in flights:
            catalog.setdefault(flight["flightNo"], deepcopy(flight))
    state["flightLibrary"] = list(catalog.values())


def save_template(state, payload):
    seed_library(state)
    number = payload["flightNo"].strip()
    existing = next((f for f in state["flightLibrary"] if f["flightNo"] == number), {})
    template = {**deepcopy(existing), **deepcopy(payload), "flightNo": number}
    validate_library([template])
    previous_roles = {role["roleName"]: role for role in existing.get("roles", [])}
    role_names = template.get("roleNames", existing.get("roleNames", [r["roleName"] for r in state["configuration"]["roleConfigs"]]))
    supplied_roles = {role["roleName"]: role for role in template.get("roles", [])}
    template['roles'] = list(supplied_roles.values())
    for name in role_names:
        if name not in supplied_roles:
            role = {'roleName': name, 'requiredCount': None, 'workModeOverride': None, 'workStart': None, 'workEnd': None}
            template['roles'].append(role)
            supplied_roles[name] = role
    for name, role in supplied_roles.items():
        if 'qualifiedMemberIds' in previous_roles.get(name, {}):
            role.setdefault('qualifiedMemberIds', deepcopy(previous_roles[name]['qualifiedMemberIds']))
        role.setdefault('exclusiveSameFlight', previous_roles.get(name, {}).get('exclusiveSameFlight', False))
        if 'supportRole' in previous_roles.get(name, {}):
            role.setdefault('supportRole', previous_roles[name]['supportRole'])
    library = [template if f["flightNo"] == number else f for f in state["flightLibrary"]]
    if not existing:
        library.append(template)
    state["flightLibrary"] = validate_library(library)
    with_role_membership(state)


def _template_fields(payload):
    number = payload.get('flightNo')
    if not isinstance(number, str) or not number.strip():
        raise ValueError('航班号不能为空')
    fields = dict(flightNo=number.strip(), windowStart=payload.get('windowStart'), windowEnd=payload.get('windowEnd'))
    validate_library([fields])
    return fields


def _check_template_number(state, number, original=None):
    if any(f['flightNo'] != original and f['flightNo'].casefold() == number.casefold()
           for f in state['flightLibrary']):
        raise ValueError(f'航班号“{number}”已存在，请换一个航班号；原数据未改变')


def create_template(state, payload):
    """User creation is strict; role maintenance/import still use save_template."""
    fields = _template_fields(payload)
    _check_template_number(state, fields['flightNo'])
    save_template(state, fields)


def edit_template(state, payload):
    """Migrate durable references and identity; current_schedule owns day updates.

    The caller validates and commits its private document, or rejects the edit.
    Group storage applies this operation to the other group before one CAS.
    """
    original = payload.get('originalFlightNo')
    template = next((f for f in state['flightLibrary'] if f['flightNo'] == original), None)
    if template is None:
        raise ValueError('原航班模板不存在，请刷新后重试；原数据未改变')
    fields = _template_fields(payload)
    number = fields['flightNo']
    _check_template_number(state, number, original)
    matches = lambda value: isinstance(value, str) and value.casefold() == original.casefold()
    for flights in state.get('weeklyFlightPresets', {}).values():
        for flight in flights:
            if matches(flight['flightNo']):
                flight.update(fields)
    if number != original:
        template['previousFlightNos'] = list(dict.fromkeys([
            *(n for n in template.get('previousFlightNos', []) if n != number), original]))
        for role in state['configuration']['roleConfigs']:
            timings = role.get('flightTimings') or {}
            keys = [key for key in timings if matches(key)]
            target = number.upper()  # domain.validate_flight_timings owns canonical keys.
            if keys and any(key not in keys and key.upper() == target for key in timings):
                raise ValueError(f'{number}的岗位时间特例已存在，与改名发生冲突；原数据未改变')
            for key in keys:
                timings[target] = timings.pop(key)
        collections = [state.get('handoffPreferences', []),
                       state.get('balanceSettings', {}).get('priorityFlightRoles', []),
                       state.get('balanceSettings', {}).get('priorityAdjustments', []),
                       state.get('dutyRoster', {}).get('eveningPreferences', []),
                       state.get('dutyRoster', {}).get('secondEveningPreferences', [])]
        collections.extend(state.get('workRules', {}).get(key, [])
                           for key in ('pairs', 'baggage', 'separationGroups', 'forbiddenHandoffs', 'staffingPreferences'))
        rules=state.get('workRules',{})
        if 'staffingBalanceFlights' in rules:
            rules['staffingBalanceFlights']=list(dict.fromkeys(number if matches(n) else n for n in rules['staffingBalanceFlights']))
        for rows in collections:
            for row in rows:
                if matches(row.get('flightNo')):
                    row['flightNo'] = number
        for key in ('lateFlightNos', 'statisticsFlightNos'):
            settings = state.get('relaxedShiftSettings', {})
            if key in settings:
                settings[key] = [number if matches(value) else value for value in settings[key]]
    template.update(fields)


def remember_day(state, day):
    """Import is an explicit configuration update; ordinary saved drafts never update defaults."""
    shadow = {"plans": {"incoming": {"day": day}}, "weeklyFlightPresets": {}}
    seed_library(shadow)
    for flight in shadow["flightLibrary"]:
        flight['roleNames'] = list(day['roleNames'])
        save_template(state, flight)


def fill_day(state, day, flight_numbers):
    if not isinstance(flight_numbers, list) or len(flight_numbers) != len(set(flight_numbers)):
        raise ValueError("航班选择无效")
    catalog = {f["flightNo"]: f for f in state["flightLibrary"]}
    if set(flight_numbers) - set(catalog):
        raise ValueError("所选航班模板不存在")
    for number in flight_numbers:
        template = catalog[number]
        flight = {"id": str(uuid4()), **{k: template[k] for k in ("flightNo", "windowStart", "windowEnd")}}
        day["flights"].append(flight)
        roles = {r["roleName"]: r for r in template.get("roles", [])}
        for role_name in day["roleNames"]:
            rule = roles.get(role_name, {})
            day["cells"].append({"id": str(uuid4()), "flightId": flight["id"], "flightNo": number, "roleName": role_name,
                                 "rawValue": "", "internalNames": [], "externalLabels": [], "semantics": "empty", "fixedMemberNames": [],
                                 "requiredCountOverride": template_required_count(template, role_name), "workModeOverride": rule.get("workModeOverride") if role_name in template["roleNames"] else None, "workStart": rule.get("workStart") if role_name in template["roleNames"] else None, "workEnd": rule.get("workEnd") if role_name in template["roleNames"] else None,
                                 "exclusiveSameFlightOverride": rule.get("exclusiveSameFlight", False) if role_name in template["roleNames"] else False})
    apply_day_qualifications(state, day)


def template_qualification_ids(state, flight, role_name):
    role = next((r for r in flight.get('roles', []) if r['roleName'] == role_name), {})
    return role.get('qualifiedMemberIds', [p['id'] for p in state['people']
                                         if not p.get('deleted') and role_name in p['eligibleRoleNames']])


def copy_group_role_settings(source_state, target_state, source_no, target_no):
    """Copy one flight's settings, preserving only the target's qualifications.

    Group authorization, revision checks and atomic persistence belong to the
    group workspace. Shared flight identity/time and generic rules stay local.
    """
    from .workspace_document import role_configuration
    source = next((f for f in source_state['flightLibrary'] if f['flightNo'] == source_no), None)
    target = next((f for f in target_state['flightLibrary'] if f['flightNo'] == target_no), None)
    if source is None or target is None:
        raise ValueError('请选择有效的来源航班和目标航班；原配置保持')
    configs = {r['roleName']: role_configuration(r) for r in source_state['configuration']['roleConfigs']}
    target_names = set(target['roleNames'])
    target_configs = {r['roleName']: r for r in target_state['configuration']['roleConfigs']}
    rules = {r['roleName']: r for r in source.get('roles', [])}
    copied = []
    for name in source['roleNames']:
        config = configs[name]
        if name not in target_configs:
            added = {k: deepcopy(config[k]) for k in ('roleName', 'requiredCount', 'workMode', 'concurrent') if k in config}
            target_state['configuration']['roleConfigs'].append(added)
            target_configs[name] = added
        role = deepcopy(rules.get(name, {'roleName': name}))
        # Resolve source defaults now: a different target-group default must
        # not silently change the copied count or work phase.
        if role.get('requiredCount') is None:
            role['requiredCount'] = config['requiredCount']
        if role['requiredCount'] is None and target_configs[name].get('requiredCount') is not None:
            raise ValueError(f'来源航班“{source_no}”的“{name}”人数尚未设置，请先设置人数再复制；目标配置保持')
        if role.get('workModeOverride') is None:
            role['workModeOverride'] = config['workMode']
        role['qualifiedMemberIds'] = list(template_qualification_ids(target_state, target, name)) if name in target_names else []
        copied.append(role)
    target['roleNames'] = list(source['roleNames'])
    target['roles'] = copied


def apply_day_qualifications(state, day):
    """Explicit refresh takes a name snapshot; saved/formal days stay untouched."""
    templates = {f['flightNo']: f for f in state['flightLibrary']}
    if not any('qualifiedMemberIds' in r for f in templates.values() for r in f.get('roles', [])):
        for cell in day['cells']:
            if cell['flightNo'] in templates:
                cell.pop('qualifiedMemberNames', None)
        return
    names = {p['id']: p['name'] for p in state['people'] if not p.get('deleted')}
    for cell in day['cells']:
        template = templates.get(cell['flightNo'])
        if template is not None:
            rule = next((r for r in template.get('roles', []) if r['roleName'] == cell['roleName']), {})
            if 'qualifiedMemberIds' in rule:
                cell['qualifiedMemberNames'] = [names[i] for i in rule['qualifiedMemberIds'] if i in names]
            else:
                cell.pop('qualifiedMemberNames', None)
