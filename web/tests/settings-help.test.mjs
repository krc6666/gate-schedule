import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const source=name=>readFile(new URL('../src/'+name,import.meta.url),'utf8');
const bundle=await build({entryPoints:[fileURLToPath(new URL('../src/settings-help.ts',import.meta.url))],bundle:true,write:false,format:'esm'});
const {helpEntries,searchHelp,helpPage,helpResults,highlightHelp}=await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('真实规则页的每个类别都有说明，且每项有位置、作用、影响、例子和注意事项',async()=>{
  const pages=await source('workbench-pages.ts'),work=await source('work-rules.ts'),relaxed=await source('relaxed-shifts.ts');
  const rules=pages.slice(pages.indexOf('export function rulesPage'),pages.indexOf('export function archivedIssues'));
  const ids=[...rules.matchAll(/group\("([^"]+)"/g)].map(m=>m[1]);
  ids.push(...[...rules.matchAll(/<details id="([a-z-]+)"/g)].map(m=>m[1]));
  ids.push(...[...work.matchAll(/category\('([^']+)'/g)].map(m=>m[1]+'-base'));
  ids.push('day-work-relations',...[...relaxed.matchAll(/<details id="([^"]+)" class="workspace-section rule-group"/g)].map(m=>m[1]));
  assert.ok(ids.length>=18,'从实际编辑器提取类别，不能仅自检帮助列表');
  const actualIds=new Set(ids);
  for(const id of actualIds)assert.ok(helpEntries.some(e=>e.ruleIds.includes(id)),`缺少规则说明：${id}`);
  for(const entry of helpEntries)for(const id of entry.ruleIds)assert.ok(actualIds.has(id),`规则类别已删除或改名，说明需同步清理：${id}`);
  assert.equal(new Set(helpEntries.map(e=>e.id)).size,helpEntries.length);
  for(const e of helpEntries)for(const field of ['title','category','location','purpose','effect','example','caution'])assert.ok(e[field]?.trim(),`${e.id}缺少${field}`);
});

test('搜索覆盖全文，多词同时命中，分类组合，全角及大小写兼容',()=>{
  assert.ok(searchHelp('核验 1次').some(e=>e.id==='daily-limits'));
  assert.ok(searchHelp('ｃｘ９３７').some(e=>e.id==='exceptions'));
  assert.ok(searchHelp('不会命中的问题').length===0);
  const category=helpEntries.find(e=>e.id==='daily-limits').category;
  assert.ok(searchHelp('核验',category).every(e=>e.category===category));
  assert.equal(searchHelp('',category).length,helpEntries.filter(e=>e.category===category).length);
  assert.deepEqual(searchHelp(''),helpEntries);
});

test('帮助和高亮安全转义，空结果可恢复，默认折叠不影响规则',async()=>{
  assert.equal(highlightHelp('<img onerror="x"> & 甲','甲'), '&lt;img onerror=&quot;x&quot;&gt; &amp; <mark>甲</mark>');
  assert.equal(highlightHelp('CX937','ｃｘ９３７'),'<mark>CX937</mark>');
  assert.equal(highlightHelp('甲[乙','['),'甲<mark>[</mark>乙');
  assert.match(helpResults('无此词'),/没有找到/);
  const markup=helpPage();
  assert.match(markup,/搜索使用说明/);assert.match(markup,/说明分类/);assert.match(markup,/清除筛选/);
  assert.doesNotMatch(markup,/<details[^>]*\sopen[\s>]/);
  assert.match(markup,/举个例子/);
  const editor=await source('workbench.ts'),readonly=await source('cloud-readonly.ts');
  assert.match(editor,/data-view="help"/);assert.match(readonly,/helpPage/);
});
