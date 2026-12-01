import unittest
import tempfile
from copy import deepcopy
from io import BytesIO
from pathlib import Path

from openpyxl import load_workbook
from gate_schedule.domain import Assignment
from gate_schedule.day_document import imported_day_from_dict, imported_day_to_dict
from gate_schedule.imported_schedule import imported_day_to_scenario
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.validator import validate_schedule
from gate_schedule.solver import solve
from gate_schedule.workbench import Workbench
from gate_schedule.workspace_document import plan_scenario
from tests.test_relative_scheduling import relative_day


def timing(minutes):
    return dict(anchor='arrival', offsetMinutes=0, durationMinutes=minutes)


def configuration():
    day = relative_day()
    day.update(strictTaskIntervals=True, flowPreferences=[], transitionMinutes=0)
    day['flights'] = [dict(id='a', flightNo='CX937', windowStart='10:00', windowEnd='11:30'),
                      dict(id='b', flightNo='KE0166', windowStart='11:00', windowEnd='12:30')]
    day['roleConfigs'][0]['relativeTiming'] = timing(50)
    day['roleConfigs'][0]['flightTimings'] = {'CX937': timing(70)}
    day['cells'] = [dict(id=f['id'], roleName='登机核验', flightId=f['id'], flightNo=f['flightNo'],
                         internalNames=[], externalLabels=[], rawValue='', semantics='empty') for f in day['flights']]
    return dict(day=day, rotationEnabled=False, rotationMinutes=60)


