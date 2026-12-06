"""Support people are explicit choices for each actual job, never an automatic pool."""
from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from pathlib import Path
import tempfile
import unittest

from openpyxl import load_workbook

from gate_schedule.domain import Assignment
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.io import scenario_from_dict, scenario_to_dict
from gate_schedule.manual_editing import candidate_options
from gate_schedule.solver import solve
from gate_schedule.validator import validate_schedule
from gate_schedule.workbench import Workbench
from tests.test_support_mode import support_scene, support_configuration_fixture


def selection_configuration():
    config = support_configuration_fixture()
    config['supportMode'] = True
    day = config['day']
    day['roster'] = ['甲', '乙']
    day['memberConfigs'] = [dict(memberName=n, eligibleRoleNames=day['roleNames']) for n in day['roster']]
    day['memberAvailability'] = [dict(memberName=n, participating=True, availableFrom=None, availableUntil=None) for n in day['roster']]
    for cell in day['cells']:
        cell.pop('fixedMemberNames', None)
    return config


class SupportSelectionDomainTests(unittest.TestCase):
    def scene(self, selections):
        scene = support_scene()
        return replace(scene, tasks=(replace(scene.tasks[0], locked_member_ids=(), required_count=2),),
                       members=(*scene.members, replace(scene.members[0], id='n', name='乙')),
                       support_settings={**scene.support_settings, 'selections': selections})

    def test_unselected_is_empty_and_partial_choice_is_not_automatically_filled(self):
        for selections, expected in (({}, set()), ({'tA': ['m']}, {Assignment('tA', 'm')})):
            with self.subTest(selections=selections):
                scene = self.scene(selections)
                result = solve(scene, allow_partial=True)
                self.assertIn(result.status, ('FEASIBLE', 'OPTIMAL'))
                self.assertEqual(expected, set(result.assignments))
                self.assertEqual({'coverage_shortfall'}, {i.code for i in validate_schedule(scene, result.assignments)})

    def test_independent_validator_rejects_replacement_and_lost_choice(self):
        scene = replace(self.scene({'tA': ['m']}), tasks=(replace(self.scene({}).tasks[0], required_count=1),))
        self.assertEqual([], validate_schedule(scene, (Assignment('tA', 'm'),)))
        codes = {i.code for i in validate_schedule(scene, (Assignment('tA', 'n'),))}
        self.assertIn('support_not_selected', codes)
        self.assertIn('support_selection_missing', codes)
        self.assertIn('support_selection_missing', {i.code for i in validate_schedule(scene, ())})

    def test_candidates_allow_explicit_change_but_do_not_grant_qualification(self):
        scene = self.scene({'tA': ['m']})
        values = (Assignment('tA', 'm'),)
        self.assertTrue(next(c for c in candidate_options(scene, values, 'tA') if c['id'] == 'n')['available'])
        scene = replace(scene, members=(scene.members[0], replace(scene.members[1], eligible_role_ids=frozenset())))
        candidate = next(c for c in candidate_options(scene, values, 'tA') if c['id'] == 'n')
        self.assertFalse(candidate['available'])
        self.assertIn('ineligible', {i['code'] for i in candidate['issues']})

    def test_old_snapshot_and_disabled_mode_remain_automatic(self):
        scene = self.scene({})
        for settings in ({k: v for k, v in scene.support_settings.items() if k != 'selections'},
                         {**scene.support_settings, 'enabled': False}):
            legacy = replace(scene, support_settings=settings)
            self.assertEqual(2, len(solve(legacy).assignments))
            self.assertEqual(settings, scenario_to_dict(scenario_from_dict(scenario_to_dict(legacy)))['supportSettings'])

    def test_selection_schema_rejects_bad_ids_duplicates_and_non_lists(self):
        from gate_schedule.domain import validate_support_settings
        for selections in ([], {'tA': 'm'}, {'': ['m']}, {'tA': ['m', 'm']}, {'tA': [None]}):
            with self.subTest(selections=selections), self.assertRaises(ValueError):
                validate_support_settings(self.scene(selections).support_settings)

    def test_shared_fragments_are_selected_separately_and_identity_reuse_is_not_a_choice(self):
        from gate_schedule.domain import retained_support_selections
        scene = self.scene({'tA': ['m']})
        shared = replace(scene.tasks[0], covered_flight_ids=('A', 'B'), required_count=1)
        shared = replace(shared, end=630, timing_mode='exact')
        second = replace(shared, id='turn2', start=630, end=660)
        scene = replace(scene, tasks=(shared, second))
        result = solve(scene, allow_partial=True)
        self.assertEqual((Assignment('tA', 'm'),), result.assignments)
        changed = replace(scene, tasks=(replace(shared, covered_flight_ids=('B', 'C')), second))
        self.assertEqual({}, retained_support_selections(scene, changed))
        self.assertEqual({'tA': ['m']}, retained_support_selections(scene, scene))

    def test_invalid_selection_never_falls_back_to_another_person(self):
        scene = self.scene({'tA': ['m']})
        for member in (replace(scene.members[0], eligible_role_ids=frozenset()),
                       replace(scene.members[0], available_from=2000),
                       replace(scene.members[0], status='休假')):
            with self.subTest(member=member):
                invalid = replace(scene, members=(member, scene.members[1]))
                self.assertEqual('INFEASIBLE', solve(invalid, allow_partial=True).status)
                self.assertTrue(validate_schedule(invalid, (Assignment('tA', 'm'),)))

    def test_multiple_positions_keep_the_chosen_order_on_replan(self):
        scene = self.scene({'tA': ['n', 'm']})
        self.assertEqual((Assignment('tA', 'n'), Assignment('tA', 'm')), solve(scene).assignments)

    def test_explicit_support_baggage_choice_survives_automatic_baggage_off(self):
        scene = self.scene({'tA': ['m']})
        scene = replace(scene, tasks=(replace(scene.tasks[0], role_id='大件行李拦截', required_count=1),),
                        members=tuple(replace(m, eligible_role_ids=frozenset(('大件行李拦截',))) for m in scene.members),
                        work_rules={'pairs': [], 'baggage': [], 'baggageEnabled': False},
                        support_settings={**scene.support_settings, 'roles': [dict(flightNo='A', roleName='大件行李拦截')]})
        self.assertEqual((Assignment('tA', 'm'),), solve(scene).assignments)


class SupportSelectionWorkbenchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path.cwd()/'.tmp', prefix='support-selection-')
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)/'state.db'
        self.wb = Workbench(self.path)
        config = selection_configuration()
        self.command('import-complete-configuration', config)
        for role in self.wb.snapshot()['configuration']['roleConfigs']:
            if role['roleName'] not in config['day']['roleNames']:
                self.command('save-role', {'roleName': role['roleName'], 'requiredCount': 0})
        state = self.command('solve')
        self.pid = state['selectedPlanId']
        self.task = next(t['id'] for t in state['plans'][self.pid]['schedule']['tasks'] if t['roleId'] == '接机1')
        self.ids = {p['name']: p['id'] for p in state['people']}

    def command(self, action, payload=None, wb=None):
        wb = wb or self.wb
        state = wb.snapshot()
        return wb.execute(state['revision'], action, payload or {}, state['selectedPlanId'])

    def members(self, state, task=None):
        return [a['memberId'] for a in state['plans'][state['selectedPlanId']]['draft'] if a['taskId'] == (task or self.task)]

    def pick(self, name):
        return self.command('edit-slot', dict(taskId=self.task, slot=0, memberId=self.ids.get(name, '')))

    def test_pick_replan_replace_clear_and_undo_keep_same_person(self):
        self.assertEqual([], self.members(self.wb.snapshot()))
        self.assertEqual([self.ids['甲']], self.members(self.pick('甲')))
        self.assertEqual([self.ids['甲']], self.members(self.command('solve')))
        self.assertEqual([self.ids['乙']], self.members(self.pick('乙')))
        self.assertEqual([self.ids['甲']], self.members(self.command('undo-edit')))
        self.assertEqual([self.ids['甲']], self.members(self.command('solve')))
        self.pick('')
        self.assertEqual([], self.members(self.command('solve')))

    def test_candidate_and_preview_change_choice_without_mutating_saved_selection(self):
        self.pick('甲')
        before = self.wb.backup()
        candidates = self.wb.candidates(self.pid, self.task)
        candidate = next(c for c in candidates if c['id'] == self.ids['乙'])
        self.assertNotIn('support_not_selected', {i['code'] for i in candidate['issues']})
        preview = self.wb.preview_edit(self.pid, dict(taskId=self.task, slot=0, memberId=self.ids['乙']))
        self.assertNotIn('support_not_selected', {i['code'] for i in preview['issues']})
        self.assertEqual(before, self.wb.backup())

    def test_full_excel_empty_database_restart_and_backup_preserve_effect(self):
        self.pick('甲')
        self.command('solve')
        self.command('archive-only')
        formal = deepcopy(self.wb.snapshot()['plans'][self.pid]['adopted'])
        payload = import_complete_configuration(self.wb.export_complete_configuration(self.pid))
        other_path = Path(self.temp.name)/'other.db'
        other = Workbench(other_path)
        self.command('import-complete-configuration', payload, other)
        other = Workbench(other_path)
        state = self.command('solve', wb=other)
        self.assertEqual([self.ids['甲']], self.members(state))
        self.assertEqual(formal, state['plans'][self.pid]['adopted'])
        restored = Workbench(Path(self.temp.name)/'restored.db')
        restored.restore(0, other.backup())
        self.assertEqual([self.ids['甲']], self.members(self.command('solve', wb=restored)))
        book = load_workbook(BytesIO(other.export(state['selectedPlanId'], view='current')))
        self.assertIn('甲', str(list(book.active.values)))

    def test_text_clear_and_clear_all_are_explicit_and_undoable(self):
        state = self.pick('甲')
        cell = next(c for c in state['plans'][self.pid]['day']['cells'] if c['roleName'] == '接机1' and c['flightNo'] == 'CX937')
        self.command('edit-cell', dict(cellId=cell['id'], text='乙'))
        self.assertEqual([self.ids['乙']], self.members(self.command('solve')))
        self.command('clear-position', dict(cellIds=[cell['id']]))
        self.command('undo-edit')
        self.assertEqual([self.ids['乙']], self.members(self.command('solve')))
        self.command('clear-draft')
        self.assertEqual([], self.members(self.command('solve')))

    def test_migration_to_existing_people_remaps_choices_and_undo_history(self):
        self.pick('甲')
        source_id = self.ids['甲']
        payload = import_complete_configuration(self.wb.export_complete_configuration(self.pid))
        other = Workbench(Path(self.temp.name)/'existing.db')
        config = selection_configuration()
        config['day']['serviceDate'] = '2026-08-24'
        self.command('import-complete-configuration', config, other)
        local_id = next(p['id'] for p in other.snapshot()['people'] if p['name'] == '甲')
        self.assertNotEqual(source_id, local_id)
        state = self.command('import-complete-configuration', payload, other)
        imported = next(p for p in state['plans'].values() if p.get('supportSettings', {}).get('selections'))
        self.assertEqual([local_id], imported['supportSettings']['selections'][self.task])
        state = other.execute(state['revision'], 'solve', {}, imported['id'])
        self.assertEqual([local_id], [a['memberId'] for a in state['plans'][imported['id']]['draft'] if a['taskId'] == self.task])

    def test_changed_preparation_same_day_retains_choice_new_day_does_not(self):
        self.pick('甲')
        state = self.wb.snapshot()
        day = deepcopy(state['plans'][self.pid]['preparationDay'])
        day['title'] += '重新确认'
        state = self.command('prepare-solve', dict(day=day))
        self.assertEqual([self.ids['甲']], self.members(state))
        day = deepcopy(state['plans'][self.pid]['preparationDay'])
        day['serviceDate'] = '2026-08-28'
        state = self.command('archive-next', dict(day=day))
        self.assertEqual({}, state['plans'][state['selectedPlanId']]['supportSettings']['selections'])
        self.assertEqual([], self.members(state))

    def test_failed_replan_preserves_current_choice_and_formal(self):
        self.pick('甲')
        self.command('archive-only')
        state = self.wb.snapshot()
        day = deepcopy(state['plans'][self.pid]['day'])
        next(c for c in day['memberConfigs'] if c['memberName'] == '甲')['eligibleRoleNames'] = []
        # Qualified per-flight settings also remain hard facts.
        for cell in day['cells']:
            if cell['roleName'] == '接机1':
                cell['qualifiedMemberNames'] = ['乙']
        self.command('save-input', dict(day=day))
        before = self.wb.backup()
        from gate_schedule.workspace_document import WorkspaceError
        with self.assertRaises(WorkspaceError):
            self.command('solve')
        self.assertEqual(before, self.wb.backup())

    def test_old_cloud_missing_selections_reads_without_rewriting_saved_facts(self):
        from gate_schedule.browser_runtime import BrowserStore, validate_cloud_documents
        from gate_schedule.group_workspaces import GroupWorkspaces
        state = deepcopy(self.wb.backup()['state'])
        state['plans'][self.pid]['supportSettings'].pop('selections')
        groups = GroupWorkspaces(Path(self.temp.name)/'old-cloud', store=BrowserStore({Workbench.KEY: state}))
        documents = {groups.KEY: groups.backup()}
        before = deepcopy(documents)
        validate_cloud_documents(documents)
        loaded = GroupWorkspaces(Path(self.temp.name)/'reopen-cloud', store=BrowserStore(documents))
        self.assertNotIn('selections', loaded.workbench('A').snapshot()['plans'][self.pid]['supportSettings'])
        self.assertEqual(before, documents)

    def test_switch_only_keeps_snapshot_but_immediate_pick_uses_new_contract(self):
        self.command('set-support-mode', dict(enabled=False))
        state = self.command('solve')
        original = deepcopy(state['plans'][self.pid]['supportSettings'])
        state = self.command('set-support-mode', dict(enabled=True))
        self.assertEqual(original, state['plans'][self.pid]['supportSettings'])
        self.assertTrue(next(t for t in state['plans'][self.pid]['schedule']['tasks'] if t['id'] == self.task)['supportSelection'])
        state = self.pick('乙')
        self.assertTrue(state['plans'][self.pid]['supportSettings']['enabled'])
        self.assertEqual([self.ids['乙']], self.members(self.command('solve')))

    def test_drag_and_partner_slots_record_each_explicit_person(self):
        self.pick('甲')
        state = self.wb.snapshot()
        other = next(t for t in state['plans'][self.pid]['schedule']['tasks'] if t['id'] != self.task)
        self.command('edit-slot', dict(taskId=other['id'], slot=0, memberId=self.ids['乙']))
        state = self.command('move-assignment', dict(sourceTaskId=other['id'], targetTaskId=self.task,
            memberId=self.ids['乙'], targetMemberId=self.ids['甲']))
        self.assertEqual([self.ids['乙']], state['plans'][self.pid]['supportSettings']['selections'][self.task])
        self.assertEqual([self.ids['乙']], self.members(self.command('solve')))
        day = deepcopy(state['plans'][self.pid]['day'])
        next(c for c in day['cells'] if 'imported-' + c['id'] == self.task)['requiredCountOverride'] = 2
        self.command('save-input', dict(day=day))
        self.command('solve')
        self.command('edit-slot', dict(taskId=self.task, slot=1, memberId=self.ids['甲']))
        self.assertEqual([self.ids['乙'], self.ids['甲']], self.members(self.command('solve')))

    def test_six_flights_twelve_people_all_support_positions_match_export_and_restart(self):
        config = selection_configuration()
        day = config['day']
        day['serviceDate'] = '2026-09-06'
        names = ['甲', '乙', *[f'人员{i:02}' for i in range(3, 13)]]
        day['roster'] = names
        day['memberConfigs'] = [dict(memberName=n, eligibleRoleNames=day['roleNames']) for n in names]
        day['memberAvailability'] = [dict(memberName=n, participating=True, availableFrom=None, availableUntil=None) for n in names]
        for group in range(2):
            for index, flight in enumerate(list(day['flights'])[:3]):
                if group == 0:
                    continue
                copied = deepcopy(flight)
                copied.update(id='next-' + flight['id'], flightNo=flight['flightNo'] + 'N')
                def later(value):
                    hour, minute = map(int, value.split(':'))
                    return f'{hour + 7:02}:{minute:02}'
                copied.update(windowStart=later(flight['windowStart']), windowEnd=later(flight['windowEnd']))
                day['flights'].append(copied)
        day['cells'] = [dict(id=f"scale-{f['id']}-{role}", flightId=f['id'], flightNo=f['flightNo'], roleName=role,
            requiredCountOverride=1, rawValue='', internalNames=[], externalLabels=[], semantics='empty')
            for f in day['flights'] for role in day['roleNames']]
        config['flightLibrary'] = [dict(flightNo=f['flightNo'], windowStart=f['windowStart'], windowEnd=f['windowEnd'],
            roleNames=day['roleNames'], roles=[dict(roleName=r, requiredCount=1, exclusiveSameFlight=False,
                supportRole=r == '接机1') for r in day['roleNames']]) for f in day['flights']]
        target = Workbench(Path(self.temp.name)/'scale.db')
        state = self.command('import-complete-configuration', config, target)
        for role in state['configuration']['roleConfigs']:
            if role['roleName'] not in day['roleNames']:
                state = self.command('save-role', dict(roleName=role['roleName'], requiredCount=0), target)
        state = self.command('solve', wb=target)
        pid = state['selectedPlanId']
        tasks = state['plans'][pid]['schedule']['tasks']
        self.assertEqual(30, len(tasks))
        support = [t for t in tasks if t['supportSelection']]
        self.assertEqual(6, len(support))
        people = {p['name']: p['id'] for p in state['people']}
        expected = {}
        for index, task in enumerate(support):
            person = people[names[index % 3]]
            expected[task['id']] = [person]
            self.command('edit-slot', dict(taskId=task['id'], slot=0, memberId=person), target)
        state = self.command('solve', wb=target)
        actual = {key: [a['memberId'] for a in state['plans'][pid]['draft'] if a['taskId'] == key] for key in expected}
        self.assertEqual(expected, actual)
        payload = import_complete_configuration(target.export_complete_configuration(pid))
        fresh_path = Path(self.temp.name)/'scale-fresh.db'
        fresh = Workbench(fresh_path)
        self.command('import-complete-configuration', payload, fresh)
        fresh = Workbench(fresh_path)
        result = self.command('solve', wb=fresh)
        self.assertEqual(expected, {key: [a['memberId'] for a in result['plans'][pid]['draft'] if a['taskId'] == key] for key in expected})
        book = load_workbook(BytesIO(fresh.export(pid, view='current')))
        row = next(row for row in book.active.values if row[0] == '接机1')
        self.assertEqual(6, sum(isinstance(value, str) and any(name in value for name in names[:3]) for value in row[1:]))
        book.close()


if __name__ == '__main__':
    unittest.main()
