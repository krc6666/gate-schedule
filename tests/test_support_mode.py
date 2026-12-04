from dataclasses import replace
from copy import deepcopy
from pathlib import Path
from io import BytesIO
from unittest.mock import patch
import tempfile
import unittest

from gate_schedule.domain import Assignment, Flight, Member, Rotation, Scenario, Task, support_configuration, task_pair_conflict
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.manual_editing import candidate_options
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench
from gate_schedule.excel_io import import_complete_configuration
from openpyxl import load_workbook


def support_configuration_fixture():
    from tests.test_flexible_task_release import release_configuration
    payload = release_configuration()
    day = payload['day']
    payload['supportMode'] = False
    payload['flightLibrary'] = [dict(
        flightNo=f['flightNo'], windowStart=f['windowStart'], windowEnd=f['windowEnd'], roleNames=day['roleNames'],
        roles=[dict(roleName=c['roleName'], requiredCount=c['requiredCountOverride'],
                    workModeOverride='arrival', exclusiveSameFlight=False,
                    supportRole=c['roleName'] == '接机1' and f['id'] == '0')
               for c in day['cells'] if c['flightId'] == f['id']]) for f in day['flights']]
    next(c for c in day['cells'] if c['flightId'] == '0' and c['roleName'] == '接机1')['fixedMemberNames'] = ['甲']
    return payload


def support_scene(enabled=True, same_flight_handoffs=False):
    flights = tuple(Flight(name, name, '2026-08-26', start, end)
                    for name, start, end in [('A', 600, 660), ('B', 630, 720),
                                             ('C', 690, 750), ('D', 1380, 1450)])
    tasks = tuple(Task(f't{f.id}', f.id, '接机1' if f.id == 'A' else '普通岗',
                       f.window_start, f.window_end, 1, 'mobile', timing_mode='phase',
                       locked_member_ids=('m',) if f.id == 'A' else ()) for f in flights)
    scene = Scenario('2026-08-26', flights, (Member('m', '甲', frozenset(('接机1', '普通岗')), 0),),
                     tasks, release_policy='task', flexible_task_release=True)
    return scenario_from_dict({**scenario_to_dict(scene), 'supportSettings': {
        'enabled': enabled, 'roles': [{'flightNo': 'A', 'roleName': '接机1'}], 'allowSameFlightHandoffs': same_flight_handoffs}})


def ke_support_configuration_fixture():
    """Minimal screenshot-shaped input, not a copy of the owner's live data."""
    from tests.test_flexible_task_release import release_configuration
    payload = release_configuration()
    day = payload['day']
    day.update(serviceDate='2026-12-06', roleNames=['接机2', '登机核验'], roster=['黄潇蒙'])
    day['flights'] = [dict(id='0', flightNo='CX937', windowStart='10:15', windowEnd='11:45'),
                      dict(id='2', flightNo='KE0166', windowStart='11:35', windowEnd='12:50')]
    day['roleConfigs'] = [r for r in day['roleConfigs'] if r['roleName'] in day['roleNames']]
    day['memberConfigs'] = [dict(memberName='黄潇蒙', eligibleRoleNames=day['roleNames'])]
    day['memberAvailability'] = [dict(memberName='黄潇蒙', participating=True, availableFrom=None, availableUntil=None)]
    day['cells'] = [dict(id=f"{f['id']}-{role}", flightId=f['id'], flightNo=f['flightNo'], roleName=role,
        requiredCountOverride=int(f['id'] == '2'), rawValue='', internalNames=[], externalLabels=[], semantics='empty',
        fixedMemberNames=['黄潇蒙'] if f['id'] == '2' and role == '登机核验' else [])
        for f in day['flights'] for role in day['roleNames']]
    payload['supportMode'] = True
    payload['flightLibrary'] = [dict(flightNo=f['flightNo'], windowStart=f['windowStart'], windowEnd=f['windowEnd'],
        roleNames=day['roleNames'], roles=[dict(roleName=role, requiredCount=int(f['id'] == '2'),
            exclusiveSameFlight=False, supportRole=f['id'] == '2' and role == '登机核验') for role in day['roleNames']])
        for f in day['flights']]
    return payload


