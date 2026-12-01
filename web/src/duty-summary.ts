import { groupFetch } from './group-api';
import { html, type State, type DutyStatistics } from './workbench-model';

/** Only display the domain's monthly projection; never calculate a roster here. */
export function dutySummaryHtml(data: DutyStatistics, state: State, date: string): string {
  const row = data.rows.find(row => row.date === date);
  if (!row) return '<p class="duty-summary-note">本日不是轮值工作班，暂无当日轮值。</p>';
  const names = new Map(state.people.map(p => [p.id, p.name]));
  data.people.forEach(p => names.set(p.memberId, p.memberName));
  const name = (id: string | null) => id ? names.get(id) ?? '原人员（已移出名单）' : '未配置';
  return `${!state.dutyRoster.enabled ? '<p class="duty-summary-note">自动轮换已停用；人工安排仍保留。</p>' : ''}<div class="duty-summary-cards"><article class="duty-summary-card is-duty"><span>值班人员</span><strong data-summary-duty>${row.dutyMemberIds.map(id => html(name(id))).join('、')}</strong><small>${html(row.date)}</small></article><article class="duty-summary-card is-standby"><span>次日备勤人员</span><strong data-summary-standby>${row.standbyMemberIds.map(id => html(name(id))).join('、')}</strong><small>${html(row.standbyDate)}</small></article></div>${row.adjusted ? '<p class="duty-summary-note">已按人工调整显示</p>' : ''}${row.issues.length ? `<ul class="duty-summary-warning" role="alert">${row.issues.map(issue => `<li>${html(issue)}</li>`).join('')}</ul>` : ''}`;
}

export function bindDutySummary(root: HTMLElement, state: State, date: string, formal: boolean): () => void {
  const sheet = root.querySelector<HTMLElement>('.schedule-sheet');
  if (!sheet) return () => {};
  const layout = document.createElement('div');
  layout.className = 'schedule-board-layout';
  sheet.before(layout);
  const palette = root.querySelector<HTMLElement>('[data-schedule-palette]');
  if (palette) {
    layout.classList.add('has-personnel');
    layout.append(palette);
  }
  layout.append(sheet);
  layout.insertAdjacentHTML('beforeend', `<aside class="duty-summary" data-duty-summary aria-label="当日轮值"><div class="duty-summary-head"><h3>当日轮值</h3><span>${html(date)}</span></div>${formal ? '<p class="duty-summary-note">当前轮值计划，非归档快照</p>' : ''}<div data-duty-summary-content aria-live="polite">正在读取轮值…</div></aside>`);
  const aside = layout.querySelector<HTMLElement>('[data-duty-summary]')!;
  const content = aside.querySelector<HTMLElement>('[data-duty-summary-content]')!;
  const controller = new AbortController();
  let generation = 0;
  const active = () => !controller.signal.aborted && aside.isConnected;
  const load = async () => {
    const request = ++generation;
    delete aside.dataset.loaded;
    content.textContent = '正在读取轮值…';
    try {
      const month = date.slice(0, 7);
      const response = await groupFetch(`/api/duty-statistics?month=${encodeURIComponent(month)}`, {signal: controller.signal});
      if (!response.ok) throw Error('轮值读取失败，请重试。');
      const data: DutyStatistics = await response.json();
      if (!active() || request !== generation) return;
      if (data.revision !== state.revision || data.month !== month) throw Error('轮值数据已改变，请重新读取工作台。');
      content.innerHTML = dutySummaryHtml(data, state, date);
      aside.dataset.loaded = 'true';
    } catch (error) {
      if (!active() || request !== generation) return;
      content.innerHTML = `<p role="alert" class="duty-summary-warning">${html(error instanceof Error ? error.message : String(error))}</p><button type="button" class="btn btn-sm" data-retry-duty-summary>重新读取轮值</button>`;
      content.querySelector<HTMLButtonElement>('[data-retry-duty-summary]')!.onclick = () => void load();
    }
  };
  void load();
  return () => { generation++; controller.abort(); };
}
