import {html} from './workbench-model';
import {helpEntries, type HelpEntry} from './settings-help-content';
export {helpEntries};
export type HelpFilters = {query: string; category: string};
const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
const words = (query: string) => [...new Set(normalize(query).trim().split(/\s+/).filter(Boolean))];

export function searchHelp(query = '', category = ''): HelpEntry[] {
  const terms = words(query);
  return helpEntries.filter(entry => (!category || entry.category === category) &&
    terms.every(term => normalize([entry.title, entry.category, entry.location, entry.purpose, entry.effect, entry.example, entry.caution].join(' ')).includes(term)));
}

/** 记录规范化文本的原文位置，高亮前转义，支持全角检索且不拼接用户HTML。 */
export function highlightHelp(value: string, query: string): string {
  let normalized = '', offset = 0;
  const positions: {start: number; end: number}[] = [];
  for (const character of value) {
    const part = normalize(character);
    for (let i = 0; i < part.length; i++) positions.push({start: offset, end: offset + character.length});
    normalized += part; offset += character.length;
  }
  const spans: {start: number; end: number}[] = [];
  for (const term of words(query)) {
    let at = normalized.indexOf(term);
    while (at >= 0) {
      spans.push({start: positions[at].start, end: positions[at + term.length - 1].end});
      at = normalized.indexOf(term, at + term.length);
    }
  }
  spans.sort((a,b) => a.start - b.start);
  const merged: typeof spans = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({...span});
  }
  let result = '', cursor = 0;
  for (const span of merged) {
    result += html(value.slice(cursor, span.start)) + '<mark>' + html(value.slice(span.start, span.end)) + '</mark>';
    cursor = span.end;
  }
  return result + html(value.slice(cursor));
}

export function helpResults(query = '', category = ''): string {
  const found = searchHelp(query, category);
  if (!found.length) return '<div class="help-empty"><h3>没有找到相关说明</h3><p>试试“分人”“大件”“支援”这类短词，或改选“全部分类”。也可以点上方“清除筛选”重新查看。</p></div>';
  return found.map(entry => `<details class="help-entry" id="help-${entry.id}"><summary><strong>${highlightHelp(entry.title,query)}</strong><span>${html(entry.category)}</span></summary><div class="help-entry-body"><dl>${([
    ['设置位置',entry.location],['管什么',entry.purpose],['调整后的影响 / 怎么用',entry.effect],['举个例子',entry.example],['注意事项',entry.caution],
  ] as const).map(([label,value]) => `<div><dt>${label}</dt><dd>${highlightHelp(value,query)}</dd></div>`).join('')}</dl></div></details>`).join('');
}

const countText = (filters: HelpFilters) => `找到 ${searchHelp(filters.query,filters.category).length} 项 / 共 ${helpEntries.length} 项说明`;
export function helpPage(filters: HelpFilters = {query:'',category:''}): string {
  const categories = [...new Set(helpEntries.map(e=>e.category))];
  return `<section class="settings-help" aria-labelledby="help-title"><header class="help-intro"><h2 id="help-title">使用说明：规则怎么设，班表怎么看</h2><p>第一次用，先看“第一次用，按什么顺序排班”；有具体问题，直接搜索。点标题展开，每项都有设置位置和大白话例子。</p><p class="section-note">这里只解释设置，不会修改人员或班表。例子中的数字不是你的当前配置；当前组的实际值请到对应设置查看。</p></header><div class="help-toolbar"><label>搜索使用说明<input id="help-search" type="search" placeholder="如：核验、分人、支援、尾段宽限" value="${html(filters.query)}" /></label><label>说明分类<select id="help-category"><option value="">全部分类</option>${categories.map(category=>`<option value="${html(category)}" ${category===filters.category?'selected':''}>${html(category)}</option>`).join('')}</select></label><button id="help-reset" type="button" class="btn btn-outline-secondary">清除筛选</button></div><p id="help-count" role="status" aria-live="polite">${countText(filters)}</p><div id="help-results">${helpResults(filters.query,filters.category)}</div></section>`;
}

export function bindHelp(root: HTMLElement, filters: HelpFilters): void {
  const search = root.querySelector<HTMLInputElement>('#help-search')!;
  const category = root.querySelector<HTMLSelectElement>('#help-category')!;
  const update = () => {
    filters.query = search.value; filters.category = category.value;
    root.querySelector('#help-results')!.innerHTML = helpResults(filters.query, filters.category);
    root.querySelector('#help-count')!.textContent = countText(filters);
  };
  search.oninput = update;
  category.onchange = update;
  root.querySelector<HTMLButtonElement>('#help-reset')!.onclick = () => {
    search.value = ''; category.value = ''; update(); search.focus();
  };
}
