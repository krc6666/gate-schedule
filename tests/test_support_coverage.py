"""Support staffing must compete with earlier flights, without fixed people."""
from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from pathlib import Path
import tempfile
import unittest

from openpyxl import load_workbook

from gate_schedule.domain import Assignment, Flight, Member, Scenario, Task
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench
from tests.test_support_mode import ke_support_configuration_fixture


def support_priority_scene():
    roles = ('接机2', '登机主验', '登机核验')
    flights = (Flight('CX', 'CX937', '2026-12-08', 615, 705),
               Flight('KE', 'KE0166', '2026-12-08', 695, 770))
    tasks = tuple(Task(identity, flight.id, role, flight.window_start, flight.window_end,
                       1, 'mobile', timing_mode='phase') for identity, flight, role in (
        ('early-1', flights[0], roles[0]), ('early-2', flights[0], roles[0]),
        ('main', flights[1], roles[1]), ('recheck', flights[1], roles[2])))
    return Scenario('2026-12-08', flights,
        tuple(Member(identity, identity, frozenset(roles), 0) for identity in ('a', 'b')),
        tasks, release_policy='task', flexible_task_release=True,
        coverage_role_order=('登机主验', '登机核验', '接机2'),
        support_settings={'enabled': True, 'allowSameFlightHandoffs': False,
                          'roles': [dict(flightNo='KE0166', roleName=role) for role in roles[1:]]})


def support_priority_configuration():
    payload = ke_support_configuration_fixture()
    # A fixed support assignment would hide the very priority bug under test.
    for cell in payload['day']['cells']:
        cell['fixedMemberNames'] = []
        cell['requiredCountOverride'] = int(
            (cell['flightId'] == '0' and cell['roleName'] == '接机2')
            or (cell['flightId'] == '2' and cell['roleName'] == '登机核验'))
    for flight in payload['flightLibrary']:
        for role in flight['roles']:
            role['requiredCount'] = int(
                (flight['flightNo'] == 'CX937' and role['roleName'] == '接机2')
                or (flight['flightNo'] == 'KE0166' and role['roleName'] == '登机核验'))
    payload['balanceSettings'] = dict(coveragePriorities=[],
        coverageRoleOrder=['登机核验', '接机2'], flightCountGap=None,
        priorityEnabled=False, priorityRoleNames=[], priorityAdjustments=[], priorityFlightRoles=[])
    return payload


class SupportCoverageTests(unittest.TestCase):
    def test_later_support_main_and_recheck_win_over_earlier_ordinary_work(self):
        scene = support_priority_scene()
        result = solve(scene, allow_partial=True)
        self.assertEqual('OPTIMAL', result.status)
        self.assertEqual({'main', 'recheck'}, {a.task_id for a in result.assignments})
        self.assertEqual(2, len({a.member_id for a in result.assignments}))
        self.assertFalse([i for i in validate_schedule(scene, result.assignments)
                          if i.code != 'coverage_shortfall' and i.severity == 'error'])
        broken = (*result.assignments, Assignment('early-1', result.assignments[0].member_id))
        self.assertIn('support_group_exclusive', {i.code for i in validate_schedule(scene, broken)})

    def test_one_worker_uses_maintained_order_between_support_roles(self):
        scene = support_priority_scene()
        for order, expected in [(scene.coverage_role_order, 'main'),
                                (('登机核验', '登机主验', '接机2'), 'recheck')]:
            with self.subTest(order=order):
                result = solve(replace(scene, members=scene.members[:1], coverage_role_order=order), allow_partial=True)
                self.assertEqual({expected}, {a.task_id for a in result.assignments})

    def test_support_can_take_precedence_over_multiple_ordinary_assignments(self):
        scene = support_priority_scene()
        result = solve(replace(scene, members=scene.members[:1]), allow_partial=True)
        self.assertEqual({'main'}, {a.task_id for a in result.assignments})

    def test_disabled_or_unselected_support_keeps_original_coverage_policy(self):
        scene = support_priority_scene()
        for settings in ({**scene.support_settings, 'enabled': False},
                         {**scene.support_settings, 'roles': []}):
            with self.subTest(settings=settings):
                self.assertEqual(4, len(solve(replace(scene, support_settings=settings), allow_partial=True).assignments))

    def test_qualification_and_explicit_leave_empty_are_not_overridden(self):
        scene = support_priority_scene()
        unqualified = replace(scene, members=tuple(replace(m, eligible_role_ids=frozenset({'接机2'})) for m in scene.members))
        self.assertEqual({'early-1', 'early-2'}, {a.task_id for a in solve(unqualified, allow_partial=True).assignments})
        withheld = replace(scene, members=scene.members[:1],
                           coverage_priorities=(('登机主验', 'leave-empty'), ('登机核验', 'leave-empty')))
        self.assertEqual({'early-1', 'early-2'}, {a.task_id for a in solve(withheld, allow_partial=True).assignments})

    def test_support_tiers_precede_order_and_unmarked_same_role_is_not_promoted(self):
        scene = support_priority_scene()
        protected = replace(scene, members=scene.members[:1], coverage_priorities=(('登机核验', 'protect'),))
        self.assertEqual({'recheck'}, {a.task_id for a in solve(protected, allow_partial=True).assignments})
        # Renaming an ordinary task to the same role must not mark another flight.
        other = replace(scene.tasks[0], role_id='登机主验')
        result = solve(replace(scene, tasks=(other, *scene.tasks[1:])), allow_partial=True)
        self.assertEqual({'main', 'recheck'}, {a.task_id for a in result.assignments})

    def test_support_order_wins_even_when_other_support_flight_ends_earlier(self):
        scene = support_priority_scene()
        earlier = replace(scene.tasks[3], flight_id='CX', start=615, end=705)
        settings = {**scene.support_settings, 'roles': [
            dict(flightNo='KE0166', roleName='登机主验'), dict(flightNo='CX937', roleName='登机核验')]}
        result = solve(replace(scene, members=scene.members[:1],
            tasks=(*scene.tasks[:3], earlier), support_settings=settings), allow_partial=True)
        self.assertEqual({'main'}, {a.task_id for a in result.assignments})

    def test_fixed_ordinary_work_and_manual_reversal_still_obey_hard_contract(self):
        scene = support_priority_scene()
        fixed = replace(scene, members=scene.members[:1], tasks=(
            replace(scene.tasks[0], locked_member_ids=('a',)), *scene.tasks[1:]))
        self.assertEqual({'early-1', 'early-2'}, {a.task_id for a in solve(fixed, allow_partial=True).assignments})
        manual = (Assignment('early-1', 'a'), Assignment('early-2', 'a'))
        self.assertFalse([i for i in validate_schedule(scene, manual)
                          if i.code != 'coverage_shortfall' and i.severity == 'error'])

    def test_shared_support_is_one_position_and_independent_night_can_reuse_person(self):
        scene = support_priority_scene()
        shared = replace(scene.tasks[2], covered_flight_ids=('CX', 'KE'))
        night = Flight('N', 'AK151', scene.service_date, 1385, 1445)
        night_task = replace(scene.tasks[0], id='night', flight_id='N', start=1385, end=1445)
        result = solve(replace(scene, members=scene.members[:1], flights=(*scene.flights, night),
            tasks=(shared, scene.tasks[0], night_task)), allow_partial=True)
        self.assertEqual({'main', 'night'}, {a.task_id for a in result.assignments})


