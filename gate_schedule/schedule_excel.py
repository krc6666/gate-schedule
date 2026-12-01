"""Printable presentation of an already projected roster; no scheduling rules."""
from copy import copy
from math import ceil
from unicodedata import east_asian_width

from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.pagebreak import RowBreak
from openpyxl.worksheet.page import PageMargins

from .domain import format_minutes


def _clock(value):
    return format_minutes(value) if isinstance(value, int) else value


def _lines(text, width):
    return sum(max(1, ceil(sum(2 if east_asian_width(c) in 'WF' else 1 for c in line)/width))
               for line in str(text or '').split('\n'))


def format_roster(book, sheet, flights, role_count, *, group_label='', duty_summary=None, remarks=()):
    """Keep every flight beside its role in one roster, as on the schedule page."""
    title = str(sheet.cell(1, 1).value or '登机口保障班表')
    if group_label:
        title += f' · {group_label}'
    columns = [c.value for c in sheet[2]][1:]
    headers = {f.flight_no:f'{f.flight_no}\n{_clock(f.window_start)}–{_clock(f.window_end)}' for f in flights}
    rows = [(sheet.cell(r, 1).value, [(sheet.cell(r, c).value, copy(sheet.cell(r, c).fill), copy(sheet.cell(r, c).comment))
                                    for c in range(2, len(columns)+2)]) for r in range(3, role_count+3)]
    for merged in list(sheet.merged_cells.ranges):
        sheet.unmerge_cells(str(merged))
    sheet.delete_rows(1, sheet.max_row)
    sheet.delete_cols(1, sheet.max_column)
    sheet.row_dimensions.clear()
    sheet.column_dimensions.clear()
    sheet.row_breaks = RowBreak()
    sheet.sheet_view.showGridLines = False
    sheet.freeze_panes = 'B3'
    capacity = max(1, len(columns))
    side = capacity + 3
    sheet.column_dimensions['A'].width = 17
    for col in range(2, capacity+2):
        sheet.column_dimensions[get_column_letter(col)].width = 21
    sheet.column_dimensions[get_column_letter(side-1)].width = 3
    sheet.column_dimensions[get_column_letter(side)].width = 29
    thin = Side(style='thin', color='CCD3DC')
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    def cell(r, c, value, *, size=12, bold=False, fill=None, boxed=False):
        target = sheet.cell(r, c, value)
        if isinstance(value, str):
            target.data_type = 's'
        target.font = Font(name='微软雅黑', size=size, bold=bold, color='20334D')
        target.alignment = Alignment(horizontal='center', vertical='center', wrap_text=True)
        if fill:
            target.fill = PatternFill('solid', fgColor=fill)
        if boxed:
            target.border = border
        return target

    row = (duty_summary or {}).get('row')
    names = (duty_summary or {}).get('names', {})
    label = lambda identity: names.get(identity, '原人员（已移出名单）') if identity else '未配置'
    duty = '、'.join(label(i) for i in row['dutyMemberIds']) if row else '—'
    standby = '、'.join(label(i) for i in row['standbyMemberIds']) if row else '—'
    note = '按导出时当前轮值计划'
    if duty_summary is None:
        note = '未提供轮值计划'
    elif not row:
        note = '本日不是轮值工作班'
    elif not duty_summary['enabled']:
        note += '；自动轮换已停用'
    if row and row['adjusted']:
        note += '；已人工调整'
    if row and row['issues']:
        note += '\n' + '；'.join(row['issues'])
    start = 1
    panel = columns
    end = max(2, len(panel)+1)
    sheet.merge_cells(start_row=start, start_column=1, end_row=start, end_column=end)
    heading = title
    cell(start, 1, heading, size=16, bold=True)
    sheet.row_dimensions[start].height = max(36, _lines(heading, (17+21*(end-1))*.65)*23+10)
    cell(start+1, 1, '岗位', bold=True, fill='EEF1F5', boxed=True)
    for c, number in enumerate(panel, 2):
        cell(start+1, c, headers.get(number, number), bold=True, fill='EEF1F5', boxed=True)
    sheet.row_dimensions[start+1].height = 46
    for index, (role, values) in enumerate(rows, start+2):
        cell(index, 1, role, bold=True, fill='F5F7FA', boxed=True)
        lines = 1
        for c, (text, fill, comment) in enumerate(values, 2):
            target = cell(index, c, text or '', size=14, boxed=True)
            target.fill, target.comment = copy(fill), copy(comment)
            lines = max(lines, _lines(text, 16))
        sheet.row_dimensions[index].height = max(38, lines*21+12)
    for r, text, color, size, bold in [
        (start, '当日轮值', 'EEF1F5', 13, True),
        (start+1, '值班人员', 'FFF4F5', 12, False),
        (start+2, duty, 'FFF4F5', 15, True),
        (start+3, row['date'] if row else '', 'FFF4F5', 11, False),
        (start+4, '次日备勤人员', 'F0F8F4', 12, False),
        (start+5, standby, 'F0F8F4', 15, True),
        (start+6, row['standbyDate'] if row else '', 'F0F8F4', 11, False),
        (start+7, note, 'FFFFFF', 10, False),
    ]:
        cell(r, side, text, size=size, bold=bold, fill=color, boxed=r<start+7)
        height = max(40, _lines(text, 40)*15+10) if r == start+7 else max(36, _lines(text, 20)*23+8) if r == start+5 else 24
        sheet.row_dimensions[r].height = max(sheet.row_dimensions[r].height or 0, height)
    footer = max(start+role_count+3, start+9)
    text = '备注：' + ('\n'.join(remarks) if remarks else '无')
    sheet.merge_cells(start_row=footer, start_column=1, end_row=footer, end_column=side)
    target = cell(footer, 1, text, size=11)
    target.alignment = Alignment(horizontal='left', vertical='center', wrap_text=True)
    sheet.row_dimensions[footer].height = max(32, _lines(text, 17+21*capacity+3+29)*18+12)
    sheet.print_area = f'A1:{get_column_letter(side)}{footer}'
    sheet.page_setup.orientation = 'landscape'
    sheet.page_setup.paperSize = sheet.PAPERSIZE_A4
    sheet.page_setup.fitToWidth = 1
    sheet.page_setup.fitToHeight = 0
    sheet.sheet_properties.pageSetUpPr.fitToPage = True
    sheet.page_margins = PageMargins(left=.25, right=.25, top=.3, bottom=.3, header=.1, footer=.15)
    sheet.print_options.horizontalCentered = True
    sheet.oddFooter.center.text = '第 &P 页 / 共 &N 页'
    sheet.oddFooter.center.size = 9
    book.active = 0
