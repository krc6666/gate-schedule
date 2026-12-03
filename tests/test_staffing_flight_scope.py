from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from pathlib import Path
import tempfile
import unittest

from openpyxl import load_workbook

from gate_schedule.domain import Task, validate_work_rules, staffing_preference_scopes
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.workbench import Workbench
from gate_schedule.flight_configuration import edit_template
from gate_schedule.io import scenario_from_dict,scenario_to_dict
from tests.test_staffing_general import general_scene
from tests.test_staffing_preferences import staffing_configuration, people


def chain_scene(flights):
    scene=general_scene()
    return replace(scene,
        tasks=(*scene.tasks,Task('third','ke','晚岗',600,690,1,'mobile',timing_mode='phase',concurrent=True)),
        flow_preferences=(*scene.flow_preferences,dict(flightNo='*',arrivalRole='接机2',boardingRoles=['晚岗'],enabled=True,ordered=True)),
        work_rules={**scene.work_rules,'staffingBalanceFlights':flights})


def scope_configuration():
    config=staffing_configuration()
    config['workRules'].update(staffingBalanceEnabled=True,staffingBalanceFlights=['KE0166'])
    config['handoffPreferences']=[dict(flightNo='*',arrivalRole='督导',boardingRoles=['接机2','登机核验'],enabled=True,ordered=True,mode='chain',id='scope-chain',targetFlightScopeList=['same-flight','same-flight'])]
    day=config['day'];day['serviceDate']='2064-08-29';day['roleNames']=[*day['roleNames'],'登机核验']
    day['roleConfigs'].append(dict(roleName='登机核验',requiredCount=0,workMode='continuous',concurrent=True))
    for m in day['memberConfigs']:m['eligibleRoleNames']=list(day['roleNames'])
    for f in day['flights']:
        day['cells'].append(dict(id=f['id']+'-登机核验',flightId=f['id'],flightNo=f['flightNo'],roleName='登机核验',rawValue='',internalNames=[],externalLabels=[],semantics='empty',workStart=None,workEnd=None,requiredCountOverride=int(f['id']=='ke'),fixedMemberNames=[]))
    day['flights'].append(dict(id='mf',flightNo='MF8683',windowStart='15:40',windowEnd='16:40'))
    for r in day['roleNames']:
        day['cells'].append(dict(id='mf-'+r,flightId='mf',flightNo='MF8683',roleName=r,rawValue='',internalNames=[],externalLabels=[],semantics='empty',workStart=None,workEnd=None,requiredCountOverride=int(r!='晚岗'),fixedMemberNames=[]))
    return config


