import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
const bundle=await build({entryPoints:[fileURLToPath(new URL('../src/rule-diagnostics.ts',import.meta.url))],bundle:true,write:false,format:'esm'});
const {ruleDiagnosticsHtml}=await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const rows=[{key:'0',scope:'TR*',sourceRole:'督导',route:'督导 → 秩序',details:[{code:'forbidden_handoff',kind:'blocked',title:'禁止衔接阻止接续',source:'TR121 督导',target:'TR121 秩序',reason:'通用禁止<测试>',effect:'这条接续不能执行',suggestion:'核对通用禁止'}]}];
test('整块与每条默认折叠，一条规则一个标题，原因影响建议及定位清楚',()=>{
  const markup=ruleDiagnosticsHtml(rows);
  assert.doesNotMatch(markup,/<details[^>]*\sopen[\s>]/);
  assert.equal((markup.match(/class="rule-diagnostic"/g)??[]).length,1);
  for(const text of ['1 条规则需核对','TR* · 督导','冲突说明','实际影响','调整办法','查看这条接续'])assert.ok(markup.includes(text));
  assert.ok(markup.includes('通用禁止&lt;测试&gt;'));assert.doesNotMatch(markup,/<测试>/);
  assert.match(markup,/data-diagnostic-rule="flow-card-TR\*/);
});
test('归档只解释自身版本，资料不足不冒称通过，留守明确有条件',()=>{
  const formal=ruleDiagnosticsHtml(rows,true);
  assert.match(formal,/归档当时的设置/);assert.doesNotMatch(formal,/data-go|data-diagnostic-rule/);
  assert.match(ruleDiagnosticsHtml([],false,false),/待确认岗位资料/);
  assert.doesNotMatch(ruleDiagnosticsHtml([],false,false),/未发现上述/);
  const conditional=structuredClone(rows);conditional[0].details[0].kind='conditional';
  assert.match(ruleDiagnosticsHtml(conditional),/适用条件/);
});
