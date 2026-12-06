import base64
import json
from copy import deepcopy
from pathlib import Path
import unittest

from gate_schedule.browser_runtime import BrowserStore, request_sync, validate_cloud_documents
from gate_schedule.cloud_access import hydrate_documents
from gate_schedule.group_workspaces import GroupWorkspaces
from tests.test_balance_configuration import configuration


class CloudGroupAccessTests(unittest.TestCase):
    def setUp(self):
        store = BrowserStore()
        groups = GroupWorkspaces(Path('unused'), store=store)
        groups.initialize()
        for group in ('A', 'B'):
            w = groups.workbench(group)
            w.execute(w.snapshot()['revision'], 'import-complete-configuration', configuration())
        root = store.documents['group-workspaces-v1']
        self.access = {'admin': False, 'groups': ['A']}
        partial = {'group-workspaces-v1': {**root, 'groups': {'A': root['groups']['A']}}}
        self.documents = hydrate_documents(partial, self.access)
        validate_cloud_documents(self.documents)

    def call(self, url, method='GET', payload=None, binary=False):
        raw = request_sync(json.dumps({'url': url, 'method': method, 'documents': self.documents,
            'access': self.access, 'headers': {'X-Gate-Rule-Schema': 'flight-role-v2'},
            'body': base64.b64encode(payload if isinstance(payload, bytes) else json.dumps(payload).encode()).decode() if payload else ''}))
        result = json.loads(raw)
        response = result['response']
        content = base64.b64decode(response['body'])
        return response['status'], content if binary else json.loads(content), result['documents']

    def test_only_own_group_visible_and_foreign_routes_rejected(self):
        status, info, _ = self.call('/api/groups')
        self.assertEqual(status, 200)
        self.assertEqual(info['groups'], [{'id': 'A', 'name': 'A组'}])
        self.assertEqual(self.call('/api/groups/B/workspace')[0], 403)
        self.assertEqual(self.call('/api/groups/B/workspace/command', 'POST', {})[0], 403)
        self.assertEqual(self.call('/api/groups/select', 'POST', {'groupId': 'B'})[0], 422)
        self.assertEqual(self.documents['group-workspaces-v1']['groups']['B']['people'], [])

    def test_cross_group_copy_does_not_read_placeholder_or_bypass_permissions(self):
        status, sources, after = self.call('/api/groups/A/workspace/role-copy-sources')
        self.assertEqual(200, status)
        self.assertEqual({'groups': []}, sources)
        self.assertEqual(self.documents, after)
        state = self.documents['group-workspaces-v1']['groups']['A']
        flight = state['flightLibrary'][0]['flightNo']
        status, _, after = self.call('/api/groups/A/workspace/command', 'POST', {
            'expectedRevision': state['revision'], 'action': 'copy-other-group-flight-roles',
            'payload': {'sourceGroup': 'B', 'sourceNo': flight, 'targetNo': flight, 'expectedSourceRevision': 0}})
        self.assertIn(status, (409, 422))
        self.assertEqual(self.documents, after)

    def test_backup_is_single_group_and_template_cannot_indirectly_write_b(self):
        status, backup, _ = self.call('/api/groups/A/workspace/backup')
        self.assertEqual(status, 200)
        self.assertEqual(backup['formatVersion'], 2)
        self.assertEqual(backup['state']['people'], self.documents['group-workspaces-v1']['groups']['A']['people'])
        state = self.documents['group-workspaces-v1']['groups']['A']
        flight = state['flightLibrary'][0]
        status, error, after = self.call('/api/groups/A/workspace/command', 'POST', {
            'expectedRevision': state['revision'], 'action': 'edit-flight-template',
            'payload': {'originalFlightNo': flight['flightNo'], 'flightNo': 'NEW123',
                        'windowStart': flight['windowStart'], 'windowEnd': flight['windowEnd']}})
        self.assertEqual(status, 422, error)
        self.assertIn('管理员', error['detail'])
        self.assertEqual(after, self.documents)

    def test_own_edit_preserves_shared_and_other_group(self):
        state = self.documents['group-workspaces-v1']['groups']['A']
        person = state['people'][0]
        status, result, after = self.call('/api/groups/A/workspace/command', 'POST', {
            'expectedRevision': state['revision'], 'action': 'save-person',
            'payload': {**person, 'name': '本组改名'}})
        self.assertEqual(status, 200, result)
        self.assertEqual(after['group-workspaces-v1']['groups']['B'], self.documents['group-workspaces-v1']['groups']['B'])
        self.assertEqual(after['group-workspaces-v1']['shared'], self.documents['group-workspaces-v1']['shared'])

    def test_configuration_export_import_and_restart_remain_single_group(self):
        from gate_schedule.excel_io import import_complete_configuration
        before = deepcopy(self.documents['group-workspaces-v1'])
        status, content, _ = self.call('/api/groups/A/workspace/configuration/export', binary=True)
        self.assertEqual(status, 200)
        decoded = import_complete_configuration(content)
        self.assertNotIn('groupTransfer', decoded)
        status, preview, _ = self.call('/api/groups/A/workspace/configuration/preview', 'POST', content)
        self.assertEqual(status, 200, preview)
        status, result, after = self.call('/api/groups/A/workspace/command', 'POST', {
            'expectedRevision': preview['expectedRevision'], 'action': 'import-complete-configuration',
            'payload': preview['payload']})
        self.assertEqual(status, 200, result)
        self.documents = after  # Next request reconstructs runtime from saved documents.
        status, state, _ = self.call('/api/groups/A/workspace')
        self.assertEqual(status, 200)
        self.assertEqual(len(state['people']), len(before['groups']['A']['people']))
        for old, new in zip(before['groups']['A']['people'], state['people']):
            self.assertEqual(old, {key: new[key] for key in old})
        plans = after['group-workspaces-v1']['groups']['A']['plans']
        self.assertEqual(set(plans), set(before['groups']['A']['plans']))
        for identity, old in before['groups']['A']['plans'].items():
            # The existing Excel importer refreshes current-day raw headers and
            # template fingerprints. Adopted history and all other state stay.
            for key in old.keys() - {'day', 'templateBaseline'}:
                self.assertEqual(plans[identity][key], old[key], key)
            self.assertEqual(plans[identity]['day']['roster'], old['day']['roster'])
            fields = ('id', 'flightNo', 'windowStart', 'windowEnd')
            self.assertEqual([[f[k] for k in fields] for f in plans[identity]['day']['flights']],
                             [[f[k] for k in fields] for f in old['day']['flights']])
        self.assertEqual(after['group-workspaces-v1']['groups']['B'], before['groups']['B'])
        self.assertEqual(after['group-workspaces-v1']['shared'], before['shared'])
        forbidden = deepcopy(preview['payload'])
        forbidden['groupTransfer'] = {'formatVersion': 1}
        status, _, rejected = self.call('/api/groups/A/workspace/command', 'POST', {
            'expectedRevision': state['revision'], 'action': 'import-complete-configuration', 'payload': forbidden})
        self.assertEqual(status, 422)
        self.assertEqual(rejected, after)

    def test_single_group_restore_and_reject_all_group_or_shared_changes(self):
        _, backup, _ = self.call('/api/groups/A/workspace/backup')
        original = deepcopy(self.documents)
        person = original['group-workspaces-v1']['groups']['A']['people'][0]
        _, _, self.documents = self.call('/api/groups/A/workspace/command', 'POST', {
            'expectedRevision': backup['state']['revision'], 'action': 'save-person',
            'payload': {**person, 'name': '恢复前改名'}})
        status, preview, _ = self.call('/api/groups/A/workspace/data/preview', 'POST', json.dumps(backup).encode())
        self.assertEqual(status, 200, preview)
        status, restored, after = self.call('/api/groups/A/workspace/restore?expectedRevision='+str(preview['expectedRevision']), 'POST', json.dumps(backup).encode())
        self.assertEqual(status, 200, restored)
        self.assertEqual(restored['people'][0]['name'], person['name'])
        self.assertEqual(after['group-workspaces-v1']['groups']['B'], original['group-workspaces-v1']['groups']['B'])
        self.documents = after
        status, _, rejected = self.call('/api/groups/A/workspace/data/preview', 'POST', json.dumps(original['group-workspaces-v1']).encode())
        self.assertEqual(status, 422)
        self.assertEqual(rejected, after)
        # A single-group backup is also forbidden if it would change shared templates.
        backup['state']['flightLibrary'][0]['windowStart'] = '01:00'
        revision = after['group-workspaces-v1']['groups']['A']['revision']
        status, _, rejected = self.call('/api/groups/A/workspace/restore?expectedRevision='+str(revision), 'POST', json.dumps(backup).encode())
        self.assertEqual(status, 422)
        self.assertEqual(rejected, after)


if __name__ == '__main__':
    unittest.main()
