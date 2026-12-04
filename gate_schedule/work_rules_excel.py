"""Visible Excel tables for work relations; domain owns all rule decisions."""
from copy import deepcopy
import json
from .domain import empty_work_rules, validate_work_rules, task_handoff_options, task_handoff_key, format_minutes, FLOW_FLIGHT_SCOPES, FLOW_FLIGHT_SCOPE_LABELS

PAIR_HEADER = ['设置范围','适用航班','来源岗位','目标岗位','适用关系','搭配方式']
BAG_HEADER = ['设置范围','目标航班','大件轮次','优先后续岗位','启用']
HANDOFF_HEADER = ['来源航班','来源岗位','来源开始','来源结束','目标航班','目标岗位','目标开始','目标结束']
GROUP_SHEET = '岗位分人组'
GROUP_HEADER = ['设置范围','分组ID','组名称','适用航班','组内岗位','启用']
LEGACY_SHEETS = {'岗位搭配设置','岗位搭配','大件接岗去向','当天接岗确认'}
FORBIDDEN_SHEET = '禁止衔接'
FORBIDDEN_HEADER = ['设置范围','来源航班','来源岗位','目标岗位','目标航班','启用']
STAFFING_SHEET = '优先分人'
STAFFING_HEADER = ['设置范围','适用航班','岗位一','岗位二','启用']
BAGGAGE_WINDOW_SHEET = '大件保障规则'
BAGGAGE_WINDOW_LEGACY_HEADER = ['设置范围','启用','模板结束前开检分钟','起飞前截载分钟','每人轮值分钟']
BAGGAGE_WINDOW_TOLERANCE_HEADER = [*BAGGAGE_WINDOW_LEGACY_HEADER,'尾段宽限分钟']
BAGGAGE_WINDOW_BASIS_HEADER = [*BAGGAGE_WINDOW_TOLERANCE_HEADER,'时间依据']
BAGGAGE_WINDOW_HANDOFF_HEADER = [*BAGGAGE_WINDOW_BASIS_HEADER,'交接方式']
BAGGAGE_WINDOW_HEADER = [*BAGGAGE_WINDOW_HANDOFF_HEADER,'两人时第2人的接续设置']
TIME_BASES = {'flight-window':'航班保障窗口','departure-offsets':'提前量计算'}
HANDOFF_MODES = {'fixed':'固定时段轮换','flexible':'按接续灵活交接'}
SHEETS = LEGACY_SHEETS | {GROUP_SHEET,FORBIDDEN_SHEET,STAFFING_SHEET,BAGGAGE_WINDOW_SHEET}
SCOPES = {'same-flight':'同航班','later-flight':'晚结束航班','after-baggage':'大件完成后'}
MODES = {'separate':'必须分人','sequence':'先后接续','concurrent':'同时兼做'}
FLOW_SCOPE_SHEET = '接续航班范围'
FLOW_SCOPE_HEADER = ['适用来源航班','来源岗位','目标岗位','接续范围']
FLOW_SCOPES = FLOW_FLIGHT_SCOPES


def write_flow_scopes(book, preferences):
    if not any('targetFlightScopes' in p or 'targetFlightScopeList' in p for p in preferences):
        return
    extended=any('mode' in p or 'id' in p for p in preferences)
    sheet=book.create_sheet(FLOW_SCOPE_SHEET);sheet.append(FLOW_SCOPE_HEADER+(['接续方式','组合编号'] if extended else []))
    for row in preferences:
        targets=row['boardingRoles']
        scope_list=row.get('targetFlightScopeList')
        scope_rows=[]
        entries=enumerate(targets)
        for position,target in entries:
            scope=(scope_list[position] if scope_list is not None else row.get('targetFlightScopes',{}).get(target))
            if scope is None:
                continue
            scope_rows.append(['通用' if row['flightNo']=='*' else row['flightNo'],row['arrivalRole'],target,FLOW_SCOPES[scope]])
        if scope_rows:
            for entry in scope_rows:
                sheet.append(entry+([{'priority':'候选目标优先','chain':'同人多岗接续'}[row.get('mode','priority')],row.get('id')] if extended else []))
        elif not targets and 'targetFlightScopes' in row and not row['targetFlightScopes']:
            marker=['通用' if row['flightNo']=='*' else row['flightNo'],row['arrivalRole'],None,None]
            sheet.append(marker+([{'priority':'候选目标优先','chain':'同人多岗接续'}[row.get('mode','priority')],row.get('id')] if extended else []))


