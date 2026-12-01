"""One editable schedule per date, consuming maintained flight templates."""
from copy import deepcopy
from pathlib import Path
import tempfile
import unittest

from gate_schedule.workbench import Workbench
from gate_schedule.excel_io import import_complete_configuration
from gate_schedule.current_schedule import synchronize
from gate_schedule.group_workspaces import GroupWorkspaces
from gate_schedule.workspace_document import validate_document
from tests.test_balance_configuration import configuration


class CurrentScheduleTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1] / '.tmp')
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'state.sqlite3'
        self.w = Workbench(self.path)
        self.command('import-complete-configuration', configuration())
        self.command('solve')

    def command(self, action, payload=None):
        state = self.w.snapshot()
        return self.w.execute(state['revision'], action, payload or {}, state['selectedPlanId'])

    def current(self, state=None):
        state = state or self.w.snapshot()
        return state['plans'][state['selectedPlanId']]

    def rename(self):
        return self.command('edit-flight-template', dict(originalFlightNo='A100', flightNo='AE218',
                            windowStart='10:30', windowEnd='11:30'))

    def test_rename_updates_existing_date_and_keeps_people_and_archive(self):
        self.command('archive-only')
        before = self.current()
        after = self.current(self.rename())
        self.assertEqual('AE218', after['day']['flights'][0]['flightNo'])
        self.assertEqual('10:30', after['day']['flights'][0]['windowStart'])
        self.assertEqual(before['draft'], after['draft'])
        self.assertEqual(before['adopted'], after['adopted'])
        self.assertNotIn('A100', after['flightColumns'])
        self.assertEqual(after['day'], self.current(Workbench(self.path).snapshot())['day'])

    def test_template_demand_changes_revalidate_without_silently_losing_people(self):
        before = self.current()
        after = self.current(self.command('save-flight-template', dict(flightNo='A100',
            roles=[dict(roleName='登机主验', requiredCount=0)])))
        self.assertEqual(0, after['day']['cells'][0]['requiredCountOverride'])
        self.assertFalse(after['valid'])
        self.assertTrue(any(i['code'] == 'template_sync' for i in after['issues']))
        self.assertIn('甲', str(after.get('templateSyncReview')) + str(after.get('cellDrafts')))
        self.assertEqual(before['adopted'], after['adopted'])

    def test_successful_generation_is_current_without_previous_version(self):
        self.assertIsNone(self.current()['preview'])
        self.rename()
        after = self.current(self.command('solve'))
        self.assertIsNone(after['preview'])
        self.assertIn('AE218', after['schedule']['matrix']['登机主验'])
        with self.assertRaisesRegex(ValueError, '取消|不支持|移除'):
            self.command('cancel-preview')

    def test_excel_reimport_reuses_current_date_and_alias_survives_empty_database(self):
        self.rename()
        original = self.current()['id']
        payload = import_complete_configuration(self.w.export_complete_configuration())
        self.command('import-complete-configuration', payload)
        state = self.w.snapshot()
        self.assertEqual(original, state['selectedPlanId'])
        self.assertEqual(1, len([p for p in state['plans'].values() if not p.get('historyOnly')]))
        other = Workbench(self.path.parent / 'other.sqlite3')
        other.execute(0, 'import-complete-configuration', payload)
        template = next(f for f in other.snapshot()['flightLibrary'] if f['flightNo'] == 'AE218')
        self.assertEqual(['A100'], template['previousFlightNos'])

    def test_legacy_duplicates_have_only_one_editable_current(self):
        backup = self.w.backup()
        duplicate = deepcopy(backup['state']['plans'][backup['state']['selectedPlanId']])
        duplicate['id'] = 'legacy-copy'
        backup['state']['plans']['legacy-copy'] = duplicate
        self.w.restore(self.w.snapshot()['revision'], backup)
        state = self.w.snapshot()
        self.assertTrue(state['plans']['legacy-copy']['historyOnly'])
        before = self.w.backup()
        with self.assertRaisesRegex(ValueError, '只读|历史'):
            self.w.execute(state['revision'], 'clear-draft', {}, 'legacy-copy')
        self.assertEqual(before, self.w.backup())

    def test_alias_chain_survives_rename_back_and_exact_number_reuse(self):
        self.rename()
        self.command('edit-flight-template', dict(originalFlightNo='AE218', flightNo='AE300',
                     windowStart='10:30', windowEnd='11:30'))
        p = self.current()
        self.assertEqual('AE300', p['day']['flights'][0]['flightNo'])
        self.command('create-flight-template', dict(flightNo='A100', windowStart='08:00', windowEnd='09:00'))
        self.assertEqual('AE300', self.current()['day']['flights'][0]['flightNo'])
        state = self.command('new-plan', dict(serviceDate='2026-08-23', flightNos=['A100']))
        self.assertEqual('08:00', self.current(state)['day']['flights'][0]['windowStart'])

    def test_legacy_ambiguous_numbers_are_never_guessed(self):
        raw = self.w.backup()['state']
        template = next(f for f in raw['flightLibrary'] if f['flightNo'] == 'A100')
        raw['flightLibrary'].remove(template)
        raw['flightLibrary'].extend([{**deepcopy(template), 'flightNo': number} for number in ('A1001', 'A1002')])
        synchronize(raw)
        self.assertEqual('A100', raw['plans'][raw['selectedPlanId']]['day']['flights'][0]['flightNo'])

    def test_conflicting_time_change_preserves_people_and_reports_real_conflict(self):
        before = self.current()
        # Both flights overlap after the template edit. Use one person on both
        # tasks to deliberately violate the newly projected intervals.
        assignments = [{**a, 'memberId': before['draft'][0]['memberId']} for a in before['draft']]
        self.command('assign', dict(assignments=assignments))
        after = self.current(self.command('edit-flight-template', dict(originalFlightNo='A100',
            flightNo='A100', windowStart='12:00', windowEnd='13:00')))
        self.assertEqual(assignments, after['draft'])
        self.assertFalse(after['valid'])
        self.assertTrue(any(i['code'] == 'overlap' for i in after['issues']), after['issues'])

    def test_two_groups_synchronize_name_and_keep_independent_demands_and_archives(self):
        self.command('archive-only')
        groups = GroupWorkspaces(self.path)
        a, b = groups.workbench('A'), groups.workbench('B')
        s = b.snapshot()
        b.execute(s['revision'], 'import-complete-configuration', configuration())
        s = b.snapshot()
        b.execute(s['revision'], 'save-flight-template', dict(flightNo='A100',
                  roles=[dict(roleName='登机主验', requiredCount=2)]))
        archive = deepcopy(self.current(a.snapshot())['adopted'])
        s = a.snapshot()
        a.execute(s['revision'], 'edit-flight-template', dict(originalFlightNo='A100', flightNo='AE218',
                   windowStart='10:30', windowEnd='11:30'))
        for work, count in ((a, 1), (b, 2)):
            state = work.snapshot()
            plan = state['plans'][state['selectedPlanId']]
            self.assertEqual('AE218', plan['day']['flights'][0]['flightNo'])
            cell = next(c for c in plan['day']['cells'] if c['flightNo'] == 'AE218' and c['roleName'] == '登机主验')
            self.assertEqual(count, cell['requiredCountOverride'])
        self.assertEqual(archive, self.current(a.snapshot())['adopted'])

    def test_newly_added_template_role_reaches_every_flight_and_qualified_pool(self):
        state = self.w.snapshot()
        number = state['flightLibrary'][0]['flightNo']
        state = self.command('add-template-role', dict(flightNo=number, roleName='核验补位', sourceRoleName='登机主验'))
        state = self.command('save-role', dict(roleName='核验补位', requiredCount=1,
            qualifiedMemberIds=[p['id'] for p in state['people']]))
        p = self.current(state)
        self.assertIn('核验补位', p['day']['roleNames'])
        self.assertTrue(any('核验补位' in member['eligibleRoleNames'] for member in p['day']['memberConfigs']))

    def test_sync_review_can_archive_and_be_acknowledged_without_hiding_other_errors(self):
        self.command('save-flight-template', dict(flightNo='A100', roles=[dict(roleName='登机主验', requiredCount=0)]))
        plan = self.current(self.command('archive-only'))
        self.assertTrue(plan['adopted']['templateSyncReview'])
        formal = deepcopy(plan['adopted'])
        p = self.current(self.command('acknowledge-template-sync'))
        self.assertEqual(formal, p['adopted'])
        self.assertTrue(p['templateSyncLog'])
        self.assertFalse(p['valid'])
        self.assertFalse(any(i['code'] == 'template_sync' for i in p['issues']))
        self.assertTrue(p['issues'])

    def test_corrupt_metadata_is_rejected_instead_of_becoming_hidden_versions(self):
        raw = self.w.backup()['state']
        raw['plans'][raw['selectedPlanId']]['templateBaseline'] = {'x': 'bad'}
        with self.assertRaisesRegex(ValueError, '模板同步版本'):
            validate_document(raw)

    def test_unsaved_migration_has_stable_cell_identity_and_is_idempotent(self):
        raw = self.w.backup()['state']
        plan = raw['plans'][raw['selectedPlanId']]
        plan.pop('templateBaseline')
        plan['day']['cells'].pop()
        first = synchronize(deepcopy(raw))
        self.assertEqual(first, synchronize(deepcopy(raw)))
        self.assertEqual(first, synchronize(deepcopy(first)))

    def test_import_identity_mapping_never_rewrites_names_or_flight_numbers(self):
        payload = import_complete_configuration(self.w.export_complete_configuration())
        # Imported identifiers may legally equal business text; only typed ID
        # references should be translated back to the current cell identities.
        flight = payload['day']['flights'][0]
        previous_id = flight['id']
        flight['id'] = 'A100'
        payload['day']['title'] = 'A100'
        for cell in payload['day']['cells']:
            if cell['flightId'] == previous_id:
                cell['flightId'] = 'A100'
        plan = self.current(self.command('import-complete-configuration', payload))
        self.assertEqual('A100', plan['day']['title'])
        self.assertEqual('A100', plan['day']['flights'][0]['flightNo'])


if __name__ == '__main__':
    unittest.main()