class FlightTimingTests(unittest.TestCase):
    def test_other_roles_similar_flight_numbers_and_explicit_actual_times(self):
        data=configuration()['day']
        data['roleNames'].append('入境申报')
        data['roleConfigs'].append(dict(roleName='入境申报',requiredCount=1,workMode='arrival',relativeTiming=timing(30)))
        for flight in data['flights']:
            data['cells'].append(dict(data['cells'][0],id=flight['id']+'other',flightId=flight['id'],flightNo=flight['flightNo'],roleName='入境申报'))
        for member in data['memberConfigs']:member['eligibleRoleNames']=data['roleNames']
        scenario,issues=imported_day_to_scenario(imported_day_from_dict(data))
        self.assertEqual([],issues)
        self.assertEqual([670,710,630,690],[t.end for t in scenario.tasks])
        data['roleConfigs'][0]['relativeTiming']=timing(55)
        data['flights'][0]['flightNo']='CX9370'
        for cell in data['cells']:
            if cell['flightId']=='a':cell['flightNo']='CX9370'
        scenario,_=imported_day_to_scenario(imported_day_from_dict(data))
        self.assertEqual(655,scenario.tasks[0].end,'相似前缀不匹配精确航班')
        data['cells'][0].update(workModeOverride='timed',workStart='10:05',workEnd='10:15')
        scenario,_=imported_day_to_scenario(imported_day_from_dict(data))
        self.assertEqual((605,615),(scenario.tasks[0].start,scenario.tasks[0].end),'已有当天显式实际时间仍优先')

    def test_old_import_preserves_new_settings_and_explicit_empty_clears(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp', prefix='flight-legacy-') as directory:
            work=Workbench(Path(directory)/'state.db')
            state=work.execute(0,'import-complete-configuration',configuration())
            old=configuration()
            del old['day']['roleConfigs'][0]['flightTimings']
            state=work.execute(state['revision'],'import-complete-configuration',old)
            role=lambda: next(r for r in state['configuration']['roleConfigs'] if r['roleName']=='登机核验')
            self.assertEqual({'CX937':timing(70)},role()['flightTimings'])
            old_settings=deepcopy(state['configuration'])
            for item in old_settings['roleConfigs']:item.pop('flightTimings',None)
            state=work.execute(state['revision'],'save-config',old_settings)
            self.assertEqual({'CX937':timing(70)},role()['flightTimings'],'旧页保存不清除新设置')
            old['day']['roleConfigs'][0]['flightTimings']={}
            state=work.execute(state['revision'],'import-complete-configuration',old)
            self.assertEqual({},role().get('flightTimings',{}))

    def test_invalid_unknown_and_duplicate_inputs_are_rejected_without_writes(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp', prefix='flight-invalid-') as directory:
            work=Workbench(Path(directory)/'state.db')
            state=work.execute(0,'import-complete-configuration',configuration())
            for patch in [dict(flightNo='CX*'),dict(flightNo=''),dict(flightNo='cx937'),dict(flightNo=[]),dict(roleName='大件行李拦截'),
                          dict(relativeTiming=timing(True)),dict(inherit='yes')]:
                before=work.backup()
                row=dict(roleName='登机核验',flightNo='CX937',relativeTiming=timing(20))|patch
                with self.assertRaises(ValueError):
                    work.execute(state['revision'],'save-role-timings',{'roles':[row]})
                self.assertEqual(before,work.backup())
            row=dict(roleName='登机核验',flightNo='CX937',relativeTiming=None)
            with self.assertRaises(ValueError):
                work.execute(state['revision'],'save-role-timings',{'roles':[row,row]})

    def test_editable_excel_daily_snapshot_and_backup_restore(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp', prefix='flight-snapshot-') as directory:
            work=Workbench(Path(directory)/'state.db')
            state=work.execute(0,'import-complete-configuration',configuration())
            state=work.execute(state['revision'],'save-role-timings',{'roles':[
                dict(roleName='登机核验',flightNo='CX937',relativeTiming=timing(80))]})
            exported=work.export_complete_configuration()
            book=load_workbook(BytesIO(exported))
            row=next(row for row in book['航班岗位时间特例'].iter_rows(min_row=2) if row[1].value=='CX937')
            row[3].value=85
            stream=BytesIO();book.save(stream)
            payload=import_complete_configuration(stream.getvalue())
            self.assertEqual(timing(85),next(r for r in payload['day']['roleConfigs'] if r['roleName']=='登机核验')['flightTimings']['CX937'])
            other=Workbench(Path(directory)/'empty.db')
            migrated=other.execute(0,'import-complete-configuration',payload)
            saved=next(p for p in other.backup()['state']['plans'].values() if p['day']['serviceDate']==configuration()['day']['serviceDate'])
            self.assertEqual(timing(85),next(r for r in saved['day']['roleConfigs'] if r['roleName']=='登机核验')['flightTimings']['CX937'])
            third=Workbench(Path(directory)/'restore.db')
            third.restore(0,other.backup())
            self.assertEqual(other.backup()['state']['configuration'],third.backup()['state']['configuration'])
            book['航班岗位时间特例'].append(['登机核验','CX937',0,25,'arrival'])
            stream=BytesIO();book.save(stream)
            with self.assertRaises(ValueError):import_complete_configuration(stream.getvalue())

    def test_exact_override_inheritance_and_reverse_manual_overlap(self):
        data = configuration()['day']
        day = imported_day_from_dict(data)
        self.assertEqual(data['roleConfigs'][0]['flightTimings'], imported_day_to_dict(day)['roleConfigs'][0]['flightTimings'])
        scenario, issues = imported_day_to_scenario(day)
        self.assertEqual([], issues)
        self.assertEqual([(600, 670), (660, 710)], [(t.start, t.end) for t in scenario.tasks])
        result = solve(scenario)
        self.assertEqual([], validate_schedule(scenario, result.assignments))
        broken = [Assignment(t.id, scenario.members[0].id) for t in scenario.tasks]
        self.assertIn('overlap', {i.code for i in validate_schedule(scenario, broken)})
        data['roleConfigs'][0]['flightTimings']['CX937'] = None
        scenario, _ = imported_day_to_scenario(imported_day_from_dict(data))
        self.assertEqual(690, scenario.tasks[0].end, '空特例明确使用完整航班，不回退通用50')
        del data['roleConfigs'][0]['flightTimings']['CX937']
        scenario, _ = imported_day_to_scenario(imported_day_from_dict(data))
        self.assertEqual(650, scenario.tasks[0].end, '删除恢复通用')

    def test_save_batch_atomic_snapshot_and_migration(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp', prefix='flight-timings-') as directory:
            work = Workbench(Path(directory)/'source.db')
            state = work.execute(0, 'import-complete-configuration', configuration())
            pid = state['selectedPlanId']
            old = deepcopy(state['plans'][pid])
            state = work.execute(state['revision'], 'save-role-timings', {'roles':[
                dict(roleName='登机核验', flightNo='CX937', relativeTiming=timing(80)),
                dict(roleName='登机核验', relativeTiming=timing(40))]})
            self.assertEqual(old['adopted'], state['plans'][pid]['adopted'])
            role = next(r for r in state['configuration']['roleConfigs'] if r['roleName']=='登机核验')
            self.assertEqual(timing(80), role['flightTimings']['CX937'])
            before = work.backup()
            with self.assertRaises(ValueError):
                work.execute(state['revision'], 'save-role-timings', {'roles':[
                    dict(roleName='登机核验', flightNo='CX937', relativeTiming=timing(20)),
                    dict(roleName='登机核验', flightNo='KE0166', relativeTiming=timing(0))]})
            self.assertEqual(before, work.backup())
            exported = work.export_complete_configuration()
            book = load_workbook(BytesIO(exported))
            self.assertEqual(['岗位', '航班号', '开始偏移（分钟）', '结束偏移（分钟）', '起降基准'], [c.value for c in book['航班岗位时间特例'][1]])
            payload = import_complete_configuration(exported)
            other = Workbench(Path(directory)/'empty.db')
            migrated = other.execute(0, 'import-complete-configuration', payload)
            other = Workbench(Path(directory)/'empty.db')
            migrated = other.snapshot()
            r = next(r for r in migrated['configuration']['roleConfigs'] if r['roleName']=='登机核验')
            self.assertEqual(timing(80), r['flightTimings']['CX937'])
            migrated = other.execute(migrated['revision'], 'apply-config', {}, migrated['selectedPlanId'])
            scenario, _ = plan_scenario(other.backup()['state']['plans'][migrated['selectedPlanId']])
            self.assertEqual([(600,680),(660,700)], [(t.start,t.end) for t in scenario.tasks])


if __name__ == '__main__':
    unittest.main()
