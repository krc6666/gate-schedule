from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from pathlib import Path
import tempfile
import unittest

from gate_schedule.domain import Assignment, Flight, Member, Scenario, Task, flight_balance_members
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench, WorkspaceError
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.excel_io import export_complete_configuration, export_formal_schedule
from openpyxl import load_workbook
from tests.test_balance_workflow import small_configuration


def half_rest_scenario():
    tasks = tuple(Task(str(i), str(i), '岗', start, end, 1, 'fixed') for i, (start, end) in enumerate(
        ((480, 540), (690, 780), (720, 810), (1200, 1260), (1500, 1560))))
    return Scenario('2026-08-02', tuple(Flight(t.id, 'F'+t.id, '2026-08-02', t.start, t.end) for t in tasks),
        (Member('a', '下午休', frozenset({'岗'}), 0, half_rest='early-finish'),
         Member('b', '上午休', frozenset({'岗'}), 0, half_rest='late-start'),
         Member('c', '全天', frozenset({'岗'}), 0)), tasks, release_policy='task')


class HalfRestTests(unittest.TestCase):
    def test_retired_modes_cannot_generate_new_schedule_but_archives_remain_readable(self):
        scenario=half_rest_scenario()
        before=scenario_to_dict(scenario)
        result=solve(scenario)
        self.assertEqual('MODEL_INVALID',result.status)
        self.assertTrue(any('重新勾选' in message for message in result.diagnostics))
        self.assertEqual(before,scenario_to_dict(scenario_from_dict(before)))
        assignments=(Assignment('0','a'),Assignment('1','c'),Assignment('2','b'),Assignment('3','c'),Assignment('4','b'))
        self.assertEqual([],validate_schedule(scenario,assignments))
    def test_selected_flight_workflow_migration_candidates_and_atomic_rejection(self):
        from gate_schedule.browser_runtime import BrowserStore, validate_cloud_documents
        from gate_schedule.group_workspaces import GroupWorkspaces
        config = small_configuration(None)
        config['day']['memberAvailability'][0].update(halfRest='selected-flights', workFlightNos=['F1'])
        config['day']['memberAvailability'][1].update(halfRest='selected-flights', workFlightNos=['F0'])
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp') as directory:
            wb = Workbench(Path(directory)/'source.sqlite3')
            state = wb.execute(0,'import-complete-configuration',config)
            pid = state['selectedPlanId']
            for role in state['configuration']['roleConfigs']:
                if role['roleName'] != '接机1':
                    state = wb.execute(state['revision'],'save-role',{'roleName':role['roleName'],'requiredCount':0})
            state = wb.execute(state['revision'],'solve',{},pid)
            self.assertTrue(state['plans'][pid]['valid'])
            plan = state['plans'][pid]
            tasks = {t['id']:t for t in plan['schedule']['tasks']}
            names = {m['id']:m['name'] for m in plan['schedule']['members']}
            for assignment in plan['schedule']['assignments']:
                self.assertEqual('f1' if names[assignment['memberId']]=='甲' else 'f0',tasks[assignment['taskId']]['flightId'])
            blocked = next(c for c in wb.cell_candidates(pid,'c0') if c['name']=='甲')
            self.assertFalse(blocked['available'])
            self.assertIn('half_rest_period',{i['code'] for i in blocked['issues']})
            state = wb.execute(state['revision'],'adopt',{},pid)
            sheet=load_workbook(BytesIO(wb.export(pid)))['半休人员']
            self.assertEqual({'甲':'F1','乙':'F0'},{r[0]:r[4] for r in sheet.iter_rows(min_row=2,values_only=True)})
            before = wb.backup()
            for values in (None,'F0',['F0','F0'],['不存在'],[1]):
                bad = deepcopy(config)
                bad['day']['memberAvailability'][0]['workFlightNos'] = values
                with self.assertRaises((ValueError,WorkspaceError)):
                    wb.execute(state['revision'],'import-complete-configuration',bad)
                self.assertEqual(before,wb.backup())
            parsed = import_complete_configuration(wb.export_complete_configuration(pid))
            self.assertEqual([['F1'],['F0']],[a['workFlightNos'] for a in parsed['day']['memberAvailability']])
            target_path = Path(directory)/'target.sqlite3'
            target = Workbench(target_path)
            incoming = target.execute(0,'import-complete-configuration',parsed)
            target = Workbench(target_path)
            incoming = target.execute(incoming['revision'],'solve',{},incoming['selectedPlanId'])
            self.assertTrue(incoming['plans'][incoming['selectedPlanId']]['valid'])
            self.assertEqual(['F1'],incoming['plans'][incoming['selectedPlanId']]['day']['memberAvailability'][0]['workFlightNos'])
            restored = Workbench(Path(directory)/'backup.sqlite3')
            restored.restore(0,before)
            self.assertEqual(before['state']['plans'],restored.backup()['state']['plans'])
            changed = wb.execute(state['revision'],'edit-cell',{'cellId':'c0','text':'甲'},pid)
            self.assertIn('half_rest_period',{i['code'] for i in changed['plans'][pid]['issues']})
            # Real browser/cloud document validation must preserve optional facts exactly.
            store = BrowserStore(); groups = GroupWorkspaces(Path(directory),store=store);groups.initialize()
            cloud = groups.workbench('A')
            cloud.execute(0,'import-complete-configuration',config)
            original = deepcopy(store.documents)
            validate_cloud_documents(store.documents)
            self.assertEqual(original,store.documents)
            old_store = BrowserStore();old_groups=GroupWorkspaces(Path(directory),store=old_store);old_groups.initialize()
            old_groups.workbench('A').execute(0,'import-complete-configuration',small_configuration(None))
            original=deepcopy(old_store.documents);validate_cloud_documents(old_store.documents)
            self.assertEqual(original,old_store.documents)
            # An explicit empty selection survives Excel, rather than turning into unrestricted work.
            config['day']['memberAvailability'][0]['workFlightNos']=[]
            parsed=import_complete_configuration(export_complete_configuration(config))
            self.assertEqual([],parsed['day']['memberAvailability'][0]['workFlightNos'])
            from gate_schedule.workspace_workflow import carry_attendance
            fresh={'roleNames':config['day']['roleNames']}
            carry_attendance(fresh,config['day'],state['people'])
            self.assertTrue(all(a['halfRest'] is None and 'workFlightNos' not in a for a in fresh['memberAvailability']))
            # Legacy five-column files still carry their original mode.
            config['day']['memberAvailability'][0].update(halfRest='late-start')
            for a in config['day']['memberAvailability']:a.pop('workFlightNos',None)
            config['day']['memberAvailability'][1]['halfRest']=None
            book=load_workbook(BytesIO(export_complete_configuration(config)))
            book['当日出勤'].delete_cols(6)
            stream=BytesIO();book.save(stream)
            self.assertEqual('late-start',import_complete_configuration(stream.getvalue())['day']['memberAvailability'][0]['halfRest'])

    def test_selected_flights_restrict_and_detect_manual_corruption(self):
        sc = half_rest_scenario()
        sc = replace(sc, members=(replace(sc.members[0], half_rest='selected-flights', work_flight_nos=('F0','F1')), sc.members[2]))
        result = solve(sc)
        self.assertEqual([], validate_schedule(sc, result.assignments))
        self.assertTrue(any(a.member_id == 'a' for a in result.assignments))
        self.assertFalse(any(a.member_id == 'a' and a.task_id in {'2','3','4'} for a in result.assignments))
        broken = [a for a in result.assignments if a.task_id != '4'] + [Assignment('4','a')]
        self.assertIn('half_rest_period', {i.code for i in validate_schedule(sc, broken)})
        empty = replace(sc, members=(replace(sc.members[0],work_flight_nos=()),sc.members[1]))
        self.assertFalse(any(a.member_id == 'a' for a in solve(empty).assignments))
        self.assertEqual(sc, scenario_from_dict(scenario_to_dict(sc)))
        fixed = replace(sc,tasks=(replace(sc.tasks[-1],locked_member_ids=('a',)),))
        self.assertFalse(any(a.member_id=='a' for a in solve(fixed,allow_partial=True).assignments))

    def test_selected_shared_task_requires_all_flights_and_compact_preference(self):
        sc = half_rest_scenario()
        shared = replace(sc.tasks[0], id='pool', covered_flight_ids=('0','1'))
        one = replace(sc.members[0],half_rest='selected-flights',work_flight_nos=('F0',))
        sc = replace(sc, tasks=(shared,), members=(one,sc.members[2]))
        self.assertFalse(any(a.member_id == 'a' for a in solve(sc).assignments))
        self.assertIn('half_rest_period', {i.code for i in validate_schedule(sc,[Assignment('pool','a')])})
        # Two required duties for a: first is fixed, second can be near or far.
        base = half_rest_scenario()
        tasks = tuple(replace(t,locked_member_ids=('a',) if i==0 else ()) for i,t in enumerate(base.tasks[:3]))
        members = (replace(base.members[0],half_rest='selected-flights',work_flight_nos=('F0','F1','F2')),
                   replace(base.members[2],available_from=0))
        sc = replace(base,flights=base.flights[:3],tasks=tasks,members=members,flight_count_gap=1,balance_exempt_half_rest=False)
        result = solve(sc)
        self.assertEqual([],validate_schedule(sc,result.assignments))
        self.assertEqual({'0','1'},{a.task_id for a in result.assignments if a.member_id=='a'})

    def test_six_flights_late_range_and_nonconsecutive_selection_are_legal(self):
        base=half_rest_scenario()
        tasks=tuple(Task(str(i),str(i),'岗',480+i*90,510+i*90,1,'fixed') for i in range(6))
        flights=tuple(Flight(t.id,'F'+t.id,base.service_date,t.start,t.end) for t in tasks)
        member=replace(base.members[0],half_rest='selected-flights',work_flight_nos=('F3','F4','F5'))
        sc=replace(base,flights=flights,tasks=tasks,members=(member,))
        result=solve(sc,allow_partial=True)
        self.assertEqual({'3','4','5'},{a.task_id for a in result.assignments})
        member=replace(member,work_flight_nos=('F0','F2','F5'))
        tasks=tuple(replace(t,locked_member_ids=('a',) if t.id in {'0','2','5'} else ()) for t in tasks)
        sc=replace(sc,tasks=tasks,members=(member,base.members[2]))
        result=solve(sc)
        self.assertEqual([],validate_schedule(sc,result.assignments))
        self.assertEqual({'0','2','5'},{a.task_id for a in result.assignments if a.member_id=='a'},'连续只作偏好，固定及资格优先')

    def test_half_rest_exemption_changes_hard_flight_count_check(self):
        scenario=half_rest_scenario()
        scenario=replace(scenario,tasks=(replace(scenario.tasks[0],locked_member_ids=('a',)),),
                         flights=scenario.flights[:1],flight_count_gap=0,
                         members=(replace(scenario.members[0],half_rest='selected-flights',work_flight_nos=('F0',)),
                                  replace(scenario.members[1],half_rest='selected-flights',work_flight_nos=()),scenario.members[2]))
        assignments=solve(scenario).assignments
        self.assertEqual([],validate_schedule(scenario,assignments))
        self.assertEqual((Assignment('0','a'),),assignments)
        strict=replace(scenario,balance_exempt_half_rest=False)
        self.assertIn('flight_count_spread',{i.code for i in validate_schedule(strict,assignments)})
        self.assertEqual('INFEASIBLE',solve(strict).status)

    def test_fixed_resting_member_cannot_be_forced_even_with_vacancy(self):
        scenario = half_rest_scenario()
        scenario = replace(scenario, tasks=(replace(scenario.tasks[0], locked_member_ids=('b',)),), flights=scenario.flights[:1],
                           members=(replace(scenario.members[0],half_rest='selected-flights',work_flight_nos=('F0',)),
                                    replace(scenario.members[1],half_rest='selected-flights',work_flight_nos=()),scenario.members[2]))
        result = solve(scenario, allow_partial=True)
        self.assertFalse(any(a.member_id == 'b' for a in result.assignments))
        codes = {i.code for i in validate_schedule(scenario, [Assignment('0','b')])}
        self.assertIn('half_rest_period', codes)

    def test_bad_input_atomic_rejection_and_legacy_excel(self):
        config = small_configuration(None)
        config['halfRestSettings'] = {'exemptFlightCount': False}
        book = load_workbook(BytesIO(export_complete_configuration(config)))
        self.assertIn('半休设置', book.sheetnames)
        sheet = book['当日出勤']
        self.assertEqual('半休时段', sheet.cell(1,5).value)
        sheet.cell(2,5,'=1+1')
        stream = BytesIO();book.save(stream)
        with self.assertRaises(ValueError): import_complete_configuration(stream.getvalue())
        sheet.delete_cols(5, 2); del book['半休设置']
        stream = BytesIO();book.save(stream)
        legacy = import_complete_configuration(stream.getvalue())
        self.assertNotIn('halfRestSettings', legacy)
        self.assertTrue(all(not a.get('halfRest') for a in legacy['day']['memberAvailability']))
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp') as directory:
            wb=Workbench(Path(directory)/'state.sqlite3')
            state=wb.execute(0,'import-complete-configuration',config)
            for bad in ({'exemptFlightCount':'否'}, {'exemptFlightCount':1}, {}):
                before=wb.backup()
                with self.assertRaises((ValueError,WorkspaceError)):
                    wb.execute(state['revision'],'save-rules',{'configuration':state['configuration'],
                        'balanceSettings':state['balanceSettings'],'preferences':state['handoffPreferences'],'halfRestSettings':bad})
                self.assertEqual(before,wb.backup())
            bad=deepcopy(config);bad['day']['memberAvailability'][0]['halfRest']='全天休'
            with self.assertRaises((ValueError,WorkspaceError)):
                wb.execute(state['revision'],'import-complete-configuration',bad)
            self.assertEqual(before,wb.backup())
            state=wb.execute(state['revision'],'import-complete-configuration',legacy)
            self.assertFalse(state['halfRestSettings']['exemptFlightCount'],'旧配置缺新开关保留现设置')
        scenario=half_rest_scenario()
        archived=(Assignment('0','a'),Assignment('1','c'),Assignment('2','b'),Assignment('3','c'),Assignment('4','b'))
        exported=load_workbook(BytesIO(export_formal_schedule(scenario,archived)))
        self.assertEqual('下午半休',exported['半休人员'].cell(2,2).value)

    def test_period_boundaries_overnight_and_independent_rejection(self):
        scenario = half_rest_scenario()
        for member, allowed in [('a', {0, 1}), ('b', {2, 3, 4})]:
            for index, task in enumerate(scenario.tasks):
                codes = {i.code for i in validate_schedule(scenario, [Assignment(task.id, member)])}
                self.assertEqual(index not in allowed, 'half_rest_period' in codes, (member, index, codes))
        archived=(Assignment('0','a'),Assignment('1','c'),Assignment('2','b'),Assignment('3','c'),Assignment('4','b'))
        self.assertEqual([], validate_schedule(scenario, archived))
        broken = [a for a in archived if a.task_id != '0'] + [Assignment('0', 'b')]
        self.assertIn('half_rest_period', {i.code for i in validate_schedule(scenario, broken)})
        self.assertEqual({'c'}, {m.id for m in flight_balance_members(scenario)})
        self.assertEqual(3, len(flight_balance_members(replace(scenario, balance_exempt_half_rest=False))))

    def test_selected_participation_and_no_eligible_work(self):
        scenario = half_rest_scenario()
        scenario=replace(scenario,members=(replace(scenario.members[0],half_rest='selected-flights',work_flight_nos=('F0',)),
                                          replace(scenario.members[1],half_rest='selected-flights',work_flight_nos=()),scenario.members[2]))
        only_morning = replace(scenario, tasks=scenario.tasks[:1], flights=scenario.flights[:1])
        result = solve(only_morning)
        self.assertEqual([], validate_schedule(only_morning, result.assignments))
        self.assertTrue(any(a.member_id=='a' for a in result.assignments))
        self.assertFalse(any(a.member_id == 'b' for a in result.assignments), '空名单不能放开为全天可排')

    def test_scenario_roundtrip_and_legacy_default(self):
        scenario = half_rest_scenario()
        self.assertEqual(scenario, scenario_from_dict(scenario_to_dict(scenario)))
        legacy = scenario_to_dict(scenario)
        legacy.pop('halfRestSettings')
        for m in legacy['members']: m.pop('halfRest')
        restored = scenario_from_dict(legacy)
        self.assertTrue(restored.balance_exempt_half_rest)
        self.assertTrue(all(m.half_rest is None for m in restored.members))

    def test_workflow_manual_warning_excel_empty_import_restart_and_backup(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp', prefix='half-rest-') as directory:
            path = Path(directory)/'state.sqlite3'
            wb = Workbench(path)
            config = small_configuration(None)
            config['day']['flights'][1].update(windowStart='14:00', windowEnd='15:00')
            config['day']['memberAvailability'][0]['halfRest'] = 'late-start'
            config['day']['memberAvailability'][1]['halfRest'] = 'early-finish'
            config['halfRestSettings'] = {'exemptFlightCount': False}
            state = wb.execute(0, 'import-complete-configuration', config);pid = state['selectedPlanId']
            for role in state['configuration']['roleConfigs']:
                if role['roleName'] != '接机1':
                    state = wb.execute(state['revision'], 'save-role', {'roleName':role['roleName'], 'requiredCount':0})
            before=wb.backup()
            with self.assertRaisesRegex(WorkspaceError,'旧半休方式已取消'):
                wb.execute(state['revision'],'solve',{},pid)
            self.assertEqual(before,wb.backup())
            # Reconstruct a saved historical arrangement without invoking retired scheduling.
            state=wb.execute(state['revision'],'edit-cell',{'cellId':'c0','text':'乙'},pid)
            state=wb.execute(state['revision'],'edit-cell',{'cellId':'c1','text':'甲'},pid)
            self.assertTrue(state['plans'][pid]['valid'])
            formal_state = wb.execute(state['revision'], 'adopt', {}, pid)
            formal = deepcopy(formal_state['plans'][pid]['adopted'])
            changed = wb.execute(formal_state['revision'], 'edit-cell', {'cellId':'c0', 'text':'甲'}, pid)
            self.assertIn('half_rest_period', {i['code'] for i in changed['plans'][pid]['issues']})
            self.assertEqual('甲', next(m['name'] for m in changed['plans'][pid]['schedule']['members'] if m['id'] == changed['plans'][pid]['draft'][0]['memberId']))
            before = wb.backup()
            saved=wb.execute(changed['revision'], 'adopt', {}, pid)
            self.assertIn('half_rest_period',{i['code'] for i in saved['plans'][pid]['adopted']['issues']})
            self.assertEqual(formal, before['state']['plans'][pid]['adopted'])
            exported = wb.export_complete_configuration(pid)
            parsed = import_complete_configuration(exported)
            self.assertEqual(config['halfRestSettings'], parsed['halfRestSettings'])
            self.assertEqual(['late-start','early-finish'], [a['halfRest'] for a in parsed['day']['memberAvailability']])
            target = Workbench(Path(directory)/'new.sqlite3')
            state = target.execute(0, 'import-complete-configuration', parsed)
            target = Workbench(Path(directory)/'new.sqlite3')
            with self.assertRaisesRegex(WorkspaceError,'重新勾选'):
                target.execute(state['revision'],'solve',{},state['selectedPlanId'])
            for a in parsed['day']['memberAvailability']:
                a.update(halfRest='selected-flights',workFlightNos=['F1'] if a['memberName']=='甲' else ['F0'])
            state=target.execute(state['revision'],'import-complete-configuration',parsed)
            state = target.execute(state['revision'], 'solve', {}, state['selectedPlanId'])
            self.assertTrue(state['plans'][state['selectedPlanId']]['valid'])
            self.assertFalse(state['halfRestSettings']['exemptFlightCount'])
            restored = Workbench(Path(directory)/'restored.sqlite3');restored.restore(0,before)
            self.assertEqual(formal, restored.backup()['state']['plans'][pid]['adopted'])
            self.assertEqual('late-start', restored.snapshot()['plans'][pid]['day']['memberAvailability'][0]['halfRest'])
