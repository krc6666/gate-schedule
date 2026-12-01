from copy import deepcopy
from dataclasses import replace
from io import BytesIO
import unittest

from openpyxl import load_workbook

from gate_schedule.domain import Assignment, Flight, ImportedCell, ImportedDay, ImportedFlight, Member, Scenario, Task, parse_minutes
from gate_schedule.day_document import imported_day_to_dict
from gate_schedule.excel_io import export_archived_schedule, export_formal_schedule, export_imported_day
from gate_schedule.workbench import schedule_data


class ScheduleColumnOrderTests(unittest.TestCase):
    def setUp(self):
        self.flights = tuple(ImportedFlight(i, i, start, end) for i, start, end in (
            ('NEXT', '次日00:10', '次日01:10'), ('LATE', '23:05', '次日00:05'),
            ('FD573', '11:40', '12:40'), ('KE0166', '11:35', '12:50'),
            ('CX937', '10:15', '11:45'), ('TIE', '10:15', '11:00')))
        cells = tuple(ImportedCell(f.id, '接机1', f.id, f.flight_no, '人员'+f.id,
                                   ('人员'+f.id,), (), 'single', required_count_override=1) for f in self.flights)
        self.day = ImportedDay('2063-08-24', '排序核查', self.flights, ('接机1',), cells, ())
        self.scene = Scenario(self.day.service_date,
            tuple(Flight(f.id, f.flight_no, self.day.service_date, parse_minutes(f.window_start), parse_minutes(f.window_end)) for f in self.flights),
            tuple(Member(f.id, '人员'+f.id, frozenset(('接机1',)), 0) for f in self.flights),
            tuple(Task(f.id, f.id, '接机1', parse_minutes(f.window_start), parse_minutes(f.window_end), 1, 'mobile') for f in self.flights))
        self.assignments = tuple(Assignment(f.id, f.id) for f in self.flights)
        self.expected = ['CX937', 'TIE', 'KE0166', 'FD573', 'LATE', 'NEXT']

    def table_entries(self, sheet, imported=False):
        entries = []
        for row in sheet:
            if row[0].value != '岗位':
                continue
            headers = row[1:]
            for cell in headers:
                if cell.value is None:
                    break
                number = cell.value.split(' / ')[0] if imported else cell.value.split('\n')[0]
                entries.append((number, sheet.cell(cell.row+1, cell.column).value))
        return entries

    def check_sheet(self, content, *, header_has_times=False):
        book = load_workbook(BytesIO(content))
        self.addCleanup(book.close)
        sheet = book.worksheets[0]
        entries = self.table_entries(sheet, header_has_times)
        self.assertEqual(self.expected, [number for number, _ in entries])
        for number, text in entries:
            self.assertIn('人员'+number, text)
            for other in self.expected:
                if other != number:
                    self.assertNotIn('人员'+other, text)

    def test_imported_table_sorts_headers_and_people_without_mutating_input(self):
        before = deepcopy(self.day)
        self.check_sheet(export_imported_day(self.day), header_has_times=True)
        self.assertEqual(before, self.day)

    def test_unconfirmed_time_preserves_original_columns_people_and_input(self):
        day = replace(self.day, flights=(replace(self.flights[0], window_start='待确认时间'), *self.flights[1:]))
        before = deepcopy(day)
        for content, header_has_times in (
            (export_imported_day(day), True),
            (export_archived_schedule(imported_day_to_dict(day), None, (), [], {}), False),
        ):
            book = load_workbook(BytesIO(content))
            self.addCleanup(book.close)
            sheet = book.worksheets[0]
            self.assertIn('待确认时间', sheet['B2'].value)
            entries = self.table_entries(sheet, header_has_times)
            self.assertEqual([flight.flight_no for flight in self.flights], [number for number, _ in entries])
            for number, text in entries:
                self.assertIn('人员'+number, text)
        self.assertEqual(before, day)

    def test_formal_and_archived_tables_follow_the_same_order_without_mutating_snapshots(self):
        before = deepcopy((self.day, self.scene, self.assignments))
        self.check_sheet(export_formal_schedule(self.scene, self.assignments))
        self.check_sheet(export_archived_schedule(imported_day_to_dict(self.day), self.scene, self.assignments, [], {}))
        self.check_sheet(export_archived_schedule(imported_day_to_dict(self.day), None, (), [], {}))
        self.assertEqual(before, (self.day, self.scene, self.assignments))

    def test_current_page_projection_has_stable_order_and_correct_assignment_identity(self):
        projected = schedule_data(self.scene, self.assignments)
        self.assertEqual(self.expected, [f['flightNo'] for f in projected['flights']])
        for number in self.expected:
            self.assertEqual(['人员'+number], projected['matrix']['接机1'][number][0]['members'])


if __name__ == '__main__':
    unittest.main()