def read_flow_scopes(book, data):
    if FLOW_SCOPE_SHEET not in book.sheetnames:
        return
    if 'handoffPreferences' not in data:
        raise ValueError('接续航班范围需要配套岗位接续偏好表')
    rows=list(book[FLOW_SCOPE_SHEET].values)
    if not rows or list(rows[0]) not in (FLOW_SCOPE_HEADER,FLOW_SCOPE_HEADER+['接续方式','组合编号']):
        raise ValueError('接续航班范围表头无效')
    extended=len(rows[0])==6
    by_key={(r['flightNo'],r['arrivalRole'],r.get('mode','priority'),r.get('id')):r for r in data['handoffPreferences']}
    for row in by_key.values():
        row['targetFlightScopes']={}
        row.pop('targetFlightScopeList',None)
    positions={key:{} for key in by_key}
    collected={key:{} for key in by_key}
    scopes=FLOW_FLIGHT_SCOPE_LABELS
    for entry in rows[1:]:
        flight,source,target,scope=entry[:4]
        if all(v is None or v=='' for v in (flight,source,target,scope)):continue
        mode,identity=('priority',None)
        if extended:
            mode={'候选目标优先':'priority','同人多岗接续':'chain'}.get(entry[4])
            identity=entry[5] or None
        row=by_key.get(('*' if flight=='通用' else flight,source,mode,identity))
        key=('*' if flight=='通用' else flight,source,mode,identity)
        if row is not None and target in (None,'') and scope in (None,''):
            continue
        if row is None or target not in row['boardingRoles'] or scope not in scopes:
            raise ValueError('接续航班范围引用未知的来源、目标或范围')
        used=positions[key].get(target,0)
        matches=[i for i,role in enumerate(row['boardingRoles']) if role==target]
        if used>=len(matches):
            raise ValueError('接续航班范围重复超过目标岗位数量')
        collected[key].setdefault(target,[]).append(scopes[scope])
        positions[key][target]=used+1
        if len(matches)==1:
            row.setdefault('targetFlightScopes',{})[target]=scopes[scope]
    for key,row in by_key.items():
        if any(row['boardingRoles'].count(target)>1 for target in row['boardingRoles']):
            if any(len(collected[key].get(target,()))!=row['boardingRoles'].count(target)
                   for target in row['boardingRoles'] if row['boardingRoles'].count(target)>1):
                raise ValueError('重复目标岗位的接续范围表不完整')
            row['targetFlightScopeList']=[collected[key][target].pop(0) if collected[key].get(target) else 'same-flight'
                                          for target in row['boardingRoles']]
            row.pop('targetFlightScopes',None)


