import unittest
from copy import deepcopy
from pathlib import Path
from gate_schedule.browser_runtime import BrowserStore, validate_cloud_documents
from gate_schedule.group_workspaces import GroupWorkspaces
from gate_schedule.excel_io import import_complete_configuration
from tests.test_cloud_group_access import CloudGroupAccessTests


class ExistingCloudSettingsTests(unittest.TestCase):
    call = CloudGroupAccessTests.call

    def setUp(self):
        CloudGroupAccessTests.setUp(self)
        self.documents['group-workspaces-v1']['groups']['A']['dutyRoster']['monthAnchors'] = {'2026-08': '2026-08-21'}

    def test_saved_month_dates_load_and_readonly_export_without_changes(self):
        validate_cloud_documents(self.documents)
        self.access['canWrite'] = False
        before = deepcopy(self.documents)
        status, value, after = self.call('/api/groups/A/duty-statistics?month=2026-08')
        self.assertEqual(status, 200, value)
        self.assertIn('2026-08-21', [r['date'] for r in value['rows']])
        self.assertNotIn('2026-08-20', [r['date'] for r in value['rows']])
        self.assertEqual(after, before)
        status, content, after = self.call('/api/groups/A/workspace/configuration/export', binary=True)
        self.assertEqual(status, 200)
        payload = import_complete_configuration(content)
        self.assertEqual(payload['dutyRoster']['monthAnchors'], {'2026-08': '2026-08-21'})
        self.assertEqual(after, before)
        store = BrowserStore()
        groups = GroupWorkspaces(Path('unused'), store=store)
        groups.initialize()
        workspace = groups.workbench('A')
        workspace.execute(workspace.snapshot()['revision'], 'import-complete-configuration', payload)
        reopened = GroupWorkspaces(Path('unused'), store=BrowserStore(store.documents)).workbench('A')
        self.assertEqual(reopened.snapshot()['dutyRoster']['monthAnchors'], payload['dutyRoster']['monthAnchors'])
        self.assertIn('2026-08-21', [r['date'] for r in reopened.duty_statistics('2026-08')['rows']])

    def test_old_settings_submission_keeps_saved_month_dates(self):
        current = self.documents['group-workspaces-v1']['groups']['A']
        old = deepcopy(current['dutyRoster']);old.pop('monthAnchors')
        status, value, _ = self.call('/api/groups/A/workspace/command', 'POST', {
            'expectedRevision': current['revision'], 'action': 'save-duty-settings', 'payload': old})
        self.assertEqual(status, 200, value)
        self.assertEqual(value['dutyRoster']['monthAnchors'], current['dutyRoster']['monthAnchors'])

    def test_direct_import_cannot_create_off_date_manual_rows(self):
        before = deepcopy(self.documents)
        current = before['group-workspaces-v1']['groups']['A']
        status, value, after = self.call('/api/groups/A/workspace/command', 'POST', {
            'expectedRevision': current['revision'], 'action': 'import-duty-roster', 'payload': {
                'rows': [{'date': '2026-08-20', 'dutyMemberIds': [None,None], 'standbyMemberIds': [None,None]}]}})
        self.assertNotEqual(status, 200, value)
        self.assertEqual(after, before)
