"""Current prohibitions add together; old saved scenarios keep their contract."""
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
import tempfile
import unittest

from gate_schedule.domain import Assignment, Flight, forbidden_handoff_conflict
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.manual_editing import candidate_options
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule, validate_scenario
from gate_schedule.workbench import Workbench
from gate_schedule.workspace_document import plan_scenario
from gate_schedule.excel_io import import_complete_configuration
from tests.test_separation_groups import scene
from tests.test_forbidden_handoffs import prohibition
from tests.test_work_relations import setup


class CumulativeForbiddenTests(unittest.TestCase):
    def current(self, rows):
        base = scene()
        return replace(base, cumulative_forbidden_handoffs=True,
                       work_rules={**base.work_rules, 'forbiddenHandoffs': rows})

    def test_all_matching_scopes_add_and_disabled_or_empty_cannot_cancel(self):
        rows = [prohibition(), prohibition('CX*', targets=[dict(role='登机2', flightScope='same-flight')]),
                prohibition('CX9*', False, []), prohibition('CX937', False, []),
                prohibition('TR*', targets=[dict(role='接机2', flightScope='same-flight')])]
        sc = self.current(rows)
        source, arrival, boarding1, boarding2 = sc.tasks
        for target in (boarding1, boarding2):
            self.assertEqual('forbidden_handoff', forbidden_handoff_conflict(sc, source, target)[0])
        self.assertIsNone(forbidden_handoff_conflict(sc, source, arrival))
        exact = prohibition('CX937', targets=[dict(role='接机2', flightScope='same-flight')])
        sc = self.current([*rows[:-2], exact])
        for target in sc.tasks[1:]:
            self.assertIsNotNone(forbidden_handoff_conflict(sc, sc.tasks[0], target))
        legacy = replace(sc, cumulative_forbidden_handoffs=False)
        self.assertIsNone(forbidden_handoff_conflict(legacy, legacy.tasks[0], legacy.tasks[2]))

    def test_solver_candidates_and_deliberately_broken_result(self):
        sc = self.current([prohibition(), prohibition('CX*', False, [])])
        result = solve(sc)
        self.assertEqual([], validate_schedule(sc, result.assignments))
        values = {a.task_id: a.member_id for a in result.assignments}
        self.assertNotEqual(values['接机1'], values['登机1'])
        candidate = next(c for c in candidate_options(sc, (Assignment('接机1', '甲'),), '登机1') if c['id'] == '甲')
        self.assertFalse(candidate['available'])
        broken = tuple(Assignment(a.task_id, values['接机1']) if a.task_id == '登机1' else a for a in result.assignments)
        self.assertIn('forbidden_handoff', {i.code for i in validate_schedule(sc, broken)})
        partial = solve(replace(sc, members=sc.members[:1]), allow_partial=True)
        self.assertTrue(any(i.code == 'coverage_shortfall' for i in validate_schedule(sc, partial.assignments)))
        self.assertNotIn('forbidden_handoff', {i.code for i in validate_schedule(sc, partial.assignments)})

    def test_version_codec_and_invalid_version(self):
        legacy = scenario_to_dict(scene())
        self.assertFalse(scenario_from_dict(legacy).cumulative_forbidden_handoffs)
        current = self.current([prohibition()])
        self.assertEqual(current, scenario_from_dict(scenario_to_dict(current)))
        with self.assertRaises(ValueError):
            scenario_from_dict({**legacy, 'cumulativeForbiddenHandoffs': 1})
        self.assertIn('invalid_cumulative_forbidden_handoffs', {i.code for i in validate_scenario(replace(current, cumulative_forbidden_handoffs=1))})

    def test_target_flight_scopes_shared_identity_and_baggage_aliases(self):
        sc = self.current([prohibition(), prohibition('CX*', targets=[dict(role='登机2', flightScope='later-overlap')])])
        later = replace(sc.tasks[3], id='later', flight_id='B', start=540, end=720)
        sc = replace(sc, flights=(*sc.flights, Flight('B', 'CX931', sc.service_date, 540, 720)), tasks=(*sc.tasks, later))
        source = sc.tasks[0]
        self.assertIsNotNone(forbidden_handoff_conflict(sc, source, sc.tasks[2]))
        self.assertIsNotNone(forbidden_handoff_conflict(sc, source, later))
        self.assertIsNone(forbidden_handoff_conflict(sc, source, sc.tasks[3]))
        shared = replace(source, covered_flight_ids=('A','B'))
        target = replace(sc.tasks[2], flight_id='B')
        self.assertIsNotNone(forbidden_handoff_conflict(sc, shared, target))
        earlier = replace(sc, work_rules=dict(pairs=[], baggage=[], forbiddenHandoffs=[prohibition('CX*', targets=[dict(role='登机1', flightScope='earlier-overlap')]), prohibition('CX931',False,[])]))
        self.assertIsNotNone(forbidden_handoff_conflict(earlier, replace(source, flight_id='B'), earlier.tasks[2]))
        from tests.test_baggage_flow_roles import turn_scene
        baggage, issues = turn_scene(); self.assertEqual([], issues)
        rows = [dict(flightNo='*', sourceRole='大件行李拦截', targets=[dict(role='入境申报',flightScope='same-flight')], enabled=True),
                dict(flightNo='CX*', sourceRole='大件1', targets=[dict(role='登机1',flightScope='same-flight')], enabled=True)]
        baggage = replace(baggage, cumulative_forbidden_handoffs=True, work_rules={**baggage.work_rules, 'forbiddenHandoffs':rows})
        bag = next(t for t in baggage.tasks if t.id == baggage.rotations[0].task_id)
        for role in ('入境申报','登机1'):
            self.assertIsNotNone(forbidden_handoff_conflict(baggage, bag, next(t for t in baggage.tasks if t.role_id == role)))

    def test_failed_solve_does_not_upgrade_old_plan(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            wb = Workbench(Path(folder)/'legacy.db'); state = setup(wb)
            backup = wb.backup(); plan = backup['state']['plans'][state['selectedPlanId']]
            plan.pop('cumulativeForbiddenHandoffs')
            for person in plan['day']['memberAvailability']:
                person['participating'] = False
            wb.restore(state['revision'], backup); before = wb.backup()
            with self.assertRaises(ValueError):
                wb.execute(wb.snapshot()['revision'], 'solve', {}, state['selectedPlanId'])
            self.assertEqual(before, wb.backup())

    def test_excel_empty_import_restart_solve_and_old_formal_preservation(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            wb = Workbench(Path(folder)/'source.db')
            state = setup(wb); pid = state['selectedPlanId']
            state = wb.execute(state['revision'], 'solve', {}, pid)
            state = wb.execute(state['revision'], 'adopt', {}, pid)
            # Emulate an old saved plan/formal with no new version marker.
            backup = wb.backup(); saved = backup['state']['plans'][pid]
            saved.pop('cumulativeForbiddenHandoffs')
            saved['adopted']['scenario'].pop('cumulativeForbiddenHandoffs')
            wb.restore(state['revision'], backup); state = wb.snapshot()
            self.assertFalse(plan_scenario(state['plans'][pid])[0].cumulative_forbidden_handoffs)
            formal = deepcopy(state['plans'][pid]['adopted'])
            row = dict(flightNo='*', sourceRole='大件行李拦截', targets=[dict(role='入境申报', flightScope='same-flight')], enabled=True)
            stopped = {**row, 'flightNo':'CX*', 'targets':[], 'enabled':False}
            rules = {**state['workRules'], 'forbiddenHandoffs':[row, stopped]}
            state = wb.execute(state['revision'], 'save-rules', dict(configuration=state['configuration'], balanceSettings=state['balanceSettings'], preferences=state['handoffPreferences'], workRules=rules))
            self.assertEqual(formal, state['plans'][pid]['adopted'])
            self.assertFalse(plan_scenario(state['plans'][pid])[0].cumulative_forbidden_handoffs)
            content = wb.export_complete_configuration()
            target = Workbench(Path(folder)/'target.db')
            state = target.execute(0, 'import-complete-configuration', import_complete_configuration(content))
            target = Workbench(Path(folder)/'target.db'); state = target.snapshot(); fresh = state['selectedPlanId']
            self.assertEqual(formal, state['plans'][pid]['adopted'])
            self.assertFalse(plan_scenario(state['plans'][fresh])[0].cumulative_forbidden_handoffs)
            state = target.execute(state['revision'], 'solve', {}, fresh)
            sc, issues = plan_scenario(state['plans'][fresh]); self.assertEqual([], issues)
            self.assertTrue(sc.cumulative_forbidden_handoffs)
            values = tuple(Assignment(a['taskId'], a['memberId']) for a in state['plans'][fresh]['draft'])
            self.assertNotIn('forbidden_handoff', {i.code for i in validate_schedule(sc, values)})
            source = next(t for t in sc.tasks if '大件' in t.role_id)
            target_task = next(t for t in sc.tasks if t.role_id == '入境申报')
            self.assertIsNotNone(forbidden_handoff_conflict(sc, source, target_task))
            self.assertEqual(formal, state['plans'][pid]['adopted'])
            restored = Workbench(Path(folder)/'restored.db')
            restored.restore(0, target.backup())
            restored_state = restored.snapshot()
            self.assertTrue(plan_scenario(restored_state['plans'][fresh])[0].cumulative_forbidden_handoffs)
            self.assertEqual(formal, restored_state['plans'][pid]['adopted'])


if __name__ == '__main__':
    unittest.main()
