"""Prefer actual staffing participation before optional same-person handoffs."""
from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from pathlib import Path
import tempfile
import unittest

from openpyxl import load_workbook

from gate_schedule.domain import Assignment, Flight, Member, Scenario, Task, validate_work_rules
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.manual_editing import candidate_options
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench
from gate_schedule.workspace_document import plan_scenario


def preference(scope='KE*', enabled=True, first='督导', second='接机2'):
    return dict(flightNo=scope, firstRole=first, secondRole=second, enabled=enabled)


def staffing_scene(rows=None):
    roles=frozenset(('督导','接机2','晚岗'))
    return Scenario('2064-08-24',
        (Flight('ke','KE0166','2064-08-24',600,690), Flight('late','TR121','2064-08-24',1200,1260)),
        tuple(Member(m,m,roles,0) for m in ('甲','乙')),
        (Task('supervisor','ke','督导',600,690,1,'mobile',timing_mode='phase',concurrent=True,locked_member_ids=('甲',)),
         Task('arrival','ke','接机2',600,690,1,'mobile',timing_mode='phase',service_stage='arrival'),
         Task('late','late','晚岗',1200,1260,1,'mobile',timing_mode='phase',locked_member_ids=('乙',))),
        release_policy='task', flexible_task_release=True,
        flow_preferences=(dict(flightNo='*',arrivalRole='督导',boardingRoles=['接机2'],enabled=True,ordered=True),),
        work_rules=dict(pairs=[],baggage=[],staffingPreferences=[preference()] if rows is None else rows))


def people(result):
    return {a.task_id:a.member_id for a in result.assignments}


def staffing_configuration():
    roles=['督导','接机2','晚岗']
    flights=[dict(id='ke',flightNo='KE0166',windowStart='10:00',windowEnd='11:30'),
             dict(id='late',flightNo='TR121',windowStart='20:00',windowEnd='21:00')]
    needs={('ke','督导'):'甲',('ke','接机2'):None,('late','晚岗'):'乙'}
    return dict(rotationEnabled=False,rotationMinutes=60,
        handoffPreferences=[dict(flightNo='*',arrivalRole='督导',boardingRoles=['接机2'],enabled=True,ordered=True)],
        workRules=dict(pairs=[],baggage=[]),
        day=dict(serviceDate='2064-08-24',title='早间优先分担',flights=flights,roleNames=roles,roster=['甲','乙'],
            remarks=[],remarksReviewed=True,extraOccupancies=[],attendanceMode='duty',releasePolicy='task',transitionMinutes=0,
            roleConfigs=[dict(roleName=r,requiredCount=0,workMode='arrival' if r=='接机2' else 'continuous',concurrent=True) for r in roles],
            memberConfigs=[dict(memberName=m,eligibleRoleNames=roles) for m in ('甲','乙')],
            memberAvailability=[dict(memberName=m,participating=True) for m in ('甲','乙')],
            cells=[dict(id=f['id']+'-'+r,flightId=f['id'],flightNo=f['flightNo'],roleName=r,rawValue='',
                internalNames=[],externalLabels=[],semantics='empty',workStart=None,workEnd=None,
                requiredCountOverride=int((f['id'],r) in needs),
                fixedMemberNames=[needs[f['id'],r]] if needs.get((f['id'],r)) else []) for f in flights for r in roles]))


