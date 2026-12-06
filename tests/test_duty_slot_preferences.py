"""Two duty positions retain independent portable ordered alternatives."""
from copy import deepcopy
from dataclasses import replace
from io import BytesIO
import json
import unittest
from unittest.mock import patch

from openpyxl import load_workbook

from gate_schedule.domain import Assignment, default_relaxed_shift_settings
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench
from tests import test_duty_evening as fixtures


class DutySlotSolverTests(unittest.TestCase):
    def test_list_length_does_not_outweigh_another_positions_first_choice(self):
        scenario = fixtures.DutyEveningSolverTests().scenario()
        scenario = replace(scenario, tasks=(scenario.tasks[0],), flight_count_gap=None)
        result = solve(scenario, duty_member_ids=('a', 'b'), duty_preferences_by_slot=(
            [fixtures.preference('F1')],
            [fixtures.preference('ABSENT'), fixtures.preference('F1'), fixtures.preference('ABSENT2'), fixtures.preference('ABSENT3')]))
        self.assertEqual((Assignment('t1', 'a'),), result.assignments,
                         '只能命中一人时比较实际备选名次，不能按列表长度奖励另一人')

    def test_opposite_orders_and_swapped_people_follow_positions(self):
        scenario = fixtures.DutyEveningSolverTests().scenario()
        preferences = ([fixtures.preference('F1'), fixtures.preference('F2')],
                       [fixtures.preference('F2'), fixtures.preference('F1')])
        for identities in [('a', 'b'), ('b', 'a')]:
            result = solve(scenario, duty_member_ids=identities, duty_preferences_by_slot=preferences)
            self.assertEqual({Assignment('t1', identities[0]), Assignment('t2', identities[1])}, set(result.assignments))
            self.assertFalse(validate_schedule(scenario, result.assignments))

    def test_first_position_vacant_does_not_shift_second_preferences(self):
        scenario = fixtures.DutyEveningSolverTests().scenario()
        result = solve(scenario, duty_member_ids=(None, 'a'),
                       duty_preferences_by_slot=([fixtures.preference('F1')], [fixtures.preference('F2')]))
        self.assertIn(Assignment('t2', 'a'), result.assignments)

    def test_second_can_have_no_preferences_and_first_can_fall_back(self):
        scenario = fixtures.DutyEveningSolverTests().scenario()
        scenario = replace(scenario, tasks=(replace(scenario.tasks[0], locked_member_ids=('b',)), scenario.tasks[1]))
        result = solve(scenario, duty_member_ids=('a', 'b'), duty_preferences_by_slot=(
            [fixtures.preference('F1'), fixtures.preference('F2')], []))
        self.assertIn(Assignment('t2', 'a'), result.assignments)
        self.assertFalse(validate_schedule(scenario, result.assignments))
        broken = (Assignment('t1', 'a'), Assignment('t2', 'b'))
        self.assertTrue(validate_schedule(scenario, broken), '偏好不得绕过独立固定校验')

    def test_baseline_recursion_keeps_both_orders_and_empty_position(self):
        import gate_schedule.solver as module
        preferences = ([fixtures.preference('F1')], [fixtures.preference('F2')])
        with patch.object(module, 'solve', wraps=module.solve) as calls:
            result = module.solve(fixtures.DutyEveningSolverTests().scenario(),
                duty_member_ids=(None, 'a'), duty_preferences_by_slot=preferences,
                relaxed_settings=default_relaxed_shift_settings(),
                relaxed_counts={('a', 'afternoonRest'): 1, ('b', 'afternoonRest'): 0})
        self.assertGreaterEqual(calls.call_count, 2)
        self.assertTrue(all(c.kwargs['duty_preferences_by_slot'] == preferences for c in calls.call_args_list))
        self.assertIn(Assignment('t2', 'a'), result.assignments)