def write_work_rules(book, settings, day, rotation_minutes, rotation_enabled):
    from .day_document import imported_day_from_dict
    from .imported_schedule import imported_day_to_scenario
    for name in SHEETS:
        if name in book.sheetnames:
            del book[name]
    meta = book.create_sheet('岗位搭配设置')
    for row in [['项目','内容'],['格式版本',1],['当天独立设置','是' if day.get('workRulesOverride') else '否'],
                ['说明','搭配表决定能否同人；大件去向仅优先，不绑定姓名或固定分钟。通用填通用，航班例外填航班号。'],
                ['当天确认','表示来源任务完成后确实能接上目标，不改变实际时段；改航班/轮换后须重新确认。']]:
        meta.append(row)
    pairs = book.create_sheet('岗位搭配'); pairs.append(PAIR_HEADER)
    baggage = book.create_sheet('大件接岗去向'); baggage.append(BAG_HEADER)
    groups = None
    if 'separationGroups' in settings or (day.get('workRulesOverride') and 'separationGroups' in (day.get('workRules') or {})):
        groups = book.create_sheet(GROUP_SHEET); groups.append(GROUP_HEADER)
    forbidden = None
    if 'forbiddenHandoffs' in settings or (day.get('workRulesOverride') and 'forbiddenHandoffs' in (day.get('workRules') or {})):
        forbidden=book.create_sheet(FORBIDDEN_SHEET);forbidden.append(FORBIDDEN_HEADER)
    staffing = None
    if 'staffingPreferences' in settings or (day.get('workRulesOverride') and 'staffingPreferences' in (day.get('workRules') or {})):
        staffing=book.create_sheet(STAFFING_SHEET);staffing.append(STAFFING_HEADER)
        meta.append(['优先分人说明','岗位二留空表示岗位一优先独立安排，与当前保障时段的其他航班岗位比较；选两岗表示同航班组合优先分开。先让更多可用人员上岗，再减少兼任；不增加缺岗，不改变硬规则。缺人允许兼任，停用特例不回退，删除恢复继承。'])
    windows = None
    if 'baggageWindow' in settings or (day.get('workRulesOverride') and 'baggageWindow' in (day.get('workRules') or {})):
        windows=book.create_sheet(BAGGAGE_WINDOW_SHEET);windows.append(BAGGAGE_WINDOW_HEADER)
    for label,rules in [('长期',settings),('当天',day.get('workRules') if day.get('workRulesOverride') else None)]:
        if rules is None:
            continue
        if 'compactWorkEnabled' in rules:
            meta.append([label+'尽量紧凑安排工作', '是' if rules['compactWorkEnabled'] else '否'])
        if 'staffingBalanceEnabled' in rules:
            meta.append([label+'启用通用人员分担', '是' if rules['staffingBalanceEnabled'] else '否'])
        if 'staffingBalanceFlights' in rules:
            meta.append([label+'人员分担航班',json.dumps(rules['staffingBalanceFlights'],ensure_ascii=False)])
        if 'baggageEnabled' in rules:
            meta.append([label+'启用大件行李拦截', '是' if rules['baggageEnabled'] else '否'])
        if 'baggageWindow' in rules:
            window=rules['baggageWindow']
            windows.append([label,'是' if window is not None else '否',
                window['startBeforeMinutes'] if window is not None else None,
                window['endBeforeMinutes'] if window is not None else None,
                window['rotationMinutes'] if window is not None else None,
                window.get('remainderToleranceMinutes') if window is not None else None,
                TIME_BASES.get(window.get('timeBasis')) if window is not None else None,
                HANDOFF_MODES.get(window.get('handoffMode')) if window is not None else None,
                window.get('twoPersonSecondRole') if window is not None else None])
        for r in rules['pairs']:
            pairs.append([label,'通用' if r['flightNo']=='*' else r['flightNo'],r['firstRole'],r['secondRole'],SCOPES[r['scope']],MODES[r['mode']]])
        for r in rules['baggage']:
            baggage.append([label,'通用' if r['flightNo']=='*' else r['flightNo'],r['position'],'、'.join(r['targetRoles']),'是' if r['enabled'] else '否'])
        for r in rules.get('separationGroups', []):
            groups.append([label,r['id'],r['name'],'通用' if r['flightNo']=='*' else r['flightNo'],
                           '、'.join(r['roles']),'是' if r['enabled'] else '否'])
        for r in rules.get('forbiddenHandoffs', []):
            for target in r['targets'] or [None]:
                forbidden.append([label,'通用' if r['flightNo']=='*' else r['flightNo'],r['sourceRole'],
                    target['role'] if target else None,FLOW_SCOPES[target['flightScope']] if target else None,'是' if r['enabled'] else '否'])
        for r in rules.get('staffingPreferences', []):
            staffing.append([label,'通用' if r['flightNo']=='*' else r['flightNo'],r['firstRole'],r['secondRole'],'是' if r['enabled'] else '否'])
    handoffs = book.create_sheet('当天接岗确认'); handoffs.append(HANDOFF_HEADER)
    raw = deepcopy(day)
    if not raw.get('workRulesOverride'):
        raw['workRules'] = deepcopy(settings)
    scenario,_ = imported_day_to_scenario(imported_day_from_dict(raw),rotation_minutes,rotation_enabled)
    tasks = {t.id:t for t in scenario.tasks}; flights = {f.id:f.flight_no for f in scenario.flights}
    for key in day.get('taskHandoffs',[]):
        try:
            a,b = json.loads(key)
            source,target = tasks[a[0]],tasks[b[0]]
            if task_handoff_key(source,target,scenario.service_date) != key:
                raise ValueError()
        except (ValueError,TypeError,KeyError,IndexError):
            raise ValueError('当天接岗确认已失效，请清除后重新导出')
        handoffs.append([flights.get(source.flight_id,''),source.role_id,format_minutes(source.start),format_minutes(source.end),
                         flights.get(target.flight_id,''),target.role_id,format_minutes(target.start),format_minutes(target.end)])


