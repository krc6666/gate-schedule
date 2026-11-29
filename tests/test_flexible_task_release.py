from dataclasses import replace
from copy import deepcopy
from pathlib import Path
from io import BytesIO
import tempfile
import unittest

from gate_schedule.domain import Assignment, Flight, Member, Scenario, Task, draft_blocking_issues, task_pair_conflict
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.manual_editing import candidate_options
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule


def release_scene():
    roles = ('接机1', '接机2', '登机核验', '秩序', '申报')
    flights = tuple(Flight(str(i), no, '2026-08-26', start, end)
                    for i, no, start, end in ((0, 'CX937', 610, 690), (1, 'FD573', 670, 700), (2, 'KE0166', 660, 735)))
    tasks = tuple(Task(str(i), str(i % 3), role, flights[i % 3].window_start,
                       flights[i % 3].window_end, 1, 'mobile', timing_mode='phase')
                  for i, role in enumerate(roles))
    scene = Scenario('2026-08-26', flights, (Member('m', '甲', frozenset(roles), 0),),
                     tasks, release_policy='task', flow_preferences=())
    return scenario_from_dict({**scenario_to_dict(scene), 'flexibleTaskRelease': True})


def release_configuration():
    scene = release_scene()
    flights = [{'id': f.id, 'flightNo': f.flight_no, 'windowStart': f'{f.window_start//60:02}:{f.window_start%60:02}',
                'windowEnd': f'{f.window_end//60:02}:{f.window_end%60:02}'} for f in scene.flights]
    roles = [t.role_id for t in scene.tasks]
    day = dict(serviceDate=scene.service_date, title='非专岗灵活流动验证', releasePolicy='task', attendanceMode='duty',
               flights=flights, roleNames=roles, roster=['甲'], remarks=[], remarksReviewed=True,
               roleConfigs=[dict(roleName=r, requiredCount=1, workMode='arrival', exclusiveSameFlight=False,
                   relativeTiming={'anchor':'arrival','offsetMinutes':offset,'durationMinutes':duration})
                   for r,offset,duration in zip(roles,(0,0,45,20,20),(20,20,20,10,10))],
               memberConfigs=[dict(memberName='甲', eligibleRoleNames=roles)],
               memberAvailability=[dict(memberName='甲', participating=True, availableFrom=None, availableUntil=None)],
               cells=[dict(id=f'{f.id}-{r}', flightId=f.id, flightNo=f.flight_no,
                           roleName=r, requiredCountOverride=int(any(t.flight_id == f.id and t.role_id == r for t in scene.tasks)),
                           rawValue='', internalNames=[], externalLabels=[], semantics='empty') for f in scene.flights for r in roles])
    return dict(day=day, rotationMinutes=60, rotationEnabled=True, handoffPreferences=[])