class StaffingFlightScopeTests(unittest.TestCase):
    def result(self,scene):
        result=solve(scene,5)
        self.assertEqual('OPTIMAL',result.status,result.diagnostics)
        self.assertEqual([],validate_schedule(scene,result.assignments))
        return people(result)

    def test_unselected_flight_keeps_three_duty_chain_selected_flight_shares(self):
        for selected in ([],['MF8683']):
            assigned=self.result(chain_scene(selected))
            self.assertEqual({'甲'},{assigned[t] for t in ('supervisor','arrival','third')})
        assigned=self.result(chain_scene(['KE0166']))
        self.assertEqual(2,len({assigned[t] for t in ('supervisor','arrival','third')}))

    def test_empty_scope_old_scope_and_independent_selected_post(self):
        scene=chain_scene([])
        self.assertEqual((),staffing_preference_scopes(scene))
        old=replace(scene,work_rules={k:v for k,v in scene.work_rules.items() if k!='staffingBalanceFlights'})
        self.assertEqual(2,len({self.result(old)[t] for t in ('supervisor','arrival','third')}))
        separate=replace(scene,work_rules={**scene.work_rules,'staffingPreferences':[
            dict(flightNo='*',firstRole='接机2',secondRole='',enabled=True)]})
        self.assertNotEqual(self.result(separate)['supervisor'],self.result(separate)['arrival'])
        all_flights=chain_scene(['*'])
        self.assertEqual(2,len({self.result(all_flights)[t] for t in ('supervisor','arrival','third')}))
        self.assertEqual(all_flights,scenario_from_dict(scenario_to_dict(all_flights)))

    def test_template_exact_rename_updates_long_term_selection_only(self):
        state=dict(flightLibrary=[dict(flightNo='KE0166',windowStart='10:00',windowEnd='11:30')],
            configuration=dict(roleConfigs=[]),workRules=dict(pairs=[],baggage=[],staffingBalanceFlights=['KE0166','MF8683']),
            plans={'old':{'day':{'workRules':{'staffingBalanceFlights':['KE0166']}}}})
        edit_template(state,dict(originalFlightNo='KE0166',flightNo='KE166',windowStart='10:00',windowEnd='11:30'))
        self.assertEqual(['KE166','MF8683'],state['workRules']['staffingBalanceFlights'])
        self.assertEqual(['KE0166'],state['plans']['old']['day']['workRules']['staffingBalanceFlights'])

    def test_unselected_flight_does_not_bridge_selected_windows_shared_task_counts_once(self):
        scene=general_scene()
        scene=replace(scene,work_rules={**scene.work_rules,'staffingBalanceFlights':['KE0166','TR121']},
            tasks=(*scene.tasks,Task('bridge','other','晚岗',650,1250,1,'mobile',concurrent=True)),
            flights=(*scene.flights,replace(scene.flights[0],id='other',flight_no='MF8683',window_end=1250)))
        self.assertEqual([{'supervisor','arrival'},{'late'}],
            [{t.id for t in tasks} for tasks,_ in staffing_preference_scopes(scene)])
        shared=replace(scene.tasks[0],covered_flight_ids=('ke','other'))
        scene=replace(scene,tasks=(shared,*scene.tasks[1:]))
        tasks=staffing_preference_scopes(scene)[0][0]
        self.assertEqual(len(tasks),len({t.id for t in tasks}))

    def test_invalid_scope_is_rejected(self):
        for value in (None,True,'KE0166',[1],[''],[' KE0166'],['KE0166','KE0166'],['*','KE0166']):
            with self.subTest(value=value),self.assertRaises(ValueError):
                validate_work_rules(dict(pairs=[],baggage=[],staffingBalanceFlights=value))

    def test_configuration_excel_reopen_old_inputs_and_day_override(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            wb=Workbench(Path(folder)/'source.db')
            config=staffing_configuration()
            config['workRules'].update(staffingBalanceEnabled=True,staffingBalanceFlights=['KE0166'])
            config['day'].update(workRulesOverride=True,workRules=dict(pairs=[],baggage=[],staffingBalanceEnabled=True,staffingBalanceFlights=['TR121']))
            state=wb.execute(wb.snapshot()['revision'],'import-complete-configuration',config)
            before=wb.backup();content=wb.export_complete_configuration(state['selectedPlanId'])
            incoming=import_complete_configuration(content)
            self.assertEqual(['KE0166'],incoming['workRules']['staffingBalanceFlights'])
            self.assertEqual(['TR121'],incoming['day']['workRules']['staffingBalanceFlights'])
            target=Workbench(Path(folder)/'target.db')
            state=target.execute(target.snapshot()['revision'],'import-complete-configuration',incoming)
            target=Workbench(Path(folder)/'target.db');state=target.snapshot()
            self.assertEqual(['KE0166'],state['workRules']['staffingBalanceFlights'])
            state=target.execute(state['revision'],'solve',{},state['selectedPlanId'])
            self.assertTrue(state['plans'][state['selectedPlanId']]['valid'])
            old=deepcopy(incoming);old['workRules'].pop('staffingBalanceFlights')
            state=target.execute(state['revision'],'import-complete-configuration',old)
            self.assertEqual(['KE0166'],state['workRules']['staffingBalanceFlights'])
            payload=dict(configuration=state['configuration'],balanceSettings=state['balanceSettings'],preferences=state['handoffPreferences'],workRules=old['workRules'])
            state=target.execute(state['revision'],'save-rules',payload)
            self.assertEqual(['KE0166'],state['workRules']['staffingBalanceFlights'])
            state=target.execute(state['revision'],'save-rules',{**payload,'workRules':{**old['workRules'],'staffingBalanceFlights':[]}})
            self.assertEqual([],state['workRules']['staffingBalanceFlights'])
            restored=Workbench(Path(folder)/'restore.db');state=restored.restore(restored.snapshot()['revision'],before)
            self.assertEqual(['KE0166'],state['workRules']['staffingBalanceFlights'])
            book=load_workbook(BytesIO(content))
            for row in book['岗位搭配设置']:
                if row[0].value=='长期人员分担航班':row[1].value='not-json'
            stream=BytesIO();book.save(stream);book.close()
            with self.assertRaises(ValueError):import_complete_configuration(stream.getvalue())
            self.assertEqual(before,wb.backup())

    def test_real_workbench_selected_chain_shares_and_unselected_mf_keeps_three_duties(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            wb=Workbench(Path(folder)/'source.db')
            config=scope_configuration()
            state=wb.execute(wb.snapshot()['revision'],'import-complete-configuration',config)
            for role in state['configuration']['roleConfigs']:
                if role['roleName'] not in config['day']['roleNames']:
                    state=wb.execute(state['revision'],'save-role',{**role,'requiredCount':0})
            pid=state['selectedPlanId']
            state=wb.execute(state['revision'],'solve',{},pid)
            self.assertTrue(state['plans'][pid]['valid'])
            p=state['plans'][pid]
            tasks={t['id']:t for t in p['schedule']['tasks']}
            workers=lambda f:{a['memberId'] for a in p['draft'] if tasks[a['taskId']]['flightId']==f}
            self.assertEqual(2,len(workers('ke')));self.assertEqual(1,len(workers('mf')))
            state=wb.execute(state['revision'],'adopt',{},pid);formal=deepcopy(wb.backup()['state']['plans'][pid]['adopted'])
            content=wb.export_complete_configuration(pid)
            target=Workbench(Path(folder)/'empty.db')
            state=target.execute(target.snapshot()['revision'],'import-complete-configuration',import_complete_configuration(content))
            target=Workbench(Path(folder)/'empty.db');state=target.snapshot()
            state=target.execute(state['revision'],'solve',{},pid);p=state['plans'][pid]
            self.assertTrue(p['valid'])
            tasks={t['id']:t for t in p['schedule']['tasks']}
            self.assertEqual(1,len(workers('mf')))
            self.assertEqual(formal,target.backup()['state']['plans'][pid]['adopted'])