class SupportCoverageWorkflowTests(unittest.TestCase):
    def test_unfixed_configuration_excel_empty_database_restart_solve_and_export(self):
        root = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory(dir=root / '.tmp', prefix='support-priority-') as folder:
            work = Workbench(Path(folder) / 'source.db')
            config = support_priority_configuration()
            state = work.execute(work.snapshot()['revision'], 'import-complete-configuration', config)
            for role in state['configuration']['roleConfigs']:
                if role['roleName'] not in config['day']['roleNames']:
                    state = work.execute(state['revision'], 'save-role', {'roleName': role['roleName'], 'requiredCount': 0})
            settings = {**state['balanceSettings'], 'coverageRoleOrder': ['登机核验', '接机2']}
            state = work.execute(state['revision'], 'update-balance-settings', {'balanceSettings': settings})
            data = import_complete_configuration(work.export_complete_configuration())
            target = Workbench(Path(folder) / 'target.db')
            target.execute(target.snapshot()['revision'], 'import-complete-configuration', data)
            target = Workbench(Path(folder) / 'target.db')
            state = target.snapshot()
            self.assertTrue(state['supportMode'])
            self.assertEqual(settings['coverageRoleOrder'], state['balanceSettings']['coverageRoleOrder'])
            state = target.execute(state['revision'], 'solve', {}, state['selectedPlanId'])
            pid = state['selectedPlanId']
            plan = state['plans'][pid]
            support_task = next(t for t in plan['schedule']['tasks'] if t['roleId'] == '登机核验')
            self.assertFalse(any(a['taskId'] == support_task['id'] for a in plan['draft']), '未手选的支援岗不再自动填人')
            member_id = next(p['id'] for p in state['people'] if p['name'] == '黄潇蒙')
            state = target.execute(state['revision'], 'edit-slot', dict(taskId=support_task['id'], slot=0, memberId=member_id), pid)
            state = target.execute(state['revision'], 'solve', {}, pid)
            plan = state['plans'][pid]
            roles = {t['id']: (t['flightId'], t['roleId']) for t in plan['schedule']['tasks']}
            staffed = [roles[a['taskId']][1] for a in plan['draft']]
            self.assertEqual(['登机核验'], staffed)
            self.assertFalse(any(t['lockedMemberIds'] for t in plan['schedule']['tasks']))
            book = load_workbook(BytesIO(target.export(pid, view='current')))
            self.assertIn('黄潇蒙', str(list(book[book.sheetnames[0]].values)))
            state = target.execute(state['revision'], 'adopt', {}, pid)
            formal = deepcopy(target.backup()['state']['plans'][pid]['adopted'])
            state = target.execute(state['revision'], 'set-support-mode', {'enabled': False})
            target.execute(state['revision'], 'solve', {}, pid)
            self.assertEqual(formal, target.backup()['state']['plans'][pid]['adopted'])
