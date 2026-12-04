"""Editable transport for flight qualifications; domain owns their meaning."""
import re
from .domain import validate_qualification_names

HEADER = ['航班号', '岗位', '资质人员（顿号分隔，空白表示无人）']


def write_day_qualifications(book, day):
    cells = [c for c in day.cells if c.qualified_member_names is not None]
    if not cells:
        return
    book['任务规则版本'].append(['航班岗位资质', 1])
    sheet = book.create_sheet('当天航班岗位资质')
    sheet.append(HEADER)
    for cell in cells:
        sheet.append([cell.flight_no, cell.role_name, '、'.join(cell.qualified_member_names)])


def read_day_qualifications(book, day):
    from dataclasses import replace
    version = dict(book['任务规则版本'].iter_rows(min_row=2, values_only=True)) if '任务规则版本' in book.sheetnames else {}
    title = '当天航班岗位资质'
    if '航班岗位资质' not in version:
        if title in book.sheetnames:
            raise ValueError('当天航班岗位资质版本缺失')
        return day
    if version['航班岗位资质'] != 1 or title not in book.sheetnames:
        raise ValueError('当天航班岗位资质工作表缺失或版本无效')
    sheet = book[title]
    if list(next(sheet.values)) != HEADER:
        raise ValueError('当天航班岗位资质表头无效')
    entries = {}
    keys = {(c.flight_no, c.role_name) for c in day.cells}
    for row in sheet.iter_rows(min_row=2):
        if not any(c.value is not None for c in row):
            continue
        if len(row) != 3 or any(c.data_type in {'f', 'e'} for c in row):
            raise ValueError('当天航班岗位资质不能包含公式、错误或额外列')
        number, role, text = [c.value for c in row]
        key = str(number or '').strip(), str(role or '').strip()
        if key not in keys or key in entries:
            raise ValueError('当天航班岗位资质引用未知或重复航班岗位')
        members = [n.strip() for n in re.split(r'[、,，;；\n]+', str(text or '')) if n.strip()]
        entries[key] = validate_qualification_names(members)
    return replace(day, cells=tuple(replace(c, qualified_member_names=entries.get((c.flight_no, c.role_name))) for c in day.cells))


def write_flight_qualifications(book, data):
    templates = [(f['flightNo'], r) for f in data.get('flightLibrary', []) for r in f.get('roles', []) if 'qualifiedMemberIds' in r]
    cells = [c for c in data['day']['cells'] if 'qualifiedMemberNames' in c]
    if not templates and not cells:
        return
    book['使用说明'].append(['航班岗位资质版本', 1])
    if '航班岗位资质' not in dict(book['任务规则版本'].iter_rows(min_row=2, values_only=True)):
        book['任务规则版本'].append(['航班岗位资质', 1])
    names = {identity: name for name, identity in data.get('peopleIds', {}).items()}
    for title, rows in [('航班岗位资质', [(n, r['roleName'], [names[i] for i in r['qualifiedMemberIds']]) for n, r in templates]),
                        ('当天航班岗位资质', [(c['flightNo'], c['roleName'], c['qualifiedMemberNames']) for c in cells])]:
        if title in book.sheetnames:
            del book[title]
        sheet = book.create_sheet(title)
        sheet.append(HEADER)
        for number, role, members in rows:
            sheet.append([number, role, '、'.join(members)])
        sheet.freeze_panes = 'C2'
        for column, width in [('A',18),('B',24),('C',75)]:
            sheet.column_dimensions[column].width = width


def read_flight_qualifications(book, guide, data, rows):
    titles = {'航班岗位资质', '当天航班岗位资质'}
    if '航班岗位资质版本' not in guide:
        if titles & set(book.sheetnames):
            raise ValueError('航班岗位资质版本缺失，原资料保留')
        return
    if guide['航班岗位资质版本'] != 1 or not titles <= set(book.sheetnames):
        raise ValueError('航班岗位资质工作表缺失或版本无效，不能丢失资质后导入')
    identities = data.get('peopleIds', {})
    people = {m['memberName'] for m in data['day']['memberConfigs']}
    for title in titles:
        seen = set()
        for number, role, text in rows(title, HEADER):
            pair = str(number or '').strip(), str(role or '').strip()
            members = [n.strip() for n in re.split(r'[、,，;；\n]+', str(text or '')) if n.strip()]
            validate_qualification_names(members)
            if pair in seen or set(members) - people:
                raise ValueError('航班岗位资质重复或引用未知人员，原资料保留')
            seen.add(pair)
            if title == '航班岗位资质':
                flight = next((f for f in data.get('flightLibrary', []) if f['flightNo'] == pair[0]), {})
                entry = next((r for r in flight.get('roles', []) if r['roleName'] == pair[1]), None)
                if entry is None or any(n not in identities for n in members):
                    raise ValueError('航班岗位资质引用未知航班、岗位或人员身份')
                entry['qualifiedMemberIds'] = [identities[n] for n in members]
            else:
                entry = next((c for c in data['day']['cells'] if (c['flightNo'], c['roleName']) == pair), None)
                if entry is None:
                    raise ValueError('当天资质引用未知航班或岗位')
                entry['qualifiedMemberNames'] = members
