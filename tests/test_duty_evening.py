from dataclasses import replace
from copy import deepcopy
from io import BytesIO
from pathlib import Path
import tempfile
import unittest

from openpyxl import load_workbook
from gate_schedule.domain import Assignment, Flight, Member, Scenario, Task
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench
from gate_schedule.excel_io import import_complete_configuration
from tests.test_balance_workflow import small_configuration


def preference(flight='F1', role='接机1', enabled=True):
    return {'flightNo':flight, 'roleName':role, 'enabled':enabled}


class DutyEveningSolverTests(unittest.TestCase):
    def scenario(self):
        return Scenario('2026-08-02',
            (Flight('f1','F1','2026-08-02',1080,1110), Flight('f2','F2','2026-08-02',1140,1170)),
            (Member('a','甲',frozenset({'接机1'}),0), Member('b','乙',frozenset({'接机1'}),0)),
            (Task('t1','f1','接机1',1080,1110,1,'mobile'), Task('t2','f2','接机1',1140,1170,1,'mobile')),
            release_policy='task', flight_count_gap=0)

    def test_first_choice_and_fallback_do_not_require_all_options(self):
        s=self.scenario()
        result=solve(s,duty_member_id='a',duty_preferences=[preference(),preference('F2')])
        self.assertIn(Assignment('t1','a'),result.assignments)
        self.assertNotIn(Assignment('t2','a'),result.assignments)
        self.assertFalse(validate_schedule(s,result.assignments))
        for first in [preference(enabled=False),preference('absent'),preference(role='无资格岗')]:
            result=solve(s,duty_member_id='a',duty_preferences=[first,preference('F2')])
            self.assertIn(Assignment('t2','a'),result.assignments)

    def test_fixed_conflict_qualification_and_coverage_take_precedence(self):
        s=self.scenario()
        fixed=replace(s,tasks=(replace(s.tasks[0],locked_member_ids=('b',)),s.tasks[1]))
        result=solve(fixed,duty_member_id='a',duty_preferences=[preference(),preference('F2')])
        self.assertIn(Assignment('t2','a'),result.assignments)
        # Only the duty member can do the second simultaneous job; the preferred
        # job must go to the other member to cover both.
        s=replace(s,flight_count_gap=None,flights=(s.flights[0],replace(s.flights[1],window_start=1080,window_end=1110)),
            members=(replace(s.members[0],eligible_role_ids=frozenset({'接机1','督导'})),s.members[1]),
            tasks=(s.tasks[0],replace(s.tasks[1],start=1080,end=1110,role_id='督导')))
        result=solve(s,allow_partial=True,duty_member_id='a',duty_preferences=[preference()])
        self.assertEqual({Assignment('t1','b'),Assignment('t2','a')},set(result.assignments))
        broken=(Assignment('t1','a'),Assignment('t2','a'))
        self.assertTrue(any(i.code=='overlap' for i in validate_schedule(s,broken)))
        self.assertTrue(validate_schedule(s,(Assignment('t1','a'),Assignment('t2','b'))))

    def test_no_duty_and_empty_preferences_preserve_model(self):
        for duty,prefs in [(None,[preference()]),('missing',[preference()]),('a',[])]:
            s=self.scenario();result=solve(s,duty_member_id=duty,duty_preferences=prefs)
            self.assertFalse(validate_schedule(s,result.assignments))

    def test_unavailable_zero_demand_and_shared_turns(self):
        from gate_schedule.domain import duty_evening_task_groups
        s=self.scenario()
        unavailable=replace(s,members=(replace(s.members[0],available_from=1140),s.members[1]))
        result=solve(unavailable,duty_member_id='a',duty_preferences=[preference(),preference('F2')])
        self.assertIn(Assignment('t2','a'),result.assignments)
        # Zero demand is projected as no task, never a zero-person solver task.
        zero=replace(s,flight_count_gap=None,tasks=(s.tasks[1],))
        result=solve(zero,duty_member_id='a',duty_preferences=[preference(),preference('F2')])
        self.assertIn(Assignment('t2','a'),result.assignments)
        shared=replace(s,tasks=(replace(s.tasks[0],covered_flight_ids=('f1','f2')),))
        self.assertEqual(('t1',),duty_evening_task_groups(shared,[preference('F2')])[0][1])

    def test_rest_balance_recursion_keeps_duty_preference(self):
        from gate_schedule.domain import default_relaxed_shift_settings
        from unittest.mock import patch
        import gate_schedule.solver as module
        s=self.scenario()
        original=module.solve
        with patch.object(module,'solve',wraps=original) as calls:
            result=module.solve(s,duty_member_id='a',duty_preferences=[preference('F2')],
                relaxed_settings=default_relaxed_shift_settings(),
                relaxed_counts={('a','afternoonRest'):1,('b','afternoonRest'):0})
        self.assertGreaterEqual(calls.call_count,2,'确实触发轻松班次基准求解')
        self.assertTrue(all(call.kwargs['duty_preferences']==[preference('F2')] for call in calls.call_args_list))
        self.assertIn(Assignment('t2','a'),result.assignments)


