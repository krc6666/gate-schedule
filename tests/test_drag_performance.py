"""Drag work scales with changed schedules, not every unchanged history view."""
import base64
from copy import deepcopy
from datetime import date, timedelta
import json
from pathlib import Path
import unittest
from unittest.mock import patch

from gate_schedule.browser_runtime import BrowserStore, request_sync
from gate_schedule.group_workspaces import GroupWorkspaces
from gate_schedule.io import scenario_to_dict
from gate_schedule import workbench
from gate_schedule import workspace_document
from gate_schedule.workspace_document import plan_scenario, validate_document, WorkspaceError


def drag_documents(days=3):
    """A complete isolated history used by route and real-browser timing tests."""
    from tests.test_balance_configuration import configuration

    payload = configuration()
    roles = ['接机1', '接机2', '登机主验', '登机查验', '登机核验', '督导']
    names = ['甲', '乙', '丙', '丁', '戊', '己']
    flights = [dict(id=f'flight-{index}', flightNo=f'A{100 + index}',
        windowStart=f'{8 + index:02d}:00', windowEnd=f'{8 + index:02d}:50') for index in range(6)]
    payload.pop('peopleIds')
    payload['balanceSettings'] = dict(flightCountGap=None, priorityEnabled=False,
        priorityRoleNames=[], priorityAdjustments=[])
    payload['day'].update(flights=flights, roleNames=roles, roster=names,
        roleConfigs=[dict(roleName=role, requiredCount=1, workMode='continuous', concurrent=False) for role in roles],
        memberConfigs=[dict(memberName=name, eligibleRoleNames=roles) for name in names],
        memberAvailability=[dict(memberName=name, participating=True, availableFrom=None, availableUntil=None) for name in names],
        cells=[dict(id=f'{flight["id"]}-{index}', flightId=flight['id'], flightNo=flight['flightNo'],
            roleName=role, rawValue='', internalNames=[], externalLabels=[], semantics='empty')
            for flight in flights for index, role in enumerate(roles)])
    source_store = BrowserStore()
    source_groups = GroupWorkspaces(Path('/unused'), store=source_store)
    source_groups.initialize()
    source = source_groups.workbench('A')
    state = source.execute(source.snapshot()['revision'], 'import-complete-configuration', payload)
    pid = state['selectedPlanId']
    state = source.execute(state['revision'], 'solve', {}, pid)
    source.execute(state['revision'], 'adopt', {}, pid)
    backup = source.backup()
    original = next(iter(backup['state']['plans'].values()))
    backup['state']['plans'] = {}
    for index in range(days):
        plan = deepcopy(original)
        plan['id'] = f'perf-{index}'
        plan['day']['serviceDate'] = (date(2062, 8, 2) + timedelta(days=index)).isoformat()
        if plan.get('adopted'):
            plan['adopted']['day']['serviceDate'] = plan['day']['serviceDate']
            plan['adopted']['scenario'] = scenario_to_dict(plan_scenario(plan)[0])
        backup['state']['plans'][plan['id']] = plan
    backup['state']['selectedPlanId'] = plan['id']
    store = BrowserStore()
    groups = GroupWorkspaces(Path('/unused'), store=store)
    groups.initialize()
    groups.restore('A', 0, backup)
    return store.documents


