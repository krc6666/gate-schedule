from copy import deepcopy
from dataclasses import replace
from pathlib import Path
import tempfile
import unittest

from gate_schedule.domain import Assignment, Flight, Member, Scenario, Task, member_flight_participation
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench, WorkspaceError
from gate_schedule.excel_io import import_complete_configuration
from tests.test_balance_workflow import small_configuration


def selected_scenario():
    flights = tuple(Flight(f'f{i}', f'F{i}', '2026-08-26', 480+i*90, 540+i*90) for i in range(4))
    tasks = tuple(Task(f't{i}', f.id, '岗', f.window_start, f.window_start+20, 1, 'fixed')
                  for i, f in enumerate(flights))
    tasks += (Task('extra', 'f0', '岗', 510, 530, 1, 'fixed'),)
    scenario = Scenario('2026-08-26', flights,
        (Member('half', '半休甲', frozenset({'岗'}), 0, team_leader=True,
                half_rest='selected-flights', work_flight_nos=('F0', 'F1', 'F2')),
         Member('regular', '普通乙', frozenset({'岗'}), 0)), tasks,
        release_policy='task', regular_flight_required=True)
    raw = scenario_to_dict(scenario)
    raw['selectedFlightsRequired'] = True
    return scenario_from_dict(raw)


