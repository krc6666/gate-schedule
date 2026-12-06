"""Own the editable schedule identity and its projection of maintained templates.

Archived snapshots are deliberately outside this module's write boundary.
Internal ``draft`` is the legacy wire name for current assignments, not a version.
"""
from copy import deepcopy
from hashlib import sha256
import json
from uuid import NAMESPACE_URL, uuid5

from .domain import template_required_count


def _signature(value):
    return sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode('utf-8')).hexdigest()


def remember_templates(state, plan):
    """A freshly prepared/imported day already carries explicit daily overrides."""
    library = {f['flightNo']: f for f in state['flightLibrary']}
    for flight in plan['day']['flights']:
        template = library.get(flight['flightNo'])
        if template:
            plan.setdefault('templateBaseline', {})[flight['id']] = _signature([template, state['configuration']['roleConfigs']])


def current_by_date(state):
    result = {}
    for plan in state['plans'].values():
        if not plan.get('historyOnly'):
            result[plan['day']['serviceDate']] = plan
    selected = state['plans'].get(state.get('selectedPlanId'))
    if selected and not selected.get('historyOnly'):
        result[selected['day']['serviceDate']] = selected
    return result


def synchronize(state):
    """Idempotent migration on owned data, before projection and before persistence."""
    current = current_by_date(state)
    for plan in state['plans'].values():
        if current.get(plan['day']['serviceDate']) is not plan:
            plan['historyOnly'] = True
        # Old generation previews are never offered as an alternative result.
        plan['preview'] = None
    for plan in current.values():
        synchronize_plan(state, plan)
    selected = state['plans'].get(state.get('selectedPlanId'))
    if selected and selected.get('historyOnly'):
        target = current.get(selected['day']['serviceDate'])
        state['selectedPlanId'] = target['id'] if target else None
    return state


def _template_for(flight, library):
    exact = next((f for f in library if f['flightNo'] == flight['flightNo']), None)
    if exact:
        return exact, False
    aliases = [f for f in library if flight['flightNo'] in f.get('previousFlightNos', [])]
    if len(aliases) == 1:
        return aliases[0], False
    # Legacy exports have no rename identity. A unique prefix AND identical
    # window is only a reviewable suggestion, never durable template identity.
    candidates = [f for f in library if f['flightNo'].startswith(flight['flightNo'])
                  and f['flightNo'] != flight['flightNo']
                  and all(f[k] == flight[k] for k in ('windowStart', 'windowEnd'))]
    return (candidates[0], True) if not aliases and len(candidates) == 1 else (None, False)


def synchronize_plan(state, plan):
    from .workspace_document import plan_scenario, role_configuration

    day = plan['day']
    baseline = plan.setdefault('templateBaseline', {})
    configuration = state['configuration']['roleConfigs']
    changes = []
    for flight in day['flights']:
        template, suggested = _template_for(flight, state['flightLibrary'])
        if template is None:
            continue  # Explicit day-only flights remain supported.
        signature = _signature([template, configuration])
        if baseline.get(flight['id']) == signature:
            continue
        changes.append((flight, template, suggested, signature))
    if not changes:
        return
    old_day = deepcopy(day)
    before, _ = plan_scenario(plan)
    configs = {r['roleName']: r for r in day['roleConfigs']}
    configs.update({r['roleName']: role_configuration(r) for r in configuration})
    for _, template, _, _ in changes:
        for name in template['roleNames']:
            if name not in day['roleNames'] and template_required_count(template, name) is not None:
                day['roleNames'].append(name)
    day['roleConfigs'] = [r for r in configs.values() if r['roleName'] in day['roleNames']]
    if day['roleNames'] != old_day['roleNames']:
        added = set(day['roleNames']) - set(old_day['roleNames'])
        people = {p['name']: p for p in state['people'] if not p.get('deleted')}
        for member in day['memberConfigs']:
            qualified = people.get(member['memberName'], {}).get('eligibleRoleNames', [])
            member['eligibleRoleNames'].extend(name for name in added
                                               if name in qualified and name not in member['eligibleRoleNames'])
        changed_ids = {f['id'] for f, _, _, _ in changes}
        for flight in day['flights']:
            if flight['id'] not in changed_ids:
                template, suggested = _template_for(flight, state['flightLibrary'])
                if template:
                    changes.append((flight, template, suggested, _signature([template, configuration])))
    for flight, template, suggested, signature in changes:
        original = flight['flightNo']
        flight.update({k: template[k] for k in ('flightNo', 'windowStart', 'windowEnd')})
        if suggested:
            message = f'旧格式航班“{original}”按唯一同保障时间的模板“{template["flightNo"]}”关联，请核对；原号已保留在同步记录中'
            if message not in plan.setdefault('templateSyncReview', []):
                plan['templateSyncReview'].append(message)
        roles = {r['roleName']: r for r in template.get('roles', [])}
        cells = {c['roleName']: c for c in day['cells'] if c['flightId'] == flight['id']}
        for role_name in day['roleNames']:
            if role_name not in cells:
                identity = str(uuid5(NAMESPACE_URL, f"gate-current-cell:{plan['id']}:{flight['id']}:{role_name}"))
                cell = dict(id=identity, flightId=flight['id'], flightNo=flight['flightNo'],
                            roleName=role_name, rawValue='', internalNames=[], externalLabels=[],
                            semantics='empty', fixedMemberNames=[])
                day['cells'].append(cell)
                cells[role_name] = cell
            cell = cells[role_name]
            rule = roles.get(role_name, {}) if role_name in template['roleNames'] else {}
            cell.update(flightNo=flight['flightNo'], requiredCountOverride=template_required_count(template, role_name),
                        workModeOverride=rule.get('workModeOverride'), workStart=rule.get('workStart'),
                        workEnd=rule.get('workEnd'), exclusiveSameFlightOverride=rule.get('exclusiveSameFlight', False))
        # Exact flight references in day-specific rules follow the same identity.
        if original != flight['flightNo']:
            for rows in [day.get('flowPreferences') or [], *(day.get('workRules') or {}).values()]:
                if isinstance(rows, list):
                    for row in rows:
                        if isinstance(row, dict) and row.get('flightNo') == original:
                            row['flightNo'] = flight['flightNo']
        baseline[flight['id']] = signature
    if day == old_day:
        return
    reconcile_assignments(plan, before)
    plan['inputRevision'] += 1
    plan.pop('undoEdit', None)
    plan.pop('lastEdit', None)
    plan['message'] = '当前班表已同步航班模板，人员安排已重新校验；请处理标红问题后继续使用'


