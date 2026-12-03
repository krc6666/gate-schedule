import { html } from './workbench-model';

export function supportModeSetting(enabled: boolean, id: string): string {
  return `<label class="support-mode-switch"><input id="${html(id)}" type="checkbox" role="switch" aria-label="支援模式" ${enabled ? 'checked' : ''} /><span>支援模式</span></label>`;
}
