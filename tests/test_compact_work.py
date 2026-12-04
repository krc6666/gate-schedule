"""Compact work is an optional, last-priority improvement for ordinary staff."""
from collections import Counter
from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from pathlib import Path
import tempfile
import unittest

from openpyxl import load_workbook
from gate_schedule.domain import (Assignment, Flight, Member, Scenario, Task,
    default_balance_settings, member_work_minutes, task_flight_ids, validate_work_rules)
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench
from gate_schedule.workspace_document import plan_scenario


def compact_scene(enabled=True, times=((480,540),(600,660),(1200,1260),(1320,1380))):
    return Scenario('2064-08-30',
        tuple(Flight(f'f{i}',f'X{i}','2064-08-30',a,b) for i,(a,b) in enumerate(times)),
        tuple(Member(m,m,frozenset({'核验'}),0) for m in ('甲','乙')),
        tuple(Task(f't{i}',f'f{i}','核验',a,b,1,'fixed',
            locked_member_ids=('甲',) if i==0 else ('乙',) if i==3 else ())
            for i,(a,b) in enumerate(times)),
        release_policy='task',flow_preferences=(),flight_count_gap=0,regular_flight_required=True,
        work_rules=dict(pairs=[],baggage=[],compactWorkEnabled=enabled))


def compact_configuration(enabled=False):
    scene=compact_scene(enabled)
    time=lambda value:f'{value//60:02}:{value%60:02}'
    return dict(rotationEnabled=False,rotationMinutes=60,handoffPreferences=[],
        peopleIds={'甲':'甲','乙':'乙'},
        workRules=scene.work_rules,balanceSettings={**default_balance_settings(),'flightCountGap':0},
        day=dict(serviceDate=scene.service_date,title='紧凑排班合成验收',
            flights=[dict(id=f.id,flightNo=f.flight_no,windowStart=time(f.window_start),windowEnd=time(f.window_end)) for f in scene.flights],
            roleNames=['核验'],roster=['甲','乙'],remarks=[],remarksReviewed=True,extraOccupancies=[],
            attendanceMode='duty',releasePolicy='task',transitionMinutes=0,
            roleConfigs=[dict(roleName='核验',requiredCount=0,workMode='continuous',concurrent=False,
                relativeTiming=dict(anchor='arrival',offsetMinutes=0,durationMinutes=60))],
            memberConfigs=[dict(memberName=m.name,eligibleRoleNames=['核验']) for m in scene.members],
            memberAvailability=[dict(memberName=m.name,participating=True) for m in scene.members],
            cells=[dict(id=t.id,flightId=t.flight_id,flightNo=scene.flights[i].flight_no,roleName=t.role_id,
                rawValue='',internalNames=[],externalLabels=[],semantics='empty',workStart=time(t.start),workEnd=time(t.end),
                requiredCountOverride=1,fixedMemberNames=list(t.locked_member_ids)) for i,t in enumerate(scene.tasks)]))


def dense_compact_configuration(enabled=True):
    config=compact_configuration(enabled)
    names=[f'人员{i+1}' for i in range(8)]
    config['peopleIds']={name:name for name in names}
    config['peopleActive']={name:True for name in names}
    day=config['day'];day.update(serviceDate='2064-08-31',title='12班8人真实分钟合成验收',roster=names)
    day['memberConfigs']=[dict(memberName=m,eligibleRoleNames=['核验']) for m in names]
    day['memberAvailability']=[dict(memberName=m,participating=True) for m in names]
    time=lambda value:f'{value//60:02}:{value%60:02}'
    day['flights']=[dict(id=f'f{i}',flightNo=f'X{i}',windowStart=time(480+i*70),windowEnd=time(540+i*70)) for i in range(12)]
    day['cells']=[{**deepcopy(day['cells'][0]),'id':f't{i}','flightId':f['id'],'flightNo':f['flightNo'],
        'requiredCountOverride':2,'fixedMemberNames':[],'workStart':f['windowStart'],'workEnd':f['windowEnd']}
        for i,f in enumerate(day['flights'])]
    return config


