from copy import deepcopy
from tests.test_cloud_group_access import CloudGroupAccessTests
from io import BytesIO
from openpyxl import load_workbook


class ReadonlyTests(CloudGroupAccessTests):
    # Keep inherited editor regressions separate from read-only setup.
    def test_readonly_rejects_all_writes_and_gets_do_not_change_documents(self):
        self.access['canWrite'] = False
        before = deepcopy(self.documents)
        for url in ['/api/groups', '/api/groups/A/workspace',
                    '/api/groups/A/workspace/backup', '/api/groups/A/duty-statistics?month=2026-12']:
            status, _, after = self.call(url)
            self.assertEqual(status, 200, url)
            self.assertEqual(after, before)
        for suffix in ['command', 'runs', 'restore?expectedRevision=0', 'import?serviceDate=2026-12-01&expectedRevision=0', 'data/preview']:
            status, error, after = self.call('/api/groups/A/workspace/'+suffix, 'POST', {'action': 'save-person'})
            self.assertEqual(status, 403, error)
            self.assertEqual(after, before)
        status, _, after = self.call('/api/groups/A/workspace/configuration/export', binary=True)
        self.assertEqual(status, 200)
        self.assertEqual(after, before)
        self.assertEqual(self.call('/api/groups/B/workspace')[0],403)

    def test_current_export_retains_pending_names_without_adopting(self):
        self.access['canWrite'] = False
        before = deepcopy(self.documents)
        state = before['group-workspaces-v1']['groups']['A']
        plan_id = next(iter(state['plans']))
        plan = state['plans'][plan_id]
        cell = plan['day']['cells'][0]
        name = state['people'][0]['name']
        self.documents['group-workspaces-v1']['groups']['A']['plans'][plan_id]['cellDrafts'] = {cell['id']: name}
        original = deepcopy(self.documents)
        status, content, after = self.call('/api/groups/A/workspace/export/'+plan_id+'?view=current', binary=True)
        self.assertEqual(status, 200, content[:200])
        self.assertEqual(after, original)
        book = load_workbook(BytesIO(content))
        self.assertEqual(book.worksheets[0].title, '当前保障班表')
        text = str(list(book.worksheets[0].values))
        self.assertIn(name, text)
        self.assertIn('当前班表', text)
        book.close()
