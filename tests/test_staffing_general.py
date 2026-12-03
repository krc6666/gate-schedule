"""General participation with ordinary two-task continuations left available."""
from collections import Counter
from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from pathlib import Path
import tempfile
import unittest

from openpyxl import load_workbook

from gate_schedule.domain import Assignment, Flight, Member, Scenario, Task, validate_work_rules, staffing_preference_scopes
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench
from gate_schedule.workspace_document import plan_scenario
from tests.test_staffing_preferences import staffing_scene, staffing_configuration, people


def general_scene():
    scene=staffing_scene([])
    return replace(scene,work_rules={**scene.work_rules,'staffingBalanceEnabled':True})


class GeneralStaffingTests(unittest.TestCase):
    def result(self,scene):
        result=solve(scene,5)
        self.assertIn(result.status,{'OPTIMAL','FEASIBLE'},result.diagnostics)
        self.assertEqual([],validate_schedule(scene,result.assignments))
        return result

    def test_unselected_roles_use_idle_people_in_all_independent_windows(self):
        scene=replace(general_scene(),flow_preferences=())
        self.assertEqual('乙',people(self.result(scene))['arrival'])
        scopes=staffing_preference_scopes(scene)
        self.assertEqual([{'supervisor','arrival'},{'late'}],[{t.id for t in tasks} for tasks,_ in scopes])
        for shift in (480,900):
            with self.subTest(shift=shift):
                shifted=replace(scene,flights=tuple(replace(f,window_start=f.window_start+shift,window_end=f.window_end+shift) for f in scene.flights),
                    tasks=tuple(replace(t,start=t.start+shift,end=t.end+shift) for t in scene.tasks))
                self.assertEqual('乙',people(self.result(shifted))['arrival'])

    def test_disabled_and_legacy_keep_existing_continuation(self):
        scene=general_scene()
        for rules in ({'pairs':[],'baggage':[]},{**scene.work_rules,'staffingBalanceEnabled':False}):
            self.assertEqual('甲',people(self.result(replace(scene,work_rules=rules)))['arrival'])

    def test_normal_handoff_precedes_adding_an_idle_person_same_or_later_flight(self):
        for target_flight in ('mf','next'):
            with self.subTest(target=target_flight):
                scene=Scenario('2026-12-04',
                    (Flight('mf','MF8683','2026-12-04',940,1000),
                     Flight('next','XX2','2026-12-04',960,1020)),
                    tuple(Member(m,m,frozenset({'接机1','登机主验'}),0) for m in ('甲','乙')),
                    (Task('arrival','mf','接机1',940,955,1,'mobile',locked_member_ids=('甲',)),
                     Task('boarding',target_flight,'登机主验',970,990,1,'mobile')),
                    flexible_task_release=True,strict_task_intervals=True,
                    flow_preferences=(dict(flightNo='*',arrivalRole='接机1',boardingRoles=['登机主验'],
                        enabled=True,ordered=True,targetFlightScopes={'登机主验':'same-flight' if target_flight=='mf' else 'later-overlap'}),),
                    work_rules=dict(pairs=[],baggage=[],staffingBalanceEnabled=True))
                self.assertEqual('甲',people(self.result(scene))['boarding'],
                    '一次正常接续应优先保留，不能仅为多用一个人拆开')
                separate=replace(scene,work_rules={**scene.work_rules,'staffingPreferences':[
                    dict(flightNo='*',firstRole='登机主验',secondRole='',enabled=True)]})
                self.assertEqual('乙',people(self.result(separate))['boarding'],
                    '明确指定优先分人的岗位仍优先分开')
                forbidden=replace(scene,work_rules={**scene.work_rules,'forbiddenHandoffs':[
                    dict(flightNo='*',sourceRole='接机1',targets=[dict(role='登机主验',
                        flightScope='same-flight' if target_flight=='mf' else 'later-overlap')],enabled=True)]})
                self.assertEqual('乙',people(self.result(forbidden))['boarding'])
                self.assertIn('forbidden_handoff',{i.code for i in validate_schedule(forbidden,
                    (Assignment('arrival','甲'),Assignment('boarding','甲')))})

    def test_legacy_configured_one_handoff_is_retained_when_general_is_enabled(self):
        scene=Scenario('2026-12-04',(Flight('mf','MF8683','2026-12-04',940,1000),),
            tuple(Member(m,m,frozenset({'接机1','登机主验'}),0) for m in ('甲','乙')),
            (Task('arrival','mf','接机1',940,955,1,'mobile',locked_member_ids=('甲',)),
             Task('boarding','mf','登机主验',970,990,1,'mobile')),
            work_rules=dict(pairs=[],baggage=[],staffingBalanceEnabled=True))
        result=solve(scene,5,handoff_preferences=[dict(flightNo='MF8683',arrivalRole='接机1',boardingRoles=['登机主验'],enabled=True)])
        self.assertEqual([],validate_schedule(scene,result.assignments))
        self.assertEqual('甲',people(result)['boarding'])

    def test_same_flight_and_later_flight_one_continuation_remain_preferred(self):
        for target_flight in ('a','b'):
            with self.subTest(target=target_flight):
                scene=Scenario('2064-08-24',
                    (Flight('a','AA1','2064-08-24',600,700),Flight('b','BB2','2064-08-24',650,750)),
                    (Member('甲','甲',frozenset({'接机','登机','其他'}),0),Member('乙','乙',frozenset({'登机','其他'}),0)),
                    (Task('arrival','a','接机',600,620,1,'mobile',locked_member_ids=('甲',)),
                     Task('boarding',target_flight,'登机',680,700,1,'mobile'),
                     Task('other','a','其他',630,640,1,'fixed',locked_member_ids=('乙',))),
                    flexible_task_release=True,strict_task_intervals=True,flow_preferences=(dict(flightNo='*',arrivalRole='接机',boardingRoles=['登机'],enabled=True,ordered=True,
                        targetFlightScopes={'登机':'same-flight' if target_flight=='a' else 'later-overlap'}),),
                    work_rules=dict(pairs=[],baggage=[],staffingBalanceEnabled=True))
                self.assertEqual('甲',people(self.result(scene))['boarding'],'两人已经参与，一次正常接续不能仅因两项任务受集中惩罚')

    def test_third_and_fourth_duties_are_shared_even_after_everyone_participates(self):
        scene=general_scene()
        extra=tuple(Task(f'extra{i}','ke',f'岗{i}',600,690,1,'mobile',timing_mode='phase',concurrent=True,
            locked_member_ids=('甲',) if i==0 else ()) for i in range(2))
        scene=replace(scene,members=tuple(replace(m,eligible_role_ids=m.eligible_role_ids|{'岗0','岗1'}) for m in scene.members),
            tasks=(*scene.tasks, *extra),flow_preferences=(*scene.flow_preferences,
                dict(flightNo='*',arrivalRole='接机2',boardingRoles=['岗1'],enabled=True,ordered=True)))
        old=self.result(replace(scene,work_rules={**scene.work_rules,'staffingBalanceEnabled':False}))
        self.assertEqual(4,Counter(a.member_id for a in old.assignments if a.task_id!='late')['甲'],
            '同一输入关闭策略时原接续偏好会把四项工作集中给甲')
        result=self.result(scene)
        loads=Counter(a.member_id for a in result.assignments if a.task_id!='late')
        self.assertEqual([2,2],sorted(loads.values()),'已有两人参与后，也不能只为多条接续奖励把三四项集中给甲')

    def test_selected_priority_role_still_splits_even_if_it_is_second_duty(self):
        scene=general_scene()
        extra=Task('other','ke','晚岗',600,690,1,'mobile',timing_mode='phase',concurrent=True,locked_member_ids=('乙',))
        scene=replace(scene,tasks=(*scene.tasks,extra),work_rules={**scene.work_rules,
            'staffingPreferences':[dict(flightNo='*',firstRole='接机2',secondRole='督导',enabled=True)]})
        self.assertEqual('乙',people(self.result(scene))['arrival'])

    def test_scarcity_and_occupancy_allow_legal_multi_duty_without_new_hard_limit(self):
        scene=general_scene()
        busy=Task('busy',None,'晚岗',600,690,1,'fixed',locked_member_ids=('乙',))
        scene=replace(scene,tasks=(*scene.tasks,busy))
        result=self.result(scene)
        self.assertEqual('甲',people(result)['arrival'])
        # A manual legal continuation remains legal even when a split is preferred.
        original=general_scene()
        self.assertEqual([],validate_schedule(original,(Assignment('supervisor','甲'),Assignment('arrival','甲'),Assignment('late','乙'))))
        broken=tuple(Assignment(a.task_id,'乙') if a.task_id=='supervisor' else a for a in result.assignments)
        self.assertTrue(validate_schedule(scene,broken),'仍须拒绝人工破坏固定安排')

    def test_zero_demand_disabled_baggage_and_nonflight_bridge_do_not_count(self):
        scene=general_scene()
        scene=replace(scene,tasks=(*scene.tasks,
            Task('zero','ke','晚岗',600,690,0,'fixed'),
            Task('baggage','ke','大件行李拦截',650,1250,1,'rotation'),
            Task('bridge',None,'晚岗',650,1250,1,'fixed')),
            work_rules={**scene.work_rules,'baggageEnabled':False})
        self.assertEqual([{'supervisor','arrival'},{'late'}],
            [{t.id for t in tasks} for tasks,_ in staffing_preference_scopes(scene)])

    def test_shared_duties_count_once_and_roundtrip_configuration_is_explicit(self):
        scene=general_scene()
        shared=replace(scene.tasks[0],covered_flight_ids=('ke','late'))
        scene=replace(scene,tasks=(shared,*scene.tasks[1:]))
        tasks=staffing_preference_scopes(scene)[0][0]
        self.assertEqual(len(tasks),len({t.id for t in tasks}))
        self.assertEqual(scene,scenario_from_dict(scenario_to_dict(scene)))
        for bad in (None,1,'是',[],{}):
            with self.subTest(value=bad),self.assertRaises(ValueError):
                validate_work_rules(dict(pairs=[],baggage=[],staffingBalanceEnabled=bad))