class StaffingPreferenceTests(unittest.TestCase):
    def assert_legal(self, scene):
        result=solve(scene,10)
        self.assertEqual('OPTIMAL',result.status,result.diagnostics)
        self.assertEqual([],validate_schedule(scene,result.assignments))
        return result

    def test_morning_idle_person_with_evening_work_precedes_supervisor_handoff(self):
        scene=staffing_scene()
        self.assertEqual('乙',people(self.assert_legal(scene))['arrival'])
        # Removing the preference demonstrates the original unwanted result.
        old=replace(scene,work_rules=dict(pairs=[],baggage=[]))
        self.assertEqual('甲',people(self.assert_legal(old))['arrival'])

    def test_no_qualified_alternative_still_allows_supervisor_to_cover(self):
        scene=staffing_scene()
        scene=replace(scene,members=(scene.members[0],replace(scene.members[1],eligible_role_ids=frozenset({'晚岗'}))))
        self.assertEqual('甲',people(self.assert_legal(scene))['arrival'])

    def test_fixed_concurrency_is_legal_and_manual_candidates_are_not_blocked(self):
        scene=staffing_scene()
        fixed=replace(scene,tasks=tuple(replace(t,locked_member_ids=('甲',)) if t.id=='arrival' else t for t in scene.tasks))
        result=self.assert_legal(fixed)
        self.assertEqual('甲',people(result)['arrival'])
        option=next(c for c in candidate_options(scene,result.assignments,'arrival') if c['id']=='甲')
        self.assertTrue(option['available'])

    def test_hard_prohibition_is_not_relaxed_for_coverage(self):
        scene=staffing_scene()
        rules={**scene.work_rules,'forbiddenHandoffs':[dict(flightNo='KE*',sourceRole='督导',
            targets=[dict(role='接机2',flightScope='same-flight')],enabled=True)]}
        scene=replace(scene,work_rules=rules)
        legal=self.assert_legal(scene)
        broken=tuple(replace(a,member_id='甲') if a.task_id=='arrival' else a for a in legal.assignments)
        self.assertIn('forbidden_handoff',{i.code for i in validate_schedule(scene,broken)})

    def test_precise_and_longest_series_override_before_enabled_and_pair_is_symmetric(self):
        rows=[preference('*'),preference('KE*',False),preference('KE01*'),preference('KE0166',False,'接机2','督导')]
        self.assertEqual('甲',people(self.assert_legal(staffing_scene(rows)))['arrival'])
        self.assertEqual('乙',people(self.assert_legal(staffing_scene(rows[:-1])))['arrival'])
        self.assertEqual('甲',people(self.assert_legal(staffing_scene(rows[:2])))['arrival'])
        self.assertEqual('乙',people(self.assert_legal(staffing_scene(rows[:1])))['arrival'])

    def test_other_flight_and_disabled_or_empty_preferences_keep_original_behavior(self):
        for rows in ([],[preference(enabled=False)],[preference('CX*')]):
            with self.subTest(rows=rows):
                self.assertEqual('甲',people(self.assert_legal(staffing_scene(rows)))['arrival'])

    def test_participation_is_local_and_evening_continuation_is_preserved(self):
        scene=staffing_scene()
        more=Task('late-arrival','late','接机2',1200,1260,1,'mobile',timing_mode='phase',service_stage='arrival')
        scene=replace(scene,tasks=(*scene.tasks,more),flow_preferences=(*scene.flow_preferences,
            dict(flightNo='*',arrivalRole='晚岗',boardingRoles=['接机2'],enabled=True,ordered=True)))
        result=people(self.assert_legal(scene))
        self.assertEqual('乙',result['arrival'])
        self.assertEqual(result['late'],result['late-arrival'])

    def test_reduce_selected_pair_even_if_everyone_already_works_in_window(self):
        scene=staffing_scene()
        extra=Task('morning','ke','晚岗',600,690,1,'mobile',timing_mode='phase',concurrent=True,locked_member_ids=('乙',))
        scene=replace(scene,tasks=(*scene.tasks,extra))
        self.assertEqual('乙',people(self.assert_legal(scene))['arrival'])

    def test_qualification_and_explicit_occupancy_still_determine_available_staff(self):
        scene=staffing_scene()
        busy=Task('busy',None,'晚岗',600,690,1,'fixed',locked_member_ids=('乙',))
        scene=replace(scene,tasks=(*scene.tasks,busy))
        self.assertEqual('甲',people(self.assert_legal(scene))['arrival'])

    def test_configuration_rejects_unknown_roles_bad_switch_and_reversed_duplicates(self):
        valid=preference()
        bad=[{**valid,'enabled':1},{**valid,'firstRole':'未知'},
             {**valid,'secondRole':'督导'},{**valid,'extra':True},{**valid,'flightNo':''}]
        for row in bad:
            with self.subTest(row=row),self.assertRaises(ValueError):
                validate_work_rules(dict(pairs=[],baggage=[],staffingPreferences=[row]),['督导','接机2'])
        with self.assertRaises(ValueError):
            validate_work_rules(dict(pairs=[],baggage=[],staffingPreferences=[valid,preference(first='接机2',second='督导')]))
        self.assertEqual([valid],validate_work_rules(dict(pairs=[],baggage=[],staffingPreferences=[valid]))['staffingPreferences'])

    def test_scenario_snapshot_keeps_preference_and_old_snapshot_stays_unchanged(self):
        scene=staffing_scene()
        self.assertEqual(scene,scenario_from_dict(scenario_to_dict(scene)))
        old=replace(scene,work_rules=dict(pairs=[],baggage=[]))
        self.assertEqual(old,scenario_from_dict(scenario_to_dict(old)))

    def test_two_and_three_flights_do_not_alone_trigger_concurrency(self):
        base=staffing_scene()
        for count in (2,3):
            with self.subTest(count=count):
                added_flights=tuple(Flight(f'extra{i}',f'CX{i}','2064-08-24',600,690) for i in range(count-1))
                added_members=tuple(Member(f'丙{i}',f'丙{i}',frozenset({'晚岗'}),0) for i in range(count-1))
                added_tasks=tuple(Task(f'extra{i}',f'extra{i}','晚岗',600,690,1,'fixed',locked_member_ids=(f'丙{i}',)) for i in range(count-1))
                scene=replace(base,flights=(*base.flights,*added_flights),members=(*base.members,*added_members),tasks=(*base.tasks,*added_tasks))
                self.assertEqual('乙',people(self.assert_legal(scene))['arrival'])
                busy=Task('busy',None,'晚岗',600,690,1,'fixed',locked_member_ids=('乙',))
                scene=replace(scene,tasks=(*scene.tasks,busy))
                self.assertEqual('甲',people(self.assert_legal(scene))['arrival'])

    def test_global_reassignment_can_free_the_only_replacement(self):
        scene=staffing_scene()
        # The spare person can cover another job, freeing 乙 for reception.
        other=Task('other','ke','专用岗',600,690,1,'fixed')
        scene=replace(scene,members=(scene.members[0],replace(scene.members[1],eligible_role_ids=scene.members[1].eligible_role_ids|{'专用岗'}),
            Member('丙','丙',frozenset({'专用岗','晚岗'}),0)),tasks=(*scene.tasks,other,
            Task('late3','late','晚岗',1200,1260,1,'mobile',timing_mode='phase',concurrent=True,locked_member_ids=('丙',))))
        result=people(self.assert_legal(scene))
        self.assertEqual(('乙','丙'),(result['arrival'],result['other']))

    def test_local_participation_precedes_handoff_even_when_selected_pair_is_already_split(self):
        scene=staffing_scene()
        scene=replace(scene,members=(*scene.members,Member('丙','丙',frozenset({'晚岗'}),0)),
            tasks=(*scene.tasks,Task('late3','late','晚岗',1200,1260,1,'mobile',timing_mode='phase',concurrent=True,locked_member_ids=('丙',)),
                Task('morning','ke','晚岗',600,690,1,'mobile',timing_mode='phase',concurrent=True)),
            flow_preferences=(*scene.flow_preferences,dict(flightNo='*',arrivalRole='接机2',boardingRoles=['晚岗'],enabled=True,ordered=True)))
        result=people(self.assert_legal(scene))
        self.assertEqual('乙',result['arrival'])
        self.assertEqual('丙',result['morning'])

    def test_partial_coverage_and_leave_empty_policy_precede_distribution(self):
        scene=staffing_scene()
        extra=Task('mandatory','ke','专用岗',600,690,1,'fixed',locked_member_ids=('乙',))
        optional=Task('optional','ke','优先留空',600,690,1,'mobile',timing_mode='phase',concurrent=True)
        people_with_roles=tuple(replace(m,eligible_role_ids=m.eligible_role_ids|{'专用岗','优先留空'}) for m in scene.members)
        scene=replace(scene,members=people_with_roles,tasks=(*scene.tasks,extra,optional),coverage_priorities=(('优先留空','leave-empty'),))
        result=solve(scene,10,allow_partial=True)
        self.assertEqual([],validate_schedule(scene,result.assignments))
        self.assertEqual('甲',people(result)['arrival'])
        # An impossible ordinary duty forces the configured optional post empty.
        impossible=Task('impossible','ke','无资质岗',600,690,1,'mobile',timing_mode='phase')
        scene=replace(scene,tasks=(*scene.tasks,impossible))
        result=solve(scene,10,allow_partial=True)
        self.assertNotIn('optional',people(result))
        self.assertEqual({'coverage_shortfall'},{i.code for i in validate_schedule(scene,result.assignments)})

    def test_nonflight_occupancy_does_not_merge_morning_and_evening_participation(self):
        from gate_schedule.domain import staffing_preference_scopes
        scene=staffing_scene()
        bridge=Task('bridge',None,'额外占用',650,1230,1,'fixed')
        scene=replace(scene,tasks=(*scene.tasks,bridge))
        scopes=staffing_preference_scopes(scene)
        self.assertEqual(1,len(scopes))
        self.assertEqual({'supervisor','arrival'},{t.id for t in scopes[0][0]})