class SupportModeTests(unittest.TestCase):
    def test_new_schedule_support_blocks_ke_arrival_then_same_flight_recheck(self):
        scene = support_scene()
        flights = (replace(scene.flights[0], flight_no='KE0166'), *scene.flights[1:])
        support = replace(scene.tasks[0], role_id='登机核验')
        arrival = replace(support, id='arrival', role_id='接机2', locked_member_ids=())
        member = replace(scene.members[0], eligible_role_ids=frozenset(('登机核验', '接机2', '普通岗')))
        settings = support_configuration(True, [{'flightNo': 'KE0166', 'roleNames': ['登机核验'],
            'roles': [{'roleName': '登机核验', 'supportRole': True}]}])
        scene = replace(scene, flights=flights, members=(member,),
                        tasks=(support, arrival, scene.tasks[3]), support_settings=settings)
        for first, second in ((support, arrival), (arrival, support)):
            with self.subTest(first=first.id):
                conflict = task_pair_conflict(scene, first, second)
                self.assertIsNotNone(conflict, 'KE支援核验不能再兼任同班接机2')
                self.assertEqual('support_group_exclusive', conflict[0])
        result = solve(scene, allow_partial=True)
        self.assertEqual({Assignment(support.id, 'm'), Assignment('tD', 'm')}, set(result.assignments))
        self.assertFalse(any(i.code == 'support_group_exclusive' for i in validate_schedule(scene, result.assignments)))
        broken = (*result.assignments, Assignment(arrival.id, 'm'))
        self.assertIn('support_group_exclusive', {i.code for i in validate_schedule(scene, broken)})
        self.assertFalse(candidate_options(scene, result.assignments, arrival.id)[0]['available'])
        self.assertFalse(candidate_options(scene, (Assignment(arrival.id, 'm'),), support.id)[0]['available'])
        both = replace(scene, support_settings={**settings, 'roles': [*settings['roles'],
            {'flightNo': 'KE0166', 'roleName': '接机2'}]})
        self.assertEqual('support_group_exclusive', task_pair_conflict(both, support, arrival)[0])
        self.assertEqual(2, len(solve(both, allow_partial=True).assignments))
        disabled = replace(scene, support_settings={**settings, 'enabled': False})
        self.assertEqual(3, len(solve(disabled).assignments))

    def test_transitive_overlap_blocks_other_jobs_but_independent_night_group_allowed(self):
        scene = support_scene()
        self.assertEqual('support_group_exclusive', task_pair_conflict(scene, scene.tasks[0], scene.tasks[2])[0])
        self.assertIsNone(task_pair_conflict(scene, scene.tasks[0], scene.tasks[3]))
        result = solve(scene, allow_partial=True)
        self.assertIn(result.status, ('OPTIMAL', 'FEASIBLE'))
        self.assertEqual({Assignment('tA', 'm'), Assignment('tD', 'm')}, set(result.assignments))
        broken = (*result.assignments, Assignment('tC', 'm'))
        self.assertTrue(any(i.code == 'support_group_exclusive' for i in validate_schedule(scene, broken)))
        option = candidate_options(scene, result.assignments, 'tC')[0]
        self.assertFalse(option['available'])

    def test_mode_off_restores_flow_and_keeps_role_selection(self):
        scene = support_scene(False)
        self.assertIsNone(task_pair_conflict(scene, scene.tasks[0], scene.tasks[2]))
        self.assertEqual(4, len(solve(scene).assignments))
        self.assertEqual([{'flightNo': 'A', 'roleName': '接机1'}], scenario_to_dict(scene)['supportSettings']['roles'])

    def test_legacy_true_snapshot_allows_same_flight_handoffs_but_cross_flight_still_blocked(self):
        scene = support_scene(same_flight_handoffs=True)
        other = replace(scene.tasks[0], id='other', role_id='普通岗', locked_member_ids=())
        for a, b in [(scene.tasks[0], other), (other, scene.tasks[0])]:
            self.assertIsNone(task_pair_conflict(scene, a, b))
        scene = replace(scene, tasks=(*scene.tasks, other))
        result = solve(scene, allow_partial=True)
        self.assertEqual({Assignment('tA','m'),Assignment('other','m'),Assignment('tD','m')},set(result.assignments))
        self.assertTrue(candidate_options(scene, (Assignment('tA','m'),), 'other')[0]['available'])
        self.assertIn('support_group_exclusive', {i.code for i in validate_schedule(scene, (*result.assignments,Assignment('tB','m')))})
        shared = replace(other, covered_flight_ids=('A','B'))
        self.assertEqual('support_group_exclusive',task_pair_conflict(scene,scene.tasks[0],shared)[0])

    def test_same_flight_handoffs_still_obey_dedicated_forbidden_and_duplicate_checks(self):
        scene = support_scene(same_flight_handoffs=True)
        first=scene.tasks[0]
        other=replace(first,id='other',role_id='普通岗',locked_member_ids=())
        self.assertIsNotNone(task_pair_conflict(scene,replace(first,exclusive_same_flight=True),other))
        rules={'pairs':[],'baggage':[],'forbiddenHandoffs':[dict(flightNo='*',sourceRole='接机1',enabled=True,
            targets=[dict(role='普通岗',flightScope='same-flight')])]}
        self.assertEqual('forbidden_handoff',task_pair_conflict(replace(scene,work_rules=rules),first,other)[0])
        self.assertIn('duplicate_assignment',{i.code for i in validate_schedule(scene,(Assignment(first.id,'m'),Assignment(first.id,'m')))})

    def test_old_support_snapshot_keeps_previous_same_flight_contract(self):
        scene = support_scene()
        settings=deepcopy(scene.support_settings);settings.pop('allowSameFlightHandoffs')
        old=replace(scene,support_settings=settings)
        other=replace(scene.tasks[0],id='other',role_id='普通岗',locked_member_ids=())
        self.assertEqual('support_group_exclusive',task_pair_conflict(old,old.tasks[0],other)[0])
        self.assertNotIn('allowSameFlightHandoffs',scenario_to_dict(scenario_from_dict(scenario_to_dict(old)))['supportSettings'])

    def test_touching_flights_do_not_join_the_group_and_shared_task_is_single_work(self):
        scene = support_scene()
        flights = (scene.flights[0], replace(scene.flights[1], window_start=660), *scene.flights[2:])
        scene = replace(scene, flights=flights)
        self.assertIsNone(task_pair_conflict(scene, scene.tasks[0], scene.tasks[2]))
        shared = replace(scene.tasks[0], covered_flight_ids=('A', 'B'))
        scene = replace(scene, tasks=(shared, scene.tasks[3]))
        self.assertFalse(any(i.code == 'support_group_exclusive' for i in validate_schedule(
            scene, (Assignment(shared.id, 'm'), Assignment('tD', 'm')))))

    def test_old_snapshot_remains_disabled_and_invalid_settings_rejected(self):
        data = scenario_to_dict(support_scene())
        data.pop('supportSettings', None)
        self.assertNotIn('supportSettings', scenario_to_dict(scenario_from_dict(data)))
        for settings in ({'enabled': 1, 'roles': []}, {'enabled': True, 'roles': [{'flightNo': 'A', 'roleName': ''}]},
                         {'enabled': True, 'roles': [], 'allowSameFlightHandoffs': '是'}):
            with self.subTest(settings=settings), self.assertRaises(ValueError):
                scenario_from_dict({**deepcopy(data), 'supportSettings': settings})

    def test_shared_baggage_turn_fragments_count_once_but_other_work_still_blocked(self):
        scene = support_scene()
        first = replace(scene.tasks[0], role_id='大件行李拦截', task_kind='rotation', end=630,
                        covered_flight_ids=('A', 'B'))
        second = replace(first, id='fragment', start=630, end=660)
        rotations = (Rotation(first.id, 'pool', 600, 630, 1, ('m',), 0),
                     Rotation(second.id, 'pool', 630, 660, 1, ('m',), 0))
        scene = replace(scene, rotations=rotations, support_settings={
            'enabled': True, 'allowSameFlightHandoffs': False, 'roles': [{'flightNo': 'A', 'roleName': '大件行李拦截'}]})
        self.assertIsNone(task_pair_conflict(scene, first, second))
        self.assertEqual('support_group_exclusive', task_pair_conflict(scene, first, scene.tasks[2])[0])

    def test_cross_day_group_and_explicit_nonflight_occupation(self):
        scene = support_scene()
        scene = replace(scene, flights=(replace(scene.flights[0], window_start=1380, window_end=1450),
                                        replace(scene.flights[1], window_start=1430, window_end=1500),
                                        replace(scene.flights[2], window_start=1480, window_end=1550)))
        other = replace(scene.tasks[2], start=1480, end=1550)
        self.assertEqual('support_group_exclusive', task_pair_conflict(scene, scene.tasks[0], other)[0])
        occupation = replace(other, id='occupation', flight_id=None, task_kind='support')
        self.assertEqual('support_group_exclusive', task_pair_conflict(scene, scene.tasks[0], occupation)[0])


class SupportConfigurationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp', prefix='support-')
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)/'state.db'
        self.wb = Workbench(self.path)
        self.command('import-complete-configuration', support_configuration_fixture())
        for role in self.wb.snapshot()['configuration']['roleConfigs']:
            if role['roleName'] not in support_configuration_fixture()['day']['roleNames']:
                self.command('save-role', {'roleName': role['roleName'], 'requiredCount': 0})

    def command(self, action, payload=None, wb=None):
        wb = wb or self.wb
        state = wb.snapshot()
        return wb.execute(state['revision'], action, payload or {}, state['selectedPlanId'])

    def test_ke_recheck_support_blocks_same_flight_arrival_in_actual_workbench(self):
        target = Workbench(Path(self.temp.name)/'ke.db')
        state = self.command('import-complete-configuration', ke_support_configuration_fixture(), wb=target)
        for role in state['configuration']['roleConfigs']:
            if role['roleName'] not in ('接机2', '登机核验'):
                self.command('save-role', {'roleName': role['roleName'], 'requiredCount': 0}, wb=target)
        state = self.command('solve', wb=target)
        pid = state['selectedPlanId'];plan = state['plans'][pid]
        self.assertEqual(1, len(plan['draft']))
        assigned = {a['taskId'] for a in plan['draft']}
        self.assertEqual(['登机核验'], [t['roleId'] for t in plan['schedule']['tasks'] if t['id'] in assigned])
        arrival = next(t for t in plan['schedule']['tasks'] if t['roleId'] == '接机2')
        member = next(m['id'] for m in state['people'] if m['name'] == '黄潇蒙')
        state = self.command('edit-slot', {'taskId': arrival['id'], 'slot': 0, 'memberId': member}, wb=target)
        self.assertIn('support_group_exclusive', {i['code'] for i in state['plans'][pid]['issues']})
        self.command('set-support-mode', {'enabled': False}, wb=target)
        state = self.command('solve', wb=target)
        self.assertEqual(2, len(state['plans'][pid]['draft']))

    def test_toggle_migration_restart_actual_solve_and_manual_corruption(self):
        state = self.command('solve')
        pid = state['selectedPlanId']
        self.assertEqual(5, len(state['plans'][pid]['draft']))
        self.command('archive-only')
        old_formal = deepcopy(self.wb.snapshot()['plans'][pid]['adopted'])
        state = self.command('set-support-mode', {'enabled': True})
        self.assertTrue(state['plans'][pid]['configurationStatus']['stale'])
        payload = import_complete_configuration(self.wb.export_complete_configuration(pid))
        self.assertTrue(payload['supportMode'])
        self.assertTrue(next(r for r in payload['flightLibrary'][0]['roles'] if r['roleName'] == '接机1')['supportRole'])
        other = Workbench(Path(self.temp.name)/'other.db')
        self.command('import-complete-configuration', payload, wb=other)
        other = Workbench(Path(self.temp.name)/'other.db')
        state = self.command('solve', wb=other)
        target_pid = state['selectedPlanId']
        plan = state['plans'][target_pid]
        self.assertEqual(1, len(plan['draft']))
        self.assertTrue(plan['supportSettings']['enabled'])
        self.assertFalse(plan['supportSettings']['allowSameFlightHandoffs'])
        assigned_flights={t['flightId'] for t in plan['schedule']['tasks'] if any(a['taskId']==t['id'] for a in plan['draft'])}
        self.assertEqual({'CX937'},{f['flightNo'] for f in plan['schedule']['flights'] if f['id'] in assigned_flights})
        self.assertTrue(any(i['code'] == 'coverage_shortfall' for i in plan['issues']))
        member = state['people'][0]['id']
        task = next(t for t in plan['schedule']['tasks'] if t['roleId'] == '接机2')
        state = self.command('edit-slot', {'taskId': task['id'], 'slot': 0, 'memberId': member}, wb=other)
        self.assertTrue(any(i['code'] == 'support_group_exclusive' for i in state['plans'][target_pid]['issues']))
        self.assertEqual(old_formal, state['plans'][pid]['adopted'])
        self.command('set-support-mode', {'enabled': False}, wb=other)
        state = self.command('solve', wb=other)
        self.assertEqual(5, len(state['plans'][target_pid]['draft']))
        self.assertTrue(next(r for r in state['flightLibrary'][0]['roles'] if r['roleName'] == '接机1')['supportRole'])
        restored = Workbench(Path(self.temp.name)/'backup.db')
        restored.restore(0, other.backup())
        self.assertEqual(state['flightLibrary'], restored.snapshot()['flightLibrary'])
        self.assertFalse(restored.snapshot()['supportMode'])

    def test_old_excel_and_old_page_preserve_fields_but_explicit_false_clears(self):
        self.command('set-support-mode', {'enabled': True})
        book = load_workbook(BytesIO(self.wb.export_complete_configuration(self.wb.snapshot()['selectedPlanId'])))
        del book['支援模式']
        book['模板岗位'].delete_cols(8)
        stream = BytesIO(); book.save(stream); book.close()
        old = import_complete_configuration(stream.getvalue())
        self.assertNotIn('supportMode', old)
        state = self.command('import-complete-configuration', old)
        self.assertTrue(state['supportMode'])
        selected = next(r for r in state['flightLibrary'][0]['roles'] if r['roleName'] == '接机1')
        self.assertTrue(selected['supportRole'])
        template = deepcopy(state['flightLibrary'][0])
        for row in template['roles']: row.pop('supportRole', None)
        state = self.command('save-flight-template', template)
        self.assertTrue(next(r for r in state['flightLibrary'][0]['roles'] if r['roleName'] == '接机1')['supportRole'])
        fresh = Workbench(Path(self.temp.name)/'old-fresh.db')
        state = self.command('import-complete-configuration', old, wb=fresh)
        self.assertFalse(state.get('supportMode', False))
        self.assertFalse(any(r.get('supportRole', False) for f in state['flightLibrary'] for r in f['roles']))
        template = deepcopy(self.wb.snapshot()['flightLibrary'][0])
        for row in template['roles']: row['supportRole'] = False
        state = self.command('save-flight-template', template)
        self.assertFalse(any(r.get('supportRole') for r in state['flightLibrary'][0]['roles']))
        before = self.wb.backup()
        with self.assertRaises(ValueError): self.command('set-support-mode', {'enabled': '是'})
        self.assertEqual(before, self.wb.backup())

    def test_preparation_support_mode_applies_atomically_and_missing_field_preserves(self):
        before = self.wb.backup()
        day = deepcopy(self.wb.snapshot()['plans'][self.wb.snapshot()['selectedPlanId']]['day'])
        for action, bad_day, mode in (
                ('prepare-solve', {**day, 'serviceDate': '2026-09-01'}, True),
                ('archive-next', day, True),
                ('prepare-solve', day, '是'),
                ('archive-next', {**day, 'serviceDate': '2026-09-01'}, '是')):
            with self.subTest(action=action, mode=mode):
                with self.assertRaises(ValueError):
                    self.command(action, {'day': bad_day, 'supportMode': mode})
                self.assertEqual(before, self.wb.backup())
        state = self.command('prepare-solve', {'day': day, 'supportMode': True})
        pid = state['selectedPlanId']
        self.assertTrue(state['supportMode'])
        self.assertTrue(state['plans'][pid]['supportSettings']['enabled'])
        self.assertEqual(1, len(state['plans'][pid]['draft']))
        state = self.command('prepare-solve', {'day': day})
        self.assertTrue(state['supportMode'])
        state = self.command('prepare-solve', {'day': day, 'supportMode': False})
        self.assertFalse(state['supportMode'])
        self.assertEqual(5, len(state['plans'][pid]['draft']))

    def test_archive_next_mode_changes_new_schedule_and_preserves_old_snapshot(self):
        state = self.command('solve')
        pid = state['selectedPlanId']
        state = self.command('archive-only')
        formal = deepcopy(state['plans'][pid]['adopted'])
        day = deepcopy(state['plans'][pid]['day'])
        day['serviceDate'] = '2026-09-01'
        state = self.command('archive-next', {'day': day, 'supportMode': True})
        next_plan = state['plans'][state['selectedPlanId']]
        self.assertTrue(state['supportMode'])
        self.assertTrue(next_plan['supportSettings']['enabled'])
        self.assertEqual(1, len(next_plan['draft']))
        self.assertEqual(formal['scenario'], state['plans'][pid]['adopted']['scenario'])
        self.assertEqual(formal['assignments'], state['plans'][pid]['adopted']['assignments'])
        restarted = Workbench(self.path)
        self.assertTrue(restarted.snapshot()['supportMode'])

    def test_legacy_support_formals_keep_true_or_missing_contract_after_strict_replan(self):
        from gate_schedule.manual_editing import issue_data
        self.command('set-support-mode', {'enabled': True})
        def legacy_configuration(*args, **kwargs):
            return {**support_configuration(*args, **kwargs), 'allowSameFlightHandoffs': True}
        with patch('gate_schedule.domain.support_configuration', side_effect=legacy_configuration):
            state=self.command('solve')
        pid=state['selectedPlanId']
        self.assertEqual(2, len(state['plans'][pid]['draft']))
        self.command('archive-only')
        for legacy_value in (True, None):
            with self.subTest(legacy_value=legacy_value):
                backup=deepcopy(self.wb.backup());plan=backup['state']['plans'][pid]
                formal=plan['adopted']
                if legacy_value is None:
                    plan['supportSettings'].pop('allowSameFlightHandoffs')
                    formal['scenario']['supportSettings'].pop('allowSameFlightHandoffs')
                scene=scenario_from_dict(formal['scenario'])
                assignments=tuple(Assignment(a['taskId'],a['memberId']) for a in formal['assignments'])
                formal['issues']=issue_data(scene,validate_schedule(scene,assignments))
                self.assertEqual(legacy_value is None,
                    'support_group_exclusive' in {i['code'] for i in formal['issues']})
                target=Workbench(Path(self.temp.name)/f'old-support-{legacy_value}.db')
                target.restore(0,backup)
                state=self.command('solve',wb=target)
                self.assertEqual(1,len(state['plans'][pid]['draft']))
                self.assertFalse(state['plans'][pid]['supportSettings']['allowSameFlightHandoffs'])
                self.assertEqual(formal,state['plans'][pid]['adopted'])

    def test_copy_and_add_role_keep_support_nature_local_to_selected_flights(self):
        state = self.wb.snapshot()
        source, target, untouched = [f['flightNo'] for f in state['flightLibrary'][:3]]
        state = self.command('copy-flight-roles', {'sourceNo': source, 'targetNos': [target]})
        flags = {f['flightNo']: next(r.get('supportRole', False) for r in f['roles'] if r['roleName'] == '接机1')
                 for f in state['flightLibrary']}
        self.assertTrue(flags[source]); self.assertTrue(flags[target]); self.assertFalse(flags[untouched])
        state = self.command('add-template-role', {'flightNo': source, 'sourceRoleName': '接机1', 'roleName': '支援验证岗'})
        template = next(f for f in state['flightLibrary'] if f['flightNo'] == source)
        self.assertTrue(next(r['supportRole'] for r in template['roles'] if r['roleName'] == '支援验证岗'))


if __name__ == '__main__':
    unittest.main()
