from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from pathlib import Path
import tempfile
import unittest
import json

from openpyxl import load_workbook
from gate_schedule.domain import Assignment, Flight, Member, Rotation, Scenario, Task, task_pair_conflict
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.manual_editing import candidate_options
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule, validate_scenario
from gate_schedule.workbench import Workbench
from gate_schedule.workspace_document import plan_scenario
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.configuration_transfer import prepare_export


def threshold_scene(count=3, threshold=2):
    # A/C never overlap. B connects them; no instant has three flights.
    flights = tuple(Flight(i, i, '2063-08-24', start, end) for i, start, end in
                    [('A', 600, 660), ('B', 630, 720), ('C', 690, 750)][:count])
    tasks = (Task('a', 'A', '督导', 600, 620, 1, 'mobile', exclusive_same_flight=True),
             Task('b', 'B', '核验', 635, 650, 1, 'mobile'))
    scene = Scenario('2063-08-24', flights,
                     (Member('m', '甲', frozenset(('督导', '核验')), 0),), tasks,
                     release_policy='task', flexible_task_release=True, strict_task_intervals=True)
    return scenario_from_dict({**scenario_to_dict(scene), 'dedicatedSupportThreshold': threshold})


def threshold_configuration(threshold=2):
    scene = threshold_scene()
    roles = ['督导', '核验']
    flights = [dict(id=f.id, flightNo=f.flight_no, windowStart=f'{f.window_start//60:02}:{f.window_start%60:02}',
                    windowEnd=f'{f.window_end//60:02}:{f.window_end%60:02}') for f in scene.flights]
    return dict(dedicatedSupportThreshold=threshold, rotationEnabled=False, rotationMinutes=60, handoffPreferences=[],
        day=dict(serviceDate=scene.service_date, title='连续组阈值验证', flights=flights, roleNames=roles,
            roster=['甲','乙'], remarks=[], remarksReviewed=True, extraOccupancies=[], releasePolicy='task', attendanceMode='duty',
            roleConfigs=[dict(roleName=r, requiredCount=0, workMode='timed', exclusiveSameFlight=r=='督导',
                relativeTiming=dict(anchor='arrival', offsetMinutes=0 if r=='督导' else 5, durationMinutes=20 if r=='督导' else 15)) for r in roles],
            memberConfigs=[dict(memberName='甲', eligibleRoleNames=roles),dict(memberName='乙', eligibleRoleNames=['督导'])],
            memberAvailability=[dict(memberName=n, participating=True) for n in ['甲','乙']],
            cells=[dict(id=f['id']+r, flightId=f['id'], flightNo=f['flightNo'], roleName=r,
                requiredCountOverride=2 if (f['id'],r)==('A','督导') else int((f['id'],r)==('B','核验')),
                rawValue='', internalNames=[], externalLabels=[], semantics='empty') for f in flights for r in roles]))


