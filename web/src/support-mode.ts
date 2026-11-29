import { html } from './workbench-model';

export function supportModeSetting(enabled: boolean, id: string, confirmation = false): string {
  return `<div class="support-mode-setting"><label class="switch-label"><input id="${html(id)}" type="checkbox" ${enabled ? 'checked' : ''} />支援模式 <span data-support-mode-status>${enabled ? '已开启' : '已关闭（常规）'}</span></label><p class="section-note">开启后，支援岗人员可在同一航班内按现有规则接机后再登机，不能流动到整组重叠时段的其他航班。${confirmation ? '点击确认后保存并用于本次生成；取消不保存，已归档班表保留。' : '修改后自动保存，重新排班后生效，当前班表保留。'}关闭模式保留岗位勾选，支援岗在“配置 → 岗位规则”中设置。</p></div>`;
}
