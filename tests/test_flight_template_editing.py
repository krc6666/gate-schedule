from tests.current_schedule_assertions import archives
from copy import deepcopy
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from gate_schedule.workbench import Workbench
from gate_schedule.group_workspaces import GroupWorkspaces
from gate_schedule.excel_io import import_complete_configuration
from tests.test_balance_configuration import configuration
from tests.test_flight_timings import timing


ROOT = Path(__file__).resolve().parents[1]


class FlightTemplateEditingTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(dir=ROOT / '.tmp', prefix='flight-edit-')
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'state.sqlite3'
        self.w = Workbench(self.path)
        self.w.execute(0, 'import-complete-configuration', configuration())

    def command(self, action, payload, w=None):
        w = w or self.w
        return w.execute(w.snapshot()['revision'], action, payload)

    def edit(self, **changes):
        return dict(originalFlightNo='A100', flightNo='AE123', windowStart='15:00', windowEnd='16:00', **changes)

    def references(self):
        backup = self.w.backup()
        s = backup['state']
        role = '登机主验'
        s['configuration']['roleConfigs'][0]['flightTimings'] = {'A100': timing(20)}
        s['weeklyFlightPresets'] = {'1': [dict(flightNo='A100', windowStart='10:00', windowEnd='11:00')]}
        s['handoffPreferences'] = [dict(flightNo='A100', arrivalRole=role, boardingRoles=[], enabled=False)]
        s['workRules'] = dict(
            pairs=[dict(flightNo='A100', firstRole=role, secondRole='接机1', scope='same-flight', mode='separate')],
            baggage=[dict(flightNo='A100', position=1, targetRoles=[role], enabled=True)],
            separationGroups=[dict(id='x', name='分人', flightNo='A100', roles=[role, '接机1'], enabled=True)],
            forbiddenHandoffs=[dict(flightNo='A100', sourceRole=role, targets=[dict(role='接机1', flightScope='same-flight')], enabled=True)])
        s['balanceSettings']['priorityFlightRoles'] = [dict(flightNo='A100', roleName=role)]
        s['balanceSettings']['priorityAdjustments'] = [dict(month='2026-08', memberId='stable-a', flightNo='A100', roleName=role, delta=3)]
        s['dutyRoster']['eveningPreferences'] = [dict(flightNo='a100', roleName='', enabled=True)]
        s['relaxedShiftSettings'].update(lateFlightNos=['A100'], statisticsFlightNos=['A100'])
        self.w.restore(self.w.snapshot()['revision'], backup)

    def test_create_is_strict_and_new_day_uses_template(self):
        s = self.command('create-flight-template', dict(flightNo=' AE ', windowStart='20:00', windowEnd='次日01:00'))
        self.assertEqual('AE', s['flightLibrary'][-1]['flightNo'])
        s = self.command('new-plan', dict(serviceDate='2026-08-21', flightNos=['AE']))
        day = s['plans'][s['selectedPlanId']]['day']
        self.assertEqual(['AE'], [f['flightNo'] for f in day['flights']])
        self.assertEqual('次日01:00', day['flights'][0]['windowEnd'])

    def test_rename_preserves_template_references_and_all_saved_plans(self):
        self.references()
        before = self.w.backup()['state']
        s = self.command('edit-flight-template', self.edit())
        old = next(f for f in before['flightLibrary'] if f['flightNo'] == 'A100')
        new = next(f for f in s['flightLibrary'] if f['flightNo'] == 'AE123')
        self.assertEqual({**old, 'flightNo': 'AE123', 'windowStart': '15:00', 'windowEnd': '16:00', 'previousFlightNos': ['A100']}, new)
        self.assertNotIn('A100', [f['flightNo'] for f in s['flightLibrary']])
        self.assertEqual(archives(before['plans']), archives(self.w.backup()['state']['plans']))
        self.assertEqual([dict(flightNo='AE123', windowStart='15:00', windowEnd='16:00')], s['weeklyFlightPresets']['1'])
        self.assertEqual({'AE123': timing(20)}, s['configuration']['roleConfigs'][0]['flightTimings'])
        for key in ('pairs', 'baggage', 'separationGroups', 'forbiddenHandoffs'):
            self.assertEqual('AE123', s['workRules'][key][0]['flightNo'])
        for rows in (s['handoffPreferences'], s['balanceSettings']['priorityFlightRoles'],
                     s['balanceSettings']['priorityAdjustments'], s['dutyRoster']['eveningPreferences']):
            self.assertEqual('AE123', rows[0]['flightNo'])
        self.assertEqual(['AE123'], s['relaxedShiftSettings']['lateFlightNos'])
        self.assertEqual(['AE123'], s['relaxedShiftSettings']['statisticsFlightNos'])

    def test_invalid_create_edit_and_stale_revision_are_atomic(self):
        before = self.w.backup()
        payloads = [dict(flightNo=n, windowStart='15:00', windowEnd='16:00') for n in ('', '  ', 'A100', 'a100', None)]
        for payload in payloads:
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                self.command('create-flight-template', payload)
            self.assertEqual(before, self.w.backup())
        for change in (dict(flightNo='B200'), dict(flightNo='b200'), dict(originalFlightNo='missing'),
                       dict(windowEnd='14:00'), dict(windowStart='bad'), dict(flightNo='')):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.command('edit-flight-template', {**self.edit(), **change})
            self.assertEqual(before, self.w.backup())
        with self.assertRaises(ValueError):
            self.w.execute(0, 'edit-flight-template', self.edit())
        self.assertEqual(before, self.w.backup())

    def test_group_rename_keeps_each_groups_roles_and_references_in_one_commit(self):
        self.references()
        groups = GroupWorkspaces(self.path)
        groups.initialize()
        a, b = groups.workbench('A'), groups.workbench('B')
        self.command('save-flight-template', dict(flightNo='A100', roles=[dict(roleName='登机主验', requiredCount=3, supportRole=True)]), b)
        self.command('save-duty-settings', {**b.snapshot()['dutyRoster'], 'eveningPreferences': [dict(flightNo='A100', roleName='', enabled=True)]}, b)
        before_a, before_b = a.backup()['state'], b.backup()['state']
        self.command('edit-flight-template', self.edit(), a)
        for w, before in ((a, before_a), (b, before_b)):
            s = w.snapshot()
            self.assertEqual(archives(before['plans']), archives(w.backup()['state']['plans']))
            self.assertEqual(next(f for f in before['flightLibrary'] if f['flightNo'] == 'A100')['roles'],
                             next(f for f in s['flightLibrary'] if f['flightNo'] == 'AE123')['roles'])
            self.assertEqual('AE123', s['dutyRoster']['eveningPreferences'][0]['flightNo'])
            self.assertEqual({'AE123': timing(20)}, s['configuration']['roleConfigs'][0]['flightTimings'])
        restored = GroupWorkspaces(self.path)
        self.assertEqual(a.backup(), restored.workbench('A').backup())
        self.assertEqual(b.backup(), restored.workbench('B').backup())

    def test_other_group_reference_collision_and_disk_failure_roll_back_both(self):
        self.references()
        backup = self.w.backup()
        backup['state']['configuration']['roleConfigs'][0]['flightTimings']['AE123'] = timing(30)
        self.w.restore(self.w.snapshot()['revision'], backup)
        groups = GroupWorkspaces(self.path)
        groups.initialize()
        a, b = groups.workbench('A'), groups.workbench('B')
        # Remove target conflict only in A; the other group's conflict must still abort A.
        conf = deepcopy(a.snapshot()['configuration'])
        del conf['roleConfigs'][0]['flightTimings']['AE123']
        self.command('save-config', conf, a)
        before = groups.backup()
        with self.assertRaisesRegex(ValueError, '冲突|已存在|重复'):
            self.command('edit-flight-template', self.edit(), a)
        self.assertEqual(before, groups.backup())
        with patch.object(groups.store, 'compare_and_save', side_effect=OSError('disk full')):
            with self.assertRaises(OSError):
                self.command('create-flight-template', dict(flightNo='NEW', windowStart='17:00', windowEnd='18:00'), a)
        self.assertEqual(before, groups.backup())

    def test_excel_empty_database_roundtrip_and_reopen(self):
        self.references()
        self.command('edit-flight-template', self.edit())
        payload = import_complete_configuration(self.w.export_complete_configuration())
        other = Workbench(self.path.parent / 'other.sqlite3')
        self.command('import-complete-configuration', payload, other)
        s = Workbench(self.path.parent / 'other.sqlite3').snapshot()
        self.assertNotIn('A100', [f['flightNo'] for f in s['flightLibrary']])
        self.assertEqual('AE123', s['weeklyFlightPresets']['1'][0]['flightNo'])
        self.assertEqual({'AE123': timing(20)}, s['configuration']['roleConfigs'][0]['flightTimings'])

    def test_time_only_case_only_and_nullable_override(self):
        self.references()
        before = self.w.backup()
        self.command('edit-flight-template', {**self.edit(), 'flightNo': 'A100'})
        s = self.w.snapshot()
        self.assertEqual('15:00', s['weeklyFlightPresets']['1'][0]['windowStart'])
        self.assertEqual({'A100': timing(20)}, s['configuration']['roleConfigs'][0]['flightTimings'])
        self.assertEqual(archives(before['state']['plans']), archives(self.w.backup()['state']['plans']))
        self.command('edit-flight-template', {**self.edit(), 'flightNo': 'a100'})
        self.assertEqual({'A100': timing(20)}, self.w.snapshot()['configuration']['roleConfigs'][0]['flightTimings'])
        backup = self.w.backup()
        backup['state']['configuration']['roleConfigs'][0]['flightTimings'] = None
        self.w.restore(self.w.snapshot()['revision'], backup)
        self.command('edit-flight-template', {**self.edit(), 'originalFlightNo': 'a100'})
        self.assertIsNone(self.w.snapshot()['configuration']['roleConfigs'][0]['flightTimings'])

    def test_global_series_and_history_text_are_not_rewritten(self):
        self.references()
        backup = self.w.backup()
        row = backup['state']['handoffPreferences'][0]
        backup['state']['handoffPreferences'].extend([{**row, 'flightNo': '*'}, {**row, 'flightNo': 'A*'}])
        self.w.restore(self.w.snapshot()['revision'], backup)
        self.command('edit-flight-template', self.edit())
        self.assertEqual(['AE123', '*', 'A*'], [r['flightNo'] for r in self.w.snapshot()['handoffPreferences']])

    def test_duplicate_longterm_references_reject_without_overwriting(self):
        self.references()
        clean = self.w.backup()
        paths = [('handoffPreferences',), ('weeklyFlightPresets', '1'),
                 ('balanceSettings', 'priorityFlightRoles'), ('balanceSettings', 'priorityAdjustments'),
                 ('dutyRoster', 'eveningPreferences'), ('relaxedShiftSettings', 'lateFlightNos'),
                 ('relaxedShiftSettings', 'statisticsFlightNos'),
                 *(('workRules', key) for key in ('pairs', 'baggage', 'separationGroups', 'forbiddenHandoffs'))]
        for path in paths:
            with self.subTest(path=path):
                backup = deepcopy(clean)
                rows = backup['state']
                for key in path:
                    rows = rows[key]
                rows.append({**rows[0], 'flightNo': 'AE123'} if isinstance(rows[0], dict) else 'AE123')
                self.w.restore(self.w.snapshot()['revision'], backup)
                before = self.w.backup()
                with self.assertRaisesRegex(ValueError, '重复|冲突'):
                    self.command('edit-flight-template', self.edit())
                self.assertEqual(before, self.w.backup())

    def test_rename_disk_failure_and_group_race_are_atomic(self):
        self.references()
        before = self.w.backup()
        with patch.object(self.w.store, 'compare_and_save', side_effect=OSError('disk full')):
            with self.assertRaises(OSError):
                self.command('edit-flight-template', self.edit())
        self.assertEqual(before, self.w.backup())
        groups = GroupWorkspaces(self.path)
        groups.initialize()
        a, b = groups.workbench('A'), groups.workbench('B')
        save = groups.store.compare_and_save
        raced = False

        def race(key, revision, document):
            nonlocal raced
            if not raced:
                raced = True
                self.command('save-flight-template', dict(flightNo='A100', roles=[dict(roleName='登机主验', requiredCount=4)]), b)
            save(key, revision, document)

        with patch.object(groups.store, 'compare_and_save', side_effect=race):
            self.command('edit-flight-template', self.edit(), a)
        self.assertEqual(4, next(f for f in b.snapshot()['flightLibrary'] if f['flightNo'] == 'AE123')['roles'][0]['requiredCount'])
        self.assertEqual(archives(before['state']['plans']), archives(a.backup()['state']['plans']))


if __name__ == '__main__':
    unittest.main()
