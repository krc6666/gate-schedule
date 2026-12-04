"""航班岗位资格必须从界面配置传播到独立校验，不能串航班。"""
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from gate_schedule.domain import Assignment, Member, Scenario, Flight, Task
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench
from gate_schedule.workspace_document import plan_scenario
from tests.test_balance_configuration import configuration


def flight_qualification_configuration():
    value=configuration();value.pop('balanceSettings')
    role='督导';day=value['day'];day['roleNames']=[role]
    day['roleConfigs']=[dict(roleName=role,requiredCount=1,workMode='continuous',concurrent=False)]
    for m in day['memberConfigs']:m['eligibleRoleNames']=[role]
    for f,c,no in zip(day['flights'],day['cells'],['FD100','CX200']):
        f['flightNo']=no;c.update(flightNo=no,roleName=role)
    return value


class FlightQualificationsTests(unittest.TestCase):
    def test_task_list_is_authoritative_in_solver_and_validator(self):
        data = dict(serviceDate='2026-12-04', flights=[dict(id='fd',flightNo='FD100',windowStart='08:00',windowEnd='09:00'),dict(id='cx',flightNo='CX200',windowStart='10:00',windowEnd='11:00')],
                    members=[dict(id=n,name=n,eligibleRoleIds=['督导'],availableFrom='00:00') for n in ['甲','乙']],
                    tasks=[dict(id=f,flightId=f,roleId='督导',start=start,end=end,requiredCount=1,taskKind='mobile',qualifiedMemberIds=[n]) for f,start,end,n in [('fd','08:00','09:00','甲'),('cx','10:00','11:00','乙')]])
        scenario=scenario_from_dict(data)
        result=solve(scenario)
        self.assertEqual({(a.task_id,a.member_id) for a in result.assignments},{('fd','甲'),('cx','乙')})
        broken=[Assignment('fd','乙'),Assignment('cx','甲')]
        self.assertEqual(len([i for i in validate_schedule(scenario,broken) if i.code=='ineligible']),2)
        self.assertEqual(scenario_to_dict(scenario)['tasks'][0]['qualifiedMemberIds'],['甲'])

    def test_empty_list_is_not_legacy_missing_field(self):
        from gate_schedule.domain import eligible_task_member
        member=Member('甲','甲',frozenset(['督导']),0)
        task=Task('t','f','督导',480,540,1,'mobile',qualified_member_ids=())
        scenario=Scenario('2026-12-04',(Flight('f','FD100','2026-12-04',480,540),),(member,),(task,))
        self.assertFalse(eligible_task_member(scenario,member,task))
        self.assertTrue(eligible_task_member(scenario,member,replace(task,qualified_member_ids=None)))

    def test_workbench_save_is_scoped_and_new_day_compiles_it(self):
        with TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp') as directory:
            w=Workbench(Path(directory)/'workspace.db')
            s=w.execute(w.snapshot()['revision'],'import-complete-configuration',configuration())
            f=s['flightLibrary'][0]; role=f['roleNames'][0]; person=s['people'][0]
            before=deepcopy(s['flightLibrary'])
            s=w.execute(s['revision'],'save-flight-qualification',dict(flightNo=f['flightNo'],roleName=role,qualifiedMemberIds=[person['id']]))
            actual=next(r for r in s['flightLibrary'][0]['roles'] if r['roleName']==role)
            self.assertEqual(actual['qualifiedMemberIds'],[person['id']])
            self.assertEqual(s['flightLibrary'][1:],before[1:])
            s=w.execute(s['revision'],'new-plan',dict(serviceDate='2026-12-06',flightNos=[f['flightNo']]))
            day=s['plans'][s['selectedPlanId']]['day']
            self.assertEqual(next(c for c in day['cells'] if c['roleName']==role)['qualifiedMemberNames'],[person['name']])

    def test_manual_candidates_use_flight_lists(self):
        with TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp') as directory:
            w=Workbench(Path(directory)/'workspace.db')
            s=w.execute(w.snapshot()['revision'],'import-complete-configuration',flight_qualification_configuration())
            for no, identity in [('FD100','stable-a'),('CX200','stable-b')]:
                s=w.execute(s['revision'],'save-flight-qualification',dict(flightNo=no,roleName='督导',qualifiedMemberIds=[identity]))
            s=w.execute(s['revision'],'refresh-people',{},s['selectedPlanId'])
            pid=s['selectedPlanId'];scenario,issues=plan_scenario(s['plans'][pid])
            self.assertFalse(issues)
            for task, expected in zip(scenario.tasks,['stable-a','stable-b']):
                candidates=w.candidates(pid,task.id)
                self.assertEqual([c['id'] for c in candidates if c['available']],[expected])
                self.assertTrue(any('资格' in reason for c in candidates if c['id']!=expected for reason in c['reasons']))

    def test_shared_baggage_requires_all_covered_flight_qualifications(self):
        from gate_schedule.day_document import imported_day_from_dict
        from gate_schedule.imported_schedule import imported_day_to_scenario
        data=configuration()['day'];data['roleNames']=['大件行李拦截']
        data['roleConfigs']=[dict(roleName='大件行李拦截',requiredCount=1)]
        for m in data['memberConfigs']: m['eligibleRoleNames']=['大件行李拦截']
        data['flights'][1].update(windowStart='10:30',windowEnd='11:30')
        for c, names in zip(data['cells'],[['甲'],['乙']]):
            c.update(roleName='大件行李拦截',workStart='10:00',workEnd='11:30',qualifiedMemberNames=names)
        scenario,issues=imported_day_to_scenario(imported_day_from_dict(data),baggage_rotation_enabled=False)
        self.assertFalse(issues,issues)
        shared=[t for t in scenario.tasks if len(t.covered_flight_ids)>1]
        self.assertTrue(shared)
        for t in shared:self.assertEqual(t.qualified_member_ids,())
        self.assertTrue(any(i.code=='ineligible' for i in validate_schedule(scenario,[Assignment(shared[0].id,'甲')])))

    def test_excel_backup_restart_old_config_and_explicit_empty(self):
        from io import BytesIO
        from openpyxl import load_workbook
        from gate_schedule.excel_io import import_complete_configuration
        with TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp') as directory:
            path=Path(directory)/'source.db';w=Workbench(path)
            s=w.execute(w.snapshot()['revision'],'import-complete-configuration',configuration())
            role=s['flightLibrary'][0]['roleNames'][0]
            for f, ids in zip(s['flightLibrary'],[['stable-a'],[]]):
                s=w.execute(s['revision'],'save-flight-qualification',dict(flightNo=f['flightNo'],roleName=role,qualifiedMemberIds=ids))
            s=w.execute(s['revision'],'refresh-people',{},s['selectedPlanId'])
            original=deepcopy(s['flightLibrary'])
            content=w.export_complete_configuration()
            payload=import_complete_configuration(content)
            self.assertEqual([r['qualifiedMemberIds'] for f in payload['flightLibrary'] for r in f['roles']], [['stable-a'],[]])
            target=Workbench(Path(directory)/'target.db')
            st=target.execute(target.snapshot()['revision'],'import-complete-configuration',payload)
            self.assertEqual(st['flightLibrary'],original)
            target=Workbench(Path(directory)/'target.db')
            st=target.snapshot();scenario,_=plan_scenario(st['plans'][st['selectedPlanId']])
            by_no={f.id:f.flight_no for f in scenario.flights}
            self.assertEqual({by_no[t.flight_id]:t.qualified_member_ids for t in scenario.tasks},{'A100':('stable-a',),'B200':()})
            # Legacy import may still change its old global matrix; explicit flight lists survive.
            st=target.execute(st['revision'],'import-complete-configuration',configuration())
            self.assertEqual(st['flightLibrary'],original)
            self.assertEqual([c['qualifiedMemberNames'] for c in st['plans'][st['selectedPlanId']]['day']['cells']], [['甲'], []])
            backup=target.backup();restored=Workbench(Path(directory)/'restored.db')
            st=restored.restore(restored.snapshot()['revision'],backup)
            self.assertEqual(st['flightLibrary'],original)
            book=load_workbook(BytesIO(content));del book['航班岗位资质'];out=BytesIO();book.save(out)
            with self.assertRaisesRegex(ValueError,'资质工作表缺失'):import_complete_configuration(out.getvalue())

    def test_day_excel_and_legacy_edit_preserve_independent_lists(self):
        from gate_schedule.day_document import imported_day_from_dict
        from gate_schedule.excel_io import export_imported_day, import_day, update_imported_day
        data = configuration()['day']
        for c, names in zip(data['cells'], [['甲'], []]):
            c['qualifiedMemberNames'] = names
        day = imported_day_from_dict(data)
        restored = import_day(export_imported_day(day), day.service_date)
        self.assertEqual([c.qualified_member_names for c in restored.cells], [('甲',), ()])
        edited = update_imported_day(restored, [{'id': restored.cells[0].id, 'rawValue': ''}])
        self.assertEqual(edited.cells[0].qualified_member_names, ('甲',))

    def test_import_maps_names_to_target_ids_and_copy_rename_delete(self):
        with TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp') as directory:
            w = Workbench(Path(directory)/'workspace.db')
            value = flight_qualification_configuration()
            s = w.execute(w.snapshot()['revision'], 'import-complete-configuration', value)
            role = '督导'
            # Same names with different source identities must keep target identities.
            value['peopleIds'] = {'甲': 'source-a', '乙': 'source-b'}
            value['flightLibrary'] = deepcopy(s['flightLibrary'])
            for f, identity in zip(value['flightLibrary'], ['source-a', 'source-b']):
                f['roles'][0]['qualifiedMemberIds'] = [identity]
            s = w.execute(s['revision'], 'import-complete-configuration', value)
            self.assertEqual([f['roles'][0]['qualifiedMemberIds'] for f in s['flightLibrary']], [['stable-a'], ['stable-b']])
            s = w.execute(s['revision'], 'copy-flight-roles', {'sourceNo': 'FD100', 'targetNos': ['CX200']})
            self.assertEqual(s['flightLibrary'][1]['roles'][0]['qualifiedMemberIds'], ['stable-a'])
            s = w.execute(s['revision'], 'refresh-people', {}, s['selectedPlanId'])
            s = w.execute(s['revision'], 'save-person', dict(id='stable-a', name='甲改名'))
            s = w.execute(s['revision'], 'refresh-people', {}, s['selectedPlanId'])
            self.assertEqual([c['qualifiedMemberNames'] for c in s['plans'][s['selectedPlanId']]['day']['cells']], [['甲改名'], ['甲改名']])
            s = w.execute(s['revision'], 'delete-person', {'id': 'stable-a'})
            self.assertEqual([f['roles'][0]['qualifiedMemberIds'] for f in s['flightLibrary']], [[], []])
            # Export must remove retired identities from editable lists, retaining history.
            w.export_complete_configuration()

    def test_new_template_lists_do_not_rewrite_legacy_day_during_export(self):
        from gate_schedule.excel_io import import_complete_configuration
        with TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp') as directory:
            w=Workbench(Path(directory)/'workspace.db')
            s=w.execute(w.snapshot()['revision'],'import-complete-configuration',configuration())
            flight=s['flightLibrary'][0]
            s=w.execute(s['revision'],'save-flight-qualification',dict(flightNo=flight['flightNo'],roleName=flight['roleNames'][0],qualifiedMemberIds=[]))
            data=import_complete_configuration(w.export_complete_configuration())
            self.assertEqual(data['flightLibrary'][0]['roles'][0]['qualifiedMemberIds'],[])
            self.assertEqual(data['day']['cells'][0]['qualifiedMemberNames'],['甲','乙'])

    def test_explicit_qualification_does_not_require_legacy_role_and_fixed_cannot_bypass(self):
        from gate_schedule.domain import eligible_task_member
        member = Member('甲', '甲', frozenset(), 0)
        task = Task('t', 'f', '督导', 480, 540, 1, 'mobile', qualified_member_ids=('甲',))
        scenario = Scenario('2026-12-04', (Flight('f','FD100','2026-12-04',480,540),), (member,), (task,))
        self.assertTrue(eligible_task_member(scenario, member, task))
        self.assertFalse(validate_schedule(scenario, [Assignment('t', '甲')]))
        denied = replace(scenario, tasks=(replace(task, qualified_member_ids=(), locked_member_ids=('甲',)),))
        self.assertTrue(any(i.code == 'ineligible' for i in validate_schedule(denied, [Assignment('t', '甲')])))


if __name__=='__main__': unittest.main()
