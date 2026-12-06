from copy import deepcopy
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from gate_schedule.group_workspaces import GroupWorkspaces
from gate_schedule.workbench import Workbench
from gate_schedule.server import create_server_app
from gate_schedule.excel_io import import_complete_configuration
from tests.test_balance_configuration import configuration

ROOT = Path(__file__).resolve().parents[1]
ROLE = '登机主验'


class CrossGroupRoleCopyTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(dir=ROOT / '.tmp', prefix='cross-group-copy-')
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'state.sqlite3'
        Workbench(self.path).execute(0, 'import-complete-configuration', configuration())
        self.groups = GroupWorkspaces(self.path)
        self.groups.initialize()
        self.a, self.b = (self.groups.workbench(g) for g in ('A', 'B'))
        config = configuration()
        config['peopleIds'] = {'甲': 'b-a', '乙': 'b-b'}
        config['balanceSettings']['priorityAdjustments'] = []
        self.b.execute(self.b.snapshot()['revision'], 'import-complete-configuration', config)
        self.command(self.a, 'save-flight-template', {'flightNo': 'A100', 'roleNames': [ROLE], 'roles': [
            {'roleName': ROLE, 'requiredCount': 2, 'workModeOverride': 'arrival',
             'exclusiveSameFlight': True, 'supportRole': True, 'qualifiedMemberIds': ['stable-a']}]})
        self.command(self.b, 'save-flight-qualification', {'flightNo': 'A100', 'roleName': ROLE, 'qualifiedMemberIds': ['b-b']})

    def command(self, wb, action, payload):
        return wb.execute(wb.snapshot()['revision'], action, payload)

    def payload(self, source='A', source_no='A100', target_no='A100'):
        return dict(sourceGroup=source, sourceNo=source_no, targetNo=target_no,
                    expectedSourceRevision=self.groups.workbench(source).snapshot()['revision'])

    def copy(self, source='A', target='B', source_no='A100', target_no='A100'):
        return self.groups.copy_flight_roles(target, self.groups.workbench(target).snapshot()['revision'],
                                             self.payload(source, source_no, target_no))

    def test_same_number_copies_settings_preserves_target_qualifications_and_history(self):
        before = self.groups.backup()
        result = self.copy()
        flight = next(f for f in result['flightLibrary'] if f['flightNo'] == 'A100')
        self.assertEqual([ROLE], flight['roleNames'])
        role = flight['roles'][0]
        self.assertEqual((2, 'arrival', True, True, ['b-b']),
                         (role['requiredCount'], role['workModeOverride'], role['exclusiveSameFlight'],
                          role['supportRole'], role['qualifiedMemberIds']))
        after = self.groups.backup()
        self.assertEqual(before['groups']['A'], after['groups']['A'])
        self.assertEqual(before['shared'], after['shared'])
        for key in ('people', 'dutyRoster', 'balanceSettings', 'handoffPreferences'):
            self.assertEqual(before['groups']['B'][key], after['groups']['B'][key], key)
        for plan_id, plan in before['groups']['B']['plans'].items():
            self.assertEqual({k: v for k, v in plan.items() if k != 'templateBaseline'},
                             {k: v for k, v in after['groups']['B']['plans'][plan_id].items() if k != 'templateBaseline'})
        self.assertEqual(before['groups']['B']['flightLibrary'][1], after['groups']['B']['flightLibrary'][1])
        self.command(self.a, 'save-flight-template', {**next(f for f in self.a.snapshot()['flightLibrary'] if f['flightNo'] == 'A100'),
                     'roles': [{'roleName': ROLE, 'requiredCount': 9}]})
        self.assertEqual(2, next(f for f in self.b.snapshot()['flightLibrary'] if f['flightNo'] == 'A100')['roles'][0]['requiredCount'])

    def test_different_number_reverse_and_inherited_values(self):
        self.command(self.a, 'save-role', {'roleName': ROLE, 'requiredCount': 3, 'workMode': 'arrival'})
        self.command(self.a, 'save-flight-template', {'flightNo': 'A100', 'roleNames': [ROLE],
                     'roles': [{'roleName': ROLE, 'requiredCount': None, 'workModeOverride': None}]})
        result = self.copy(target_no='B200')
        flight = next(f for f in result['flightLibrary'] if f['flightNo'] == 'B200')
        self.assertEqual(('12:00', '13:00'), (flight['windowStart'], flight['windowEnd']))
        self.assertEqual((3, 'arrival'), (flight['roles'][0]['requiredCount'], flight['roles'][0]['workModeOverride']))
        self.assertEqual(['b-a', 'b-b'], flight['roles'][0]['qualifiedMemberIds'])
        self.copy('B', 'A', 'B200', 'A100')
        self.assertEqual(['stable-a'], next(f for f in self.a.snapshot()['flightLibrary'] if f['flightNo'] == 'A100')['roles'][0]['qualifiedMemberIds'])

    def test_new_role_added_only_to_selected_flight_and_has_no_people(self):
        self.command(self.a, 'add-template-role', {'flightNo': 'A100', 'roleName': '新增核验', 'sourceRoleName': ROLE})
        result = self.copy()
        flight = next(f for f in result['flightLibrary'] if f['flightNo'] == 'A100')
        self.assertEqual([ROLE, '新增核验'], flight['roleNames'])
        self.assertEqual([], next(r for r in flight['roles'] if r['roleName'] == '新增核验')['qualifiedMemberIds'])
        self.assertNotIn('新增核验', next(f for f in result['flightLibrary'] if f['flightNo'] == 'B200')['roleNames'])

    def test_empty_source_explicit_empty_qualification_and_save_failure(self):
        self.command(self.b, 'save-flight-qualification', {'flightNo': 'A100', 'roleName': ROLE, 'qualifiedMemberIds': []})
        self.copy()
        self.assertEqual([], next(f for f in self.b.snapshot()['flightLibrary'] if f['flightNo'] == 'A100')['roles'][0]['qualifiedMemberIds'])
        before = self.groups.backup()
        with patch.object(self.groups.store, 'compare_and_save', side_effect=OSError('disk full')):
            with self.assertRaises(OSError):
                self.copy(target_no='B200')
        self.assertEqual(before, self.groups.backup())
        self.command(self.a, 'save-flight-template', {'flightNo': 'A100', 'roleNames': [], 'roles': []})
        result = self.copy()
        self.assertEqual([], next(f for f in result['flightLibrary'] if f['flightNo'] == 'A100')['roleNames'])

    def test_invalid_or_stale_source_and_target_are_atomic(self):
        for payload in [dict(self.payload(), sourceGroup='B'), dict(self.payload(), sourceGroup='C'),
                        dict(self.payload(), sourceNo='missing'), dict(self.payload(), targetNo='missing'),
                        dict(self.payload(), expectedSourceRevision=-1),
                        {k: v for k, v in self.payload().items() if k != 'expectedSourceRevision'}]:
            before = self.groups.backup()
            with self.assertRaises(ValueError):
                self.groups.copy_flight_roles('B', self.b.snapshot()['revision'], payload)
            self.assertEqual(before, self.groups.backup())
        before = self.groups.backup()
        with self.assertRaises(ValueError):
            self.groups.copy_flight_roles('B', -1, self.payload())
        self.assertEqual(before, self.groups.backup())

    def test_unconfigured_source_count_cannot_inherit_different_target_count(self):
        self.command(self.a, 'save-role', {'roleName': ROLE, 'requiredCount': None})
        self.command(self.a, 'save-flight-template', {'flightNo': 'A100', 'roleNames': [ROLE],
                     'roles': [{'roleName': ROLE, 'requiredCount': None}]})
        before = self.groups.backup()
        with self.assertRaisesRegex(ValueError, '人数尚未设置'):
            self.copy()
        self.assertEqual(before, self.groups.backup())

    def test_source_race_rejected_and_preference_race_preserved(self):
        original = self.groups.store.compare_and_save
        for race in ('source', 'target', 'preference'):
            raced = False
            def save(key, revision, value):
                nonlocal raced
                if not raced:
                    raced = True
                    if race == 'preference':
                        self.groups.select('B')
                    else:
                        self.command(self.a if race == 'source' else self.b, 'save-person', {'name': '并发' + race})
                return original(key, revision, value)
            before = self.b.backup()
            with patch.object(self.groups.store, 'compare_and_save', side_effect=save):
                if race == 'preference':
                    self.copy()
                else:
                    with self.assertRaises(ValueError):
                        self.copy()
            if race == 'source':
                self.assertEqual(before, self.b.backup())
            if race == 'target':
                self.assertIn('并发target', [p['name'] for p in self.b.snapshot()['people']])
        self.assertEqual('B', self.groups.info()['activeGroupId'])

    def test_excel_empty_import_restart_and_actual_day_refresh(self):
        self.copy()
        data = import_complete_configuration(self.groups.export_configuration('B'))
        other = GroupWorkspaces(self.path.with_name('import.sqlite3'))
        other.initialize()
        preview = other.preview_configuration('B', data)
        other.import_configuration('B', preview['expectedRevision'], preview['payload'])
        reopened = GroupWorkspaces(other.path)
        b = reopened.workbench('B')
        actual = next(f for f in b.snapshot()['flightLibrary'] if f['flightNo'] == 'A100')['roles'][0]
        self.assertEqual((2, True, True), (actual['requiredCount'], actual['exclusiveSameFlight'], actual['supportRole']))
        from gate_schedule.flight_configuration import fill_day
        day = deepcopy(b.snapshot()['plans'][b.snapshot()['selectedPlanId']]['day'])
        day.update(flights=[], cells=[])
        # Exercise the same template application used by day preparation.
        fill_day(b._load(), day, ['A100'])
        cell = next(c for c in day['cells'] if c['flightNo'] == 'A100' and c['roleName'] == ROLE)
        self.assertEqual(2, cell['requiredCountOverride'])
        self.assertEqual(['乙'], cell['qualifiedMemberNames'])
        backup = reopened.backup()
        restored = GroupWorkspaces(self.path.with_name('restore.sqlite3'))
        restored.initialize()
        preview = restored.preview_restore('B', backup)
        restored.restore('B', preview['expectedRevision'], backup, preview['expectedGroupsRevision'])
        self.assertEqual(actual, next(f for f in restored.workbench('B').snapshot()['flightLibrary'] if f['flightNo'] == 'A100')['roles'][0])

    def test_api_separate_action_and_source_list(self):
        static = self.path.parent / 'static'
        static.mkdir()
        (static / 'index.html').write_text('<div></div>', encoding='utf-8')
        with TestClient(create_server_app(static, self.path)) as client:
            response = client.get('/api/groups/B/workspace/role-copy-sources')
            self.assertEqual(200, response.status_code)
            sources = response.json()
            self.assertEqual(['A'], [g['id'] for g in sources['groups']])
            self.assertNotIn('qualifiedMemberIds', response.text)
            response = client.post('/api/groups/B/workspace/command', json={
                'expectedRevision': self.b.snapshot()['revision'], 'action': 'copy-other-group-flight-roles',
                'payload': self.payload()})
            self.assertEqual(200, response.status_code, response.text)
