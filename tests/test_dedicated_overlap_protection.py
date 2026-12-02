from dataclasses import replace
from copy import deepcopy
from pathlib import Path
import unittest

from gate_schedule.domain import Assignment, Flight, task_pair_conflict
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.manual_editing import candidate_options
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
import test_dedicated_support_retention as retention
from test_dedicated_support_retention import retention_scene
from test_dedicated_support_threshold import threshold_scene
from gate_schedule.workspace_document import plan_scenario
from gate_schedule.workbench import Workbench
from gate_schedule.excel_io import import_complete_configuration


def protected(scene):
    return scenario_from_dict({**scenario_to_dict(scene), 'dedicatedOverlapProtection': True})


class DedicatedOverlapProtectionTests(unittest.TestCase):
    def test_flight_overlap_blocks_even_when_target_starts_after_source_flight_ends(self):
        old = threshold_scene(2)
        old = replace(old, tasks=(old.tasks[0], replace(old.tasks[1], start=670, end=680)))
        self.assertIsNone(task_pair_conflict(old, *old.tasks))
        scene = protected(old)
        for flexible in (True, False):
            current = replace(scene, flexible_task_release=flexible)
            for tasks in (current.tasks, tuple(reversed(current.tasks))):
                self.assertEqual('dedicated_flight_overlap', task_pair_conflict(current, *tasks)[0])
            legal = (Assignment('a', 'm'),)
            self.assertFalse(candidate_options(current, legal, 'b')[0]['available'])
            broken = (*legal, Assignment('b', 'm'))
            self.assertIn('dedicated_flight_overlap', {i.code for i in validate_schedule(current, broken)})
            result = solve(current, allow_partial=True)
            self.assertEqual(1, len(result.assignments))
            self.assertNotIn('dedicated_flight_overlap', {i.code for i in validate_schedule(current, result.assignments)})
        self.assertTrue(scenario_to_dict(scene)['dedicatedOverlapProtection'])
        self.assertNotIn('dedicatedOverlapProtection', scenario_to_dict(old))

    def test_touching_independent_and_transitive_only_flights_remain_free(self):
        scene = protected(threshold_scene(threshold=3))
        source = scene.tasks[0]
        for target_id, start in (('C', 700), ('D', 800)):
            current = replace(scene, flights=(*scene.flights, Flight('D', 'D', scene.service_date, 660, 900)))
            target = replace(scene.tasks[1], flight_id=target_id, start=start, end=start+10)
            self.assertIsNone(task_pair_conflict(current, source, target))
        midnight = replace(scene, flights=tuple(replace(f, window_start=f.window_start+800, window_end=f.window_end+800) for f in scene.flights),
                           tasks=tuple(replace(t, start=t.start+800, end=t.end+800) for t in scene.tasks))
        self.assertEqual('dedicated_flight_overlap', task_pair_conflict(midnight, *midnight.tasks)[0])

    def test_real_shared_flight_identity_is_checked_and_non_dedicated_is_free(self):
        scene = protected(threshold_scene(2))
        target = replace(scene.tasks[1], flight_id='A', covered_flight_ids=('B',), start=670, end=680)
        self.assertEqual('dedicated_flight_overlap', task_pair_conflict(scene, scene.tasks[0], target)[0])
        mixed = replace(target, role_id='督导', covered_flight_ids=('A', 'B'))
        self.assertEqual('dedicated_flight_overlap', task_pair_conflict(scene, scene.tasks[0], mixed)[0])
        source = replace(scene.tasks[0], exclusive_same_flight=False)
        self.assertIsNone(task_pair_conflict(scene, source, target))

    def test_exception_still_allows_two_out_of_three_and_rejects_all(self):
        scene = protected(retention_scene())
        result = solve(scene, allow_partial=True)
        self.assertEqual(5, len(result.assignments))
        self.assertNotIn('dedicated_support_retention', {i.code for i in validate_schedule(scene, result.assignments)})
        broken = tuple(Assignment(f'{kind}{i}', str(i)) for kind in ('s', 't') for i in range(3))
        self.assertIn('dedicated_support_retention', {i.code for i in validate_schedule(scene, broken)})
        boundary = replace(scene, dedicated_support_threshold=3)
        self.assertEqual('dedicated_flight_overlap', task_pair_conflict(boundary, boundary.tasks[0], boundary.tasks[3])[0])
        # The threshold only waives dedicated flight protection, never actual
        # occupancy, walking time, or the separately maintained support mode.
        overlapping = replace(scene.tasks[3], start=650)
        self.assertEqual('overlap', task_pair_conflict(scene, scene.tasks[0], overlapping)[0])
        self.assertIsNotNone(task_pair_conflict(replace(scene, minimum_transition_minutes=1), scene.tasks[0], scene.tasks[3]))
        support = replace(scene, support_settings=dict(enabled=True, allowSameFlightHandoffs=True,
            roles=[dict(flightNo='A', roleName='专岗0')]))
        self.assertEqual('support_group_exclusive', task_pair_conflict(support, scene.tasks[0], scene.tasks[3])[0])

    def test_invalid_rule_version_is_rejected(self):
        for value in (1, 'true', None):
            with self.assertRaises(ValueError):
                scenario_from_dict({**scenario_to_dict(threshold_scene()), 'dedicatedOverlapProtection': value})


