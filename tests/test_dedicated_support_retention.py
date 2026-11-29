from dataclasses import replace
from copy import deepcopy
from pathlib import Path
import tempfile
import unittest

from gate_schedule.domain import Assignment, Flight, Member, Scenario, Task
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.manual_editing import candidate_options
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench
from gate_schedule.workspace_document import plan_scenario
from gate_schedule.excel_io import import_complete_configuration


def retention_configuration():
    roles = ['督导', '主验', '申报', '支援']
    flights = [dict(id=i, flightNo=i, windowStart=start, windowEnd=end) for i, start, end in
               [('A', '10:00', '11:00'), ('B', '10:30', '12:00'), ('C', '11:30', '12:30')]]
    return dict(dedicatedSupportThreshold=2, rotationEnabled=False, rotationMinutes=60, handoffPreferences=[],
        day=dict(serviceDate='2063-08-24', title='至少留一名专岗', flights=flights, roleNames=roles,
            roster=['甲', '乙', '丙'], remarks=[], remarksReviewed=True, extraOccupancies=[],
            releasePolicy='task', attendanceMode='duty', strictTaskIntervals=True,
            roleConfigs=[dict(roleName=r, requiredCount=0, workMode='timed', exclusiveSameFlight=r != '支援',
                relativeTiming=dict(anchor='arrival', offsetMinutes=30 if r == '支援' else 0,
                                    durationMinutes=10 if r == '支援' else 60)) for r in roles],
            memberConfigs=[dict(memberName=n, eligibleRoleNames=[roles[i], '支援']) for i, n in enumerate(['甲', '乙', '丙'])],
            memberAvailability=[dict(memberName=n, participating=True) for n in ['甲', '乙', '丙']],
            cells=[dict(id=f['id']+r, flightId=f['id'], flightNo=f['flightNo'], roleName=r,
                requiredCountOverride=1 if f['id'] == 'A' and r != '支援' else 3 if f['id'] == 'B' and r == '支援' else 0,
                rawValue='', internalNames=[], externalLabels=[], semantics='empty') for f in flights for r in roles]))


def retention_scene(count=3):
    flights = tuple(Flight(i, i, '2063-08-24', start, end) for i, start, end in
                    [('A', 600, 660), ('B', 630, 720), ('C', 690, 750)])
    members = tuple(Member(str(i), str(i), frozenset((f'专岗{i}', '支援')), 0) for i in range(count))
    tasks = tuple(Task(f's{i}', 'A', f'专岗{i}', 600, 660, 1, 'mobile', exclusive_same_flight=True)
                  for i in range(count)) + tuple(
        Task(f't{i}', 'B', '支援', 660, 670, 1, 'mobile') for i in range(count))
    scene = Scenario('2063-08-24', flights, members, tasks, release_policy='task',
                     strict_task_intervals=True, dedicated_support_threshold=2)
    return scenario_from_dict({**scenario_to_dict(scene), 'dedicatedSupportRetention': True})


def codes(scene, assignments):
    return {i.code for i in validate_schedule(scene, assignments)}


