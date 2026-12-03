from copy import deepcopy
from io import BytesIO
from pathlib import Path
import tempfile
import unittest
from openpyxl import load_workbook

from gate_schedule.workbench import Workbench
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.group_workspaces import GroupWorkspaces
from tests.test_balance_workflow import small_configuration


class DutyMonthAlignmentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp')
        self.addCleanup(self.temp.cleanup)
        self.w = Workbench(Path(self.temp.name)/'state.db')
        settings = self.w.snapshot()['dutyRoster']
        self.command('save-duty-settings', {**settings, 'anchorDate': '2026-12-01'})

    def command(self, action, payload, w=None):
        w = w or self.w
        return w.execute(w.snapshot()['revision'], action, payload)

    def test_actual_work_date_aligns_only_its_month_and_preserves_other_dates(self):
        january = deepcopy(self.w.duty_statistics('2027-01')['rows'])
        self.command('new-plan', {'serviceDate': '2026-12-04'})
        dates = [r['date'] for r in self.w.duty_statistics('2026-12')['rows']]
        self.assertIn('2026-12-04', dates)
        self.assertNotIn('2026-12-03', dates)
        self.assertTrue(all(int(day[-2:]) % 2 == 0 for day in dates))
        self.assertEqual(january, self.w.duty_statistics('2027-01')['rows'])
        self.command('update-duty-roster', {'date': '2026-12-04', 'slot': 'duty-0', 'memberId': None})
        manual = deepcopy(self.w.snapshot()['dutyRoster']['overrides'])
        self.command('new-plan', {'serviceDate': '2026-12-05'})
        self.assertIn('2026-12-05', [r['date'] for r in self.w.duty_statistics('2026-12')['rows']])
        self.assertEqual(manual, self.w.snapshot()['dutyRoster']['overrides'])
        self.assertEqual(january, self.w.duty_statistics('2027-01')['rows'])

    def test_month_alignment_survives_backup_reopen_and_complete_excel(self):
        s = self.command('new-plan', {'serviceDate': '2026-12-04'})
        self.command('update-duty-roster', {'date':'2026-12-04','slot':'duty-0','memberId':None})
        s = self.command('new-plan', {'serviceDate':'2026-12-05'})
        reopened = Workbench(Path(self.temp.name)/'state.db')
        self.assertIn('2026-12-05', [r['date'] for r in reopened.duty_statistics('2026-12')['rows']])
        target = Workbench(Path(self.temp.name)/'restored.db')
        target.restore(0, self.w.backup())
        self.assertEqual(self.w.snapshot()['dutyRoster'], target.snapshot()['dutyRoster'])
        content = self.w.export_complete_configuration(s['selectedPlanId'])
        payload = import_complete_configuration(content)
        fresh = Workbench(Path(self.temp.name)/'fresh.db')
        self.command('import-complete-configuration', payload, fresh)
        self.assertEqual(self.w.snapshot()['dutyRoster'], fresh.snapshot()['dutyRoster'])
        fresh = Workbench(Path(self.temp.name)/'fresh.db')
        self.assertIn('2026-12-05', [r['date'] for r in fresh.duty_statistics('2026-12')['rows']])
        self.assertEqual('2026-12-04', fresh.snapshot()['dutyRoster']['overrides'][0]['date'])
        legacy = deepcopy(payload)
        legacy['dutyRoster'].pop('monthAnchors')
        legacy['dutyRoster']['overrides'] = []
        self.command('import-complete-configuration', legacy, fresh)
        self.assertEqual(self.w.snapshot()['dutyRoster']['monthAnchors'],fresh.snapshot()['dutyRoster']['monthAnchors'])

    def test_existing_plan_alignment_is_explicit_and_group_isolated(self):
        self.command('new-plan', {'serviceDate':'2026-12-04'})
        old = self.w.backup()
        old['state']['dutyRoster'].pop('monthAnchors')
        self.w.restore(self.w.snapshot()['revision'], old)
        before = self.w.backup()
        self.assertTrue(self.w.snapshot()['dutyMonthNeedsAlignment'])
        self.assertEqual(before,self.w.backup(),'读取不能暗中保存')
        groups = GroupWorkspaces(Path(self.temp.name)/'state.db')
        groups.initialize()
        b = groups.workbench('B').backup()
        a = groups.workbench('A')
        self.command('align-duty-month',{},a)
        self.assertFalse(a.snapshot()['dutyMonthNeedsAlignment'])
        self.assertIn('2026-12-04',[r['date'] for r in a.duty_statistics('2026-12')['rows']])
        self.assertEqual(b,groups.workbench('B').backup())

    def test_aligned_day_people_reach_solver_archive_and_excel(self):
        config = small_configuration(1)
        config['day']['serviceDate'] = '2026-12-04'
        self.command('import-complete-configuration',config)
        settings = self.w.snapshot()['dutyRoster']
        ids = [p['id'] for p in self.w.snapshot()['people']]
        self.command('save-duty-settings',{**settings,'anchorDate':'2026-12-01',
            'dutyMemberIds':ids,'standbyMemberIds':[]})
        self.command('align-duty-month',{})
        expected = next(r for r in self.w.duty_statistics('2026-12')['rows'] if r['date']=='2026-12-04')
        self.assertEqual(set(ids),set(expected['dutyMemberIds']))
        s = self.w.snapshot()
        self.w.execute(s['revision'],'solve',{},s['selectedPlanId'])
        s = self.w.snapshot()
        self.w.execute(s['revision'],'adopt',{},s['selectedPlanId'])
        s = self.w.snapshot()
        formal = deepcopy(s['plans'][s['selectedPlanId']]['adopted'])
        self.assertEqual(expected['dutyMemberIds'],formal['dutyMemberIds'])
        content = self.w.export(s['selectedPlanId'])
        book = load_workbook(BytesIO(content))
        self.addCleanup(book.close)
        text = '\n'.join(str(c.value) for sheet in book for row in sheet for c in row if c.value is not None)
        for person in s['people']:
            self.assertIn(person['name'],text)
        self.assertIn('值班',text)
        self.command('new-plan',{'serviceDate':'2026-12-05'})
        self.assertEqual(formal,self.w.snapshot()['plans'][s['selectedPlanId']]['adopted'])

    def test_old_config_keeps_month_alignment_and_invalid_month_is_atomic(self):
        self.command('new-plan', {'serviceDate': '2026-12-04'})
        settings = deepcopy(self.w.snapshot()['dutyRoster'])
        legacy = deepcopy(settings)
        legacy.pop('monthAnchors')
        self.command('save-duty-settings', legacy)
        self.assertEqual(settings, self.w.snapshot()['dutyRoster'])
        before = self.w.backup()
        for anchors in [{'2026-12':'2026-11-04'}, {'bad':'2026-12-04'}, [], {'2026-12':'bad'}]:
            with self.assertRaises(ValueError):
                self.command('save-duty-settings', {**settings, 'monthAnchors':anchors})
            self.assertEqual(before, self.w.backup())
        with self.assertRaises(ValueError):
            self.command('update-duty-roster', {'date':'2026-12-03','slot':'duty-0','memberId':None})
        self.assertEqual(before, self.w.backup())
        with self.assertRaises(ValueError):
            self.command('import-duty-roster', {'expectedRevision': self.w.snapshot()['revision'],
                'rows':[{'date':'2026-12-03','dutyMemberIds':[None,None],'standbyMemberIds':[None,None]}]})
        self.assertEqual(before, self.w.backup())


if __name__ == '__main__':
    unittest.main()
