from copy import deepcopy
from pathlib import Path
import tempfile
import unittest

from gate_schedule.workbench import Workbench
from gate_schedule.duty_roster import align_work_month, duty_statistics
from gate_schedule.excel_io import import_complete_configuration
from tests.test_balance_workflow import small_configuration


class PreparationConfirmationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1] / '.tmp')
        self.addCleanup(self.temp.cleanup)
        self.w = Workbench(Path(self.temp.name) / 'state.db')
        self.command('import-complete-configuration', small_configuration(1))

    def command(self, action, payload, plan_id=None):
        return self.w.execute(self.w.snapshot()['revision'], action, payload, plan_id)

    def test_target_date_preview_matches_solve_alignment_without_saving(self):
        state = self.w.snapshot()
        ids = [p['id'] for p in state['people']]
        self.command('save-duty-settings', {**state['dutyRoster'], 'anchorDate': '2026-12-01',
                    'dutyMemberIds': ids, 'standbyMemberIds': []})
        before = self.w.backup()
        for day in ['2026-12-04', '2027-01-02']:
            expected = deepcopy(before['state'])
            align_work_month(expected, day)
            actual = self.w.duty_statistics(service_date=day)
            self.assertEqual(duty_statistics(expected, day[:7]), actual)
            self.assertTrue(any(r['date'] == day for r in actual['rows']))
            self.assertEqual(before, self.w.backup(), '打开或取消准备不能对齐并保存真实月表')

    def test_preparation_duty_edit_is_saved_with_solve_and_invalid_edit_is_atomic(self):
        state = self.w.snapshot()
        ids = [p['id'] for p in state['people']]
        self.command('save-duty-settings', {**state['dutyRoster'], 'dutyMemberIds': ids, 'standbyMemberIds': []})
        state = self.w.snapshot()
        pid = state['selectedPlanId']
        day = deepcopy(state['plans'][pid]['preparationDay'])
        original = next(r for r in self.w.duty_statistics(service_date=day['serviceDate'])['rows'] if r['date'] == day['serviceDate'])
        before = self.w.backup()
        for changes in [
            {'date': '2099-01-01', 'changes': [{'slot': 'duty-0', 'memberId': ids[0]}]},
            {'date': day['serviceDate'], 'changes': [{'slot': 'duty-0', 'memberId': 'missing'}]},
        ]:
            with self.assertRaises(ValueError):
                self.command('prepare-solve', {'day': day, 'dutyChanges': changes}, pid)
            self.assertEqual(before, self.w.backup())
        target = original['dutyMemberIds'][1]
        self.command('prepare-solve', {'day': day, 'dutyChanges': {'date': day['serviceDate'],
                     'changes': [{'slot': 'duty-0', 'memberId': target}]}}, pid)
        actual = next(r for r in self.w.duty_statistics(day['serviceDate'][:7])['rows'] if r['date'] == day['serviceDate'])
        self.assertEqual(list(reversed(original['dutyMemberIds'])), actual['dutyMemberIds'])
        reopened = Workbench(Path(self.temp.name) / 'state.db')
        self.assertEqual(self.w.snapshot()['dutyRoster'], reopened.snapshot()['dutyRoster'])

    def test_failed_solve_rolls_back_staged_duty_edits(self):
        s = self.w.snapshot()
        ids = [p['id'] for p in s['people']]
        self.command('save-duty-settings', {**s['dutyRoster'], 'dutyMemberIds': ids, 'standbyMemberIds': []})
        s = self.w.snapshot(); pid = s['selectedPlanId']
        day = deepcopy(s['plans'][pid]['preparationDay'])
        for a in day['memberAvailability']:
            a['participating'] = False
        before = self.w.backup()
        with self.assertRaises(ValueError):
            self.command('prepare-solve', {'day': day, 'dutyChanges': {'date': day['serviceDate'],
                         'changes': [{'slot': 'duty-0', 'memberId': ids[0]}]}}, pid)
        self.assertEqual(before, self.w.backup())

    def test_archive_uses_target_duty_and_migration_reopens_the_same_row(self):
        s = self.w.snapshot()
        ids = [p['id'] for p in s['people']]
        self.command('save-duty-settings', {**s['dutyRoster'], 'dutyMemberIds': ids, 'standbyMemberIds': []})
        s = self.w.snapshot(); pid = s['selectedPlanId']
        self.command('solve', {}, pid)
        day = deepcopy(self.w.snapshot()['plans'][pid]['preparationDay'])
        day['serviceDate'] = '2027-01-02'
        original = next(r for r in self.w.duty_statistics(service_date=day['serviceDate'])['rows'] if r['date'] == day['serviceDate'])
        source_date = self.w.snapshot()['plans'][pid]['day']['serviceDate']
        source_row = next(r for r in self.w.duty_statistics(source_date[:7])['rows'] if r['date'] == source_date)
        self.command('archive-next', {'day': day, 'dutyChanges': {'date': day['serviceDate'],
                     'changes': [{'slot': 'duty-0', 'memberId': original['dutyMemberIds'][1]}]}}, pid)
        s = self.w.snapshot(); next_id = s['selectedPlanId']
        self.assertEqual(source_row['dutyMemberIds'], s['plans'][pid]['adopted']['dutyMemberIds'])
        actual = next(r for r in self.w.duty_statistics('2027-01')['rows'] if r['date'] == '2027-01-02')
        self.assertEqual(list(reversed(original['dutyMemberIds'])), actual['dutyMemberIds'])
        content = self.w.export_complete_configuration(next_id)
        other = Workbench(Path(self.temp.name) / 'empty.db')
        other.execute(0, 'import-complete-configuration', import_complete_configuration(content))
        other = Workbench(Path(self.temp.name) / 'empty.db')
        self.assertEqual(s['dutyRoster'], other.snapshot()['dutyRoster'])
        self.assertEqual(actual, next(r for r in other.duty_statistics('2027-01')['rows'] if r['date'] == '2027-01-02'))


if __name__ == '__main__':
    unittest.main()