class DedicatedThresholdRuleTests(unittest.TestCase):
    def test_two_protected_three_transitive_allowed_solver_candidates_and_validator(self):
        two, three = threshold_scene(2), threshold_scene()
        self.assertEqual('dedicated_flight_overlap', task_pair_conflict(two, *two.tasks)[0])
        self.assertIsNone(task_pair_conflict(three, *three.tasks))
        self.assertTrue(three.tasks[0].exclusive_same_flight)
        result = solve(three)
        self.assertEqual({Assignment('a','m'), Assignment('b','m')}, set(result.assignments))
        self.assertEqual([], validate_schedule(three, result.assignments))
        self.assertTrue(candidate_options(three, (Assignment('a','m'),), 'b')[0]['available'])
        self.assertFalse(candidate_options(two, (Assignment('a','m'),), 'b')[0]['available'])
        self.assertIn('dedicated_flight_overlap', {i.code for i in validate_schedule(two, result.assignments)})

    def test_threshold_boundary_old_snapshot_and_roundtrip(self):
        scene = threshold_scene(threshold=3)
        self.assertIsNotNone(task_pair_conflict(scene, *scene.tasks))
        self.assertEqual(3, scenario_to_dict(scene)['dedicatedSupportThreshold'])
        data = scenario_to_dict(threshold_scene()); data.pop('dedicatedSupportThreshold')
        old = scenario_from_dict(data)
        self.assertNotIn('dedicatedSupportThreshold', scenario_to_dict(old))
        self.assertIsNotNone(task_pair_conflict(old, *old.tasks))
        self.assertIsNone(task_pair_conflict(threshold_scene(2, 0), *scene.tasks))

    def test_independent_group_touching_midnight_and_shared_identities(self):
        scene = threshold_scene()
        late = (Flight('D','D',scene.service_date,800,900), Flight('E','E',scene.service_date,850,950))
        scene = replace(scene, flights=(*scene.flights,*late))
        d = replace(scene.tasks[0], id='d', flight_id='D', start=800, end=820)
        e = replace(scene.tasks[1], id='e', flight_id='E', start=855, end=870)
        self.assertEqual('dedicated_flight_overlap', task_pair_conflict(scene,d,e)[0])
        touching = replace(scene, flights=(scene.flights[0],scene.flights[1],replace(scene.flights[2],window_start=720)))
        self.assertIsNotNone(task_pair_conflict(touching,*touching.tasks))
        midnight = replace(scene, flights=tuple(replace(f,window_start=f.window_start+800,window_end=f.window_end+800) for f in scene.flights),
                           tasks=tuple(replace(t,start=t.start+800,end=t.end+800) for t in scene.tasks))
        self.assertIsNone(task_pair_conflict(midnight,*midnight.tasks))
        shared = replace(d, covered_flight_ids=('A','D'), exclusive_flight_ids=('A','D'))
        self.assertEqual('dedicated_flight_overlap',task_pair_conflict(scene,shared,e)[0])
        occupation=replace(scene.tasks[1],flight_id=None,task_kind='support')
        self.assertIsNotNone(task_pair_conflict(scene,scene.tasks[0],occupation))

    def test_legal_then_corrupt_same_flight_actual_times_walking_qualification_and_fixed(self):
        scene=threshold_scene(); result=solve(scene)
        self.assertEqual([],validate_schedule(scene,result.assignments))
        for task, expected in [(replace(scene.tasks[1],flight_id='A'),'exclusive_same_flight'),
                               (replace(scene.tasks[1],start=615),'overlap')]:
            broken=replace(scene,tasks=(scene.tasks[0],task))
            self.assertIn(expected,{i.code for i in validate_schedule(broken,result.assignments)})
        walk=replace(scene,minimum_transition_minutes=20)
        self.assertIsNotNone(task_pair_conflict(walk,*walk.tasks))
        full=replace(scene,tasks=(replace(scene.tasks[0],end=660),scene.tasks[1]))
        self.assertIn('overlap',{i.code for i in validate_schedule(full,result.assignments)})
        unqualified=replace(scene,members=(replace(scene.members[0],eligible_role_ids=frozenset(('督导',))),))
        self.assertTrue(validate_schedule(unqualified,result.assignments))
        absent=replace(scene,members=(replace(scene.members[0],available_until=630),))
        self.assertTrue(validate_schedule(absent,result.assignments))

    def test_both_support_roles_still_blocked_and_same_flight_contract_preserved(self):
        for source in ('接机1','接机2'):
            scene=threshold_scene()
            scene=replace(scene,tasks=(replace(scene.tasks[0],role_id=source),scene.tasks[1]),support_settings={
                'enabled':True,'allowSameFlightHandoffs':True,'roles':[{'flightNo':'A','roleName':source}]})
            self.assertEqual('support_group_exclusive',task_pair_conflict(scene,*scene.tasks)[0])
            self.assertIn('support_group_exclusive',{i.code for i in validate_schedule(scene,(Assignment('a','m'),Assignment('b','m')))})

    def test_invalid_explicit_snapshot_rejected(self):
        for value in (None,True,-1,1.5,'2',''):
            with self.subTest(value=value),self.assertRaises(ValueError):
                scenario_from_dict({**scenario_to_dict(threshold_scene()),'dedicatedSupportThreshold':value})
        self.assertIn('invalid_dedicated_support_threshold',{i.code for i in validate_scenario(
            replace(threshold_scene(),dedicated_support_threshold=-1))})

    def test_fixed_rotation_and_forbidden_still_reject_after_legal_result(self):
        scene=threshold_scene();result=solve(scene)
        fixed=replace(scene,tasks=(replace(scene.tasks[0],locked_member_ids=('n',)),scene.tasks[1]),
                      members=(*scene.members,replace(scene.members[0],id='n',name='乙')))
        self.assertIn('lock_missing',{i.code for i in validate_schedule(fixed,result.assignments)})
        rotation=replace(fixed,tasks=scene.tasks,rotations=(Rotation('a','pool',600,620,1,('n',),0),))
        self.assertIn('rotation_candidate',{i.code for i in validate_schedule(rotation,result.assignments)})
        rules={'pairs':[],'baggage':[],'forbiddenHandoffs':[dict(flightNo='*',sourceRole='督导',enabled=True,
            targets=[dict(role='核验',flightScope='later-overlap')])]}
        forbidden=replace(scene,work_rules=rules)
        self.assertIn('forbidden_handoff',{i.code for i in validate_schedule(forbidden,result.assignments)})


class DedicatedThresholdConfigurationTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp',prefix='threshold-')
        self.addCleanup(self.temp.cleanup)
        self.wb=Workbench(Path(self.temp.name)/'source.db')
        self.command('import-complete-configuration',threshold_configuration())
        for role in self.wb.snapshot()['configuration']['roleConfigs']:
            if role['roleName'] not in ('督导','核验'):
                self.command('save-role',{**role,'requiredCount':0})

    def command(self,action,payload=None,wb=None):
        wb=wb or self.wb; state=wb.snapshot()
        return wb.execute(state['revision'],action,payload or {},state['selectedPlanId'])

    def save(self,value,wb=None):
        wb=wb or self.wb;s=wb.snapshot()
        return self.command('save-rules',dict(configuration=s['configuration'],balanceSettings=s['balanceSettings'],preferences=s['handoffPreferences'],dedicatedSupportThreshold=value),wb)

    def test_migration_excel_json_restart_effect_backup_and_history(self):
        self.save(3);s=self.command('solve');pid=s['selectedPlanId']
        self.assertEqual(2,len(s['plans'][pid]['draft']))
        self.command('archive-only');formal=deepcopy(self.wb.snapshot()['plans'][pid]['adopted'])
        s=self.save(2)
        self.assertEqual(formal,s['plans'][pid]['adopted'])
        self.assertEqual(3,plan_scenario(s['plans'][pid])[0].dedicated_support_threshold)
        self.assertTrue(s['plans'][pid]['configurationStatus']['stale'])
        data=import_complete_configuration(self.wb.export_complete_configuration())
        self.assertEqual(2,data['dedicatedSupportThreshold'])
        exported_json=json.loads(json.dumps(prepare_export(self.wb.backup()['state']).payload,ensure_ascii=False))
        for label,payload in [('excel',data),('json',exported_json)]:
            target=Workbench(Path(self.temp.name)/(label+'.db'))
            self.command('import-complete-configuration',payload,target)
            target=Workbench(Path(self.temp.name)/(label+'.db'))
            self.assertEqual(2,target.snapshot()['dedicatedSupportThreshold'])
            s=self.command('solve',wb=target);p=s['plans'][s['selectedPlanId']]
            self.assertEqual(2,p['dedicatedSupportThreshold'])
            self.assertEqual(3,len(p['draft']))
            self.assertEqual(formal,s['plans'][pid]['adopted'])
        restored=Workbench(Path(self.temp.name)/'restored.db');restored.restore(0,self.wb.backup())
        s=self.command('solve',wb=restored)
        self.assertEqual(3,len(s['plans'][pid]['draft']))
        self.assertEqual(formal,s['plans'][pid]['adopted'])

    def test_legacy_import_legacy_page_invalid_save_and_restore_are_atomic(self):
        self.save(5);payload=threshold_configuration();payload.pop('dedicatedSupportThreshold')
        s=self.command('import-complete-configuration',payload)
        self.assertEqual(5,s['dedicatedSupportThreshold'])
        fresh=Workbench(Path(self.temp.name)/'legacy.db')
        self.assertEqual(2,self.command('import-complete-configuration',payload,fresh)['dedicatedSupportThreshold'])
        s=self.wb.snapshot()
        self.command('save-rules',dict(configuration=s['configuration'],balanceSettings=s['balanceSettings'],preferences=s['handoffPreferences']))
        self.assertEqual(5,self.wb.snapshot()['dedicatedSupportThreshold'])
        before=self.wb.backup()
        for value in (None,True,-1,1.5,'2',''):
            with self.subTest(value=value),self.assertRaises(ValueError):self.save(value)
            self.assertEqual(before,self.wb.backup())
            bad=threshold_configuration(value)
            with self.assertRaises(ValueError):self.command('import-complete-configuration',bad)
            self.assertEqual(before,self.wb.backup())
        bad=deepcopy(before);bad['state']['dedicatedSupportThreshold']=None
        with self.assertRaises(ValueError):self.wb.restore(s['revision'],bad)
        self.assertEqual(before,self.wb.backup())
        bad_config={**s['configuration'],'transitionMinutes':-1}
        with self.assertRaises(ValueError):
            self.command('save-rules',dict(configuration=bad_config,balanceSettings=s['balanceSettings'],
                preferences=s['handoffPreferences'],dedicatedSupportThreshold=1))
        self.assertEqual(before,self.wb.backup())

    def test_old_excel_missing_field_and_old_formal_restore_preserve_contract(self):
        self.save(3);s=self.command('solve');pid=s['selectedPlanId']
        self.command('archive-only')
        backup=self.wb.backup();plan=backup['state']['plans'][pid]
        plan.pop('dedicatedSupportThreshold')
        plan['adopted']['scenario'].pop('dedicatedSupportThreshold')
        old_formal=deepcopy(plan['adopted'])
        target=Workbench(Path(self.temp.name)/'old-formal.db');target.restore(0,backup)
        self.assertIsNone(plan_scenario(target.backup()['state']['plans'][pid])[0].dedicated_support_threshold)
        self.save(2,target);s=self.command('solve',wb=target)
        self.assertEqual(3,len(s['plans'][pid]['draft']))
        self.assertEqual(old_formal,s['plans'][pid]['adopted'])
        book=load_workbook(BytesIO(target.export_complete_configuration()))
        del book['专岗支援阈值'];stream=BytesIO();book.save(stream);book.close()
        payload=import_complete_configuration(stream.getvalue())
        self.assertNotIn('dedicatedSupportThreshold',payload)
        self.save(5,target)
        self.assertEqual(5,self.command('import-complete-configuration',payload,target)['dedicatedSupportThreshold'])

    def test_new_plan_first_manual_and_snapshot_do_not_follow_later_configuration(self):
        self.save(2)
        s=self.command('new-plan',{'serviceDate':'2063-08-26','flightNos':['A','B','C']})
        p=s['plans'][s['selectedPlanId']]
        self.assertEqual(2,p['dedicatedSupportThreshold'])
        scene=plan_scenario(p)[0]
        self.assertEqual(2,scene.dedicated_support_threshold)
        source=next(t for t in scene.tasks if t.role_id=='督导')
        target=next(t for t in scene.tasks if t.role_id=='核验')
        member=scene.members[0].id
        self.command('edit-slot',dict(taskId=source.id,slot=0,memberId=member))
        self.command('edit-slot',dict(taskId=source.id,slot=1,memberId=scene.members[1].id))
        self.save(3)
        p=self.wb.snapshot()['plans'][p['id']]
        self.assertEqual(2,plan_scenario(p)[0].dedicated_support_threshold)
        self.assertTrue(next(o for o in self.wb.candidates(p['id'],target.id) if o['id']==member)['available'])
        s=self.command('edit-slot',dict(taskId=target.id,slot=0,memberId=member))
        self.assertTrue(s['plans'][p['id']]['valid'])
        self.command('undo-edit')
        self.assertEqual(2,len(self.wb.snapshot()['plans'][p['id']]['draft']))
        self.command('edit-slot',dict(taskId=target.id,slot=0,memberId=member))
        self.command('adopt')
        formal=deepcopy(self.wb.snapshot()['plans'][p['id']]['adopted'])
        self.assertEqual(2,formal['scenario']['dedicatedSupportThreshold'])
        output=self.wb.export(p['id'])
        self.assertTrue(output)


if __name__=='__main__':unittest.main()
