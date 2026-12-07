import {html, type RuleDiagnostic} from './workbench-model';
import {ruleCardId} from './rule-scope-view';

/** Only present domain explanations; do not infer business conflicts here. */
export function ruleDiagnosticsHtml(groups:RuleDiagnostic[]|undefined,formal=false,hasTasks=true):string {
  const rows=groups??[],view=formal?'formal':'current';
  return `<details id="schedule-rule-diagnostics" class="wb-card rule-diagnostics">
    <summary><strong>规则冲突提示</strong><span>${hasTasks?`${rows.length} 条规则${rows.length?'需核对':''}`:'待确认岗位资料'}</span><span class="chevron" aria-hidden="true">⌄</span></summary>
    <div class="rule-diagnostics-body"><p class="section-note">${formal?'按本份归档当时的设置检查；修改当前设置不会改变归档。':'按当前日期已保存的设置检查；修改设置后重新排班才采用，已有人员安排不会自动变化。'}仅检查当前有需求的接续及其限制，不代表所有人选都能接续。</p>
    ${!hasTasks?'<p>请先确认当天航班、岗位需求和岗位时间，再检查接续。</p>':rows.length?rows.map(row=>{
      const scope=row.scope==='*'?'通用':row.scope;
      const titles=[...new Set(row.details.map(d=>d.title))].join('、');
      const anchor=ruleCardId('flow-card',row.scope,row.sourceRole,...(row.ruleId?[row.ruleId]:[]));
      return `<details id="rule-diagnostic-${view}-${html(row.key)}" class="rule-diagnostic">
        <summary><strong>${html(scope)} · ${html(row.route)}</strong><span>${html(titles)}</span><span class="chevron" aria-hidden="true">⌄</span></summary>
        <div class="rule-diagnostic-body">${row.details.map(d=>`<article class="rule-diagnostic-reason"><h4>${html(d.title)}</h4><p class="rule-diagnostic-route">${html(d.source)} → ${html(d.target)}</p><p><strong>冲突说明：</strong>${html(d.reason)}</p><p><strong>${d.kind==='conditional'?'适用条件':'实际影响'}：</strong>${html(d.effect)}</p><p><strong>调整办法：</strong>${html(d.suggestion)}</p></article>`).join('')}
        ${formal?'<p class="section-note">归档只供核对；请切回当前班表后修改设置。</p>':`<div class="button-row"><button type="button" class="btn btn-sm btn-outline-secondary" data-diagnostic-rule="${html(anchor)}">查看这条接续</button><button type="button" class="btn btn-sm btn-outline-secondary" data-go="config">查看岗位设置</button><button type="button" class="btn btn-sm btn-outline-secondary" data-go="rules">查看限制规则</button></div>`}</div></details>`;
    }).join(''):'<p>当前有需求的已配置接续，未发现上述规则冲突。</p>'}</div></details>`;
}