class DedicatedSupportRetentionTests(unittest.TestCase):
    def test_three_dedicated_can_send_two_but_not_everyone_after_source_ends(self):
        scene = retention_scene()
        scene = replace(scene, members=(*scene.members, Member('outside', '外部替补', frozenset(('支援',)), 0)))
        source = tuple(Assignment(f's{i}', str(i)) for i in range(3))
        legal = source + (Assignment('t0', '0'), Assignment('t1', '1'), Assignment('t2', 'outside'))
        self.assertEqual([], validate_schedule(scene, legal))
        broken = legal[:-1] + (Assignment('t2', '2'),)
        self.assertIn('dedicated_support_retention', codes(scene, broken))
        option = next(o for o in candidate_options(scene, legal, 't2') if o['id'] == '2')
        self.assertFalse(option['available'])
        self.assertIn('dedicated_support_retention', {i['code'] for i in option['issues']})
        # Removing the last staying source assignment must not leave a false witness.
        self.assertIn('dedicated_support_retention', codes(scene, legal[0:2] + legal[3:]))

    def test_existing_same_flight_time_walking_and_both_support_roles_still_block(self):
        scene = retention_scene(3)
        legal = tuple(Assignment(f's{i}', str(i)) for i in range(3)) + (Assignment('t0', '0'),)
        for change, expected in ((dict(flight_id='A'), 'exclusive_same_flight'), (dict(start=650), 'overlap')):
            broken = replace(scene, tasks=(*scene.tasks[:3], replace(scene.tasks[3], **change), *scene.tasks[4:]))
            self.assertIn(expected, codes(broken, legal))
        walk = replace(scene, minimum_transition_minutes=1)
        self.assertTrue(codes(walk, legal) - {'coverage_shortfall'})
        for role in ('专岗0', '专岗1'):
            settings = dict(enabled=True, allowSameFlightHandoffs=True, roles=[dict(flightNo='A', roleName=role)])
            restricted = replace(scene, support_settings=settings)
            member = role[-1]
            assignments = tuple(Assignment(f's{i}', str(i)) for i in range(3)) + (Assignment('t0', member),)
            self.assertIn('support_group_exclusive', codes(restricted, assignments))
        # Altering a source assignment also goes through the aggregate check.
        scene = replace(scene, members=tuple(replace(m, eligible_role_ids=frozenset(('专岗0','专岗1','专岗2','支援')))
                                             for m in scene.members))
        both_out = tuple(Assignment(f's{i}', str(i)) for i in range(3)) + (Assignment('t0','0'),Assignment('t1','1'))
        # Removing the source slot of the last staying person is detected even
        # though the removed task has no remaining assignment in the trial.
        from gate_schedule.manual_editing import slot_issues
        _, problems = slot_issues(scene, both_out, 's2', 0, None)
        self.assertIn('dedicated_support_retention', {i.code for i in problems})

    def test_solver_keeps_one_instead_of_sending_all_or_limiting_to_one(self):
        for count in (1, 2, 3):
            with self.subTest(count=count):
                scene = retention_scene(count)
                result = solve(scene, allow_partial=True)
                self.assertIn(result.status, ('OPTIMAL', 'FEASIBLE'))
                self.assertEqual(count, sum(a.task_id.startswith('s') for a in result.assignments))
                self.assertEqual(count - 1, sum(a.task_id.startswith('t') for a in result.assignments))
                self.assertNotIn('dedicated_support_retention', codes(scene, result.assignments))

    def test_one_person_multiple_targets_counts_once_and_independent_group_is_free(self):
        scene = retention_scene(2)
        scene = replace(scene, flights=(*scene.flights, Flight('D', 'D', scene.service_date, 900, 1000)),
                        tasks=(*scene.tasks, Task('later', 'C', '支援', 700, 710, 1, 'mobile'),
                               Task('night', 'D', '支援', 900, 910, 1, 'mobile')))
        assignments = (Assignment('s0', '0'), Assignment('s1', '1'), Assignment('t0', '0'),
                       Assignment('later', '0'), Assignment('night', '1'))
        self.assertNotIn('dedicated_support_retention', codes(scene, assignments))

    def test_legacy_threshold_snapshot_keeps_original_contract_and_roundtrip(self):
        scene = retention_scene(2)
        data = scenario_to_dict(scene)
        self.assertTrue(data['dedicatedSupportRetention'])
        data.pop('dedicatedSupportRetention')
        old = scenario_from_dict(data)
        assignments = tuple(Assignment(f'{kind}{i}', str(i)) for kind in ('s', 't') for i in range(2))
        self.assertEqual([], validate_schedule(old, assignments))
        self.assertNotIn('dedicatedSupportRetention', scenario_to_dict(old))
        self.assertIn('dedicated_support_retention', codes(scene, assignments))

    def test_shared_flight_identity_and_multi_slot_source_are_actual_people(self):
        scene = retention_scene(3)
        source = replace(scene.tasks[0], required_count=3)
        scene = replace(scene, tasks=(source, *scene.tasks[3:]), members=tuple(
            replace(m, eligible_role_ids=frozenset(('专岗0', '支援'))) for m in scene.members))
        legal = tuple(Assignment('s0', str(i)) for i in range(3)) + (Assignment('t0', '0'), Assignment('t1', '1'))
        self.assertNotIn('dedicated_support_retention', codes(scene, legal))
        # Display flight A does not conceal a real shared B/C job.
        shared = replace(scene.tasks[-1], flight_id='A', covered_flight_ids=('B', 'C'))
        scene = replace(scene, tasks=(*scene.tasks[:-1], shared))
        self.assertIn('dedicated_support_retention', codes(scene, legal + (Assignment('t2', '2'),)))

    def test_threshold_and_independent_groups_apply_separately(self):
        scene = retention_scene(2)
        full = tuple(Assignment(f'{kind}{i}', str(i)) for kind in ('s', 't') for i in range(2))
        boundary = replace(scene, dedicated_support_threshold=3)
        self.assertNotIn('dedicated_support_retention', codes(boundary, full))
        # A second triggered connected group has its own staying requirement.
        second = replace(scene, flights=tuple(replace(f, id=f.id+'2', flight_no=f.flight_no+'2', window_start=f.window_start+800,
            window_end=f.window_end+800) for f in scene.flights), tasks=tuple(replace(t, id=t.id+'x',
            flight_id=t.flight_id+'2', start=t.start+800, end=t.end+800) for t in scene.tasks))
        both = replace(scene, flights=(*scene.flights, *second.flights), tasks=(*scene.tasks, *second.tasks))
        assignments = (Assignment('s0','0'), Assignment('s1','1'), Assignment('t0','0')) + tuple(
            Assignment(a.task_id+'x', a.member_id) for a in full)
        problems = [i for i in validate_schedule(both, assignments) if i.code == 'dedicated_support_retention']
        self.assertEqual(1, len(problems))
        self.assertIn('A2', problems[0].message)


class DedicatedRetentionWorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp', prefix='retention-')
        self.addCleanup(self.temp.cleanup)
        self.wb = Workbench(Path(self.temp.name)/'source.db')
        s = self.command('import-complete-configuration', retention_configuration())
        for role in s['configuration']['roleConfigs']:
            if role['roleName'] not in retention_configuration()['day']['roleNames']:
                self.command('save-role', {**role, 'requiredCount': 0})

    def command(self, action, payload=None, wb=None):
        wb = wb or self.wb
        s = wb.snapshot()
        return wb.execute(s['revision'], action, payload or {}, s['selectedPlanId'])

    def test_first_manual_candidates_corruption_undo_archive_and_migration(self):
        p = self.wb.snapshot()['plans'][self.wb.snapshot()['selectedPlanId']]
        self.assertTrue(p['dedicatedSupportRetention'])
        scene = plan_scenario(p)[0]
        source = [t for t in scene.tasks if t.exclusive_same_flight]
        target = next(t for t in scene.tasks if t.role_id == '支援')
        by_role = {r: m.id for m in scene.members for r in m.eligible_role_ids if r != '支援'}
        for t in source:
            self.command('edit-slot', dict(taskId=t.id, slot=0, memberId=by_role[t.role_id]))
        ids = [by_role[t.role_id] for t in source]
        for slot in (0, 1):
            self.command('edit-slot', dict(taskId=target.id, slot=slot, memberId=ids[slot]))
        option = next(o for o in self.wb.candidates(p['id'], target.id, 2) if o['id'] == ids[2])
        self.assertFalse(option['available'])
        s = self.command('edit-slot', dict(taskId=target.id, slot=2, memberId=ids[2]))
        self.assertIn('dedicated_support_retention', {i['code'] for i in s['plans'][p['id']]['issues']})
        self.command('undo-edit')
        self.assertNotIn('dedicated_support_retention', {i['code'] for i in self.wb.snapshot()['plans'][p['id']]['issues']})
        self.command('archive-only')
        formal = deepcopy(self.wb.snapshot()['plans'][p['id']]['adopted'])
        self.assertTrue(formal['scenario']['dedicatedSupportRetention'])
        self.assertTrue(self.wb.export(p['id']))
        payload = import_complete_configuration(self.wb.export_complete_configuration())
        target_wb = Workbench(Path(self.temp.name)/'imported.db')
        self.command('import-complete-configuration', payload, target_wb)
        target_wb = Workbench(Path(self.temp.name)/'imported.db')
        s = self.command('solve', wb=target_wb)
        current = s['plans'][s['selectedPlanId']]
        self.assertEqual(5, len(current['draft']))
        self.assertTrue(current['dedicatedSupportRetention'])
        self.assertEqual(formal, s['plans'][p['id']]['adopted'])
        restored = Workbench(Path(self.temp.name)/'restored.db')
        restored.restore(0, self.wb.backup())
        self.assertEqual(formal, restored.snapshot()['plans'][p['id']]['adopted'])
        self.assertTrue(plan_scenario(restored.snapshot()['plans'][p['id']])[0].dedicated_support_retention)
        self.assertFalse(next(o for o in restored.candidates(p['id'], target.id, 2) if o['id'] == ids[2])['available'])

    def test_old_formal_and_draft_keep_contract_until_explicit_replan(self):
        backup = self.wb.backup()
        p = backup['state']['plans'][backup['state']['selectedPlanId']]
        p.pop('dedicatedSupportRetention')
        self.wb.restore(backup['state']['revision'], backup)
        scene = plan_scenario(p)[0]
        result = solve(scene)
        self.assertEqual(6, len(result.assignments))
        self.command('assign', dict(assignments=[dict(taskId=a.task_id, memberId=a.member_id) for a in result.assignments]))
        self.command('archive-only')
        formal = deepcopy(self.wb.snapshot()['plans'][p['id']]['adopted'])
        self.assertNotIn('dedicatedSupportRetention', formal['scenario'])
        s = self.command('solve')
        self.assertEqual(5, len(s['plans'][p['id']]['draft']))
        self.assertGreater(s['plans'][p['id']]['inputRevision'], p['inputRevision'])
        self.assertEqual(formal, s['plans'][p['id']]['adopted'])
        reloaded = Workbench(Path(self.temp.name)/'source.db')
        self.assertEqual(formal, reloaded.snapshot()['plans'][p['id']]['adopted'])

    def test_invalid_rule_version_rejects_restore_atomically(self):
        original = self.wb.backup()
        for value in (1, 'true', None):
            broken = deepcopy(original)
            broken['state']['plans'][broken['state']['selectedPlanId']]['dedicatedSupportRetention'] = value
            with self.assertRaises(ValueError):
                self.wb.restore(original['state']['revision'], broken)
            self.assertEqual(original, self.wb.backup())
            with self.assertRaises(ValueError):
                scenario_from_dict({**scenario_to_dict(retention_scene()), 'dedicatedSupportRetention': value})

    def test_failed_replan_does_not_partially_upgrade_snapshot(self):
        original = self.wb.backup()
        p = original['state']['plans'][original['state']['selectedPlanId']]
        p.pop('dedicatedSupportRetention')
        for person in p['day']['memberAvailability']:
            person['participating'] = False
        self.wb.restore(original['state']['revision'], original)
        before = self.wb.backup()
        with self.assertRaises(ValueError):
            self.command('solve')
        self.assertEqual(before, self.wb.backup())


if __name__ == '__main__':
    unittest.main()
