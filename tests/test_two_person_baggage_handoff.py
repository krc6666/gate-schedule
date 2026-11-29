from copy import deepcopy
from dataclasses import replace
from pathlib import Path
import tempfile
import unittest

from gate_schedule.day_document import imported_day_from_dict
from gate_schedule.domain import Assignment, flow_preference, flow_target_rank, task_rule_roles, task_timing_label
from gate_schedule.imported_schedule import imported_day_to_scenario
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.manual_editing import candidate_options
from gate_schedule.workbench import Workbench
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.domain import task_handoff_roles, validate_baggage_window
from io import BytesIO
from openpyxl import load_workbook
from tests.test_baggage_flow_roles import turn_day, preference


def two_person_day(count=2):
    day=turn_day()
    day['workRules']['baggageWindow'].update(timeBasis='flight-window',handoffMode='flexible',remainderToleranceMinutes=0,twoPersonSecondRole='大件3')
    day['flights'][0].update(windowStart='08:00',windowEnd={1:'09:00',2:'10:00',3:'11:00',4:'12:00'}[count])
    for row in day['roleConfigs']:
        if row['roleName']=='登机1':row['requiredCount']=0
    return day


def current_scene(count=2):
    scenario,issues=imported_day_to_scenario(imported_day_from_dict(two_person_day(count)))
    assert not issues,issues
    return scenario


