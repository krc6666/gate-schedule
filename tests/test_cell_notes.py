from copy import deepcopy
from io import BytesIO
from pathlib import Path
import tempfile
import unittest

from openpyxl import load_workbook
from gate_schedule.workbench import Workbench, WorkspaceError
from gate_schedule.excel_io import import_complete_configuration
from unittest.mock import patch
from tests.test_balance_workflow import small_configuration


class CellNotesTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/'.tmp')
        self.addCleanup(self.temp.cleanup)
        self.path=Path(self.temp.name)/'state.sqlite3'
        self.w=Workbench(self.path)
        self.s=self.w.execute(0,'import-complete-configuration',small_configuration(None))
        self.pid=self.s['selectedPlanId']
        for role in self.s['configuration']['roleConfigs']:
            if role['roleName']!='接机1':self.command('save-role',{'roleName':role['roleName'],'requiredCount':0})
        self.command('edit-cell',{'cellId':'c0','text':'甲'})
        self.command('edit-cell',{'cellId':'c1','text':'乙'})

    def command(self, action, payload=None):
        self.s=self.w.execute(self.s['revision'],action,payload or {},self.pid)
        return self.s['plans'][self.pid]

    def test_unknown_text_and_mixed_names_save_without_becoming_members_or_coverage(self):
        before=deepcopy(self.s['people'])
        p=self.command('edit-cell',{'cellId':'c0','text':'甲 / 黄加班 / 临时协助'})
        self.assertEqual(['黄加班','临时协助'],p['cellNotes']['c0'])
        self.assertTrue(p['valid'],p['issues'])
        self.assertEqual(before,self.s['people'])
        self.assertEqual(2,len(p['draft']))
        self.assertEqual(2,sum(r['count'] for r in self.w.role_statistics('2026-08')['totals']))
        p=self.command('edit-cell',{'cellId':'c0','text':'黄'})
        self.assertEqual(['黄'],p['cellNotes']['c0'])
        self.assertFalse(any(a['taskId']=='imported-c0' for a in p['draft']))
        self.assertTrue({'coverage_shortfall','member_without_flight'}<={i['code'] for i in p['issues']})
        self.assertEqual(0,next(m['count'] for m in p['schedule']['memberFlights'] if m['memberName']=='甲'))
        self.assertEqual(before,self.s['people'])
        self.assertEqual(['黄'],Workbench(self.path).snapshot()['plans'][self.pid]['cellNotes']['c0'])
        p=self.command('adopt')
        self.assertTrue(p['adopted']['issues'],'仅文字的缺岗须连同问题保留')
        book=load_workbook(BytesIO(self.w.export(self.pid)))
        self.assertTrue(any('黄' in str(c.value) for row in book.worksheets[0] for c in row))

    def test_archive_exports_excel_empty_import_restart_and_backup_preserve_notes(self):
        self.command('edit-cell',{'cellId':'c0','text':'甲 / 黄加班'})
        p=self.command('adopt');formal=deepcopy(p['adopted'])
        self.assertEqual(['黄加班'],formal['cellNotes']['c0'])
        book=load_workbook(BytesIO(self.w.export(self.pid)))
        self.assertTrue(any('黄加班' in str(c.value) for row in book.worksheets[0] for c in row))
        exported=import_complete_configuration(self.w.export_complete_configuration(self.pid))
        target_path=Path(self.temp.name)/'target.sqlite3';target=Workbench(target_path)
        s=target.execute(0,'import-complete-configuration',exported)
        target=Workbench(target_path);s=target.snapshot();pid=s['selectedPlanId']
        imported_cell=next(c['id'] for c in s['plans'][pid]['day']['cells'] if c['flightNo']=='F0' and c['roleName']=='接机1')
        self.assertEqual(['黄加班'],s['plans'][pid]['cellNotes'][imported_cell])
        s=target.execute(s['revision'],'solve',{},pid)
        self.assertEqual(['黄加班'],s['plans'][pid]['cellNotes'][imported_cell])
        backup=Workbench(Path(self.temp.name)/'backup.sqlite3');backup.restore(0,self.w.backup())
        self.assertEqual(formal,backup.snapshot()['plans'][self.pid]['adopted'])

    def test_clear_undo_notes_and_invalid_structures_are_atomic(self):
        p=self.command('edit-cell',{'cellId':'c0','text':'甲 / 黄'})
        p=self.command('clear-position',{'cellIds':['c0']})
        self.assertNotIn('c0',p.get('cellNotes',{}))
        p=self.command('undo-edit');self.assertEqual(['黄'],p['cellNotes']['c0'])
        original=self.w.backup()
        for notes in ({'bad':['黄']},{'c0':'黄'},{'c0':[1]}):
            broken=deepcopy(original);broken['state']['plans'][self.pid]['cellNotes']=notes
            with self.assertRaises((WorkspaceError,ValueError,TypeError)):self.w.restore(self.s['revision'],broken)
            self.assertEqual(original,self.w.backup())
        with self.assertRaises(WorkspaceError):self.command('edit-cell',{'cellId':'c0','text':'甲/甲/黄'})
        self.assertEqual(original,self.w.backup())

    def test_cloud_roundtrip_failure_protection_and_new_day_does_not_copy_notes(self):
        from gate_schedule.browser_runtime import BrowserStore,validate_cloud_documents
        from gate_schedule.group_workspaces import GroupWorkspaces
        store=BrowserStore();groups=GroupWorkspaces(Path(self.temp.name),store=store);groups.initialize()
        cloud=groups.workbench('A');s=cloud.execute(0,'import-complete-configuration',small_configuration(None))
        pid=s['selectedPlanId']
        s=cloud.execute(s['revision'],'edit-cell',{'cellId':'c0','text':'甲 / 黄'},pid)
        before=deepcopy(store.documents);validate_cloud_documents(store.documents)
        self.assertEqual(before,store.documents,'云读取不能补写或丢弃手填文字')
        self.assertEqual(['黄'],groups.workbench('A').snapshot()['plans'][pid]['cellNotes']['c0'])
        p=self.command('edit-cell',{'cellId':'c0','text':'甲 / 黄'})
        before=self.w.backup()
        with patch.object(self.w.store,'compare_and_save',side_effect=OSError('disk failure')):
            with self.assertRaises(OSError):self.command('edit-cell',{'cellId':'c0','text':'甲 / 其他临时'})
        self.assertEqual(before,self.w.backup())
        self.command('archive-next',{'serviceDate':'2026-08-04','day':{**deepcopy(p['day']),'serviceDate':'2026-08-04'}})
        target=self.s['plans'][self.s['selectedPlanId']]
        self.assertFalse(target.get('cellNotes'))
        self.assertEqual(['黄'],self.s['plans'][self.pid]['adopted']['cellNotes']['c0'])

    def test_zero_demand_notes_do_not_create_assignments_or_later_join_new_person(self):
        p=self.s['plans'][self.pid];day=deepcopy(p['day'])
        day['cells'][0]['requiredCountOverride']=0
        self.command('save-input',{'day':day})
        p=self.command('edit-cell',{'cellId':'c0','text':'黄'})
        self.assertNotIn('c0',p.get('cellDrafts',{}))
        self.assertEqual(['黄'],p['cellNotes']['c0'])
        self.assertFalse(any(a['taskId']=='imported-c0' for a in p['draft']))
        # The notes store is independent of names added to the roster later.
        p=self.command('save-person',{'name':'黄'})
        self.assertEqual(['黄'],p['cellNotes']['c0'])
        self.assertFalse(any(m['name']=='黄' for m in p['schedule']['members']))

    def test_shared_rotation_mixed_text_saves_without_guessing_internal_slots(self):
        import json
        trial=json.loads(Path('templates/登机口完整试用配置-20260802.json').read_text(encoding='utf-8'))
        state=self.w.restore(self.s['revision'],trial);pid=state['selectedPlanId'];p=state['plans'][pid]
        column,segments=next((n,s) for n,s in p['schedule']['matrix']['大件行李拦截'].items() if len(s)>1)
        cell=next(c for c in p['day']['cells'] if c['roleName']=='大件行李拦截' and c['flightNo']==column)
        name=p['schedule']['members'][0]['name']
        state=self.w.execute(state['revision'],'edit-cell',{'cellId':cell['id'],'text':name+' / 临时加班'},pid)
        p=state['plans'][pid]
        self.assertEqual(['临时加班'],p['cellNotes'][cell['id']])
        self.assertEqual(name,p['cellDrafts'][cell['id']])
        self.assertFalse(any(a['taskId'] in {s['task_id'] for s in segments} for a in p['draft']))
        state=self.w.execute(state['revision'],'edit-cell',{'cellId':cell['id'],'taskId':segments[0]['task_id'],'text':name},pid)
        self.assertEqual(['临时加班'],state['plans'][pid]['cellNotes'][cell['id']],'分段改真实人员不能清除独立手填文字')