class SingleStaffingPreferenceTests(unittest.TestCase):
    def result(self, scene):
        result=solve(scene,10)
        self.assertEqual('OPTIMAL',result.status,result.diagnostics)
        self.assertEqual([],validate_schedule(scene,result.assignments))
        return people(result)

    def single_scene(self, rows=None):
        return staffing_scene([preference(first='接机2',second='')] if rows is None else rows)

    def test_single_role_is_valid_and_roundtrips_without_changing_pair_contract(self):
        row=preference(first='接机2',second='')
        rules=dict(pairs=[],baggage=[],staffingPreferences=[row,preference()])
        self.assertEqual(rules,validate_work_rules(deepcopy(rules),['督导','接机2']))
        scene=self.single_scene()
        self.assertEqual(scene,scenario_from_dict(scenario_to_dict(scene)))
        for field,value in [('firstRole',''),('secondRole',None),('secondRole',' '),('secondRole',3)]:
            with self.subTest(field=field,value=value),self.assertRaises(ValueError):
                validate_work_rules(dict(pairs=[],baggage=[],staffingPreferences=[{**row,field:value}]))
        with self.assertRaises(ValueError):
            validate_work_rules(dict(pairs=[],baggage=[],staffingPreferences=[row,row]))

    def test_single_role_uses_morning_idle_person_even_with_fixed_evening_flight(self):
        self.assertEqual('乙',self.result(self.single_scene())['arrival'])

    def test_any_other_role_is_discouraged_not_only_supervisor(self):
        scene=self.single_scene()
        scene=replace(scene,
            members=tuple(replace(m,eligible_role_ids=m.eligible_role_ids|{'其他接机岗'}) for m in scene.members),
            tasks=tuple(replace(t,role_id='其他接机岗') if t.id=='supervisor' else t for t in scene.tasks),
            flow_preferences=(dict(flightNo='*',arrivalRole='其他接机岗',boardingRoles=['接机2'],enabled=True,ordered=True),))
        self.assertEqual('乙',self.result(scene)['arrival'])

    def test_other_overlapping_flight_is_included_without_limiting_evening_handoff(self):
        scene=self.single_scene()
        other=Flight('other','CX937',scene.service_date,600,680)
        scene=replace(scene,flights=(*scene.flights,other),
            tasks=tuple(replace(t,flight_id='other',end=620,timing_mode='exact') if t.id=='supervisor' else
                        replace(t,start=630,timing_mode='exact') if t.id=='arrival' else t for t in scene.tasks),
            flow_preferences=(dict(flightNo='*',arrivalRole='督导',boardingRoles=['接机2'],enabled=True,
                ordered=True,targetFlightScopes={'接机2':'later-overlap'}),))
        from gate_schedule.domain import staffing_preference_scopes
        scopes=staffing_preference_scopes(scene)
        self.assertTrue(any(('arrival','supervisor') in pairs for _,pairs in scopes))
        self.assertEqual('乙',self.result(scene)['arrival'])

    def test_single_scope_can_have_only_target_and_never_adds_unrequested_posts(self):
        scene=self.single_scene()
        scene=replace(scene,tasks=tuple(t for t in scene.tasks if t.id!='supervisor'))
        from gate_schedule.domain import staffing_preference_scopes
        scopes=staffing_preference_scopes(scene)
        self.assertEqual([({'arrival'},())],[(set(t.id for t in tasks),pairs) for tasks,pairs in scopes])
        self.assertEqual({'arrival','late'},set(self.result(scene)))

    def test_single_disabled_exact_exception_does_not_disable_independent_pair(self):
        rows=[preference('*',first='接机2',second=''),preference('KE*',False,first='接机2',second='')]
        self.assertEqual('甲',self.result(self.single_scene(rows))['arrival'])
        self.assertEqual('乙',self.result(self.single_scene([*rows,preference()]))['arrival'])
        rows.append(preference('KE0166',first='接机2',second=''))
        self.assertEqual('乙',self.result(self.single_scene(rows))['arrival'])

    def test_shortage_unqualified_and_fixed_choices_keep_legal_concurrency(self):
        scene=self.single_scene()
        for variant in (
            replace(scene,members=(scene.members[0],replace(scene.members[1],eligible_role_ids=frozenset({'晚岗'})))),
            replace(scene,members=(scene.members[0],replace(scene.members[1],available_from=700))),
            replace(scene,tasks=(*scene.tasks,Task('busy',None,'晚岗',600,690,1,'fixed',locked_member_ids=('乙',)))),
            replace(scene,tasks=tuple(replace(t,locked_member_ids=('甲',)) if t.id=='arrival' else t for t in scene.tasks)),
        ):
            with self.subTest(variant=variant):self.assertEqual('甲',self.result(variant)['arrival'])

    def test_single_does_not_override_prohibition_and_manual_legal_choice_remains(self):
        scene=self.single_scene()
        result=solve(scene,10)
        self.assertTrue(next(c for c in candidate_options(scene,result.assignments,'arrival') if c['id']=='甲')['available'])
        manual=tuple(replace(a,member_id='甲') if a.task_id=='arrival' else a for a in result.assignments)
        self.assertEqual([],validate_schedule(scene,manual))
        scene=replace(scene,work_rules={**scene.work_rules,'forbiddenHandoffs':[
            dict(flightNo='KE*',sourceRole='督导',targets=[dict(role='接机2',flightScope='same-flight')],enabled=True)]})
        self.assertIn('forbidden_handoff',{i.code for i in validate_schedule(scene,manual)})

    def test_single_global_reassignment_frees_the_reception_person(self):
        scene=self.single_scene()
        scene=replace(scene,members=(scene.members[0],replace(scene.members[1],eligible_role_ids=scene.members[1].eligible_role_ids|{'专用岗'}),
            Member('丙','丙',frozenset({'专用岗','晚岗'}),0)),tasks=(*scene.tasks,
                Task('other','ke','专用岗',600,690,1,'fixed'),
                Task('late3','late','晚岗',1200,1260,1,'mobile',timing_mode='phase',concurrent=True,locked_member_ids=('丙',))))
        result=self.result(scene)
        self.assertEqual(('乙','丙'),(result['arrival'],result['other']))

    def test_single_nonflight_occupancy_does_not_bridge_independent_windows(self):
        from gate_schedule.domain import staffing_preference_scopes
        scene=self.single_scene()
        scene=replace(scene,tasks=(*scene.tasks,Task('bridge',None,'额外占用',650,1230,1,'fixed')))
        self.assertEqual({'arrival','supervisor'},{t.id for tasks,_ in staffing_preference_scopes(scene) for t in tasks})


