"""Read-only explanations of configured continuations blocked by existing facts."""
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
import tempfile
import unittest

from gate_schedule import domain
from gate_schedule.domain import Flight
from gate_schedule.workbench import Workbench
from tests.test_separation_groups import scene
from tests.test_forbidden_handoffs import prohibition
from tests.test_flow_scheduling import preference
from tests.test_work_relations import setup


def diagnostics(sc):
    return domain.continuation_rule_diagnostics(sc)


def diagnostic_scene():
    base = scene()
    return replace(base, flow_preferences=(preference(['登机1','登机2'],source='接机1'),),
                   work_rules=dict(pairs=[], baggage=[]), cumulative_forbidden_handoffs=True)


class RuleDiagnosticTests(unittest.TestCase):
    def test_dedicated_and_forbidden_one_group_per_effective_rule_and_read_only(self):
        sc = diagnostic_scene()
        self.assertEqual([], diagnostics(sc))
        sc = replace(sc, tasks=(replace(sc.tasks[0],exclusive_same_flight=True),*sc.tasks[1:]))
        before = deepcopy(sc)
        groups = diagnostics(sc)
        self.assertEqual(1,len(groups)); self.assertEqual(2,len(groups[0]['details']))
        self.assertEqual({'exclusive_same_flight'},{d['code'] for d in groups[0]['details']})
        self.assertEqual(before,sc)
        forbidden = replace(sc, work_rules=dict(pairs=[], baggage=[], forbiddenHandoffs=[prohibition(),prohibition('CX*',False,[])]))
        self.assertIn('forbidden_handoff',{d['code'] for d in diagnostics(forbidden)[0]['details']})

    def test_overridden_disabled_and_unrelated_flights_do_not_report(self):
        sc = replace(diagnostic_scene(), tasks=tuple(replace(t,exclusive_same_flight=True) for t in diagnostic_scene().tasks))
        off = {**sc.flow_preferences[0], 'flightNo':'CX*', 'enabled':False}
        self.assertEqual([], diagnostics(replace(sc,flow_preferences=(*sc.flow_preferences,off))))
        self.assertEqual([], diagnostics(replace(sc,flow_preferences=({**off,'flightNo':'TR*'},))))
        absent = replace(sc,flow_preferences=(preference(['无需求'],source='接机1'),))
        self.assertEqual([], diagnostics(absent))

    def test_separation_actual_cross_flight_time_and_chain_not_filtered_away(self):
        sc = diagnostic_scene()
        separated = replace(sc, work_rules={**scene().work_rules,'separationGroups':[dict(id='x',name='接登分人',flightNo='*',roles=['接机1','登机1'],enabled=True)]})
        self.assertEqual('role_separation',diagnostics(separated)[0]['details'][0]['code'])
        later = replace(sc.tasks[2],id='later',flight_id='B',start=600,end=720,timing_mode='exact')
        sc = replace(sc,flights=(*sc.flights,Flight('B','CX938',sc.service_date,540,720)),
                     tasks=(replace(sc.tasks[0],timing_mode='exact',end=630),later),
                     strict_task_intervals=True,flexible_task_release=True,
                     flow_preferences=({**preference(['登机1'],source='接机1'),'targetFlightScopes':{'登机1':'later-overlap'}},))
        self.assertEqual('overlap',diagnostics(sc)[0]['details'][0]['code'])
        chain = {**sc.flow_preferences[0], 'mode':'chain','id':'route'}
        self.assertEqual('overlap',diagnostics(replace(sc,flow_preferences=(chain,)))[0]['details'][0]['code'])
        legal = replace(sc,tasks=(replace(sc.tasks[0],end=590),later))
        self.assertEqual([],diagnostics(legal))

    def test_support_threshold_is_conditional_and_shared_identity_is_checked(self):
        sc = diagnostic_scene()
        later = replace(sc.tasks[2],id='later',flight_id='B',start=670,end=720,timing_mode='exact')
        sc = replace(sc,flights=(*sc.flights,Flight('B','CX938',sc.service_date,540,720)),
                     tasks=(replace(sc.tasks[0],exclusive_same_flight=True,timing_mode='exact',end=660),later),
                     flexible_task_release=True,strict_task_intervals=True,dedicated_overlap_protection=True,
                     dedicated_support_retention=True,dedicated_support_threshold=2,
                     flow_preferences=({**preference(['登机1'],source='接机1'),'targetFlightScopes':{'登机1':'later-overlap'}},))
        self.assertEqual('dedicated_flight_overlap',diagnostics(sc)[0]['details'][0]['code'])
        allowed = replace(sc,dedicated_support_threshold=1)
        detail = diagnostics(allowed)[0]['details'][0]
        self.assertEqual('dedicated_support_retention',detail['code'])
        self.assertEqual('conditional',detail['kind'])
        shared = replace(sc.tasks[1],flight_id='A',covered_flight_ids=('A','B'))
        same = replace(sc,tasks=(sc.tasks[0],shared),flow_preferences=(preference(['登机1'],source='接机1'),))
        self.assertEqual('exclusive_same_flight',diagnostics(same)[0]['details'][0]['code'])

    def test_walking_boundary_chain_nonadjacent_prohibition_and_legal_alternative(self):
        sc=diagnostic_scene()
        target=replace(sc.tasks[2],id='later',flight_id='B',start=670,end=720,timing_mode='exact')
        cross=replace(sc,flights=(*sc.flights,Flight('B','CX938',sc.service_date,540,720)),
            tasks=(replace(sc.tasks[0],timing_mode='exact',end=660),target),
            strict_task_intervals=True,flexible_task_release=True,minimum_transition_minutes=11,
            flow_preferences=({**preference(['登机1'],source='接机1'),'targetFlightScopes':{'登机1':'later-overlap'}},))
        self.assertEqual('insufficient_transition',diagnostics(cross)[0]['details'][0]['code'])
        self.assertEqual([],diagnostics(replace(cross,minimum_transition_minutes=10)))
        chain={**preference(['接机2','登机1'],source='接机1'),'mode':'chain','id':'three'}
        blocked=replace(sc,flow_preferences=(chain,),work_rules=dict(pairs=[],baggage=[],forbiddenHandoffs=[prohibition()]))
        result=diagnostics(blocked)
        self.assertEqual(1,len(result));self.assertEqual('forbidden_handoff',result[0]['details'][0]['code'])
        self.assertEqual([],diagnostics(replace(blocked,flow_preferences=({**chain,'enabled':False},))))

    def test_saved_rules_refresh_notice_formal_stays_and_excel_recomputes(self):
        from gate_schedule.excel_io import import_complete_configuration
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp') as folder:
            wb=Workbench(Path(folder)/'source.db');state=setup(wb);pid=state['selectedPlanId']
            state=wb.execute(state['revision'],'solve',{},pid)
            state=wb.execute(state['revision'],'adopt',{},pid)
            formal=deepcopy(state['plans'][pid]['adopted']);draft=deepcopy(state['plans'][pid]['draft'])
            state=wb.execute(state['revision'],'save-rules',dict(configuration=state['configuration'],balanceSettings=state['balanceSettings'],
                preferences=[preference(['入境申报'],source='大件行李拦截')],workRules={**state['workRules'],'forbiddenHandoffs':[
                    dict(flightNo='*',sourceRole='大件行李拦截',targets=[dict(role='入境申报',flightScope='same-flight')],enabled=True)]}))
            p=state['plans'][pid];self.assertTrue(p['ruleDiagnostics']);self.assertEqual(draft,p['draft']);self.assertEqual(formal,p['adopted'])
            archived=deepcopy(p['formalRuleDiagnostics'])
            day=deepcopy(p['day']);day.update(workRulesOverride=True,workRules=dict(pairs=[],baggage=[]))
            state=wb.execute(state['revision'],'save-input',dict(day=day),pid)
            self.assertFalse(state['plans'][pid]['ruleDiagnostics'])
            day['workRulesOverride']=False
            state=wb.execute(state['revision'],'save-input',dict(day=day),pid)
            self.assertTrue(state['plans'][pid]['ruleDiagnostics'])
            target=Workbench(Path(folder)/'fresh.db');state=target.execute(0,'import-complete-configuration',import_complete_configuration(wb.export_complete_configuration()))
            state=Workbench(Path(folder)/'fresh.db').snapshot();p=state['plans'][state['selectedPlanId']]
            self.assertTrue(p['ruleDiagnostics']);self.assertEqual(archived,p['formalRuleDiagnostics']);self.assertEqual(formal,state['plans'][pid]['adopted'])
            before=target.backup();target.snapshot();self.assertEqual(before,target.backup())


if __name__=='__main__':unittest.main()
