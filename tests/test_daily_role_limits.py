from dataclasses import replace
from pathlib import Path
from copy import deepcopy
import tempfile
import unittest

from gate_schedule.domain import Assignment, Flight, Member, Scenario, Task
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.manual_editing import candidate_options
from gate_schedule.workbench import Workbench
from gate_schedule.workspace_document import plan_scenario
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.configuration_transfer import prepare_export
from gate_schedule.browser_runtime import BrowserStore, validate_cloud_documents
from gate_schedule.group_workspaces import GroupWorkspaces
from openpyxl import load_workbook
from io import BytesIO


def limits(count=1, enabled=True):
    return [dict(roleName='核验', enabled=enabled, maxCount=count)]


def scene(count=1, enabled=True):
    flights = tuple(Flight(str(i), 'F'+str(i), '2063-08-24', 600+i*100, 660+i*100) for i in range(3))
    base = Scenario('2063-08-24', flights,
        (Member('a','甲',frozenset(('核验','接机')),0), Member('b','乙',frozenset(('核验','接机')),0)),
        tuple(Task(str(i),f.id,'核验',f.window_start,f.window_end,1,'mobile') for i,f in enumerate(flights)))
    return scenario_from_dict({**scenario_to_dict(base), 'dailyRoleLimits':limits(count,enabled)})


class DailyRoleLimitTests(unittest.TestCase):
    def test_cap_partial_two_and_disabled(self):
        for count, enabled, expected in [(1,True,2),(2,True,3),(1,False,3)]:
            s=scene(count,enabled)
            result=solve(s,allow_partial=True)
            self.assertEqual(expected,len(result.assignments))
            self.assertFalse([i for i in validate_schedule(s,result.assignments) if i.code!='coverage_shortfall'])

    def test_legal_then_manual_corruption_and_candidates(self):
        s=scene()
        legal=(Assignment('0','a'),Assignment('1','b'))
        self.assertFalse([i for i in validate_schedule(s,legal) if i.code!='coverage_shortfall'])
        broken=(*legal,Assignment('2','a'))
        issues=[i for i in validate_schedule(s,broken) if i.code=='daily_role_limit_exceeded']
        self.assertEqual(1,len(issues))
        self.assertEqual('a',issues[0].member_id)
        self.assertEqual({'0','2'},set(issues[0].related_task_ids))
        option=next(o for o in candidate_options(s,legal,'2') if o['id']=='a')
        self.assertFalse(option['available'])
        self.assertTrue(any('上限' in r for r in option['reasons']))

    def test_other_role_split_and_shared_rotation_count(self):
        s=scene()
        other=replace(s.tasks[2],role_id='接机')
        split=replace(s.tasks[0],id='split',start=610,end=620,concurrent=True)
        original=replace(s.tasks[0],end=610,concurrent=True)
        s=replace(s,tasks=(original,split,other))
        self.assertNotIn('daily_role_limit_exceeded',{i.code for i in validate_schedule(s,tuple(Assignment(t.id,'a') for t in s.tasks))})
        shared=replace(original,id='shared',covered_flight_ids=('0','1'))
        s=replace(s,tasks=(shared,))
        self.assertNotIn('daily_role_limit_exceeded',{i.code for i in validate_schedule(s,(Assignment('shared','a'),))})

    def test_invalid_and_legacy_serialization(self):
        data=scenario_to_dict(scene())
        self.assertEqual(limits(),data['dailyRoleLimits'])
        for value in (0,-1,True,1.5,'2',None):
            with self.subTest(value=value),self.assertRaises(ValueError):
                scenario_from_dict({**data,'dailyRoleLimits':limits(value)})
        for rows in (None,{},limits()+limits(),[dict(roleName='核验',enabled=1,maxCount=1)]):
            with self.subTest(rows=rows),self.assertRaises(ValueError):
                scenario_from_dict({**data,'dailyRoleLimits':rows})
        data.pop('dailyRoleLimits')
        self.assertNotIn('dailyRoleLimits',scenario_to_dict(scenario_from_dict(data)))

    def test_fixed_excess_is_infeasible_and_shortfall_explained(self):
        s=scene()
        fixed=replace(s,tasks=tuple(replace(t,locked_member_ids=('a',)) for t in s.tasks))
        self.assertEqual('INFEASIBLE',solve(fixed,allow_partial=True).status)
        result=solve(s,allow_partial=True)
        missing=[i for i in validate_schedule(s,result.assignments) if i.code=='coverage_shortfall']
        self.assertEqual(1,len(missing))
        self.assertIn('每日上限1次',missing[0].message)
        invalid=replace(s,daily_role_limits=({'roleName':'核验','enabled':True,'maxCount':0},))
        self.assertIn('invalid_daily_role_limits',{i.code for i in validate_schedule(invalid,())})

    def test_multi_person_separate_roles_and_service_day(self):
        s=scene()
        s=replace(s,tasks=(replace(s.tasks[0],required_count=2),s.tasks[1]))
        result=solve(s,allow_partial=True)
        self.assertEqual(2,len(result.assignments))
        for day in ('2063-08-24','2063-08-25'):
            one=replace(s,service_date=day,tasks=s.tasks[:1])
            self.assertEqual(2,len(solve(one).assignments))

    def test_rotation_duties_are_independent_even_with_shared_flights(self):
        from gate_schedule.domain import Rotation, daily_role_duty_groups
        s=scene()
        a=replace(s.tasks[0],task_kind='rotation',covered_flight_ids=('0','1'),start=600,end=620)
        b=replace(a,id='turn2',start=620,end=640)
        s=replace(s,tasks=(a,b),rotations=(Rotation(a.id,'pool',600,620,1,('a','b'),0),Rotation(b.id,'pool',620,640,1,('a','b'),1)))
        self.assertEqual(((a.id,),(b.id,)),daily_role_duty_groups(s,'核验'))
        self.assertNotIn('daily_role_limit_exceeded',{i.code for i in validate_schedule(s,(Assignment(a.id,'a'),Assignment(b.id,'b')))})
        self.assertIn('daily_role_limit_exceeded',{i.code for i in validate_schedule(s,(Assignment(a.id,'a'),Assignment(b.id,'a')))})