class RequiredSelectedFlightTests(unittest.TestCase):
    def test_every_selected_flight_is_required_even_for_team_leader(self):
        scenario = selected_scenario()
        result = solve(scenario, allow_partial=True)
        self.assertIn(result.status, ('OPTIMAL', 'FEASIBLE'))
        self.assertEqual({'f0', 'f1', 'f2'}, set(member_flight_participation(scenario, result.assignments)['half']))
        self.assertEqual([], validate_schedule(scenario, result.assignments))
        raw = scenario_to_dict(scenario)
        self.assertIs(raw.get('selectedFlightsRequired'), True)
        self.assertEqual(scenario, scenario_from_dict(raw))

    def test_manual_removal_of_one_selected_flight_is_detected_with_name_and_flight(self):
        scenario = selected_scenario()
        legal = (Assignment('t0','half'), Assignment('t1','half'), Assignment('t2','half'),
                 Assignment('t3','regular'), Assignment('extra','regular'))
        self.assertEqual([], validate_schedule(scenario, legal))
        broken = tuple(a for a in legal if a.task_id != 't2') + (Assignment('t2','regular'),)
        missing = [i for i in validate_schedule(scenario, broken) if i.code == 'selected_flight_missing']
        self.assertEqual(1, len(missing))
        self.assertIn('半休甲', missing[0].message)
        self.assertIn('F2', missing[0].message)
        self.assertEqual('half', missing[0].member_id)
        from gate_schedule.manual_editing import slot_issues
        _, issues = slot_issues(scenario, legal, 't2', 0, 'regular')
        self.assertIn('selected_flight_missing', {i.code for i in issues})
        raw = scenario_to_dict(scenario)
        raw.pop('selectedFlightsRequired', None)
        self.assertEqual([], validate_schedule(scenario_from_dict(raw), broken), '旧正式仍按原合同读取')

    def test_shortage_remains_allowed_but_missing_selected_flight_cannot_be_hidden(self):
        scenario = selected_scenario()
        # Only one qualified worker per role. Unqualified required places stay empty.
        short = replace(scenario, tasks=(*scenario.tasks, Task('vacant','f1','另一岗',570,590,2,'fixed')))
        result = solve(short, allow_partial=True)
        self.assertIn(result.status, ('OPTIMAL','FEASIBLE'))
        self.assertEqual({'f0','f1','f2'}, set(member_flight_participation(short,result.assignments)['half']))
        self.assertEqual({'coverage_shortfall'}, {i.code for i in validate_schedule(short,result.assignments)})
        impossible = replace(scenario, members=(replace(scenario.members[0], eligible_role_ids=frozenset()),scenario.members[1]))
        result = solve(impossible, allow_partial=True)
        self.assertNotIn(result.status, ('OPTIMAL','FEASIBLE'))
        self.assertTrue(any('半休甲' in m and 'F2' in m for m in result.diagnostics), result.diagnostics)
        no_task=replace(scenario,tasks=tuple(t for t in scenario.tasks if t.flight_id!='f2'))
        self.assertNotIn(solve(no_task,allow_partial=True).status,('OPTIMAL','FEASIBLE'))

    def test_shared_task_counts_real_flights_and_no_duty_does_not_satisfy_selection(self):
        scenario = selected_scenario()
        shared = replace(scenario.tasks[0], id='shared', covered_flight_ids=('f0','f1','f2'))
        scenario = replace(scenario, tasks=(shared,scenario.tasks[-1]))
        result = solve(scenario, allow_partial=True)
        self.assertEqual({'f0','f1','f2'}, set(member_flight_participation(scenario,result.assignments)['half']))
        self.assertEqual([], validate_schedule(scenario,result.assignments))
        absent = replace(scenario, members=(replace(scenario.members[0],status='病假'),scenario.members[1]))
        self.assertFalse(any(i.code=='selected_flight_missing' for i in validate_schedule(absent,())))

    def test_workbench_missing_selected_flight_migration_and_old_formal_preserved(self):
        config = small_configuration(None)
        config['day']['memberAvailability'][0].update(halfRest='selected-flights', workFlightNos=['F0','F1'])
        config['peopleTeamLeaders'] = {'甲':False,'乙':True}
        # Two places preserve room for both people while 甲 must work both flights.
        config['day']['roleConfigs'][0]['requiredCount'] = 2
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp') as directory:
            wb=Workbench(Path(directory)/'source.sqlite3')
            state=wb.execute(0,'import-complete-configuration',config);pid=state['selectedPlanId']
            for role in state['configuration']['roleConfigs']:
                if role['roleName']!='接机1':
                    state=wb.execute(state['revision'],'save-role',{'roleName':role['roleName'],'requiredCount':0})
            state=wb.execute(state['revision'],'solve',{},pid)
            self.assertTrue(state['plans'][pid]['valid'])
            self.assertIs(state['plans'][pid].get('selectedFlightsRequired'), True)
            state=wb.execute(state['revision'],'adopt',{},pid)
            before=wb.backup();formal=deepcopy(state['plans'][pid]['adopted'])
            self.assertIs(formal['scenario'].get('selectedFlightsRequired'),True)
            changed=wb.execute(state['revision'],'edit-cell',{'cellId':'c1','text':'乙'},pid)
            self.assertIn('selected_flight_missing',{i['code'] for i in changed['plans'][pid]['issues']})
            self.assertEqual(formal,changed['plans'][pid]['adopted'])
            transferred=import_complete_configuration(wb.export_complete_configuration(pid))
            target_path=Path(directory)/'target.sqlite3';target=Workbench(target_path)
            incoming=target.execute(0,'import-complete-configuration',transferred)
            target=Workbench(target_path)
            incoming=target.execute(incoming['revision'],'solve',{},incoming['selectedPlanId'])
            self.assertTrue(incoming['plans'][incoming['selectedPlanId']]['valid'])
            old=deepcopy(before)
            old['state']['plans'][pid].pop('selectedFlightsRequired',None)
            old['state']['plans'][pid]['adopted']['scenario'].pop('selectedFlightsRequired',None)
            restored=Workbench(Path(directory)/'legacy.sqlite3');restored.restore(0,old)
            self.assertEqual(old['state']['plans'][pid]['adopted'],restored.snapshot()['plans'][pid]['adopted'])
            # A selected flight with no place cannot silently disappear, and
            # failure cannot partially save this prepared replacement.
            saved=wb.backup()
            day=deepcopy(changed['plans'][pid]['day'])
            day['roleConfigs'][0]['requiredCount']=0
            for cell in day['cells']:cell['requiredCountOverride']=0
            with self.assertRaises(WorkspaceError):
                wb.execute(changed['revision'],'prepare-solve',{'day':day},pid)
            self.assertEqual(saved,wb.backup())