class CompactWorkTests(unittest.TestCase):
    def legal(self, scene):
        result=solve(scene,5)
        self.assertIn(result.status,('OPTIMAL','FEASIBLE'),result.diagnostics)
        self.assertEqual([],validate_schedule(scene,result.assignments))
        return result.assignments

    def test_ordinary_all_day_people_swap_instead_of_morning_and_evening_split(self):
        old=self.legal(replace(compact_scene(),work_rules=dict(pairs=[],baggage=[])))
        self.assertEqual({'t0':'甲','t1':'乙','t2':'甲','t3':'乙'},
                         {a.task_id:a.member_id for a in old})
        new=self.legal(compact_scene())
        self.assertEqual({'t0':'甲','t1':'甲','t2':'乙','t3':'乙'},
                         {a.task_id:a.member_id for a in new})
        self.assertEqual(Counter(a.member_id for a in old),Counter(a.member_id for a in new))

    def test_off_is_identical_to_legacy(self):
        self.assertEqual(self.legal(compact_scene(False)),
            self.legal(replace(compact_scene(),work_rules=dict(pairs=[],baggage=[]))))

    def test_minutes_not_flight_positions_and_flights_without_work_do_not_count(self):
        scene=compact_scene()
        shuffled=replace(scene,flights=tuple(reversed(scene.flights))+tuple(
            Flight(f'extra{i}',f'Z{i}',scene.service_date,610+i,611+i) for i in range(12)))
        self.assertEqual(set(self.legal(scene)),set(self.legal(shuffled)))
        long=member_work_minutes(scene,(Assignment('t0','甲'),Assignment('t2','甲')))['甲']
        short=member_work_minutes(scene,(Assignment('t0','甲'),Assignment('t1','甲')))['甲']
        self.assertEqual((780,660),long)
        self.assertEqual((180,60),short)
        # Many intervening flights occupy a few minutes; one intervening flight can span hours.
        crowded=compact_scene(times=((480,490),(492,495),(497,499),(500,510)))
        self.assertEqual((30,10),member_work_minutes(crowded,
            (Assignment('t0','甲'),Assignment('t3','甲')))['甲'])

    def test_overlap_shared_task_and_explicit_extra_occupancy_use_union(self):
        scene=compact_scene()
        tasks=(Task('shared','f0','核验',480,540,1,'fixed',covered_flight_ids=('f0','f1')),
            Task('overlap','f1','核验',510,570,1,'fixed'),
            Task('extra',None,'核验',600,660,1,'fixed',locked_member_ids=('甲',)))
        scene=replace(scene,tasks=tasks)
        selected=tuple(Assignment(t.id,'甲') for t in tasks)
        self.assertEqual((180,30),member_work_minutes(scene,selected)['甲'])
        self.assertEqual(('f0','f1'),task_flight_ids(tasks[0]))
        self.assertEqual((180,30),member_work_minutes(scene,(*selected,selected[0]))['甲'])

    def test_preserves_counts_with_middle_work_and_idle_people(self):
        scene=compact_scene()
        scene=replace(scene,members=(*scene.members,Member('丙','丙',frozenset({'核验'}),0)),
            flight_count_gap=None,regular_flight_required=False,
            tasks=(*scene.tasks,Task('mid','fm','核验',800,860,1,'fixed')),
            flights=(*scene.flights,Flight('fm','XM',scene.service_date,800,860)))
        old=self.legal(replace(scene,work_rules=dict(pairs=[],baggage=[])))
        new=self.legal(scene)
        self.assertEqual(Counter(a.member_id for a in old),Counter(a.member_id for a in new))
        flights=lambda assignments:{m.id:{fid for a in assignments if a.member_id==m.id
            for t in scene.tasks if t.id==a.task_id for fid in task_flight_ids(t)} for m in scene.members}
        self.assertEqual({m:len(f) for m,f in flights(old).items()},{m:len(f) for m,f in flights(new).items()})

    def test_qualification_fixed_or_selected_half_rest_can_require_split(self):
        for kind in ('qualification','fixed','half-rest'):
            scene=compact_scene()
            if kind=='qualification':
                scene=replace(scene,members=(replace(scene.members[0],eligible_role_ids=frozenset({'核验','限甲'})),scene.members[1]),
                    tasks=tuple(replace(t,role_id='限甲') if t.id=='t2' else t for t in scene.tasks))
            elif kind=='fixed':
                scene=replace(scene,tasks=tuple(replace(t,locked_member_ids=('甲',)) if t.id=='t2' else t for t in scene.tasks))
            else:
                scene=replace(scene,members=(replace(scene.members[0],half_rest='selected-flights',work_flight_nos=('X0','X2')),scene.members[1]),
                    selected_flights_required=True)
            with self.subTest(kind=kind):
                values={a.task_id:a.member_id for a in self.legal(scene)}
                self.assertEqual('甲',values['t2'])
                self.assertEqual('乙',values['t1'])

    def test_unknown_time_and_its_workers_are_not_reassigned(self):
        scene=compact_scene()
        scene=replace(scene,tasks=tuple(replace(t,timing_mode='phase') if t.id=='t0' else t for t in scene.tasks))
        old=self.legal(replace(scene,work_rules=dict(pairs=[],baggage=[])))
        self.assertEqual(old,self.legal(scene))

    def test_long_gap_is_not_illegal_but_broken_fixed_assignment_is(self):
        scene=compact_scene()
        old=self.legal(compact_scene(False))
        self.assertEqual([],validate_schedule(scene,old))
        broken=tuple(replace(a,member_id='乙' if a.task_id=='t0' else '甲')
            if a.task_id in ('t0','t3') else a for a in old)
        self.assertEqual(Counter(a.member_id for a in old),Counter(a.member_id for a in broken))
        self.assertEqual({'lock_missing'},{issue.code for issue in validate_schedule(scene,broken)})
        self.assertEqual(scene,scenario_from_dict(scenario_to_dict(scene)))

    def test_original_handoff_and_sharing_remain_priorities(self):
        from tests.test_staffing_preferences import staffing_scene
        from tests.test_staffing_general import general_scene
        for scene in (staffing_scene(),general_scene()):
            # Use actual minutes so this tests priority rather than the unknown-time freeze.
            scene=replace(scene,tasks=tuple(replace(t,timing_mode='exact') for t in scene.tasks))
            before=self.legal(scene)
            after=self.legal(replace(scene,work_rules={**scene.work_rules,'compactWorkEnabled':True}))
            self.assertEqual(before,after)

    def test_compiler_union_metrics_match_domain_minutes(self):
        from gate_schedule.compact_work import compact_objectives
        from gate_schedule.cp_backend import cp_model
        from gate_schedule.solver import _flight_participation_variables
        scene=compact_scene()
        scene=replace(scene,tasks=(Task('shared','f0','核验',480,540,1,'fixed',covered_flight_ids=('f0','f1')),
            Task('overlap','f1','核验',510,570,1,'fixed'),Task('extra',None,'核验',600,660,1,'fixed')))
        baseline=tuple(Assignment(t.id,'甲') for t in scene.tasks)
        model=cp_model.CpModel()
        variables={(m.id,t.id):model.new_bool_var(m.id+t.id) for m in scene.members for t in scene.tasks}
        objectives=compact_objectives(model,scene,variables,
            _flight_participation_variables(model,scene,variables),baseline)
        solver=cp_model.CpSolver()
        self.assertEqual(cp_model.OPTIMAL,solver.solve(model))
        self.assertEqual((180,180,30),tuple(solver.value(o) for o in objectives))

    def test_priority_rotation_and_monthly_rest_do_not_yield_to_compactness(self):
        from gate_schedule.domain import default_relaxed_shift_settings
        from gate_schedule.relaxed_shift_balance import relaxed_shift_facts
        scene=replace(compact_scene(),priority_role_ids=('核验',))
        counts={('甲','核验'):3,('乙','核验'):0}
        settings=default_relaxed_shift_settings()
        rest_counts={('甲','afternoonRest'):10,('乙','afternoonRest'):0}
        before=solve(replace(scene,work_rules=dict(pairs=[],baggage=[])),10,
            priority_counts=counts,relaxed_settings=settings,relaxed_counts=rest_counts)
        after=solve(scene,10,priority_counts=counts,relaxed_settings=settings,relaxed_counts=rest_counts)
        self.assertEqual([],validate_schedule(scene,after.assignments))
        self.assertEqual(Counter(a.member_id for a in before.assignments),Counter(a.member_id for a in after.assignments))
        flags=lambda values:[(f['memberId'],f['earlyDeparture'],f['afternoonRest'])
            for f in relaxed_shift_facts(scene,values,settings)]
        self.assertEqual(flags(before.assignments),flags(after.assignments))

    def test_waiting_improves_when_spans_and_task_counts_are_identical(self):
        from gate_schedule.compact_work import compact_objectives
        from gate_schedule.cp_backend import cp_model
        scene=compact_scene()
        tasks=tuple(Task(f'{i}-{j}',None,'核验',start,start+10,1,'fixed',concurrent=True)
            for i,start in enumerate((0,100,200,300)) for j in range(2))
        scene=replace(scene,tasks=tasks)
        # Both people have fixed first/last work; their two middle tasks overlap.
        baseline=tuple(Assignment(t.id,'甲' if (i//2 in (0,3) and i%2==0 or i//2==1) else '乙')
            for i,t in enumerate(tasks))
        model=cp_model.CpModel()
        variables={(m.id,t.id):model.new_bool_var(m.id+t.id) for m in scene.members for t in tasks}
        for t in (*tasks[:2],*tasks[-2:]):
            for m in scene.members:model.add(variables[m.id,t.id] == int(Assignment(t.id,m.id) in baseline))
        objectives=compact_objectives(model,scene,variables,{},baseline)
        model.minimize(objectives[2]);solver=cp_model.CpSolver()
        self.assertEqual(cp_model.OPTIMAL,solver.solve(model))
        self.assertEqual((310,620,540),tuple(solver.value(o) for o in objectives))
        self.assertEqual(560,sum(wait for span,wait in member_work_minutes(scene,baseline).values()))

    def test_boolean_contract(self):
        for invalid in (None,0,1,'true',[]):
            with self.subTest(invalid=invalid),self.assertRaises(ValueError):
                validate_work_rules(dict(pairs=[],baggage=[],compactWorkEnabled=invalid))

    def test_progress_and_stop_with_current_solution_remain_usable(self):
        from gate_schedule.schedule_runs import RunControl
        class ProgressControl(RunControl):
            def stage(self,label):
                super().stage(label)
                self.progress()  # Same step contract used by the actual browser.
            def solution(self,scene,values):
                super().solution(scene,values)
                self.progress()
        control=ProgressControl();scene=compact_scene()
        result=solve(scene,5,control=control)
        self.assertEqual([],validate_schedule(scene,result.assignments))
        self.assertEqual(set(result.assignments),set(control.latest))
        control.stop(True)
        self.assertTrue(control.stopped.is_set())
        self.assertTrue(control.keep)

    def test_twelve_flights_eight_people_keep_coverage_counts_and_legality(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as directory:
            wb=Workbench(Path(directory)/'source.db')
            state=wb.execute(wb.snapshot()['revision'],'import-complete-configuration',dense_compact_configuration())
            pid=state['selectedPlanId']
            for role in state['configuration']['roleConfigs']:
                if role['roleName']!='核验':state=wb.execute(state['revision'],'save-role',{**role,'requiredCount':0})
            state=wb.execute(state['revision'],'solve',{},pid);plan=state['plans'][pid]
            self.assertTrue(plan['valid'],plan['issues'])
            self.assertEqual(24,len(plan['draft']))
            self.assertEqual({3},set(Counter(a['memberId'] for a in plan['draft']).values()))
            scene,_=plan_scenario(plan)
            values=tuple(Assignment(a['taskId'],a['memberId']) for a in plan['draft'])
            self.assertEqual([],validate_schedule(scene,values))
            self.assertEqual(200,max(span for span,wait in member_work_minutes(scene,values).values()))

    def test_configuration_excel_old_inputs_reopen_backup_and_day_override(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as directory:
            wb=Workbench(Path(directory)/'source.db')
            config=compact_configuration(True)
            config['day'].update(workRulesOverride=True,workRules=dict(pairs=[],baggage=[],compactWorkEnabled=False))
            state=wb.execute(wb.snapshot()['revision'],'import-complete-configuration',config)
            pid=state['selectedPlanId']
            backup=wb.backup();content=wb.export_complete_configuration(pid)
            incoming=import_complete_configuration(content)
            self.assertTrue(incoming['workRules']['compactWorkEnabled'])
            self.assertFalse(incoming['day']['workRules']['compactWorkEnabled'])
            target=Workbench(Path(directory)/'empty.db')
            state=target.execute(target.snapshot()['revision'],'import-complete-configuration',incoming)
            target=Workbench(Path(directory)/'empty.db');state=target.snapshot()
            self.assertTrue(state['workRules']['compactWorkEnabled'])
            old=deepcopy(incoming);old['workRules'].pop('compactWorkEnabled')
            old['day']['workRules'].pop('compactWorkEnabled')
            state=target.execute(state['revision'],'import-complete-configuration',old)
            self.assertTrue(state['workRules']['compactWorkEnabled'])
            self.assertIn('compactWorkEnabled',state['plans'][state['selectedPlanId']]['day']['workRules'])
            self.assertFalse(state['plans'][state['selectedPlanId']]['day']['workRules']['compactWorkEnabled'])
            payload=dict(configuration=state['configuration'],balanceSettings=state['balanceSettings'],preferences=state['handoffPreferences'],workRules=old['workRules'])
            state=target.execute(state['revision'],'save-rules',payload)
            self.assertTrue(state['workRules']['compactWorkEnabled'])
            state=target.execute(state['revision'],'save-rules',{**payload,'workRules':{**old['workRules'],'compactWorkEnabled':False}})
            self.assertFalse(state['workRules']['compactWorkEnabled'])
            restored=Workbench(Path(directory)/'restore.db')
            self.assertTrue(restored.restore(restored.snapshot()['revision'],backup)['workRules']['compactWorkEnabled'])
            empty=Workbench(Path(directory)/'legacy.db')
            state=empty.execute(empty.snapshot()['revision'],'import-complete-configuration',old)
            self.assertFalse(state['workRules'].get('compactWorkEnabled',False))
            book=load_workbook(BytesIO(content))
            for row in book['岗位搭配设置']:
                if row[0].value=='长期尽量紧凑安排工作':row[1].value='不确定'
            stream=BytesIO();book.save(stream);book.close()
            with self.assertRaises(ValueError):import_complete_configuration(stream.getvalue())

    def test_workbench_resolve_and_day_override_leave_formal_history_untouched(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as directory:
            wb=Workbench(Path(directory)/'source.db')
            state=wb.execute(wb.snapshot()['revision'],'import-complete-configuration',compact_configuration())
            pid=state['selectedPlanId']
            for role in state['configuration']['roleConfigs']:
                if role['roleName']!='核验':
                    state=wb.execute(state['revision'],'save-role',{**role,'requiredCount':0})
            state=wb.execute(state['revision'],'solve',{},pid)
            self.assertTrue(state['plans'][pid]['valid'])
            before=deepcopy(state['plans'][pid]['draft'])
            state=wb.execute(state['revision'],'adopt',{},pid)
            formal=deepcopy(state['plans'][pid]['adopted'])
            payload=dict(configuration=state['configuration'],balanceSettings=state['balanceSettings'],
                preferences=[],workRules=dict(pairs=[],baggage=[],compactWorkEnabled=True))
            state=wb.execute(state['revision'],'save-rules',payload)
            self.assertEqual(before,state['plans'][pid]['draft'])
            wb=Workbench(Path(directory)/'source.db');state=wb.snapshot()
            state=wb.execute(state['revision'],'solve',{},pid)
            plan=state['plans'][pid];scene,_=plan_scenario(plan)
            values=tuple(Assignment(a['taskId'],a['memberId']) for a in plan['draft'])
            self.assertEqual([],validate_schedule(scene,values))
            self.assertEqual({'甲':(180,60),'乙':(180,60)},member_work_minutes(scene,values))
            self.assertEqual(formal,plan['adopted'])
            day=deepcopy(plan['day']);day.update(workRulesOverride=True,workRules=dict(pairs=[],baggage=[],compactWorkEnabled=False))
            state=wb.execute(state['revision'],'save-input',{'day':day},pid)
            old=deepcopy(state['plans'][pid]['day']);old['workRules'].pop('compactWorkEnabled')
            state=wb.execute(state['revision'],'save-input',{'day':old},pid)
            self.assertFalse(state['plans'][pid]['day']['workRules']['compactWorkEnabled'])
            state=wb.execute(state['revision'],'solve',{},pid)
            self.assertEqual(before,state['plans'][pid]['draft'])
            self.assertTrue(state['workRules']['compactWorkEnabled'])
            self.assertEqual(formal,state['plans'][pid]['adopted'])


if __name__=='__main__':
    unittest.main()
