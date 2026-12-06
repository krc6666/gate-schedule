"""Visible Excel adapters for the unified roster configuration."""
from .duty_roster import ROSTER_HEADERS, LEGACY_ROSTER_HEADERS
from .domain import duty_evening_preferences_by_slot


def write_roster_configuration(book, settings, people_ids):
    sheet=book.create_sheet('轮值设置');sheet.append(['项目','内容'])
    sheet.append(['启用值班备勤','是' if settings['enabled'] else '否'])
    sheet.append(['基准工作日',settings['anchorDate']])
    for month, reference in sorted(settings.get('monthAnchors', {}).items()):
        sheet.append([f'本月工作班 {month}', reference])
    sheet=book.create_sheet('轮值资质');sheet.append(['人员','值班资质','备勤资质'])
    for name,identity in people_ids.items():
        sheet.append([name,'是' if identity in settings['dutyMemberIds'] else '否','是' if identity in settings['standbyMemberIds'] else '否'])
    names={identity:name for name,identity in people_ids.items()}
    sheet=book.create_sheet('值班备勤表');sheet.append(ROSTER_HEADERS)
    for row in settings['overrides']:
        sheet.append([row['date'],*[names.get(i,'') for i in [*row['dutyMemberIds'],*row['standbyMemberIds']]]])
    # Only explicit human arrangements are configuration; automatic rows regenerate.
    if 'eveningPreferences' in settings or 'secondEveningPreferences' in settings:
        separate = 'secondEveningPreferences' in settings
        sheet=book.create_sheet('值班岗位优先');sheet.append(['航班号','岗位','启用'] + (['值班位置'] if separate else []))
        for slot, preferences in enumerate(duty_evening_preferences_by_slot(settings), 1):
            if slot == 2 and not separate: break
            for row in preferences:
                sheet.append([row['flightNo'],row['roleName'],'是' if row['enabled'] else '否']
                             + ([f'值班{slot}号'] if separate else []))


def read_roster_configuration(book, data, rows, pairs, yes_no):
    expected={'轮值设置','轮值资质','值班备勤表'}
    if not (expected | {'值班岗位优先'}) & set(book.sheetnames):return
    if not expected <= set(book.sheetnames) or 'peopleIds' not in data:
        raise ValueError('轮值设置、轮值资质、值班备勤表及人员身份必须完整保留')
    settings={}
    for key,value in rows('轮值设置',['项目','内容']):
        if key in settings:raise ValueError('轮值设置项目重复')
        settings[key]=value
    required={'启用值班备勤','基准工作日'}
    monthly={key.removeprefix('本月工作班 '):str(value) for key,value in settings.items() if isinstance(key,str) and key.startswith('本月工作班 ')}
    if not required <= set(settings) or set(settings)-required-{f'本月工作班 {month}' for month in monthly}:raise ValueError('轮值设置项目不完整')
    ids=data['peopleIds'];qualified={'dutyMemberIds':[],'standbyMemberIds':[]};seen=set()
    for name,duty,standby in rows('轮值资质',['人员','值班资质','备勤资质']):
        if name not in ids or name in seen:raise ValueError('轮值资质姓名未知或重复')
        seen.add(name)
        for key,flag in [('dutyMemberIds',duty),('standbyMemberIds',standby)]:
            if yes_no(flag):qualified[key].append(ids[name])
    if seen!=set(ids):raise ValueError('轮值资质必须包含所有配置人员')
    overrides=[]
    headers=[c.value for c in book['值班备勤表'][1]]
    legacy=headers==LEGACY_ROSTER_HEADERS
    for values in rows('值班备勤表',LEGACY_ROSTER_HEADERS if legacy else ROSTER_HEADERS):
        day,*names=values
        if legacy:names.insert(1,None)
        if any(n and n not in ids for n in names):raise ValueError('值班备勤表包含未知姓名')
        overrides.append({'date':str(day),'dutyMemberIds':[ids.get(n) for n in names[:2]],'standbyMemberIds':[ids.get(n) for n in names[2:]]})
    data['dutyRoster']={'enabled':yes_no(settings['启用值班备勤']),'anchorDate':str(settings['基准工作日']),**qualified,'overrides':overrides}
    if monthly:data['dutyRoster']['monthAnchors']=monthly
    if '值班岗位优先' in book.sheetnames:
        headers = [c.value for c in book['值班岗位优先'][1]]
        separate = headers == ['航班号','岗位','启用','值班位置']
        data['dutyRoster']['eveningPreferences'] = []
        if separate: data['dutyRoster']['secondEveningPreferences'] = []
        for values in rows('值班岗位优先', ['航班号','岗位','启用'] + (['值班位置'] if separate else [])):
            flight, role, enabled, *position = values
            slot = position[0] if separate else '值班1号'
            if slot not in ('值班1号', '值班2号'):
                raise ValueError('值班岗位优先的值班位置须为值班1号或值班2号')
            key = 'eveningPreferences' if slot == '值班1号' else 'secondEveningPreferences'
            data['dutyRoster'][key].append({'flightNo':flight,'roleName':role if role is not None else '', 'enabled':yes_no(enabled)})
