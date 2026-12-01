"""Cloud runtime scope adapter; PostgreSQL remains the authorization authority.

The local engine needs a complete A/B envelope. An inaccessible group is an
empty runtime placeholder, never received from, or uploaded to, the cloud.
"""
from copy import deepcopy

from .group_workspaces import GroupWorkspaces, _project
from .workspace_document import normalize_document


def hydrate_documents(documents, access):
    if not isinstance(access, dict) or type(access.get('admin')) is not bool:
        raise ValueError('云端账号权限缺失')
    allowed = access.get('groups')
    if (access['admin'] and allowed != ['A', 'B'] or not access['admin']
            and allowed not in (['A'], ['B'])):
        raise ValueError('云端账号班组权限无效')
    if documents is None:
        if not access['admin']:
            raise ValueError('请先由管理员初始化班组资料')
        return None
    result = deepcopy(documents)
    root = result[GroupWorkspaces.KEY]
    if set(root['groups']) != set(allowed):
        raise ValueError('收到的班组资料与账号权限不一致')
    for group in ('A', 'B'):
        if group not in allowed:
            root['groups'][group] = normalize_document(_project(normalize_document(None), root['shared']))
    root['activeGroupId'] = allowed[0]
    return result


class ScopedGroups(GroupWorkspaces):
    def __init__(self, *args, access, **kwargs):
        super().__init__(*args, **kwargs)
        self.access = access

    def info(self):
        result = super().info()
        result['groups'] = [g for g in result['groups'] if g['id'] in self.access['groups']]
        if result['activeGroupId'] not in self.access['groups']:
            result['activeGroupId'] = self.access['groups'][0]
        return result

    def select(self, group):
        if group not in self.access['groups']:
            raise ValueError('账号无权操作这个班组')
        return super().select(group)

    def backup(self):
        if self.access['admin']:
            return super().backup()
        return self.workbench(self.access['groups'][0]).backup()

    def export_configuration(self, group, plan_id=None, service_date=None):
        if self.access['admin']:
            return super().export_configuration(group, plan_id, service_date)
        return self.workbench(group).export_complete_configuration(plan_id, service_date=service_date)

    def _configuration_candidate(self, group, payload):
        if not self.access['admin'] and payload.get('groupTransfer') is not None:
            raise ValueError('该文件包含两组资料，请由管理员导入；本组可导入单组配置')
        return super()._configuration_candidate(group, payload)

    def preview_restore(self, group, backup):
        self.check_restore(backup)
        return super().preview_restore(group, backup)

    def restore(self, group, expected, backup, expected_groups=None):
        self.check_restore(backup)
        return super().restore(group, expected, backup, expected_groups)

    def check_restore(self, backup):
        if not self.access['admin'] and backup.get('formatVersion') == 3:
            raise ValueError('两组完整备份仅允许管理员恢复，本组资料保持')

    def check_changes(self, original):
        if self.access['admin']:
            return
        key = self.KEY
        before, after = original[key], self.store.documents[key]
        if before['shared'] != after['shared']:
            raise ValueError('共用航班模板仅允许管理员修改；当前资料保持')
        for group in ('A', 'B'):
            if group not in self.access['groups'] and before['groups'][group] != after['groups'][group]:
                raise ValueError('账号只能修改所属班组；当前资料保持')