def read_work_rules(book, data):
    from .excel_io import configuration_day
    from .day_document import imported_day_from_dict
    from .imported_schedule import imported_day_to_scenario
    found = SHEETS & set(book.sheetnames)
    if not found:
        return
    if found & LEGACY_SHEETS != LEGACY_SHEETS:
        raise ValueError('岗位搭配、大件去向及当天确认四张表须完整保留')
    def rows(name,header):
        raw = list(book[name].values)
        if list(raw[0]) != header:
            raise ValueError(name+'表头无效')
        return [list(r) for r in raw[1:] if any(c is not None and c != '' for c in r)]
    meta = dict(rows('岗位搭配设置',['项目','内容']))
    if meta.get('格式版本') != 1 or meta.get('当天独立设置') not in {'是','否'}:
        raise ValueError('岗位搭配版本或当天设置标记无效')
    by_scope = {'长期':empty_work_rules(),'当天':empty_work_rules()}
    for label, rules in by_scope.items():
        compact_key = label+'尽量紧凑安排工作'
        if compact_key in meta:
            if meta[compact_key] not in {'是', '否'}:
                raise ValueError('尽量紧凑安排工作须为是或否')
            rules['compactWorkEnabled'] = meta[compact_key] == '是'
        staffing_key = label+'启用通用人员分担'
        if staffing_key in meta:
            if meta[staffing_key] not in {'是', '否'}:
                raise ValueError('通用人员分担启用须为是或否')
            rules['staffingBalanceEnabled'] = meta[staffing_key] == '是'
        scope_key=label+'人员分担航班'
        if scope_key in meta:
            try:
                rules['staffingBalanceFlights']=json.loads(meta[scope_key])
                validate_work_rules(rules)
            except (ValueError,TypeError) as error:
                raise ValueError('人员分担航班须为有效航班号列表') from error
        key = label+'启用大件行李拦截'
        if key in meta:
            if meta[key] not in {'是', '否'}:
                raise ValueError('大件行李拦截启用须为是或否')
            rules['baggageEnabled'] = meta[key] == '是'
    if BAGGAGE_WINDOW_SHEET in found:
        for rules in by_scope.values():rules['baggageWindow']=None
        seen=set()
        header=list(next(book[BAGGAGE_WINDOW_SHEET].values))
        if header not in (BAGGAGE_WINDOW_HEADER,BAGGAGE_WINDOW_HANDOFF_HEADER,BAGGAGE_WINDOW_BASIS_HEADER,BAGGAGE_WINDOW_TOLERANCE_HEADER,BAGGAGE_WINDOW_LEGACY_HEADER):
            raise ValueError('大件保障规则表头无效')
        for row in rows(BAGGAGE_WINDOW_SHEET,header):
            label,enabled,start,end,minutes,*extra=row
            tolerance=extra[0] if extra else None
            basis=extra[1] if len(extra)>1 else None
            handoff=extra[2] if len(extra)>2 else None
            second_role=extra[3] if len(extra)>3 else None
            if label not in by_scope or label in seen or enabled not in {'是','否'}:
                raise ValueError('大件保障规则设置范围、启用或重复行无效')
            seen.add(label)
            if enabled=='否':
                if any(v is not None and v!='' for v in (start,end,minutes,tolerance,basis,handoff,second_role)):
                    raise ValueError('关闭的大件保障规则请清空分钟列，避免误解')
            else:
                by_scope[label]['baggageWindow']=dict(startBeforeMinutes=start,endBeforeMinutes=end,rotationMinutes=minutes)
                if tolerance is not None and tolerance!='':
                    by_scope[label]['baggageWindow']['remainderToleranceMinutes']=tolerance
                if basis is not None and basis!='':
                    if basis not in TIME_BASES.values():
                        raise ValueError('大件保障规则时间依据无效')
                    by_scope[label]['baggageWindow']['timeBasis']=next(k for k,v in TIME_BASES.items() if v==basis)
                if handoff is not None and handoff!='':
                    if handoff not in HANDOFF_MODES.values():
                        raise ValueError('大件交接方式无效')
                    by_scope[label]['baggageWindow']['handoffMode']=next(k for k,v in HANDOFF_MODES.items() if v==handoff)
                if second_role is not None and second_role!='':
                    by_scope[label]['baggageWindow']['twoPersonSecondRole']=second_role
    if FORBIDDEN_SHEET in found:
        entries={};scopes=FLOW_FLIGHT_SCOPE_LABELS
        for rules in by_scope.values():rules['forbiddenHandoffs']=[]
        for label,flight,source,target,scope,enabled in rows(FORBIDDEN_SHEET,FORBIDDEN_HEADER):
            if label not in by_scope or enabled not in {'是','否'}:
                raise ValueError('禁止衔接设置范围或开关无效')
            key=(label,flight,source)
            if key not in entries:
                entries[key]=dict(flightNo='*' if flight=='通用' else flight,sourceRole=source,targets=[],enabled=enabled=='是')
                by_scope[label]['forbiddenHandoffs'].append(entries[key])
            entry=entries[key]
            if entry['enabled']!=(enabled=='是'):
                raise ValueError('同来源的禁止衔接启用状态不一致')
            if target is None and scope is None and enabled=='否':continue
            if scope not in scopes:
                raise ValueError('禁止衔接目标航班无效')
            entry['targets'].append(dict(role=target,flightScope=scopes[scope]))
    if STAFFING_SHEET in found:
        for rules in by_scope.values():rules['staffingPreferences']=[]
        for label,flight,first,second,enabled in rows(STAFFING_SHEET,STAFFING_HEADER):
            if label not in by_scope or enabled not in {'是','否'}:
                raise ValueError('优先分人设置范围或开关无效')
            by_scope[label]['staffingPreferences'].append(dict(flightNo='*' if flight=='通用' else flight,
                firstRole=first,secondRole='' if second is None else second,enabled=enabled=='是'))
    if GROUP_SHEET in found:
        import re
        for rules in by_scope.values():
            rules['separationGroups'] = []
        for label,key,name,flight,roles,enabled in rows(GROUP_SHEET,GROUP_HEADER):
            if label not in by_scope or enabled not in {'是','否'}:
                raise ValueError('岗位分人组范围或启用选项无效')
            by_scope[label]['separationGroups'].append(dict(id=key,name=name,
                flightNo='*' if flight=='通用' else flight,
                roles=[s.strip() for s in re.split('[、,，\n]',roles or '') if s.strip()],enabled=enabled=='是'))
    scopes = {v:k for k,v in SCOPES.items()}; modes = {v:k for k,v in MODES.items()}
    for label,flight,a,b,scope,mode in rows('岗位搭配',PAIR_HEADER):
        if label not in by_scope or scope not in scopes or mode not in modes:
            raise ValueError('岗位搭配设置范围或选项无效')
        by_scope[label]['pairs'].append(dict(flightNo='*' if flight=='通用' else flight,firstRole=a,secondRole=b,scope=scopes[scope],mode=modes[mode]))
    for label,flight,position,targets,enabled in rows('大件接岗去向',BAG_HEADER):
        if label not in by_scope or enabled not in {'是','否'}:
            raise ValueError('大件接岗范围或启用选项无效')
        import re
        by_scope[label]['baggage'].append(dict(flightNo='*' if flight=='通用' else flight,position=position,
            targetRoles=[s.strip() for s in re.split('[、,，\n]',targets or '') if s.strip()],enabled=enabled=='是'))
    for rules in by_scope.values():
        validate_work_rules(rules,data['day']['roleNames'])
    override = meta['当天独立设置']=='是'
    if not override and any(by_scope['当天'].values()):
        raise ValueError('当天独立设置关闭时不应填写当天搭配，避免静默忽略')
    data['workRules'] = by_scope['长期']
    data['day']['workRulesOverride'] = override
    data['day']['workRules'] = by_scope['当天'] if override else deepcopy(data['workRules'])
    raw = configuration_day(data)
    settings = data.get('dayOverrides',{}).get('settings',{})
    scenario, _ = imported_day_to_scenario(imported_day_from_dict(raw),settings.get('rotationMinutes',data['rotationMinutes']),settings.get('rotationEnabled',data['rotationEnabled']))
    options = task_handoff_options(scenario)
    tasks = {t.id:t for t in scenario.tasks}; flights = {f.id:f.flight_no for f in scenario.flights}
    keys = {}
    for o in options:
        source,target = tasks[o['sourceTaskId']],tasks[o['targetTaskId']]
        row = (flights.get(source.flight_id,''),source.role_id,format_minutes(source.start),format_minutes(source.end),
               flights.get(target.flight_id,''),target.role_id,format_minutes(target.start),format_minutes(target.end))
        keys[row] = o['key']
    confirmed = []
    for row in rows('当天接岗确认',HANDOFF_HEADER):
        key = keys.get(tuple(row))
        if not key or key in confirmed:
            raise ValueError('当天接岗确认已失效或重复，请按当前航班/岗位/轮次重新确认')
        confirmed.append(key)
    if confirmed:
        data['day']['taskHandoffs'] = confirmed