class GeneralStaffingTransferTests(unittest.TestCase):
    def test_excel_empty_import_restart_actual_solve_and_older_inputs_preserve_switch(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            wb=Workbench(Path(folder)/'source.db')
            config=staffing_configuration();config['workRules']=dict(pairs=[],baggage=[],staffingBalanceEnabled=True)
            state=wb.execute(wb.snapshot()['revision'],'import-complete-configuration',config)
            for role in state['configuration']['roleConfigs']:
                if role['roleName'] not in config['day']['roleNames']:
                    state=wb.execute(state['revision'],'save-role',{**role,'requiredCount':0})
            pid=state['selectedPlanId']
            state=wb.execute(state['revision'],'solve',{},pid)
            wb.execute(state['revision'],'adopt',{},pid)
            formal=deepcopy(wb.backup()['state']['plans'][pid]['adopted'])
            content=wb.export_complete_configuration(pid)
            book=load_workbook(BytesIO(content))
            self.assertEqual('是',dict(book['岗位搭配设置'].values)['长期启用通用人员分担']);book.close()
            incoming=import_complete_configuration(content)
            self.assertTrue(incoming['workRules']['staffingBalanceEnabled'])
            target=Workbench(Path(folder)/'empty.db')
            state=target.execute(target.snapshot()['revision'],'import-complete-configuration',incoming)
            target=Workbench(Path(folder)/'empty.db');state=target.snapshot()
            self.assertTrue(state['workRules']['staffingBalanceEnabled'])
            state=target.execute(state['revision'],'solve',{},state['selectedPlanId'])
            raw=target.backup()['state']['plans'][pid]
            scene,_=plan_scenario(raw)
            arrival=next(t.id for t in scene.tasks if t.role_id=='接机2')
            assigned=next(a['memberId'] for a in state['plans'][pid]['draft'] if a['taskId']==arrival)
            self.assertEqual('甲',next(m.name for m in scene.members if m.id==assigned),
                '迁移重开后仍应优先保留已设置的一次正常接续')
            self.assertEqual(formal,target.backup()['state']['plans'][pid]['adopted'])
            old=deepcopy(incoming);old['workRules'].pop('staffingBalanceEnabled')
            state=target.execute(state['revision'],'import-complete-configuration',old)
            self.assertTrue(state['workRules']['staffingBalanceEnabled'])
            payload=dict(configuration=state['configuration'],balanceSettings=state['balanceSettings'],preferences=state['handoffPreferences'],workRules=old['workRules'])
            state=target.execute(state['revision'],'save-rules',payload)
            self.assertTrue(state['workRules']['staffingBalanceEnabled'])
            state=target.execute(state['revision'],'save-rules',{**payload,'workRules':{**old['workRules'],'staffingBalanceEnabled':False}})
            self.assertFalse(state['workRules']['staffingBalanceEnabled'])
            self.assertEqual(formal,target.backup()['state']['plans'][pid]['adopted'])
            restored=Workbench(Path(folder)/'restored.db')
            state=restored.restore(restored.snapshot()['revision'],wb.backup())
            self.assertTrue(state['workRules']['staffingBalanceEnabled'])
            fresh=Workbench(Path(folder)/'legacy.db')
            state=fresh.execute(fresh.snapshot()['revision'],'import-complete-configuration',old)
            self.assertNotIn('staffingBalanceEnabled',state['workRules'])

    def test_day_override_and_corrupt_excel_keep_source_and_formal(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            wb=Workbench(Path(folder)/'state.db')
            config=staffing_configuration();config['workRules']['staffingBalanceEnabled']=True
            config['day'].update(workRulesOverride=True,workRules=dict(pairs=[],baggage=[],staffingBalanceEnabled=False))
            state=wb.execute(wb.snapshot()['revision'],'import-complete-configuration',config)
            before=wb.backup()
            content=wb.export_complete_configuration(state['selectedPlanId'])
            incoming=import_complete_configuration(content)
            self.assertTrue(incoming['workRules']['staffingBalanceEnabled'])
            self.assertFalse(incoming['day']['workRules']['staffingBalanceEnabled'])
            book=load_workbook(BytesIO(content));sheet=book['岗位搭配设置']
            for row in sheet:
                if row[0].value=='长期启用通用人员分担':row[1].value='也许'
            stream=BytesIO();book.save(stream);book.close()
            with self.assertRaises(ValueError):import_complete_configuration(stream.getvalue())
            self.assertEqual(before,wb.backup())