def configuration():
    flights=[dict(id=str(i),flightNo='F'+str(i),windowStart=f'{10+i*2:02}:00',windowEnd=f'{11+i*2:02}:00') for i in range(3)]
    roles=['核验','接机1']
    return dict(rotationEnabled=False,rotationMinutes=60,handoffPreferences=[],dailyRoleLimits=limits(),
        day=dict(serviceDate='2063-08-24',title='每日次数验收',flights=flights,roleNames=roles,roster=['甲','乙'],
        remarks=[],remarksReviewed=True,extraOccupancies=[],releasePolicy='task',attendanceMode='duty',
        roleConfigs=[dict(roleName=r,requiredCount=1 if r=='核验' else 0,workMode='timed') for r in roles],
        memberConfigs=[dict(memberName=n,eligibleRoleNames=roles) for n in ['甲','乙']],
        memberAvailability=[dict(memberName=n,participating=True) for n in ['甲','乙']],
        cells=[dict(id=f['id']+r,flightId=f['id'],flightNo=f['flightNo'],roleName=r,rawValue='',internalNames=[],externalLabels=[],semantics='empty') for f in flights for r in roles]))


class DailyRoleLimitConfigurationTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp',prefix='daily-limits-')
        self.addCleanup(self.temp.cleanup)
        self.wb=Workbench(Path(self.temp.name)/'source.db')
        self.command('import-complete-configuration',configuration())
        for role in self.wb.snapshot()['configuration']['roleConfigs']:
            if role['roleName'] not in ('核验','接机1'):
                self.command('save-role',{**role,'requiredCount':0})

    def command(self,action,payload=None,wb=None):
        wb=wb or self.wb;s=wb.snapshot()
        return wb.execute(s['revision'],action,payload or {},s['selectedPlanId'])

    def save(self,rows,wb=None):
        wb=wb or self.wb;s=wb.snapshot()
        return self.command('save-rules',dict(configuration=s['configuration'],dailyRoleLimits=rows,
            balanceSettings=s['balanceSettings'],preferences=s['handoffPreferences']),wb)

    def test_excel_json_backup_restart_and_actual_effect_with_formal_preserved(self):
        self.save(limits(2));s=self.command('solve');pid=s['selectedPlanId']
        self.assertEqual(3,len(s['plans'][pid]['draft']))
        self.command('archive-only');formal=deepcopy(self.wb.snapshot()['plans'][pid]['adopted'])
        s=self.save(limits(1))
        self.assertEqual(limits(2),s['plans'][pid]['dailyRoleLimits'])
        self.assertTrue(s['plans'][pid]['configurationStatus']['stale'])
        excel=import_complete_configuration(self.wb.export_complete_configuration())
        exported=prepare_export(self.wb.backup()['state']).payload
        for label,payload in [('excel',excel),('json',exported)]:
            self.assertEqual(limits(),payload['dailyRoleLimits'])
            path=Path(self.temp.name)/(label+'.db');target=Workbench(path)
            self.command('import-complete-configuration',payload,target)
            target=Workbench(path)
            s=self.command('solve',wb=target);p=s['plans'][s['selectedPlanId']]
            self.assertEqual(2,len(p['draft']))
            self.assertEqual(limits(),list(plan_scenario(p)[0].daily_role_limits))
            self.assertEqual(formal,s['plans'][pid]['adopted'])
        restored=Workbench(Path(self.temp.name)/'backup.db');restored.restore(0,self.wb.backup())
        s=self.command('solve',wb=restored)
        self.assertEqual(2,len(s['plans'][pid]['draft']))
        self.assertEqual(formal,s['plans'][pid]['adopted'])

    def test_manual_excess_undo_archive_restore_and_new_day(self):
        s=self.command('solve');p=s['plans'][s['selectedPlanId']]
        self.assertEqual(2,len(p['draft']))
        task=next(t for t in p['schedule']['tasks'] if t['id'] not in {a['taskId'] for a in p['draft']})
        member=p['draft'][0]['memberId']
        s=self.command('edit-slot',dict(taskId=task['id'],slot=0,memberId=member))
        p=s['plans'][p['id']]
        self.assertIn('daily_role_limit_exceeded',{i['code'] for i in p['issues']})
        self.command('undo-edit');self.assertEqual(2,len(self.wb.snapshot()['plans'][p['id']]['draft']))
        self.command('edit-slot',dict(taskId=task['id'],slot=0,memberId=member))
        self.command('archive-only')
        book=load_workbook(BytesIO(self.wb.export(p['id'])))
        self.assertIn('daily_role_limit_exceeded',{row[0] for row in book['排班问题'].iter_rows(values_only=True)})
        target=Workbench(Path(self.temp.name)/'manual.db');target.restore(0,self.wb.backup())
        self.assertIn('daily_role_limit_exceeded',{i['code'] for i in target.snapshot()['plans'][p['id']]['adopted']['issues']})
        s=self.command('new-plan',dict(serviceDate='2063-08-25',flightNos=['F0','F1','F2']))
        self.assertEqual(limits(),s['plans'][s['selectedPlanId']]['dailyRoleLimits'])

    def test_missing_preserves_clear_disables_and_invalid_is_atomic(self):
        self.save(limits(2,False));s=self.command('solve')
        self.assertEqual(3,len(s['plans'][s['selectedPlanId']]['draft']))
        payload=configuration();payload.pop('dailyRoleLimits')
        self.assertEqual(limits(2,False),self.command('import-complete-configuration',payload)['dailyRoleLimits'])
        book=load_workbook(BytesIO(self.wb.export_complete_configuration()));del book['每日岗位次数上限']
        stream=BytesIO();book.save(stream)
        old=import_complete_configuration(stream.getvalue());self.assertNotIn('dailyRoleLimits',old)
        self.assertEqual(limits(2,False),self.command('import-complete-configuration',old)['dailyRoleLimits'])
        before=self.wb.backup()
        for rows in (None,limits(0),limits(1.5),limits(True),limits()+limits(),[dict(roleName='不存在',enabled=True,maxCount=1)]):
            with self.subTest(rows=rows),self.assertRaises(ValueError):self.save(rows)
            self.assertEqual(before,self.wb.backup())
        s=self.wb.snapshot()
        self.command('save-rules',dict(configuration=s['configuration'],balanceSettings=s['balanceSettings'],preferences=s['handoffPreferences']))
        self.assertEqual(limits(2,False),self.wb.snapshot()['dailyRoleLimits'])
        self.save([]);self.assertEqual([],self.wb.snapshot()['dailyRoleLimits'])

    def test_clear_settings_marks_generated_result_stale_and_legacy_empty_does_not(self):
        s=self.command('solve');pid=s['selectedPlanId']
        self.assertFalse(s['plans'][pid]['configurationStatus']['stale'])
        s=self.save([])
        self.assertTrue(s['plans'][pid]['configurationStatus']['stale'])
        s=self.command('solve')
        self.assertEqual(3,len(s['plans'][pid]['draft']))
        from gate_schedule.configuration_status import configuration_status
        raw=self.wb.backup()['state'];raw['plans'][pid]['configurationBaseline']['categories'].pop('每日岗位次数上限')
        self.assertFalse(configuration_status(raw,raw['plans'][pid])['stale'])

    def test_old_formal_without_new_field_keeps_original_contract(self):
        self.save([]);s=self.command('solve');pid=s['selectedPlanId'];self.command('archive-only')
        backup=self.wb.backup();p=backup['state']['plans'][pid]
        p.pop('dailyRoleLimits');p['adopted']['scenario'].pop('dailyRoleLimits')
        formal=deepcopy(p['adopted'])
        target=Workbench(Path(self.temp.name)/'old-formal.db');target.restore(0,backup)
        self.assertIsNone(plan_scenario(target.backup()['state']['plans'][pid])[0].daily_role_limits)
        self.save(limits(),target)
        self.assertEqual(formal,target.snapshot()['plans'][pid]['adopted'])
        target.restore(target.snapshot()['revision'],target.backup())
        self.assertEqual(formal,target.snapshot()['plans'][pid]['adopted'])

    def test_old_cloud_load_and_new_settings_roundtrip_without_rewrite(self):
        store=BrowserStore();groups=GroupWorkspaces(Path('unused'),store=store)
        wb=groups.workbench('A');s=wb.snapshot();wb.execute(s['revision'],'import-complete-configuration',configuration())
        documents=deepcopy(store.documents)
        validate_cloud_documents(documents)
        old=deepcopy(documents)
        for state in old[GroupWorkspaces.KEY]['groups'].values():state.pop('dailyRoleLimits',None)
        before=deepcopy(old);validate_cloud_documents(old)
        self.assertEqual(before,old)
        restored=GroupWorkspaces(Path('unused'),store=BrowserStore(documents)).workbench('A')
        s=restored.snapshot();s=restored.execute(s['revision'],'solve',{},s['selectedPlanId'])
        self.assertEqual(2,len(s['plans'][s['selectedPlanId']]['draft']))

    def test_encoded_chinese_task_candidate_route_reports_limit(self):
        from tests.test_browser_runtime import BrowserRuntimeTests
        from urllib.parse import quote
        import json
        store=BrowserStore();groups=GroupWorkspaces(Path('unused'),store=store)
        wb=groups.workbench('A');s=wb.snapshot();wb.execute(s['revision'],'import-complete-configuration',configuration())
        s=wb.snapshot();s=wb.execute(s['revision'],'solve',{},s['selectedPlanId']);p=s['plans'][s['selectedPlanId']]
        missing=next(t for t in p['schedule']['tasks'] if t['id'] not in {a['taskId'] for a in p['draft']})
        status,content,_=BrowserRuntimeTests().request(store.documents,
            f"/api/groups/A/workspace/candidates/{p['id']}/{quote(missing['id'])}?slot=0")
        self.assertEqual(200,status,content)
        self.assertTrue(all(not o['available'] and any('上限' in r for r in o['reasons']) for o in json.loads(content)))

    def test_group_excel_preserves_different_limits_and_actual_use(self):
        store=BrowserStore();groups=GroupWorkspaces(Path('unused'),store=store)
        for group,rows in [('A',limits()),('B',limits(2,False))]:
            cfg=configuration();cfg['dailyRoleLimits']=rows
            wb=groups.workbench(group);s=wb.snapshot()
            wb.execute(s['revision'],'import-complete-configuration',cfg)
            for role in wb.snapshot()['configuration']['roleConfigs']:
                if role['roleName'] not in cfg['day']['roleNames']:
                    s=wb.snapshot();wb.execute(s['revision'],'save-role',{**role,'requiredCount':0})
        payload=import_complete_configuration(groups.export_configuration('A'))
        target_store=BrowserStore();target=GroupWorkspaces(Path('unused'),store=target_store)
        preview=target.preview_configuration('A',payload)
        target.import_configuration('A',preview['expectedRevision'],preview['payload'])
        reopened=GroupWorkspaces(Path('unused'),store=BrowserStore(target_store.documents))
        for group,rows,expected in [('A',limits(),2),('B',limits(2,False),3)]:
            wb=reopened.workbench(group);s=wb.snapshot()
            self.assertEqual(rows,s['dailyRoleLimits'])
            s=wb.execute(s['revision'],'solve',{},s['selectedPlanId'])
            self.assertEqual(expected,len(s['plans'][s['selectedPlanId']]['draft']))


if __name__=='__main__':
    unittest.main()
