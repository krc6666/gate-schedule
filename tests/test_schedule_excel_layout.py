from copy import deepcopy
from io import BytesIO
from pathlib import Path
import tempfile
import unittest

from openpyxl import load_workbook

from gate_schedule.workbench import Workbench
from tests.test_balance_workflow import small_configuration


class ScheduleExcelLayoutTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp', prefix='schedule-excel-')
        self.addCleanup(self.directory.cleanup)
        self.w = Workbench(Path(self.directory.name)/'state.sqlite3')

    def command(self, action, payload=None, pid=None):
        state = self.w.snapshot()
        return self.w.execute(state['revision'], action, payload or {}, pid or state['selectedPlanId'])

    def prepare(self, count=2):
        data = small_configuration(None)
        data['day']['remarks'] = [{'kind':'unclassified','rawText':'现场备注：请核对保障窗口'}]
        if count > 2:
            flights = data['day']['flights']
            for index in range(2, count):
                flights.append({**flights[0], 'id':f'f{index}', 'flightNo':f'F{index+1}',
                                'windowStart':f'{10+index:02}:00', 'windowEnd':f'{10+index:02}:30'})
                data['day']['cells'].append({**data['day']['cells'][0], 'id':f'c{index}', 'flightId':f'f{index}', 'flightNo':f'F{index+1}'})
        for index, flight in enumerate(data['day']['flights'], 1):
            flight['flightNo'] = f'F{index}'
            for cell in data['day']['cells']:
                if cell['flightId'] == flight['id']:
                    cell['flightNo'] = flight['flightNo']
        state = self.command('import-complete-configuration', data)
        pid = state['selectedPlanId']
        self.command('edit-cell', {'cellId':'c0','text':'甲'})
        self.command('edit-cell', {'cellId':'c1','text':'乙'})
        self.command('adopt')
        return pid

    def book(self, pid):
        book = load_workbook(BytesIO(self.w.export(pid)))
        self.addCleanup(book.close)
        return book

    def test_first_sheet_is_a_printable_roster_with_names_and_right_hand_duty(self):
        pid = self.prepare()
        book = self.book(pid)
        sheet = book.worksheets[0]
        self.assertEqual(sheet['B2'].value, 'F1\n10:00–10:30')
        self.assertEqual(sheet['A2'].value, '岗位')
        self.assertEqual(sheet['B3'].value, '甲')
        self.assertEqual(sheet['C3'].value, '乙')
        values = [str(c.value) for row in sheet for c in row if c.value is not None]
        self.assertIn('值班人员', values)
        self.assertIn('次日备勤人员', values)
        self.assertTrue(any('现场备注' in value for value in values))
        self.assertEqual(sheet.page_setup.orientation, 'landscape')
        self.assertEqual(sheet.sheet_view.showGridLines, False)
        self.assertTrue(sheet.print_area)
        self.assertEqual(sheet['B3'].border.left.style, 'thin')
        self.assertGreaterEqual(sheet['B3'].font.sz, 12)
        self.assertIn('正式任务明细', book.sheetnames)

    def test_all_flights_stay_in_one_roster_including_the_sixth_flight(self):
        pid = self.prepare(12)
        sheet = self.book(pid).worksheets[0]
        values = [str(c.value) for row in sheet for c in row if c.value is not None]
        self.assertEqual(values.count('岗位'), 1)
        self.assertEqual(values.count('接机1'), 1)
        for index in range(1, 13):
            self.assertEqual(sum(v.startswith(f'F{index}\n') for v in values), 1)
            self.assertTrue(sheet.cell(2, index+1).value.startswith(f'F{index}\n'))
        self.assertEqual(sheet['G2'].value, 'F6\n15:00–15:30')
        self.assertEqual(len(sheet.row_breaks.brk), 0)
        self.assertEqual(sheet.max_column, 15)
        self.assertEqual(sheet.page_setup.fitToWidth, 1)
        self.assertEqual(sheet.page_setup.fitToHeight, 0)

    def test_duty_export_matches_projection_and_does_not_rewrite_archive(self):
        pid = self.prepare()
        s = self.w.snapshot()
        date = s['plans'][pid]['day']['serviceDate']
        ids = [p['id'] for p in s['people']]
        self.command('save-duty-settings', {**s['dutyRoster'], 'enabled':True, 'anchorDate':date,
                                         'dutyMemberIds':ids, 'standbyMemberIds':ids})
        self.command('update-duty-roster', {'date':date, 'slot':'duty', 'memberId':ids[1]})
        before = deepcopy(self.w.backup())
        sheet = self.book(pid).worksheets[0]
        values = [str(c.value) for row in sheet for c in row if c.value is not None]
        self.assertIn('乙', values)
        row = next(r for r in self.w.duty_statistics(date[:7])['rows'] if r['date']==date)
        side = sheet.max_column
        names = {p['id']:p['name'] for p in self.w.snapshot()['people']}
        self.assertEqual(sheet.cell(3, side).value, '、'.join(names.get(i,'未配置') for i in row['dutyMemberIds']))
        self.assertEqual(sheet.cell(6, side).value, '、'.join(names.get(i,'未配置') for i in row['standbyMemberIds']))
        self.assertEqual(sheet.cell(7, side).value, row['standbyDate'])
        self.assertTrue(any('未配置' in v for v in values), '备勤空位不可静默漏掉')
        self.assertEqual(self.w.backup(), before)

    def test_stopped_and_non_workday_do_not_invent_duty_names(self):
        pid = self.prepare()
        s = self.w.snapshot()
        date = s['plans'][pid]['day']['serviceDate']
        self.command('save-duty-settings', {**s['dutyRoster'], 'enabled':False, 'anchorDate':date})
        sheet = self.book(pid).worksheets[0]
        side = sheet.max_column
        self.assertEqual(sheet.cell(3, side).value, '未配置、未配置')
        self.assertIn('自动轮换已停用', sheet.cell(8, side).value)
        self.command('save-duty-settings', {**s['dutyRoster'], 'enabled':True, 'anchorDate':'2026-08-03'})
        sheet = self.book(pid).worksheets[0]
        self.assertEqual(sheet.cell(3, side).value, '—')
        self.assertIn('本日不是轮值工作班', sheet.cell(8, side).value)

    def test_legacy_formal_keeps_multiple_turns_and_rejects_a_broken_assignment(self):
        from gate_schedule.domain import Scenario, Flight, Member, Task, Assignment
        from gate_schedule.excel_io import export_formal_schedule
        scene = Scenario('2026-08-24', (Flight('f','F1','2026-08-24',600,660),),
                         (Member('a','甲',frozenset({'拦截'}),0), Member('b','乙',frozenset({'拦截'}),0)),
                         (Task('one','f','拦截',600,630,1,'fixed'), Task('two','f','拦截',630,660,1,'fixed')))
        assignments = (Assignment('one','a'), Assignment('two','b'))
        book = load_workbook(BytesIO(export_formal_schedule(scene, assignments)))
        self.addCleanup(book.close)
        self.assertEqual(book.worksheets[0]['B3'].value, '10:00—10:30 甲\n10:30—11:00 乙')
        self.assertEqual(book.worksheets[0]['B2'].value, 'F1\n10:00–11:00')
        self.assertEqual(book['正式任务明细'].max_row, 3)
        with self.assertRaises(ValueError):
            export_formal_schedule(scene, (Assignment('one','missing'), *assignments[1:]))

    def test_unconvertible_archive_retains_original_names_warnings_and_notes(self):
        pid = self.prepare()
        day = deepcopy(self.w.snapshot()['plans'][pid]['day'])
        day['flights'][0]['windowStart'] = '待确认'
        self.command('save-input', {'day':day})
        self.command('edit-cell', {'cellId':'c0','text':'甲'})
        self.command('adopt')
        sheet = self.book(pid).worksheets[0]
        self.assertIn('待确认', sheet['B2'].value)
        self.assertIn('甲', sheet['B3'].value)
        self.assertEqual(sheet.page_setup.orientation, 'landscape')
        self.assertIn('排班问题', self.book(pid).sheetnames)

    def test_baggage_print_cells_only_show_slash_separated_names(self):
        from gate_schedule.domain import Scenario, Flight, Member, Task, Assignment
        from gate_schedule.excel_io import export_formal_schedule, export_archived_schedule
        role = '大件行李拦截'
        scene = Scenario('2026-08-02', (Flight('f', 'F1', '2026-08-02', 600, 660),),
                         (Member('a', '甲', frozenset({role}), 0), Member('b', '乙', frozenset({role}), 0)),
                         (Task('one', 'f', role, 600, 630, 1, 'fixed'), Task('two', 'f', role, 630, 660, 1, 'fixed')))
        assignments = (Assignment('one', 'a'), Assignment('two', 'b'))
        day = small_configuration(None)['day']
        day.update(flights=[{'id': 'f', 'flightNo': 'F1', 'windowStart': '10:00', 'windowEnd': '11:00'}],
                   roleNames=[role], roleConfigs=[{'roleName': role, 'requiredCount': 1}], cells=[])
        for content in [export_formal_schedule(scene, assignments),
                        export_archived_schedule(day, scene, assignments, [], {}, {})]:
            book = load_workbook(BytesIO(content))
            self.addCleanup(book.close)
            self.assertEqual(book.worksheets[0]['B3'].value, '甲 / 乙')
            self.assertEqual(book.worksheets[0]['B2'].value, 'F1\n10:00–11:00')
            detail = list(book['正式任务明细'].values)
            self.assertEqual(len(detail), 3)
            self.assertEqual([row[3] for row in detail[1:]], ['10:00', '10:30'])


if __name__ == '__main__':
    unittest.main()