class DutySlotWorkflowTests(unittest.TestCase):
    setUp = fixtures.DutyEveningWorkflowTests.setUp
    command = fixtures.DutyEveningWorkflowTests.command

    def configure(self):
        state = self.w.snapshot()
        identities = [p['id'] for p in state['people']][:2]
        self.command('save-duty-settings', {**state['dutyRoster'], 'anchorDate': '2026-08-02',
            'dutyMemberIds': identities, 'standbyMemberIds': [],
            'eveningPreferences': [fixtures.preference('F0'), fixtures.preference('F1')],
            'secondEveningPreferences': [fixtures.preference('F1'), fixtures.preference('F0')]})
        self.command('update-duty-roster', {'date': '2026-08-02', 'slot': 'duty-0', 'memberId': identities[0]})
        self.command('update-duty-roster', {'date': '2026-08-02', 'slot': 'duty-1', 'memberId': identities[1]})
        return identities

    def assert_assignments(self, workbench, expected):
        state = workbench.snapshot()
        pid = state['selectedPlanId']
        state = workbench.execute(state['revision'], 'solve', {}, pid)
        plan = state['plans'][pid]
        self.assertTrue(plan['valid'], plan['issues'])
        flights = {f['id']: f['flightNo'] for f in plan['schedule']['flights']}
        tasks = {t['id']: flights[t['flightId']] for t in plan['schedule']['tasks']}
        self.assertEqual(set(expected), {(a['memberId'], tasks[a['taskId']]) for a in plan['draft']})
        return state

    def test_excel_json_backup_empty_database_restart_and_actual_use(self):
        identities = self.configure()
        self.assert_assignments(self.w, zip(identities, ('F0', 'F1')))
        pid = self.w.snapshot()['selectedPlanId']
        content = self.w.export_complete_configuration(pid)
        data = import_complete_configuration(content)
        self.assertEqual(self.w.snapshot()['dutyRoster'], data['dutyRoster'])
        for name, payload in [('excel', data), ('json', json.loads(json.dumps(data)))]:
            other = Workbench(self.path.with_name(name + '.sqlite3'))
            self.command('import-complete-configuration', payload, other)
            other = Workbench(self.path.with_name(name + '.sqlite3'))
            self.assert_assignments(other, zip(identities, ('F0', 'F1')))
            restored = Workbench(self.path.with_name(name + '-backup.sqlite3'))
            restored.restore(0, other.backup())
            self.assert_assignments(restored, zip(identities, ('F0', 'F1')))

    def test_swap_and_first_vacancy_reapply_by_position_and_notice(self):
        first, second = self.configure()
        state = self.assert_assignments(self.w, [(first, 'F0'), (second, 'F1')])
        pid = state['selectedPlanId']
        state = self.w.execute(state['revision'], 'adopt', {}, pid)
        formal = deepcopy(state['plans'][pid]['adopted'])
        self.command('update-duty-roster', {'date': '2026-08-02', 'slot': 'duty-0', 'memberId': second})
        self.assert_assignments(self.w, [(second, 'F0'), (first, 'F1')])
        self.command('update-duty-roster', {'date': '2026-08-02', 'slot': 'duty-0', 'memberId': None})
        state = self.assert_assignments(self.w, [(second, 'F0'), (first, 'F1')])
        self.assertIn('值班2号', state['plans'][pid]['message'])
        self.assertEqual(formal, state['plans'][pid]['adopted'])

    def test_legacy_missing_preserves_second_explicit_empty_clears_only_second(self):
        self.configure()
        settings = self.w.snapshot()['dutyRoster']
        old = deepcopy(settings)
        del old['secondEveningPreferences']
        self.command('save-duty-settings', old)
        self.assertEqual(settings, self.w.snapshot()['dutyRoster'])
        data = import_complete_configuration(self.w.export_complete_configuration(self.w.snapshot()['selectedPlanId']))
        del data['dutyRoster']['secondEveningPreferences']
        self.command('import-complete-configuration', data)
        self.assertEqual(settings, self.w.snapshot()['dutyRoster'])
        settings['secondEveningPreferences'] = []
        self.command('save-duty-settings', settings)
        decoded = import_complete_configuration(self.w.export_complete_configuration(self.w.snapshot()['selectedPlanId']))
        self.assertEqual([], decoded['dutyRoster']['secondEveningPreferences'])
        self.assertEqual(settings['eveningPreferences'], decoded['dutyRoster']['eveningPreferences'])

    def test_legacy_three_column_excel_inherits_common_on_empty_device(self):
        self.configure()
        pid = self.w.snapshot()['selectedPlanId']
        book = load_workbook(BytesIO(self.w.export_complete_configuration(pid)))
        del book['值班岗位优先']
        sheet = book.create_sheet('值班岗位优先')
        sheet.append(['航班号', '岗位', '启用'])
        sheet.append(['F1', '接机1', '是'])
        stream = BytesIO(); book.save(stream); book.close()
        data = import_complete_configuration(stream.getvalue())
        self.assertNotIn('secondEveningPreferences', data['dutyRoster'])
        other = Workbench(self.path.with_name('legacy.sqlite3'))
        self.command('import-complete-configuration', data, other)
        from gate_schedule.domain import duty_evening_preferences_by_slot
        self.assertEqual(([fixtures.preference('F1')], [fixtures.preference('F1')]),
                         duty_evening_preferences_by_slot(other.snapshot()['dutyRoster']))

    def test_invalid_second_and_excel_position_are_atomic(self):
        self.configure(); before = self.w.backup()
        for value in [None, {}, [fixtures.preference('F1'), fixtures.preference('f1')], [fixtures.preference(enabled='是')]]:
            settings = self.w.snapshot()['dutyRoster']; settings['secondEveningPreferences'] = value
            with self.assertRaises(ValueError): self.command('save-duty-settings', settings)
            self.assertEqual(before, self.w.backup())
        pid = self.w.snapshot()['selectedPlanId']
        book = load_workbook(BytesIO(self.w.export_complete_configuration(pid)))
        sheet = book['值班岗位优先']; sheet.cell(2, 4, '值班3号')
        stream = BytesIO(); book.save(stream); book.close()
        with self.assertRaises(ValueError): import_complete_configuration(stream.getvalue())
        self.assertEqual(before, self.w.backup())

    def test_flight_rename_updates_both_lists_and_preserves_formal(self):
        identities = self.configure()
        state = self.assert_assignments(self.w, zip(identities, ('F0', 'F1')))
        pid = state['selectedPlanId']
        self.w.execute(state['revision'], 'adopt', {}, pid)
        before = deepcopy(self.w.snapshot()['plans'][pid]['adopted'])
        state = self.command('edit-flight-template', {'originalFlightNo': 'F1', 'flightNo': 'NEW1',
                                                     'windowStart': '11:00', 'windowEnd': '11:30'})
        self.assertEqual('NEW1', state['dutyRoster']['eveningPreferences'][1]['flightNo'])
        self.assertEqual('NEW1', state['dutyRoster']['secondEveningPreferences'][0]['flightNo'])
        self.assertEqual(before, state['plans'][pid]['adopted'])

    def test_old_cloud_document_can_open_without_materializing_second(self):
        from pathlib import Path
        from gate_schedule.browser_runtime import BrowserStore, validate_cloud_documents
        from gate_schedule.group_workspaces import GroupWorkspaces
        self.configure()
        state = deepcopy(self.w.backup()['state'])
        del state['dutyRoster']['secondEveningPreferences']
        store = BrowserStore({Workbench.KEY: state})
        groups = GroupWorkspaces(Path(self.temp.name) / 'cloud', store=store)
        documents = {groups.KEY: groups.backup()}
        validate_cloud_documents(documents)
        before = deepcopy(documents)
        loaded = GroupWorkspaces(Path(self.temp.name) / 'reopen', store=BrowserStore(documents))
        self.assertNotIn('secondEveningPreferences', loaded.workbench('A').snapshot()['dutyRoster'])
        self.assertEqual(before, documents, '读取旧云资料不能补字段或改写历史')