class DutyEveningWorkflowTests(unittest.TestCase):
    def setUp(self):
        directory = Path(__file__).resolve().parents[1] / '.tmp'
        directory.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=directory, prefix='duty-evening-')
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / 'state.sqlite3'
        self.w = Workbench(self.path)
        state = self.command('import-complete-configuration', small_configuration(1))
        for role in state['configuration']['roleConfigs']:
            if role['roleName'] != '接机1':
                self.command('save-role', {'roleName':role['roleName'], 'requiredCount':0})

    def command(self, action, payload, w=None):
        w = w or self.w
        return w.execute(w.snapshot()['revision'], action, payload)

    def configure(self):
        state = self.w.snapshot()
        ids = [p['id'] for p in state['people']]
        self.command('save-duty-settings', {**state['dutyRoster'], 'anchorDate':'2026-08-02',
            'dutyMemberIds':ids, 'standbyMemberIds':ids})
        return ids

    def test_save_migrate_restart_use_legacy_clear_and_backup(self):
        ids=self.configure();settings=self.w.snapshot()['dutyRoster']
        settings['eveningPreferences']=[preference('F1'),preference('F0',enabled=False)]
        self.command('save-duty-settings',settings)
        old=deepcopy(settings);del old['eveningPreferences']
        self.command('save-duty-settings',old)
        self.assertEqual(settings,self.w.snapshot()['dutyRoster'])
        pid=self.w.snapshot()['selectedPlanId'];content=self.w.export_complete_configuration(pid)
        data=import_complete_configuration(content)
        self.assertEqual(settings['eveningPreferences'],data['dutyRoster']['eveningPreferences'])
        other=Workbench(self.path.with_name('evening.sqlite3'))
        self.command('import-complete-configuration',data,other)
        other=Workbench(self.path.with_name('evening.sqlite3'))
        self.assertEqual(settings,other.snapshot()['dutyRoster'])
        state=other.snapshot();pid=state['selectedPlanId'];state=other.execute(state['revision'],'solve',{},pid)
        self.assertIn('值班晚间岗位',state['plans'][pid]['message'])
        self.assertIn('F1',state['plans'][pid]['message'])
        plan=state['plans'][pid]
        duty=next(r['dutyMemberId'] for r in other.duty_statistics('2026-08')['rows'] if r['date']=='2026-08-02')
        task=next(t['id'] for t in plan['schedule']['tasks'] if any(f['id']==t['flightId'] and f['flightNo']=='F1' for f in plan['schedule']['flights']))
        self.assertIn({'taskId':task,'memberId':duty},plan['draft'])
        other.execute(state['revision'],'adopt',{},pid)
        formal=deepcopy(other.snapshot()['plans'][pid]['adopted'])
        restored=Workbench(self.path.with_name('evening-backup.sqlite3'));restored.restore(0,other.backup())
        self.assertEqual(settings,restored.snapshot()['dutyRoster'])
        state=restored.snapshot();state=restored.execute(state['revision'],'solve',{},pid)
        self.assertIn({'taskId':task,'memberId':duty},state['plans'][pid]['draft'])
        book=load_workbook(BytesIO(content));del book['值班岗位优先']
        stream=BytesIO();book.save(stream);book.close()
        legacy=import_complete_configuration(stream.getvalue());self.command('import-complete-configuration',legacy,other)
        self.assertEqual(settings,other.snapshot()['dutyRoster'])
        clear=other.snapshot()['dutyRoster'];clear['eveningPreferences']=[];self.command('save-duty-settings',clear,other)
        self.assertEqual([],other.snapshot()['dutyRoster']['eveningPreferences'])
        self.assertEqual(formal,other.snapshot()['plans'][pid]['adopted'])
        # An explicitly present empty sheet also clears when exported/imported.
        empty=import_complete_configuration(other.export_complete_configuration(pid))
        self.assertEqual([],empty['dutyRoster']['eveningPreferences'])

    def test_unmatched_and_absent_duty_have_truthful_notices(self):
        self.configure();settings=self.w.snapshot()['dutyRoster']
        settings['eveningPreferences']=[preference('NOT-TODAY')]
        self.command('save-duty-settings',settings)
        state=self.w.snapshot();pid=state['selectedPlanId']
        state=self.w.execute(state['revision'],'solve',{},pid)
        self.assertIn('未能安排所选岗位',state['plans'][pid]['message'])
        settings['enabled']=False;self.command('save-duty-settings',settings)
        state=self.w.snapshot();state=self.w.execute(state['revision'],'solve',{},pid)
        self.assertIn('未配置或未参加',state['plans'][pid]['message'])

    def test_invalid_preferences_are_atomic(self):
        self.configure();before=self.w.backup()
        for prefs in [[preference(),preference()], [preference(enabled='是')], [preference('')], [{}]]:
            settings=deepcopy(self.w.snapshot()['dutyRoster']);settings['eveningPreferences']=prefs
            with self.assertRaises(ValueError):self.command('save-duty-settings',settings)
            self.assertEqual(before,self.w.backup())