class DragPerformanceTests(unittest.TestCase):
    def test_settings_save_reuses_unchanged_schedule_checks_and_views(self):
        before, documents = self.request(drag_documents(3))
        for field, value in [('dedicatedSupportThreshold', before['dedicatedSupportThreshold'] + 1),
                             ('workRules', {**before['workRules'], 'baggageEnabled': False})]:
            with self.subTest(field=field):
                payload = {key: deepcopy(before[key]) for key in ('configuration', 'balanceSettings')}
                payload.update(preferences=before['handoffPreferences'], **{field: value})
                with (patch.object(workbench, 'schedule_data', wraps=workbench.schedule_data) as project,
                      patch.object(workbench, 'validate_schedule', wraps=workbench.validate_schedule) as check,
                      patch.object(workbench, 'solve', side_effect=AssertionError('保存设置不得自动排班')),
                      patch.object(workbench.Workbench, '_solve', side_effect=AssertionError('保存设置不得重新排班'))):
                    after, saved = self.request(documents, {'expectedRevision': before['revision'],
                        'action': 'save-rules', 'planId': before['selectedPlanId'], 'payload': payload})
                self.assertEqual(0, project.call_count, '未变班表不应因设置变更而重建人员、矩阵与历史显示')
                self.assertEqual(0, check.call_count, '未变班表不应按其原有规则重复校验')
                self.assertEqual(value, after[field])
                for identity, plan in before['plans'].items():
                    for key in ('day', 'draft', 'adopted', 'schedule', 'issues', 'valid', 'formalSchedule'):
                        self.assertEqual(plan.get(key), after['plans'][identity].get(key), (identity, key))
                    self.assertTrue(after['plans'][identity]['configurationStatus']['stale'])
                self.assertEqual(documents['group-workspaces-v1']['groups']['B'],
                                 saved['group-workspaces-v1']['groups']['B'])

    def request(self, documents, command=None):
        wire = json.loads(request_sync(json.dumps({
            'documents': documents, 'url': '/api/groups/A/workspace' + ('/command' if command else ''),
            'method': 'POST' if command else 'GET', 'headers': {'X-Gate-Rule-Schema': 'flight-role-v2'},
            'body': base64.b64encode(json.dumps(command).encode()).decode() if command else '',
        })))
        self.assertEqual(200, wire['response']['status'], wire['response'])
        return json.loads(base64.b64decode(wire['response']['body'])), wire['documents']

    def test_swap_does_not_rebuild_unchanged_plan_validation(self):
        before, documents = self.request(drag_documents(12))
        pid = before['selectedPlanId']
        current = before['plans'][pid]
        first, second = next((a, b) for a in current['draft'] for b in current['draft']
                             if a['taskId'] != b['taskId'] and a['memberId'] != b['memberId'])
        with patch.object(workspace_document, 'plan_scenario', wraps=workspace_document.plan_scenario) as build:
            after, saved = self.request(documents, {'expectedRevision': before['revision'],
                'action': 'move-assignment', 'planId': pid, 'payload': {
                    'memberId': first['memberId'], 'sourceTaskId': first['taskId'],
                    'targetTaskId': second['taskId'], 'targetMemberId': second['memberId']}})
        self.assertLessEqual(build.call_count, 5, '仅当前计划和撤销内容改变，不应重建未变历史的校验场景')
        self.assertTrue(all(call.args[0]['day']['serviceDate'] == current['day']['serviceDate']
                            for call in build.call_args_list))
        for identity in before['plans']:
            if identity != pid:
                self.assertEqual(before['plans'][identity], after['plans'][identity])
        self.assertEqual(documents['group-workspaces-v1']['groups']['B'],
                         saved['group-workspaces-v1']['groups']['B'])

    def test_warm_validation_rejects_changed_history_and_undo_even_at_same_revision(self):
        state = drag_documents(2)['group-workspaces-v1']['groups']['A']
        validate_document(state)
        pid = state['selectedPlanId']
        historical = next(key for key in state['plans'] if key != pid)
        broken = deepcopy(state)
        broken['plans'][historical]['draft'][0]['taskId'] = 'missing-task'
        for _ in range(2):
            with self.assertRaisesRegex(WorkspaceError, '草稿引用未知'):
                validate_document(broken)
        self.assertEqual(state['revision'], broken['revision'])
        plan = state['plans'][pid]
        plan['undoEdit'] = {'atRevision': state['revision'], 'before': {
            key: deepcopy(plan.get(key, {} if key == 'cellDrafts' else None))
            for key in ('day', 'inputRevision', 'draft', 'preview', 'cellDrafts')}}
        validate_document(state)
        future = deepcopy(state)
        future['revision'] -= 1
        with self.assertRaisesRegex(WorkspaceError, '撤销记录无效'):
            validate_document(future)
        corrupt_undo = deepcopy(state)
        corrupt_undo['plans'][pid]['undoEdit']['before']['draft'][0]['memberId'] = 'missing-member'
        with self.assertRaisesRegex(WorkspaceError, '草稿引用未知'):
            validate_document(corrupt_undo)

    def test_warm_validation_rechecks_preview_return_plan_and_formal_person(self):
        state = drag_documents(1)['group-workspaces-v1']['groups']['A']
        pid = state['selectedPlanId']
        plan = state['plans'][pid]
        other = deepcopy(plan)
        other['id'] = 'return-plan'
        state['plans'][other['id']] = other
        plan['preview'] = {'inputRevision': plan['inputRevision'],
                           'previousDraft': deepcopy(plan['draft']), 'returnPlanId': other['id']}
        validate_document(state)
        changed = deepcopy(state)
        changed['plans'][other['id']]['day']['serviceDate'] = '2062-08-03'
        with self.assertRaisesRegex(WorkspaceError, '预览返回方案无效'):
            validate_document(changed)
        del changed['plans'][other['id']]
        with self.assertRaisesRegex(WorkspaceError, '预览返回方案无效'):
            validate_document(changed)
        # A formal record depends on the workspace's personnel IDs, even when
        # the plan bytes and revision did not change.
        store = BrowserStore({'workspace-v2': state})
        workspace = workbench.Workbench(Path('/unused'), store=store)
        workspace.execute(state['revision'], 'adopt', {}, pid)
        state = workspace.backup()['state']
        adopted = state['plans'][pid]['adopted']
        adopted['dutyMemberIds'] = [state['people'][0]['id'], None]
        validate_document(state)
        changed = deepcopy(state)
        changed['people'].pop(0)
        with self.assertRaisesRegex(WorkspaceError, '正式结果两名值班身份无效'):
            validate_document(changed)

    def test_warm_browser_request_still_rejects_damaged_other_group(self):
        documents = drag_documents(2)
        self.request(documents)
        changed = deepcopy(documents)
        groups = changed['group-workspaces-v1']['groups']
        groups['B']['plans'] = deepcopy(groups['A']['plans'])
        groups['B']['selectedPlanId'] = groups['A']['selectedPlanId']
        self.request(changed)
        pid = groups['B']['selectedPlanId']
        groups['B']['plans'][pid]['draft'][0]['taskId'] = 'missing-task'
        wire = json.loads(request_sync(json.dumps({'documents': changed,
            'url': '/api/groups/A/workspace', 'method': 'GET', 'headers': {}, 'body': ''})))
        self.assertEqual(503, wire['response']['status'])
        self.assertEqual(changed, wire['documents'], '拒绝时不得部分写入或替换损坏资料')

    def test_validation_rechecks_plan_when_role_catalog_changes(self):
        state = drag_documents(1)['group-workspaces-v1']['groups']['A']
        validate_document(state)
        state['configuration']['roleConfigs'].append({'roleName': '新增核对岗', 'requiredCount': None})
        with patch.object(workspace_document, 'plan_scenario', wraps=workspace_document.plan_scenario) as build:
            validate_document(state)
        self.assertTrue(build.called, '计划内容未变，外部岗位目录变化仍须重验')

    def test_browser_swap_reuses_unchanged_history_views_and_rechecks_changed_plan(self):
        before, documents = self.request(drag_documents())
        pid = before['selectedPlanId']
        current = before['plans'][pid]
        first, second = next((a,b) for a in current['draft'] for b in current['draft']
                             if a['taskId'] != b['taskId'] and a['memberId'] != b['memberId'])
        with (patch.object(workbench, 'schedule_data', wraps=workbench.schedule_data) as project,
              patch.object(workbench, 'solve', side_effect=AssertionError('拖动不得调用自动求解')),
              patch.object(workbench.Workbench, '_solve', side_effect=AssertionError('拖动不得重新排班'))):
            after, saved = self.request(documents, {'expectedRevision': before['revision'],
                'action': 'move-assignment', 'planId': pid, 'payload': {
                    'memberId': first['memberId'], 'sourceTaskId': first['taskId'],
                    'targetTaskId': second['taskId'], 'targetMemberId': second['memberId']}})
        self.assertLessEqual(project.call_count, 2, '拖一人不应重建未修改的历史班表显示')
        for identity in before['plans']:
            if identity != pid:
                self.assertEqual(before['plans'][identity], after['plans'][identity])
        self.assertIn({'taskId': second['taskId'], 'memberId': first['memberId']}, after['plans'][pid]['draft'])
        self.assertEqual(current['adopted'], after['plans'][pid]['adopted'])
        # Returning a view must never expose a mutable cached result to callers.
        after['plans'][pid]['schedule']['tasks'].clear()
        reread, _ = self.request(saved)
        self.assertTrue(reread['plans'][pid]['schedule']['tasks'])
        # A changed day's eligibility is a different cache key. Never preserve
        # an earlier green result after changing the underlying input facts.
        day = deepcopy(reread['plans'][pid]['day'])
        name = next(name for name, identity in current['memberIds'].items() if identity == first['memberId'])
        next(row for row in day['memberConfigs'] if row['memberName'] == name)['eligibleRoleNames'] = []
        changed, _ = self.request(saved, {'expectedRevision': reread['revision'],
            'action': 'save-input', 'planId': pid, 'payload': {'day': day}})
        self.assertTrue(all(first['memberId'] not in task['qualifiedMemberIds']
                            for task in changed['plans'][pid]['schedule']['tasks']))

    def test_browser_store_read_and_write_are_isolated(self):
        source = {'root': {'revision': 0, 'values': [{'text': '中文', 'zero': 0, 'empty': None}]}}
        store = BrowserStore(source)
        source['root']['values'].clear()
        received = store.read_document('root')
        received['values'][0]['text'] = 'changed'
        self.assertEqual('中文', store.read_document('root')['values'][0]['text'])
        store.compare_and_save('root', 0, {**received, 'revision': 1})
        received['values'].clear()
        self.assertEqual('changed', store.read_document('root')['values'][0]['text'])

    def test_group_projection_and_snapshot_never_modify_stored_document(self):
        store = BrowserStore()
        groups = GroupWorkspaces(Path('/unused'), store=store)
        groups.initialize()
        original = deepcopy(store.documents)
        state = groups.workbench('A').snapshot()
        state['configuration']['roleConfigs'].clear()
        state['flightLibrary'].clear()
        self.assertEqual(original, store.documents)
        next_state = groups.workbench('A').snapshot()
        self.assertTrue(next_state['configuration']['roleConfigs'])
