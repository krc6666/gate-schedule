from dataclasses import replace
from copy import deepcopy
from pathlib import Path
from io import BytesIO
import tempfile
import unittest

from gate_schedule.domain import Assignment, Flight, Member, Scenario, Task
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule


def daily_scenario():
    return Scenario('2026-11-27',
        (Flight('f1','F1','2026-11-27',480,510),Flight('f2','F2','2026-11-27',600,630)),
        (Member('a','甲',frozenset({'岗'}),0),Member('b','乙',frozenset({'岗'}),0),
         Member('leader','分队长',frozenset({'岗'}),0,team_leader=True)),
        (Task('t1','f1','岗',480,510,1,'fixed'),Task('t2','f2','岗',600,630,1,'fixed')),
        release_policy='task',regular_flight_required=True)


class MinimumFlightTests(unittest.TestCase):
    def test_workflow_manual_migration_restart_backup_and_old_archive(self):
        from gate_schedule.workbench import Workbench, WorkspaceError
        from gate_schedule.excel_io import import_complete_configuration
        from tests.test_balance_workflow import small_configuration
        from gate_schedule.manual_editing import candidate_options
        scenario=daily_scenario()
        blocked=next(c for c in candidate_options(scenario,(Assignment('t1','a'),Assignment('t2','b')),'t2') if c['id']=='a')
        self.assertFalse(blocked['available'])
        self.assertIn('member_without_flight',{i['code'] for i in blocked['issues']})
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp') as directory:
            path=Path(directory)/'work.sqlite3';wb=Workbench(path)
            config=small_configuration(None)
            state=wb.execute(0,'import-complete-configuration',config);pid=state['selectedPlanId']
            for role in state['configuration']['roleConfigs']:
                if role['roleName']!='接机1':state=wb.execute(state['revision'],'save-role',{'roleName':role['roleName'],'requiredCount':0})
            state=wb.execute(state['revision'],'solve',{},pid)
            self.assertTrue(state['plans'][pid]['valid'])
            self.assertEqual(2,len({a['memberId'] for a in state['plans'][pid]['draft']}))
            state=wb.execute(state['revision'],'adopt',{},pid)
            formal=deepcopy(state['plans'][pid]['adopted'])
            self.assertTrue(formal['scenario']['regularFlightRequired'])
            state=wb.execute(state['revision'],'edit-cell',{'cellId':'c0','text':'甲'},pid)
            state=wb.execute(state['revision'],'edit-cell',{'cellId':'c1','text':'甲'},pid)
            self.assertIn('member_without_flight',{i['code'] for i in state['plans'][pid]['issues']})
            parsed=import_complete_configuration(wb.export_complete_configuration(pid))
            new_path=Path(directory)/'new.sqlite3';target=Workbench(new_path)
            incoming=target.execute(0,'import-complete-configuration',parsed)
            target=Workbench(new_path)
            incoming=target.execute(incoming['revision'],'solve',{},incoming['selectedPlanId'])
            self.assertTrue(incoming['plans'][incoming['selectedPlanId']]['valid'])
            self.assertEqual(2,len({a['memberId'] for a in incoming['plans'][incoming['selectedPlanId']]['draft']}))
            restored=Workbench(Path(directory)/'restored.sqlite3');restored.restore(0,wb.backup())
            self.assertEqual(formal,restored.backup()['state']['plans'][pid]['adopted'])
            # Pre-rule archives had no marker; preserve their original contract.
            old=wb.backup();old['state']['plans'][pid]['adopted']['scenario'].pop('regularFlightRequired')
            old['state']['plans'][pid]['adopted']['assignments']=[{'taskId':a['taskId'],'memberId':old['state']['plans'][pid]['memberIds']['甲']} for a in formal['assignments']]
            archived=old['state']['plans'][pid]['adopted'];archived['day']['cells'][0]['rawValue']='甲';archived['day']['cells'][0]['internalNames']=['甲'];archived['day']['cells'][1]['rawValue']='甲';archived['day']['cells'][1]['internalNames']=['甲']
            archived['issues']=[]
            legacy=Workbench(Path(directory)/'old.sqlite3');legacy.restore(0,old)
            self.assertEqual(archived,legacy.backup()['state']['plans'][pid]['adopted'])
            # An ordinary worker with no qualification fails without changing saved state.
            changed=deepcopy(config);changed['day']['memberConfigs'][1]['eligibleRoleNames']=[]
            state=wb.execute(state['revision'],'import-complete-configuration',changed);before=wb.backup()
            with self.assertRaisesRegex(WorkspaceError,'至少.*航班'):
                wb.execute(state['revision'],'solve',{},state['selectedPlanId'])
            self.assertEqual(before,wb.backup())
    def test_each_regular_member_works_and_manual_corruption_is_detected(self):
        scenario=daily_scenario();result=solve(scenario)
        self.assertEqual([],validate_schedule(scenario,result.assignments))
        self.assertEqual({'a','b'},{a.member_id for a in result.assignments})
        broken=(Assignment('t1','a'),Assignment('t2','a'))
        self.assertIn('member_without_flight',{i.code for i in validate_schedule(scenario,broken)})
        self.assertEqual(['b'],[i.member_id for i in validate_schedule(scenario,broken) if i.code=='member_without_flight'])

    def test_impossible_capacity_or_qualification_never_returns_success(self):
        scenario=daily_scenario()
        for members in ((*scenario.members,Member('c','丙',frozenset({'岗'}),0)),
                        (scenario.members[0],replace(scenario.members[1],eligible_role_ids=frozenset()),scenario.members[2])):
            result=solve(replace(scenario,members=members),allow_partial=True)
            self.assertEqual('INFEASIBLE',result.status)
            self.assertTrue(any('至少' in message and '航班' in message for message in result.diagnostics))

    def test_empty_half_rest_only_leader_exempt_and_nonflight_work_does_not_count(self):
        scenario=daily_scenario()
        leader=replace(scenario.members[2],half_rest='selected-flights',work_flight_nos=())
        self.assertEqual([],validate_schedule(replace(scenario,members=(*scenario.members[:2],leader)),(Assignment('t1','a'),Assignment('t2','b'))))
        empty=replace(scenario.members[1],half_rest='selected-flights',work_flight_nos=())
        result=solve(replace(scenario,members=(scenario.members[0],empty,leader)),allow_partial=True)
        self.assertNotIn(result.status,('OPTIMAL','FEASIBLE'))
        self.assertTrue(any('乙' in message for message in result.diagnostics))
        occupancy=Task('o',None,'岗',700,710,1,'fixed')
        occupied=replace(scenario,tasks=(*scenario.tasks,occupancy))
        broken=(Assignment('t1','a'),Assignment('t2','a'),Assignment('o','b'))
        self.assertIn('member_without_flight',{i.code for i in validate_schedule(occupied,broken)})

    def test_shared_flights_count_and_absent_status_is_not_required(self):
        scenario=daily_scenario()
        shared=replace(scenario.tasks[0],id='pool',required_count=2,covered_flight_ids=('f1','f2'))
        sc=replace(scenario,tasks=(shared,));result=solve(sc)
        self.assertEqual({'a','b'},{a.member_id for a in result.assignments})
        self.assertEqual([],validate_schedule(sc,result.assignments))
        absent=replace(scenario,members=(scenario.members[0],replace(scenario.members[1],status='病假'),scenario.members[2]))
        result=solve(absent)
        self.assertEqual([],validate_schedule(absent,result.assignments))
        self.assertFalse(any(a.member_id=='b' for a in result.assignments))

    def test_legacy_snapshot_is_readable_but_new_solve_enforces_rule(self):
        raw=scenario_to_dict(daily_scenario());raw.pop('regularFlightRequired',None)
        old=scenario_from_dict(raw);broken=(Assignment('t1','a'),Assignment('t2','a'))
        self.assertEqual([],validate_schedule(old,broken))
        self.assertNotIn('regularFlightRequired',scenario_to_dict(old))
        self.assertEqual({'a','b'},{a.member_id for a in solve(replace(old,regular_flight_required=True)).assignments})
