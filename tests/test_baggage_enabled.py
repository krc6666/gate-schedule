from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from pathlib import Path
import tempfile
import unittest

from openpyxl import load_workbook
from gate_schedule.day_document import imported_day_from_dict
from gate_schedule.domain import Assignment, validate_work_rules
from gate_schedule.excel_io import import_complete_configuration, export_formal_schedule
from gate_schedule.imported_schedule import imported_day_to_scenario
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench
from tests.test_baggage_window import baggage_day


def configuration(enabled=False):
    day = baggage_day([dict(id='A', flightNo='CX937', windowStart='08:00', windowEnd='10:00')])
    day['serviceDate'] = '2057-08-01'
    day['workRules']['baggageEnabled'] = enabled
    day['workRules']['baggageWindow'].update(timeBasis='flight-window', remainderToleranceMinutes=0)
    return dict(day=day, workRules=day['workRules'], handoffPreferences=[],
                peopleTeamLeaders={n: True for n in day['roster']}, rotationMinutes=60, rotationEnabled=True)


class BaggageEnabledTests(unittest.TestCase):
    def test_disabled_keeps_manual_turns_but_auto_empty_and_no_shortfall(self):
        day = configuration()['day']
        scene, issues = imported_day_to_scenario(imported_day_from_dict(day))
        self.assertFalse(issues)
        scene = replace(scene, regular_flight_required=False, selected_flights_required=False)
        self.assertEqual(2, len(scene.tasks))
        for partial in (False, True):
            result = solve(scene, allow_partial=partial)
            self.assertIn(result.status, ('OPTIMAL', 'FEASIBLE'), result.diagnostics)
            self.assertEqual((), result.assignments)
        self.assertEqual([], validate_schedule(scene, ()))
        assignment = Assignment(scene.tasks[0].id, scene.members[0].id)
        self.assertEqual([], validate_schedule(scene, (assignment,)))
        broken = replace(scene, members=tuple(replace(m, eligible_role_ids=frozenset()) for m in scene.members))
        self.assertIn('ineligible', {i.code for i in validate_schedule(broken, (assignment,))})
        twice = (assignment, Assignment(scene.tasks[1].id, assignment.member_id))
        self.assertIn('baggage_rotation_person', {i.code for i in validate_schedule(scene, twice)})
        enabled = replace(scene, work_rules={**scene.work_rules, 'baggageEnabled': True})
        self.assertIn('coverage_shortfall', {i.code for i in validate_schedule(enabled, ())})
        self.assertEqual(2, len(solve(enabled).assignments))
        book = load_workbook(BytesIO(export_formal_schedule(scene, (assignment,))))
        row = next(row for row in book.worksheets[0].values if row[0] == '大件行李拦截')
        self.assertEqual(scene.members[0].name, row[1])
        book.close()

    def test_manual_save_statistics_archive_and_configuration_restart(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            wb = Workbench(Path(folder)/'source.db')
            state = wb.execute(0, 'import-complete-configuration', configuration())
            for role in state['configuration']['roleConfigs']:
                if role['roleName'] != '大件行李拦截':
                    state = wb.execute(state['revision'], 'save-role', {**role, 'requiredCount': 0})
            pid = state['selectedPlanId']
            state = wb.execute(state['revision'], 'solve', {}, pid)
            self.assertFalse(state['plans'][pid]['draft'])
            self.assertNotIn('coverage_shortfall', {i['code'] for i in state['plans'][pid]['issues']})
            state = wb.execute(state['revision'], 'edit-cell', {'cellId': 'Abag', 'text': '甲'}, pid)
            self.assertEqual(1, len(state['plans'][pid]['draft']))
            self.assertFalse(state['plans'][pid].get('cellDrafts'))
            self.assertTrue(state['plans'][pid]['valid'], state['plans'][pid]['issues'])
            stats = wb.role_statistics('2057-08')
            bag = next(r for r in stats['roles'] if r['roleName'] == '大件行李拦截')
            self.assertEqual(1, next(m for m in bag['members'] if m['memberName'] == '甲')['count'])
            state = wb.execute(state['revision'], 'adopt', {}, pid)
            formal = deepcopy(state['plans'][pid]['adopted'])
            state = Workbench(Path(folder)/'source.db').snapshot()
            self.assertEqual(formal, state['plans'][pid]['adopted'])
            payload = import_complete_configuration(wb.export_complete_configuration(pid))
            self.assertIs(payload['workRules']['baggageEnabled'], False)
            target = Workbench(Path(folder)/'empty.db')
            target.execute(0, 'import-complete-configuration', payload)
            target = Workbench(Path(folder)/'empty.db')
            state = target.snapshot()
            self.assertIs(state['workRules']['baggageEnabled'], False)
            state = target.execute(state['revision'], 'solve', {}, state['selectedPlanId'])
            self.assertFalse(state['plans'][state['selectedPlanId']]['draft'])
            before = target.backup()
            restored = Workbench(Path(folder)/'restored.db')
            restored.restore(0, before)
            after = Workbench(Path(folder)/'restored.db').backup()
            before['state']['revision'] = after['state']['revision']
            self.assertEqual(before, after)
            legacy = deepcopy(payload); legacy['workRules'].pop('baggageEnabled')
            state = target.execute(state['revision'], 'import-complete-configuration', legacy)
            self.assertIs(state['workRules']['baggageEnabled'], False)
            rules = deepcopy(state['workRules']); rules.pop('baggageEnabled')
            state = target.execute(state['revision'], 'save-rules', dict(configuration=state['configuration'],
                balanceSettings=state['balanceSettings'], preferences=state['handoffPreferences'], workRules=rules))
            self.assertIs(state['workRules']['baggageEnabled'], False)

    def test_invalid_switch_rejected(self):
        for invalid in (None, 0, 1, 'false', []):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                validate_work_rules(dict(pairs=[], baggage=[], baggageEnabled=invalid))

    def test_disabled_legacy_rotation_and_shared_flexible_turns_keep_manual_checks(self):
        for mode in ('legacy', 'fixed', 'flexible'):
            with self.subTest(mode=mode):
                day = configuration()['day']
                day['flights'].append(dict(id='B', flightNo='KE166', windowStart='09:00', windowEnd='10:00'))
                cell = deepcopy(day['cells'][0]);cell.update(id='Bbag', flightId='B', flightNo='KE166')
                day['cells'].append(cell)
                if mode == 'legacy':
                    day['workRules']['baggageWindow'] = None
                else:
                    day['workRules']['baggageWindow']['handoffMode'] = mode
                scene, issues = imported_day_to_scenario(imported_day_from_dict(day))
                self.assertFalse(issues)
                scene = replace(scene, regular_flight_required=False, selected_flights_required=False)
                self.assertFalse(solve(scene, allow_partial=True).assignments)
                self.assertFalse(validate_schedule(scene, ()))
                assignment = Assignment(scene.tasks[0].id, scene.members[0].id)
                self.assertFalse(validate_schedule(scene, (assignment,)))

    def test_current_and_day_override_excel_are_independent_and_bad_import_is_atomic(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            wb = Workbench(Path(folder)/'source.db')
            data = configuration(True)
            data['day']['workRules'] = {**deepcopy(data['workRules']), 'baggageEnabled': False}
            data['day']['workRulesOverride'] = True
            state = wb.execute(0, 'import-complete-configuration', data)
            pid = state['selectedPlanId']
            content = wb.export_complete_configuration(pid)
            payload = import_complete_configuration(content)
            self.assertIs(payload['workRules']['baggageEnabled'], True)
            self.assertIs(payload['day']['workRules']['baggageEnabled'], False)
            before = wb.backup()
            book = load_workbook(BytesIO(content))
            sheet = book['岗位搭配设置']
            row = next(row for row in sheet if row[0].value == '长期启用大件行李拦截')
            row[1].value = '关闭'
            out = BytesIO();book.save(out);book.close()
            with self.assertRaises(ValueError):
                wb.execute(state['revision'], 'import-complete-configuration', import_complete_configuration(out.getvalue()))
            self.assertEqual(before, wb.backup())