class StaffingPreferenceTransferTests(unittest.TestCase):
    def test_single_excel_blank_second_role_empty_database_restart_actual_solve(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            source=Workbench(Path(folder)/'source.db')
            data=staffing_configuration()
            row=preference('KE0166',first='接机2',second='')
            data['workRules']['staffingPreferences']=[row]
            state=source.execute(source.snapshot()['revision'],'import-complete-configuration',data)
            for role in state['configuration']['roleConfigs']:
                if role['roleName'] not in data['day']['roleNames']:
                    state=source.execute(state['revision'],'save-role',{**role,'requiredCount':0})
            pid=state['selectedPlanId']
            state=source.execute(state['revision'],'solve',{},pid)
            self.assertTrue(state['plans'][pid]['valid'])
            content=source.export_complete_configuration()
            book=load_workbook(BytesIO(content));rows=list(book['优先分人'].values);book.close()
            self.assertEqual(('长期','KE0166','接机2',None,'是'),rows[1])
            imported=import_complete_configuration(content)
            self.assertEqual([row],imported['workRules']['staffingPreferences'])
            target=Workbench(Path(folder)/'fresh.db')
            state=target.execute(target.snapshot()['revision'],'import-complete-configuration',imported)
            target=Workbench(Path(folder)/'fresh.db');state=target.snapshot();pid=state['selectedPlanId']
            state=target.execute(state['revision'],'solve',{},pid);p=state['plans'][pid]
            self.assertTrue(p['valid'],p['issues'])
            task=next(t for t in p['schedule']['tasks'] if t['flightId']=='ke' and t['roleId']=='接机2')
            member=next(m for m in p['schedule']['members'] if m['name']=='乙')
            self.assertIn(dict(taskId=task['id'],memberId=member['id']),p['draft'])
            restored=Workbench(Path(folder)/'restored.db');state=restored.restore(restored.snapshot()['revision'],target.backup())
            self.assertEqual([row],state['workRules']['staffingPreferences'])
            # Older callers omit the optional list: they must retain a single
            # preference rather than silently adding a second role or clearing it.
            state=target.snapshot()
            payload=dict(configuration=state['configuration'],balanceSettings=state['balanceSettings'],
                         preferences=state['handoffPreferences'],workRules={k:v for k,v in state['workRules'].items() if k!='staffingPreferences'})
            state=target.execute(state['revision'],'save-rules',payload)
            self.assertEqual([row],state['workRules']['staffingPreferences'])

    def test_exact_flight_rename_updates_preference_and_keeps_formal_snapshot(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            wb=Workbench(Path(folder)/'source.db')
            data=staffing_configuration()
            data['workRules']['staffingPreferences']=[preference('KE0166')]
            state=wb.execute(wb.snapshot()['revision'],'import-complete-configuration',data);pid=state['selectedPlanId']
            for role in state['configuration']['roleConfigs']:
                if role['roleName'] not in data['day']['roleNames']:
                    state=wb.execute(state['revision'],'save-role',{**role,'requiredCount':0})
            state=wb.execute(state['revision'],'solve',{},pid)
            state=wb.execute(state['revision'],'adopt',{},pid)
            formal=deepcopy(state['plans'][pid]['adopted'])
            state=wb.execute(state['revision'],'edit-flight-template',dict(originalFlightNo='KE0166',flightNo='KE0188',windowStart='10:00',windowEnd='11:30'))
            self.assertEqual('KE0188',state['workRules']['staffingPreferences'][0]['flightNo'])
            self.assertEqual(formal,state['plans'][pid]['adopted'])
            state=wb.execute(state['revision'],'solve',{},pid)
            self.assertEqual('KE0188',state['plans'][pid]['day']['workRules']['staffingPreferences'][0]['flightNo'])

    def test_save_excel_empty_import_restart_solve_backup_and_old_field_policy(self):
        from tests.test_work_relations import setup
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            source=Workbench(Path(folder)/'source.db');state=setup(source);pid=state['selectedPlanId']
            row=preference('*',first='入境申报',second='登机1')
            rules={**state['workRules'],'staffingPreferences':[row]}
            payload=dict(configuration=state['configuration'],balanceSettings=state['balanceSettings'],preferences=state['handoffPreferences'],workRules=rules)
            state=source.execute(state['revision'],'save-rules',payload)
            state=source.execute(state['revision'],'solve',{},pid)
            content=source.export_complete_configuration();data=import_complete_configuration(content)
            self.assertEqual([row],data['workRules']['staffingPreferences'])
            book=load_workbook(BytesIO(content));self.assertIn('优先分人',book.sheetnames);book.close()
            target=Workbench(Path(folder)/'target.db')
            state=target.execute(target.snapshot()['revision'],'import-complete-configuration',data)
            target=Workbench(Path(folder)/'target.db');state=target.snapshot();pid=state['selectedPlanId']
            self.assertEqual([row],state['workRules']['staffingPreferences'])
            state=target.execute(state['revision'],'solve',{},pid)
            scene,issues=plan_scenario(target.backup()['state']['plans'][pid]);self.assertFalse(issues)
            self.assertEqual([row],scene.work_rules['staffingPreferences'])
            restored=Workbench(Path(folder)/'restored.db');state=restored.restore(restored.snapshot()['revision'],target.backup())
            self.assertEqual([row],state['workRules']['staffingPreferences'])
            # A pre-upgrade workbook may not silently erase this preference.
            book=load_workbook(BytesIO(content));del book['优先分人'];out=BytesIO();book.save(out);book.close()
            legacy=import_complete_configuration(out.getvalue())
            state=target.execute(target.snapshot()['revision'],'import-complete-configuration',legacy)
            self.assertEqual([row],state['workRules']['staffingPreferences'])
            old_payload={**payload,'configuration':state['configuration'],'balanceSettings':state['balanceSettings'],
                         'workRules':{k:v for k,v in rules.items() if k!='staffingPreferences'}}
            state=target.execute(state['revision'],'save-rules',old_payload)
            self.assertEqual([row],state['workRules']['staffingPreferences'])
            before=target.backup()
            with self.assertRaises(ValueError):
                target.execute(state['revision'],'save-rules',{**old_payload,'workRules':{**rules,'staffingPreferences':[row,row]}})
            self.assertEqual(before,target.backup())
            state=target.execute(state['revision'],'save-rules',{**old_payload,'workRules':{**rules,'staffingPreferences':[]}})
            self.assertEqual([],state['workRules']['staffingPreferences'])

    def test_daily_override_and_visible_excel_rows_remain_distinct(self):
        from tests.test_work_relations import setup
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            source=Workbench(Path(folder)/'source.db');state=setup(source);pid=state['selectedPlanId']
            common=preference('*',first='入境申报',second='登机1')
            stopped=preference('A100',False,first='入境申报',second='')
            rules={**state['workRules'],'staffingPreferences':[common]}
            state=source.execute(state['revision'],'save-rules',dict(configuration=state['configuration'],balanceSettings=state['balanceSettings'],preferences=state['handoffPreferences'],workRules=rules))
            day=deepcopy(state['plans'][pid]['day']);day.update(workRulesOverride=True,workRules={**rules,'staffingPreferences':[stopped]})
            state=source.execute(state['revision'],'save-input',dict(day=day),pid)
            content=source.export_complete_configuration();data=import_complete_configuration(content)
            self.assertEqual([common],data['workRules']['staffingPreferences'])
            self.assertEqual([stopped],data['day']['workRules']['staffingPreferences'])
            book=load_workbook(BytesIO(content));book['优先分人'].append(list(next(iter(book['优先分人'].values))))
            out=BytesIO();book.save(out);book.close()
            with self.assertRaises(ValueError):import_complete_configuration(out.getvalue())
