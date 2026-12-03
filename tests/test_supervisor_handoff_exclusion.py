"""Exclude supervisor/verification while retaining both legal two-role pairs."""
from dataclasses import replace
import unittest

from gate_schedule.domain import Assignment, Flight, Member, Scenario, Task, task_pair_conflict
from gate_schedule.manual_editing import candidate_options
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule


def scene(scope='KE*'):
    roles=('督导', '接机2', '登机核验')
    return Scenario('2063-08-24', (Flight('ke', 'KE0166', '2063-08-24', 600, 690),),
        tuple(Member(m,m,frozenset(roles),0) for m in ('甲','乙')),
        tuple(Task(str(i),'ke',r,600,690,1,'mobile',timing_mode='phase',concurrent=i==0,
                   service_stage='arrival' if i==1 else 'boarding' if i==2 else None)
              for i,r in enumerate(roles)), release_policy='task',flexible_task_release=True,
        flow_preferences=(dict(flightNo='*',arrivalRole='督导',boardingRoles=['接机2'],enabled=True,ordered=True),
                          dict(flightNo='*',arrivalRole='接机2',boardingRoles=['登机核验'],enabled=True,ordered=True)),
        work_rules=dict(pairs=[],baggage=[],forbiddenHandoffs=[dict(flightNo=scope,sourceRole='督导',
            targets=[dict(role='登机核验',flightScope='same-flight')],enabled=True)]))


class SupervisorHandoffExclusionTests(unittest.TestCase):
    def test_both_legal_pairs_remain_possible_but_triple_and_direct_pair_are_rejected(self):
        sc=scene()
        for legal in ((Assignment('0','甲'),Assignment('1','甲'),Assignment('2','乙')),
                      (Assignment('0','甲'),Assignment('1','乙'),Assignment('2','乙'))):
            self.assertEqual([],validate_schedule(sc,legal))
        self.assertTrue(candidate_options(sc,(Assignment('0','甲'),),'1')[0]['available'])
        self.assertFalse(candidate_options(sc,(Assignment('0','甲'),Assignment('1','甲')),'2')[0]['available'])
        broken=tuple(Assignment(str(i),'甲') for i in range(3))
        self.assertIn('forbidden_handoff',{i.code for i in validate_schedule(sc,broken)})
        result=solve(sc)
        self.assertEqual([],validate_schedule(sc,result.assignments))
        people={a.task_id:a.member_id for a in result.assignments}
        self.assertNotEqual(people['0'],people['2'])

    def test_exact_and_series_scope_work_and_legacy_bare_airline_does_not_change_meaning(self):
        for scope in ('KE*','KE0166'):
            sc=scene(scope)
            self.assertEqual('forbidden_handoff',task_pair_conflict(sc,sc.tasks[0],sc.tasks[2])[0])
        old=scene('KE')
        self.assertIsNone(task_pair_conflict(old,old.tasks[0],old.tasks[2]))
        other=replace(scene(),flights=(replace(scene().flights[0],flight_no='CX937'),))
        self.assertIsNone(task_pair_conflict(other,other.tasks[0],other.tasks[2]))