class FlexibleTaskReleaseTests(unittest.TestCase):
    def test_three_overlapping_flights_five_jobs_without_routes(self):
        scene = release_scene()
        result = solve(scene, allow_partial=True)
        self.assertEqual('OPTIMAL', result.status)
        self.assertEqual({Assignment(t.id, 'm') for t in scene.tasks}, set(result.assignments))
        issues = validate_schedule(scene, result.assignments)
        self.assertFalse(draft_blocking_issues(issues))
        self.assertEqual([], issues)
        self.assertTrue(candidate_options(scene, result.assignments[:-1], result.assignments[-1].task_id)[0]['available'])

    def test_actual_work_end_releases_before_flight_end(self):
        scene = release_scene()
        first = replace(scene.tasks[0], timing_mode='exact', start=610, end=630)
        second = replace(scene.tasks[1], timing_mode='exact', start=640, end=650)
        self.assertIsNone(task_pair_conflict(scene, first, second))

    def test_exact_overlap_and_walking_are_not_hard_blocks_for_non_dedicated(self):
        scene = release_scene()
        scene = replace(scene, minimum_transition_minutes=15,
                        tasks=tuple(replace(t, timing_mode='exact') for t in scene.tasks[:2]))
        result = solve(scene)
        self.assertEqual('OPTIMAL', result.status)
        self.assertEqual(2, len(result.assignments))
        self.assertFalse(draft_blocking_issues(validate_schedule(scene, result.assignments)))
        self.assertEqual([], validate_schedule(scene, result.assignments))

    def test_strict_intervals_block_overlap_but_allow_adjacent_work_with_walking_time(self):
        scene = replace(release_scene(), strict_task_intervals=True, minimum_transition_minutes=10)
        first, second = scene.tasks[:2]
        self.assertEqual('overlap', task_pair_conflict(scene, first, second)[0])

        first = replace(first, timing_mode='exact', start=610, end=630)
        second = replace(second, timing_mode='exact', start=640, end=650)
        self.assertIsNone(task_pair_conflict(scene, first, second))
        self.assertEqual('insufficient_transition', task_pair_conflict(
            replace(scene, minimum_transition_minutes=11), first, second)[0])

    def test_strict_overlap_is_rejected_by_independent_validator(self):
        scene = replace(release_scene(), strict_task_intervals=True)
        first, second = scene.tasks[:2]
        issues = validate_schedule(scene, (Assignment(first.id, 'm'), Assignment(second.id, 'm')))
        self.assertIn('overlap', {issue.code for issue in issues})

    def test_old_flexible_snapshot_keeps_its_original_release_contract(self):
        scene = release_scene()
        raw = scenario_to_dict(scene)
        raw.pop('strictTaskIntervals', None)
        legacy = scenario_from_dict(raw)
        self.assertIsNone(task_pair_conflict(legacy, *legacy.tasks[:2]))
        current = replace(legacy, strict_task_intervals=True)
        self.assertEqual('overlap', task_pair_conflict(current, *current.tasks[:2])[0])

    def test_dedicated_cannot_leave_before_its_flight_ends_even_with_route(self):
        scene = release_scene()
        first = replace(scene.tasks[0], exclusive_same_flight=True, timing_mode='exact', end=630)
        second = scene.tasks[1]
        prefs = ({'flightNo': '*', 'arrivalRole': first.role_id, 'boardingRoles': [second.role_id],
                  'enabled': True, 'ordered': True, 'targetFlightScopes': {second.role_id: 'later-overlap'}},)
        scene = replace(scene, tasks=(first, second), flow_preferences=prefs)
        self.assertEqual('dedicated_flight_overlap', task_pair_conflict(scene, first, second)[0])
        result = solve(scene, allow_partial=True)
        self.assertEqual(1, len(result.assignments))
        broken = tuple(Assignment(t.id, 'm') for t in scene.tasks)
        self.assertIn('dedicated_flight_overlap', {i.code for i in validate_schedule(scene, broken)})
        self.assertIsNone(task_pair_conflict(scene, first, replace(second, start=690, end=700)))

    def test_real_support_qualification_separation_and_duplicate_still_fail(self):
        scene = release_scene()
        first, second = scene.tasks[:2]
        support = replace(second, id='support', flight_id=None, task_kind='support', timing_mode='exact')
        self.assertIsNotNone(task_pair_conflict(scene, first, support))
        values = (Assignment(first.id, 'm'), Assignment(first.id, 'm'))
        self.assertIn('duplicate_assignment', {i.code for i in validate_schedule(scene, values)})
        unqualified = replace(scene, members=(replace(scene.members[0], eligible_role_ids=frozenset()),))
        self.assertIn('ineligible', {i.code for i in validate_schedule(unqualified, values[:1])})
        second = replace(second, flight_id=first.flight_id)
        rules = {'pairs': [{'flightNo': '*', 'firstRole': first.role_id, 'secondRole': second.role_id,
                            'scope': 'same-flight', 'mode': 'separate'}], 'baggage': []}
        self.assertEqual('role_separation', task_pair_conflict(replace(scene, work_rules=rules), first, second)[0])
        forbidden = {'pairs': [], 'baggage': [], 'forbiddenHandoffs': [
            dict(flightNo='*', sourceRole=first.role_id, enabled=True,
                 targets=[dict(role=second.role_id, flightScope='same-flight')])]}
        self.assertEqual('forbidden_handoff', task_pair_conflict(replace(scene, work_rules=forbidden), first, second)[0])

    def test_shared_pool_cannot_hide_a_dedicated_flight(self):
        scene = release_scene()
        pool = replace(scene.tasks[0], covered_flight_ids=('0','1'), exclusive_flight_ids=('0',), exclusive_same_flight=True)
        self.assertEqual('dedicated_flight_overlap', task_pair_conflict(scene, pool, scene.tasks[1])[0])

    def test_version_roundtrip_and_old_snapshot_remains_old(self):
        scene = release_scene()
        self.assertTrue(scenario_to_dict(scene).get('flexibleTaskRelease'))
        old = scenario_to_dict(scene)
        old.pop('flexibleTaskRelease')
        legacy = scenario_from_dict(old)
        self.assertNotIn('flexibleTaskRelease', scenario_to_dict(legacy))
        self.assertIsNotNone(task_pair_conflict(legacy, *legacy.tasks[:2]))

    def test_time_reason_for_a_vacancy_blocked_by_fixed_support(self):
        scene = release_scene()
        target = scene.tasks[0]
        occupied = replace(scene.tasks[1], id='support', flight_id=None, task_kind='support', timing_mode='exact')
        scene = replace(scene, tasks=(target, occupied))
        issues = validate_schedule(scene, (Assignment('support', 'm'),))
        self.assertTrue(any(i.code == 'coverage_shortfall' and '因缺乏实际岗位释放时间，跨航班时间冲突' in i.message for i in issues))

    def test_direct_formal_export_has_no_retired_time_notice_and_still_checks_gaps(self):
        from openpyxl import load_workbook
        from gate_schedule.excel_io import export_formal_schedule
        scene = release_scene()
        result = solve(scene)
        book = load_workbook(BytesIO(export_formal_schedule(scene, result.assignments)))
        self.assertNotIn('时间待核对', book.sheetnames)
        with self.assertRaises(ValueError):
            export_formal_schedule(scene, result.assignments[:-1])

    def test_existing_draft_and_archive_stop_showing_only_retired_notice_without_writing(self):
        from gate_schedule.workbench import Workbench
        from openpyxl import load_workbook
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp') as folder:
            w = Workbench(Path(folder)/'source.db')
            state = w.execute(0, 'import-complete-configuration', release_configuration())
            pid = state['selectedPlanId']
            for role in state['configuration']['roleConfigs']:
                if role['roleName'] not in release_configuration()['day']['roleNames']:
                    state = w.execute(state['revision'], 'save-role', dict(roleName=role['roleName'], requiredCount=0))
            state = w.execute(state['revision'], 'solve', {}, pid)
            # Keep a real shortfall beside the retired warning in an old archive.
            missing = state['plans'][pid]['draft'][-1]
            state = w.execute(state['revision'], 'edit-slot', {'taskId': missing['taskId'], 'slot': 0, 'memberId': ''}, pid)
            state = w.execute(state['revision'], 'archive-only', {}, pid)
            backup = w.backup()
            plan = backup['state']['plans'][pid]
            warning = dict(code='task_release_time_unverified', message='人员 甲：时间待核对：旧流动提醒',
                           taskId=plan['draft'][0]['taskId'], memberId=plan['draft'][0]['memberId'],
                           relatedTaskIds=[a['taskId'] for a in plan['draft']], severity='warning')
            plan['adopted']['issues'].append(warning)
            suffix = '时间待核对：非专岗已按工作完成或有人接替后释放，请现场核对交接。'
            plan['message'] = '排班已生成并保存，可以调整或继续归档排后天。' + suffix
            restored = Workbench(Path(folder)/'restored.db')
            restored.restore(0, backup)
            original = restored.backup()
            snapshot = restored.snapshot()['plans'][pid]
            self.assertNotIn('时间待核对', snapshot['message'])
            self.assertFalse(any(i['code'] == warning['code'] for i in snapshot['issues'] + snapshot['formalIssues']))
            self.assertTrue(any(i['code'] == 'coverage_shortfall' for i in snapshot['formalIssues']))
            book = load_workbook(BytesIO(restored.export(pid)))
            self.assertNotIn('时间待核对', book.sheetnames)
            self.assertNotIn('时间待核对', str([list(sheet.values) for sheet in book]))
            book.close()
            self.assertEqual(original, restored.backup(), '查看及导出不改原始归档问题或安排')
            payload = restored.backup()
            payload['state']['plans'][pid]['adopted']['issues'] = [warning]
            other = Workbench(Path(folder)/'invalid.db')
            with self.assertRaises(ValueError): other.restore(0, payload)

    def test_workbench_excel_restart_actual_use_and_old_formal(self):
        from gate_schedule.workbench import Workbench
        from gate_schedule.excel_io import import_complete_configuration
        from tests.test_balance_workflow import small_configuration
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            w = Workbench(Path(folder)/'source.sqlite3')
            state = w.execute(0, 'import-complete-configuration', release_configuration())
            pid = state['selectedPlanId']
            for role in state['configuration']['roleConfigs']:
                if role['roleName'] not in release_configuration()['day']['roleNames']:
                    state = w.execute(state['revision'], 'save-role', dict(roleName=role['roleName'], requiredCount=0))
            state = w.execute(state['revision'], 'solve', {}, pid)
            self.assertEqual(5, len(state['plans'][pid]['draft']))
            self.assertTrue(state['plans'][pid]['valid'])
            self.assertTrue(state['plans'][pid]['day']['strictTaskIntervals'])
            state = w.execute(state['revision'], 'adopt', {}, pid)
            formal = deepcopy(state['plans'][pid]['adopted'])
            self.assertTrue(formal['scenario']['flexibleTaskRelease'])
            payload = import_complete_configuration(w.export_complete_configuration(pid))
            clone = Workbench(Path(folder)/'clone.sqlite3')
            imported = clone.execute(0, 'import-complete-configuration', payload)
            self.assertEqual(formal, imported['plans'][pid]['adopted'])
            clone = Workbench(Path(folder)/'clone.sqlite3')
            imported = clone.execute(clone.snapshot()['revision'], 'solve', {}, imported['selectedPlanId'])
            self.assertEqual(5, len(imported['plans'][imported['selectedPlanId']]['draft']))
            self.assertTrue(imported['plans'][imported['selectedPlanId']]['day']['strictTaskIntervals'])
            self.assertEqual(formal, imported['plans'][pid]['adopted'])
            # Modify the actual per-flight switch, then export/import/restart/use.
            selected = imported['selectedPlanId']
            day = deepcopy(imported['plans'][selected]['day'])
            active = next(c for c in day['cells'] if c.get('requiredCountOverride') == 1)
            active['exclusiveSameFlightOverride'] = True
            imported = clone.execute(imported['revision'], 'save-input', {'day': day}, selected)
            dedicated_payload = import_complete_configuration(clone.export_complete_configuration(selected))
            dedicated = Workbench(Path(folder)/'dedicated.sqlite3')
            imported_dedicated = dedicated.execute(0, 'import-complete-configuration', dedicated_payload)
            dedicated = Workbench(Path(folder)/'dedicated.sqlite3')
            imported_dedicated = dedicated.execute(imported_dedicated['revision'], 'solve', {}, imported_dedicated['selectedPlanId'])
            self.assertLess(len(imported_dedicated['plans'][imported_dedicated['selectedPlanId']]['draft']), 5)
            self.assertEqual(formal, imported_dedicated['plans'][pid]['adopted'])
            old = Workbench(Path(folder)/'old-source.sqlite3')
            s = old.execute(0, 'import-complete-configuration', small_configuration(None))
            oldpid = s['selectedPlanId']
            s = old.execute(s['revision'], 'solve', {}, oldpid)
            old.execute(s['revision'], 'adopt', {}, oldpid)
            backup = old.backup()
            oldformal = backup['state']['plans'][oldpid]['adopted']
            oldformal['scenario'].pop('flexibleTaskRelease', None)
            backup['state']['plans'][oldpid].pop('flexibleTaskRelease', None)
            restored = Workbench(Path(folder)/'old-restored.sqlite3')
            s = restored.restore(0, backup)
            self.assertEqual(oldformal, s['plans'][oldpid]['adopted'])
            s = restored.execute(s['revision'], 'solve', {}, oldpid)
            self.assertEqual(oldformal, s['plans'][oldpid]['adopted'])
            self.assertTrue(s['plans'][oldpid]['flexibleTaskRelease'])


if __name__ == '__main__':
    unittest.main()