def reconcile_assignments(plan, before):
    """Preserve displaced people as review evidence after an explicit input change."""
    from .workspace_document import plan_scenario
    day = plan['day']
    after, _ = plan_scenario(plan)
    if 'selections' in (plan.get('supportSettings') or {}):
        from .domain import retained_support_selections
        plan['supportSettings']['selections'] = retained_support_selections(before, after)
    available = {t.id for t in after.tasks} if after else set()
    members = {m.id for m in after.members} if after else set()
    old_tasks = {t.id: t for t in before.tasks} if before else {}
    names = {m.id: m.name for m in before.members} if before else {v: k for k, v in plan.get('memberIds', {}).items()}
    retained = []
    for assignment in plan['draft']:
        task = old_tasks.get(assignment['taskId'])
        new_task = next((t for t in after.tasks if t.id == assignment['taskId']), None) if after else None
        # Shared/rotation IDs encode positions, not stable work identities.
        matches = (task is None or not task.covered_flight_ids or
                   new_task and (task.start, task.end, task.covered_flight_ids) ==
                   (new_task.start, new_task.end, new_task.covered_flight_ids))
        if assignment['taskId'] in available and assignment['memberId'] in members and matches:
            retained.append(assignment)
            continue
        number = next((f['flightNo'] for f in day['flights'] if task and f['id'] == task.flight_id), '')
        message = f'{number} {task.role_id if task else assignment["taskId"]} 原安排“{names.get(assignment["memberId"], assignment["memberId"])}”因模板任务变化待重新安排'
        review = plan.setdefault('templateSyncReview', [])
        if message not in review:
            review.append(message)
            plan.setdefault('templateSyncUnplaced', []).append({**deepcopy(assignment), 'message': message})
    plan['draft'] = retained


def acknowledge_sync(plan):
    """Keep provenance while letting the operator finish a review explicitly."""
    for message in plan.pop('templateSyncReview', []):
        log = plan.setdefault('templateSyncLog', [])
        if message not in log:
            log.append(message)
    plan['message'] = '已确认模板同步提醒；资格、缺口及冲突仍按实际安排检查'


def sync_issues(plan):
    return [dict(code='template_sync', message=message, taskId=None, memberId=None,
                 relatedTaskIds=[]) for message in plan.get('templateSyncReview', [])]


def validate_metadata(plan):
    if 'historyOnly' in plan and type(plan['historyOnly']) is not bool:
        raise ValueError('历史只读标记无效')
    for key in ('templateSyncReview', 'templateSyncLog'):
        if key in plan and (not isinstance(plan[key], list) or
                            any(not isinstance(v, str) or not v.strip() for v in plan[key])):
            raise ValueError('模板同步核对记录无效')
    baseline = plan.get('templateBaseline', {})
    if (not isinstance(baseline, dict) or any(not isinstance(k, str) or not isinstance(v, str)
            or len(v) != 64 or any(c not in '0123456789abcdef' for c in v) for k, v in baseline.items())):
        raise ValueError('模板同步版本记录无效')
    displaced = plan.get('templateSyncUnplaced', [])
    if not isinstance(displaced, list) or any(not isinstance(row, dict)
            or set(row) != {'taskId', 'memberId', 'message'}
            or any(not isinstance(v, str) or not v for v in row.values()) for row in displaced):
        raise ValueError('模板变化前人员核对记录无效')