class DedicatedOverlapWorkspaceTests(retention.DedicatedRetentionWorkspaceTests):
    def test_new_current_plan_and_explicit_resolve_use_protection_version(self):
        state = self.wb.snapshot()
        plan = state['plans'][state['selectedPlanId']]
        self.assertTrue(plan['dedicatedOverlapProtection'])
        self.assertTrue(plan_scenario(plan)[0].dedicated_overlap_protection)
        state = self.command('solve')
        plan = state['plans'][state['selectedPlanId']]
        self.assertTrue(plan['dedicatedOverlapProtection'])
        state = self.command('new-plan', dict(serviceDate='2063-08-26', flightNos=['A', 'B', 'C']))
        self.assertTrue(state['plans'][state['selectedPlanId']]['dedicatedOverlapProtection'])

    def test_failed_replan_does_not_partially_upgrade_overlap_protection(self):
        original = self.wb.backup()
        plan = original['state']['plans'][original['state']['selectedPlanId']]
        plan.pop('dedicatedOverlapProtection')
        for person in plan['day']['memberAvailability']:
            person['participating'] = False
        self.wb.restore(original['state']['revision'], original)
        before = self.wb.backup()
        with self.assertRaises(ValueError):
            self.command('solve')
        self.assertEqual(before, self.wb.backup())

    def test_window_protection_manual_archive_migration_restart_and_legacy(self):
        state = self.wb.snapshot()
        self.command('save-rules', dict(configuration=state['configuration'], balanceSettings=state['balanceSettings'],
            preferences=state['handoffPreferences'], dedicatedSupportThreshold=3))
        state = self.command('solve')
        pid = state['selectedPlanId']
        plan = state['plans'][pid]
        self.assertEqual(3, len(plan['draft']))
        scene = plan_scenario(plan)[0]
        target = next(t for t in scene.tasks if t.role_id == '支援')
        member = plan['draft'][0]['memberId']
        self.assertFalse(next(o for o in self.wb.candidates(pid, target.id, 0) if o['id'] == member)['available'])
        broken = self.command('edit-slot', dict(taskId=target.id, slot=0, memberId=member))
        self.assertIn('dedicated_flight_overlap', {i['code'] for i in broken['plans'][pid]['issues']})
        self.command('undo-edit')
        # A historical plan with the previous version still accepts these
        # sequential actual tasks, until an explicit replan adopts the new rule.
        backup = self.wb.backup()
        backup['state']['plans'][pid].pop('dedicatedOverlapProtection')
        self.wb.restore(backup['state']['revision'], backup)
        self.assertFalse(plan_scenario(self.wb.snapshot()['plans'][pid])[0].dedicated_overlap_protection)
        self.command('edit-slot', dict(taskId=target.id, slot=0, memberId=member))
        self.command('archive-only')
        formal = deepcopy(self.wb.snapshot()['plans'][pid]['adopted'])
        self.assertNotIn('dedicatedOverlapProtection', formal['scenario'])
        current = self.command('solve')['plans'][pid]
        self.assertTrue(current['dedicatedOverlapProtection'])
        self.assertEqual(3, len(current['draft']))
        self.assertEqual(formal, current['adopted'])
        self.assertTrue(self.wb.export(pid))
        payload = import_complete_configuration(self.wb.export_complete_configuration())
        migrated = Workbench(Path(self.temp.name)/'overlap-import.db')
        self.command('import-complete-configuration', payload, migrated)
        migrated = Workbench(Path(self.temp.name)/'overlap-import.db')
        migrated_plan = self.command('solve', wb=migrated)['plans'][pid]
        self.assertTrue(migrated_plan['dedicatedOverlapProtection'])
        self.assertEqual(3, len(migrated_plan['draft']))
        self.assertEqual(formal, migrated_plan['adopted'])
        restored = Workbench(Path(self.temp.name)/'overlap-restore.db')
        restored.restore(0, self.wb.backup())
        self.assertTrue(plan_scenario(restored.snapshot()['plans'][pid])[0].dedicated_overlap_protection)
        self.assertEqual(formal, restored.snapshot()['plans'][pid]['adopted'])
        before = self.wb.backup()
        for value in (1, 'true', None):
            invalid = deepcopy(before)
            invalid['state']['plans'][pid]['dedicatedOverlapProtection'] = value
            with self.assertRaises(ValueError):
                self.wb.restore(before['state']['revision'], invalid)
            self.assertEqual(before, self.wb.backup())