class TwoPersonBaggageHandoffTests(unittest.TestCase):
    def test_two_people_use_first_and_third_routes_while_physical_identity_stays_second(self):
        scenario=current_scene()
        bags=[next(t for t in scenario.tasks if t.id==r.task_id) for r in scenario.rotations]
        self.assertEqual(['大件1','大件3'],[flow_preference(scenario,t)['arrivalRole'] for t in bags])
        self.assertEqual(('大件2','大件行李拦截'),task_rule_roles(scenario,bags[1]))
        self.assertIn('接续沿用大件3',task_timing_label(bags[1],scenario))
        result=solve(scenario)
        self.assertEqual([],validate_schedule(scenario,result.assignments))
        owners={a.task_id:a.member_id for a in result.assignments}
        target=next(t for t in scenario.tasks if t.role_id=='登机2')
        self.assertEqual(owners[bags[1].id],owners[target.id])
        raw=scenario_to_dict(scenario);self.assertEqual('大件3',raw['workRules']['baggageWindow']['twoPersonSecondRole'])
        self.assertEqual(scenario,scenario_from_dict(raw))
        raw['workRules']['baggageWindow'].pop('twoPersonSecondRole');old=scenario_from_dict(raw)
        self.assertEqual('大件2',flow_preference(old,bags[1])['arrivalRole'])

    def test_three_and_four_people_stay_sequential_and_one_does_not_become_third(self):
        for count,expected in ((1,['大件1']),(3,['大件1','大件2','大件3'])):
            s=current_scene(count)
            self.assertEqual(expected,[flow_preference(s,next(t for t in s.tasks if t.id==r.task_id))['arrivalRole'] for r in s.rotations])
        s=current_scene(4)
        last=next(t for t in s.tasks if t.id==s.rotations[-1].task_id)
        self.assertIsNone(flow_preference(s,last))

    def test_choice_switches_both_ways_without_changing_physical_rules(self):
        s=current_scene();bag=next(t for t in s.tasks if t.id==s.rotations[1].task_id)
        for choice in ('大件2','大件3','大件2'):
            rules=deepcopy(s.work_rules);rules['baggageWindow']['twoPersonSecondRole']=choice
            sc=replace(s,work_rules=rules)
            self.assertEqual(choice,flow_preference(sc,bag)['arrivalRole'])
            self.assertEqual('大件2',task_rule_roles(sc,bag)[0])
        for invalid in (None,True,2,'大件1',''):
            window={**s.work_rules['baggageWindow'],'twoPersonSecondRole':invalid}
            with self.subTest(invalid=invalid),self.assertRaises(ValueError):validate_baggage_window(window)

    def test_mixed_pools_fragments_and_partial_staffing_do_not_change_required_turn_count(self):
        s=current_scene();three=current_scene(3)
        r3=tuple(replace(r,task_id='other-'+r.task_id,group_id='other') for r in three.rotations)
        t3=tuple(replace(t,id='other-'+t.id) for t in three.tasks if t.role_id=='大件行李拦截')
        combined=replace(s,tasks=(*s.tasks,*t3),rotations=(*s.rotations,*r3))
        last=next(t for t in combined.tasks if t.id==r3[1].task_id)
        self.assertEqual('大件2',task_handoff_roles(combined,last)[0])
        second=next(t for t in s.tasks if t.id==s.rotations[1].task_id)
        self.assertEqual('大件3',task_handoff_roles(combined,second)[0])
        fragment=replace(s.rotations[1],task_id='fragment')
        split=replace(combined,tasks=(*combined.tasks,replace(second,id='fragment')),rotations=(*combined.rotations,fragment))
        self.assertEqual('大件3',task_handoff_roles(split,second)[0],'分片不多计轮次')
        shortage=replace(three,members=three.members[:2])
        self.assertEqual('大件2',task_handoff_roles(shortage,next(t for t in shortage.tasks if t.id==three.rotations[1].task_id))[0], '实际缺人不能把应需三轮当两轮')

    def test_disabled_third_does_not_fall_back_to_second_and_specific_scope_stays_effective(self):
        s=current_scene();bag=next(t for t in s.tasks if t.id==s.rotations[1].task_id)
        s=replace(s,flow_preferences=(preference('大件行李拦截',['入境申报']),preference('大件2',['登机1']),preference('大件3',[],'CX937',False)))
        self.assertFalse(flow_preference(s,bag)['enabled'])
        s=replace(s,flow_preferences=s.flow_preferences[:-1])
        self.assertEqual('大件行李拦截',flow_preference(s,bag)['arrivalRole'])
        s=replace(s,flow_preferences=(*s.flow_preferences,preference('大件3',['登机2'],'CX*')))
        self.assertEqual('大件3',flow_preference(s,bag)['arrivalRole'])

    def test_incoming_handoff_and_archived_chain_use_selected_identity(self):
        from gate_schedule.domain import flow_chain_paths
        s=current_scene();bag=next(t for t in s.tasks if t.id==s.rotations[1].task_id)
        declaration=next(t for t in s.tasks if t.role_id=='入境申报')
        source=preference('入境申报',['大件3'])
        sc=replace(s,flow_preferences=(source,))
        self.assertEqual(0,flow_target_rank(sc,declaration,bag))
        sc=replace(s,flow_preferences=({**preference('大件3',['登机2']),'mode':'chain','id':'route'},))
        self.assertTrue(any(path[0].id==bag.id for _,path in flow_chain_paths(sc)))
        old=replace(sc,work_rules={**sc.work_rules,'baggageWindow':{**sc.work_rules['baggageWindow'],'twoPersonSecondRole':'大件2'}})
        self.assertFalse(any(path[0].id==bag.id for _,path in flow_chain_paths(old)), '缓存不能串用两种选择')

    def test_old_two_person_formal_snapshot_stays_readable_after_selecting_third(self):
        from gate_schedule.workspace_document import plan_scenario
        day=two_person_day();day['workRules']['baggageWindow']['twoPersonSecondRole']='大件2'
        next(r for r in day['roleConfigs'] if r['roleName']=='登机1')['requiredCount']=1
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            w=Workbench(Path(folder)/'source.sqlite3')
            s=w.execute(0,'import-complete-configuration',dict(day=day,workRules=day['workRules'],handoffPreferences=day['flowPreferences'],rotationMinutes=60,rotationEnabled=True))
            for role in s['configuration']['roleConfigs']:
                if role['roleName'] not in day['roleNames']:s=w.execute(s['revision'],'save-role',{'roleName':role['roleName'],'requiredCount':0})
            pid=s['selectedPlanId'];s=w.execute(s['revision'],'solve',{},pid);s=w.execute(s['revision'],'adopt',{},pid)
            old=w.backup()
            def strip(value):
                if isinstance(value,dict):
                    value.pop('twoPersonSecondRole',None)
                    for child in value.values():strip(child)
                elif isinstance(value,list):
                    for child in value:strip(child)
            strip(old);w=Workbench(Path(folder)/'old.sqlite3');s=w.restore(0,old)
            formal=deepcopy(s['plans'][pid]['adopted'])
            rules=deepcopy(s['workRules']);rules['baggageWindow']['twoPersonSecondRole']='大件3'
            s=w.execute(s['revision'],'save-rules',dict(configuration=s['configuration'],balanceSettings=s['balanceSettings'],preferences=s['handoffPreferences'],workRules=rules))
            s=w.execute(s['revision'],'solve',{},pid)
            self.assertEqual(formal,s['plans'][pid]['adopted'])
            current,_=plan_scenario(s['plans'][pid]);bag=next(t for t in current.tasks if t.id==current.rotations[1].task_id)
            self.assertEqual('大件3',flow_preference(current,bag)['arrivalRole'])
            archived=scenario_from_dict(formal['scenario'])
            self.assertEqual('大件2',flow_preference(archived,bag)['arrivalRole'])

    def test_old_second_route_is_not_a_permission_and_physical_forbidden_rules_still_apply(self):
        s=current_scene();bag=next(t for t in s.tasks if t.id==s.rotations[1].task_id)
        targets={t.role_id:t for t in s.tasks if t.role_id!='大件行李拦截'}
        a=next(m.id for m in s.members)
        valid=(Assignment(bag.id,a),Assignment(targets['登机2'].id,a))
        self.assertFalse(any(i.code=='overlap' for i in validate_schedule(s,valid)))
        # Add a real second-only route target so this is a legal-then-corrupt test.
        second=replace(targets['登机2'],id='second-only',role_id='登机1')
        s=replace(s,tasks=(*s.tasks,second))
        broken=(Assignment(bag.id,a),Assignment(second.id,a))
        self.assertIn('overlap',{i.code for i in validate_schedule(s,broken)})
        option=next(c for c in candidate_options(s,(Assignment(bag.id,a),),second.id) if c['id']==a)
        self.assertFalse(option['available'])
        rules={**s.work_rules,'forbiddenHandoffs':[{'flightNo':'*','sourceRole':'大件2','enabled':True,'targets':[{'role':'登机2','flightScope':'same-flight'}]}]}
        self.assertIn('forbidden_handoff',{i.code for i in validate_schedule(replace(s,work_rules=rules),valid)})

    def test_modify_export_empty_import_restart_solve_and_keep_old_formal(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            day=two_person_day()
            wb=Workbench(Path(folder)/'source.sqlite3')
            state=wb.execute(0,'import-complete-configuration',dict(day=day,workRules=day['workRules'],handoffPreferences=day['flowPreferences'],rotationMinutes=60,rotationEnabled=True))
            for role in state['configuration']['roleConfigs']:
                if role['roleName'] not in day['roleNames']:state=wb.execute(state['revision'],'save-role',{'roleName':role['roleName'],'requiredCount':0})
            pid=state['selectedPlanId'];state=wb.execute(state['revision'],'solve',{},pid)
            state=wb.execute(state['revision'],'adopt',{},pid);formal=deepcopy(state['plans'][pid]['adopted'])
            self.assertEqual('大件3',formal['scenario']['workRules']['baggageWindow']['twoPersonSecondRole'])
            # Edit the reused rule; do not copy its values into 大件2.
            changed=deepcopy(state['handoffPreferences']);changed[2]['boardingRoles']=['入境申报']
            state=wb.execute(state['revision'],'save-handoff-preferences',{'preferences':changed})
            content=wb.export_complete_configuration(pid);payload=import_complete_configuration(content)
            target=Workbench(Path(folder)/'target.sqlite3');s=target.execute(0,'import-complete-configuration',payload)
            target=Workbench(Path(folder)/'target.sqlite3');s=target.execute(s['revision'],'solve',{},s['selectedPlanId'])
            p=s['plans'][s['selectedPlanId']]
            self.assertTrue(p['valid'],p['issues'])
            from gate_schedule.workspace_document import plan_scenario
            sc,_=plan_scenario(p);bag=next(t for t in sc.tasks if t.id==sc.rotations[1].task_id)
            self.assertEqual(['入境申报'],flow_preference(sc,bag)['boardingRoles'])
            self.assertIn(formal,[p['adopted'] for p in s['plans'].values()])
            # Missing optional column in an old file keeps this device's choice.
            book=load_workbook(BytesIO(content));book['大件保障规则'].delete_cols(9)
            stream=BytesIO();book.save(stream);old=import_complete_configuration(stream.getvalue())
            self.assertNotIn('twoPersonSecondRole',old['workRules']['baggageWindow'])
            s=target.execute(s['revision'],'import-complete-configuration',old)
            self.assertEqual('大件3',s['workRules']['baggageWindow']['twoPersonSecondRole'])
            empty=Workbench(Path(folder)/'old.sqlite3');e=empty.execute(0,'import-complete-configuration',old)
            self.assertEqual('大件2',e['workRules']['baggageWindow'].get('twoPersonSecondRole','大件2'))
            # Old formal snapshots retain their original identity and cloud reads
            # must not inject the new optional setting.
            from gate_schedule.browser_runtime import BrowserStore,validate_cloud_documents
            from gate_schedule.group_workspaces import GroupWorkspaces
            store=BrowserStore();groups=GroupWorkspaces(Path(folder),store=store);groups.initialize()
            legacy=groups.workbench('A');a=legacy.execute(0,'import-complete-configuration',old)
            saved=deepcopy(store.documents);validate_cloud_documents(store.documents)
            self.assertEqual(saved,store.documents)
            restored=Workbench(Path(folder)/'backup.sqlite3');backup=target.backup();restored.restore(0,backup)
            self.assertEqual(backup['state']['plans'],restored.backup()['state']['plans'])
            self.assertEqual(backup['state']['workRules'],restored.backup()['state']['workRules'])
            legacy_rules=deepcopy(s['workRules']);legacy_rules['baggageWindow'].pop('twoPersonSecondRole',None)
            s=target.execute(s['revision'],'save-rules',{'configuration':s['configuration'],'balanceSettings':s['balanceSettings'],
                'preferences':s['handoffPreferences'],'workRules':legacy_rules})
            self.assertEqual('大件3',s['workRules']['baggageWindow']['twoPersonSecondRole'],'旧页面缺字段保存不能悄悄清除新值')
            legacy_rules['baggageWindow']['twoPersonSecondRole']='大件2'
            s=target.execute(s['revision'],'save-rules',{'configuration':s['configuration'],'balanceSettings':s['balanceSettings'],
                'preferences':s['handoffPreferences'],'workRules':legacy_rules})
            self.assertEqual('大件2',s['workRules']['baggageWindow']['twoPersonSecondRole'],'显式切换2必须覆盖3')
            before=target.backup();book=load_workbook(BytesIO(content));book['大件保障规则']['I2']='大件1'
            stream=BytesIO();book.save(stream)
            with self.assertRaises(ValueError):
                target.execute(s['revision'],'import-complete-configuration',import_complete_configuration(stream.getvalue()))
            self.assertEqual(before,target.backup())
