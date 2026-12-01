"""Two people are a system fact, including scheduling and portable old records."""
from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from pathlib import Path
import unittest

from openpyxl import load_workbook
from gate_schedule.domain import Assignment, Flight, Member, Scenario, Task, default_relaxed_shift_settings, relaxed_shift_facts
from gate_schedule.duty_roster import validate_roster_row, ROSTER_HEADERS, LEGACY_ROSTER_HEADERS
from gate_schedule.solver import solve
from gate_schedule.io import scenario_to_dict
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.relaxed_shift_statistics import relaxed_shift_statistics
from gate_schedule.browser_runtime import BrowserStore, validate_cloud_documents
from gate_schedule.group_workspaces import GroupWorkspaces
import test_duty_roster as roster_tests


class TwoDutyTests(unittest.TestCase):
    setUp = roster_tests.DutyRosterTests.setUp
    command = roster_tests.DutyRosterTests.command
    configure = roster_tests.DutyRosterTests.configure

    def test_shortages_keep_two_duty_seats_before_standby_and_never_duplicate(self):
        ids=self.configure()
        for count in range(4):
            settings={**self.w.snapshot()['dutyRoster'], 'dutyMemberIds':ids[:count], 'standbyMemberIds':ids[:count]}
            self.command('save-duty-settings',settings)
            report=self.w.duty_statistics('2026-08')
            for row in report['rows']:
                self.assertEqual(min(2,count),len([i for i in row['dutyMemberIds'] if i]))
                self.assertEqual(max(0,count-2),len([i for i in row['standbyMemberIds'] if i]))
                occupied=[i for i in [*row['dutyMemberIds'],*row['standbyMemberIds']] if i]
                self.assertEqual(len(occupied),len(set(occupied)))
                self.assertTrue(row['issues'])
            self.assertEqual(min(2,count)*15,sum(p['dutyCount'] for p in report['people']))

    def test_second_slot_swaps_and_old_action_preserves_it_and_invalid_is_atomic(self):
        ids=self.configure();row=self.w.duty_statistics('2026-08')['rows'][0]
        first,second=row['dutyMemberIds']
        self.command('update-duty-roster',{'date':row['date'],'slot':'duty-1','memberId':first})
        swapped=self.w.duty_statistics('2026-08')['rows'][0]
        self.assertEqual([second,first],swapped['dutyMemberIds'])
        self.command('update-duty-roster',{'date':row['date'],'slot':'duty','memberId':row['standbyMemberIds'][0]})
        adjusted=self.w.duty_statistics('2026-08')['rows'][0]
        self.assertEqual(first,adjusted['dutyMemberIds'][1])
        self.assertEqual(second,adjusted['standbyMemberIds'][0])
        before=self.w.backup()
        with self.assertRaises(ValueError):
            self.command('update-duty-roster',{'date':row['date'],'slot':'duty-1','memberId':'unknown'})
        self.assertEqual(before,self.w.backup())
        # Corrupt an otherwise valid row: final verification must detect slot two.
        corrupt={**adjusted,'dutyMemberIds':[first,first]}
        self.assertTrue(validate_roster_row(self.w.backup()['state'],corrupt))
        candidate=deepcopy(self.w.backup()['state'])
        candidate['dutyRoster']['dutyMemberIds'].remove(first)
        self.assertTrue(any('值班二' in s and '无对应资质' in s for s in validate_roster_row(candidate,adjusted)))
        old={**self.w.snapshot()['dutyRoster']}
        old['overrides']=[{'date':row['date'],'dutyMemberId':first,'standbyMemberIds':row['standbyMemberIds']}]
        with self.assertRaises(ValueError):self.command('save-duty-settings',old)
        with self.assertRaises(ValueError):self.command('import-duty-roster',{'expectedRevision':self.w.snapshot()['revision'],'rows':old['overrides']})
        self.assertEqual(before,self.w.backup())

    def test_legacy_backup_and_cloud_load_preserve_original_and_show_second_vacancy(self):
        self.configure();row=self.w.duty_statistics('2026-08')['rows'][0]
        backup=self.w.backup()
        old={'date':row['date'],'dutyMemberId':row['dutyMemberIds'][0],'standbyMemberIds':row['standbyMemberIds']}
        backup['state']['dutyRoster']['overrides']=[old]
        original=deepcopy(backup)
        other=Workbench(self.path.with_name('legacy.sqlite3'));other.restore(0,backup)
        other=Workbench(self.path.with_name('legacy.sqlite3'))
        migrated=other.duty_statistics('2026-08')['rows'][0]
        self.assertEqual([old['dutyMemberId'],None],migrated['dutyMemberIds'])
        self.assertEqual(old['standbyMemberIds'],migrated['standbyMemberIds'])
        self.assertIn('值班二待安排',migrated['issues'])
        self.assertEqual(original,backup)
        store=BrowserStore({Workbench.KEY:original['state']});groups=GroupWorkspaces(Path('/unused'),store=store)
        groups.backup()
        # Use the real grouped wire root, with an old manual row in A only.
        documents=deepcopy(store.documents)
        documents.pop(Workbench.KEY)
        wire=documents[groups.KEY]
        wire['groups']['A']=deepcopy(original['state'])
        wire_before=deepcopy(documents)
        validate_cloud_documents(documents)
        self.assertEqual(wire_before,documents,'cloud validation must never write/mutate the received document')
        reopened=GroupWorkspaces(Path('/unused'),store=BrowserStore(documents))
        actual=reopened.workbench('A').snapshot()['dutyRoster']['overrides'][0]
        self.assertEqual([old['dutyMemberId'],None],actual['dutyMemberIds'])
        self.assertEqual([],reopened.workbench('B').snapshot()['dutyRoster']['overrides'])

    def test_new_and_legacy_excel_and_identity_mapping_survive_restart(self):
        self.configure();row=self.w.duty_statistics('2026-08')['rows'][0]
        self.command('update-duty-roster',{'date':row['date'],'slot':'duty-1','memberId':row['standbyMemberIds'][1]})
        expected=self.w.duty_statistics('2026-08')['rows'][0]
        content=self.w.export_duty_roster('2026-08')
        book=load_workbook(BytesIO(content));sheet=book['值班备勤表']
        self.assertEqual(ROSTER_HEADERS,[c.value for c in sheet[1]])
        sheet.delete_cols(3)
        for index,label in enumerate(LEGACY_ROSTER_HEADERS,1):sheet.cell(1,index,label)
        stream=BytesIO();book.save(stream);book.close()
        preview=self.w.preview_duty_roster(stream.getvalue())
        self.assertEqual([expected['dutyMemberIds'][0],None],preview['rows'][0]['dutyMemberIds'])
        self.assertEqual(expected['standbyMemberIds'],preview['rows'][0]['standbyMemberIds'])
        self.assertEqual(expected['dutyMemberIds'],self.w.preview_duty_roster(content)['rows'][0]['dutyMemberIds'])
        state=self.w.snapshot();pid=state['selectedPlanId']
        self.w.execute(state['revision'],'solve',{},pid)
        state=self.w.snapshot();self.w.execute(state['revision'],'adopt',{},pid)
        original=self.w.backup()['state']['plans'][pid]['adopted']['dutyMemberIds']
        self.assertEqual(expected['dutyMemberIds'],original)
        data=import_complete_configuration(self.w.export_complete_configuration(pid))
        other=Workbench(self.path.with_name('mapped.sqlite3'))
        for person in self.w.snapshot()['people']:self.command('save-person',{'name':person['name']},other)
        self.command('import-complete-configuration',data,other);other=Workbench(self.path.with_name('mapped.sqlite3'))
        names=lambda w,values:[next((p['name'] for p in w.snapshot()['people'] if p['id']==i),None) for i in values]
        newrow=other.duty_statistics('2026-08')['rows'][0]
        self.assertEqual(names(self.w,expected['dutyMemberIds']),names(other,newrow['dutyMemberIds']))
        self.assertNotEqual(expected['dutyMemberIds'],newrow['dutyMemberIds'],'preexisting people use local identities')
        archived=other.backup()['state']['plans'][pid]['adopted']
        self.assertEqual(names(self.w,original),names(other,archived['dutyMemberIds']))
        restored=Workbench(self.path.with_name('restored.sqlite3'));restored.restore(0,other.backup())
        self.assertEqual(other.snapshot()['dutyRoster'],Workbench(self.path.with_name('restored.sqlite3')).snapshot()['dutyRoster'])
        # Old complete workbook: preserve manual first/standby and explicitly add a vacancy.
        book=load_workbook(BytesIO(self.w.export_complete_configuration(pid)))
        sheet=book['值班备勤表'];sheet.delete_cols(3)
        for index,label in enumerate(LEGACY_ROSTER_HEADERS,1):sheet.cell(1,index,label)
        stream=BytesIO();book.save(stream);book.close()
        legacy=import_complete_configuration(stream.getvalue())
        self.assertEqual([expected['dutyMemberIds'][0],None],legacy['dutyRoster']['overrides'][0]['dutyMemberIds'])

    def test_upgrading_a_during_save_does_not_write_legacy_b(self):
        self.configure();row=self.w.duty_statistics('2026-08')['rows'][0]
        store=BrowserStore({Workbench.KEY:self.w.backup()['state']})
        groups=GroupWorkspaces(Path('/unused'),store=store);root=groups.backup()
        root['groups']['B']=deepcopy(root['groups']['A'])
        old={'date':row['date'],'dutyMemberId':row['dutyMemberIds'][0],'standbyMemberIds':row['standbyMemberIds']}
        for value in root['groups'].values():value['dutyRoster']['overrides']=[deepcopy(old)]
        store=BrowserStore({groups.KEY:root});groups=GroupWorkspaces(Path('/unused'),store=store)
        before=deepcopy(store.documents[groups.KEY]['groups']['B'])
        a=groups.workbench('A');s=a.snapshot()
        a.execute(s['revision'],'update-duty-roster',{'date':row['date'],'slot':'duty-1','memberId':row['dutyMemberIds'][1]})
        self.assertEqual(before,store.documents[groups.KEY]['groups']['B'],'A save must not migrate/write B')
        self.assertEqual(row['dutyMemberIds'],a.duty_statistics('2026-08')['rows'][0]['dutyMemberIds'])

    def test_both_duty_members_get_evening_opportunity_and_neither_is_early_departure(self):
        scenario=Scenario('2026-08-02',
            (Flight('f','F1','2026-08-02',1080,1110),),
            tuple(Member(i,i,frozenset({'岗'}),0) for i in ('a','b','c','d')),
            (Task('evening','f','岗',1080,1110,2,'mobile'),),flight_count_gap=None)
        prefs=[{'flightNo':'F1','roleName':'岗','enabled':True}]
        for order in [('a','b'),('b','a')]:
            result=solve(scenario,duty_member_ids=order,duty_preferences=prefs)
            self.assertEqual({Assignment('evening','a'),Assignment('evening','b')},set(result.assignments))
            self.assertFalse(validate_schedule(scenario,result.assignments))
        # A preferred first option must not consume the only later chance of the other duty member.
        two=replace(scenario,flights=(*scenario.flights,Flight('g','F2','2026-08-02',1140,1170)),
            tasks=(replace(scenario.tasks[0],required_count=1),Task('later','g','岗',1140,1170,1,'mobile')))
        result=solve(two,duty_member_ids=('a','b'),duty_preferences=[*prefs,{'flightNo':'F2','roleName':'岗','enabled':True}])
        self.assertEqual({'a','b'},{a.member_id for a in result.assignments})
        self.assertFalse(validate_schedule(two,result.assignments))
        morning=replace(scenario,flights=(replace(scenario.flights[0],window_start=480,window_end=600),),
                        tasks=(replace(scenario.tasks[0],start=480,end=600,required_count=3),))
        work=tuple(Assignment('evening',i) for i in ('a','b','c'))
        facts={f['memberId']:f for f in relaxed_shift_facts(morning,work,default_relaxed_shift_settings(),('a','b'))}
        self.assertFalse(facts['a']['earlyDeparture']);self.assertFalse(facts['b']['earlyDeparture'])
        self.assertTrue(facts['c']['earlyDeparture'])
        state=self.w.backup()['state']
        state.update(people=[{'id':i,'name':i,'active':True} for i in ('a','b','c','d')],plans={},
                     relaxedShiftSettings=default_relaxed_shift_settings(),
                     dutyRoster={'enabled':False,'anchorDate':'2026-08-02','dutyMemberIds':[],
                                 'standbyMemberIds':[],'overrides':[]})
        record={'scenario':scenario_to_dict(morning),'assignments':[{'taskId':a.task_id,'memberId':a.member_id} for a in work],
                'dutyMemberIds':['a','b']}
        report=relaxed_shift_statistics(state,'2026-08',current=record)
        counts={p['memberId']:p['earlyDepartureCount'] for p in report['rows']}
        self.assertEqual({'a':0,'b':0,'c':1,'d':0},counts)
        legacy=deepcopy(record);legacy.pop('dutyMemberIds');legacy['dutyMemberId']='a'
        report=relaxed_shift_statistics(state,'2026-08',current=legacy)
        self.assertEqual(1,next(p['earlyDepartureCount'] for p in report['rows'] if p['memberId']=='b'),
                         'old archive keeps the actual single-duty meaning')

    def test_workbench_solving_and_archiving_use_both_duty_members(self):
        self.configure();settings=self.w.snapshot()['dutyRoster']
        settings['eveningPreferences']=[{'flightNo':f,'roleName':'接机1','enabled':True} for f in ('F0','F1')]
        self.command('save-duty-settings',settings)
        state=self.w.snapshot();pid=state['selectedPlanId']
        state=self.w.execute(state['revision'],'solve',{},pid)
        row=self.w.duty_statistics('2026-08')['rows'][0];plan=state['plans'][pid]
        self.assertTrue(plan['valid'],plan['issues'])
        for identity in row['dutyMemberIds']:
            self.assertTrue(any(a['memberId']==identity for a in plan['draft']))
            name=next(p['name'] for p in state['people'] if p['id']==identity)
            self.assertIn(name+'已优先安排',plan['message'])
        self.w.execute(state['revision'],'adopt',{},pid)
        archived=self.w.backup()['state']['plans'][pid]['adopted']
        self.assertEqual(row['dutyMemberIds'],archived['dutyMemberIds'])
        restored=Workbench(self.path.with_name('two-solved.sqlite3'));restored.restore(0,self.w.backup())
        self.assertEqual(archived,Workbench(self.path.with_name('two-solved.sqlite3')).backup()['state']['plans'][pid]['adopted'])


if __name__=='__main__':unittest.main()
