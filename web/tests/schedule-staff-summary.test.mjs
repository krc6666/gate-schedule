import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const bundle = await build({entryPoints:[fileURLToPath(new URL('../src/relaxed-shifts.ts',import.meta.url))],bundle:true,write:false,format:'esm',target:'es2022'});
const {relaxedSummaryHtml} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const rows = markup => [...markup.matchAll(/<p data-staff-summary="([^"]+)">([\s\S]*?)<\/p>/g)].map(([,key,value])=>[key,value.replace(/<[^>]+>/g,'')]);

test('班表下方三行按所选统计与半休快照显示人数姓名，保留原统计',()=>{
  const summary={date:'2064-08-24',earlyDepartures:[],morningFree:[{memberId:'b',memberName:'乙'}],afternoonRest:[{memberId:'a',memberName:'甲'}]};
  const schedule={members:[{id:'a',name:'甲'},{id:'b',name:'乙',halfRest:'selected-flights',workFlightNos:['F2','F3']},{id:'c',name:'丙',halfRest:'late-start'}]};
  const markup=relaxedSummaryHtml(summary,schedule);
  assert.deepEqual(rows(markup),[
    ['morning','上午无航班人员（1人）：乙'],
    ['afternoon','下午无航班人员（1人）：甲'],
    ['half-rest','半休人员（2人）：乙（勾选航班：F2、F3）、丙（上午半休）']
  ]);
  assert.ok(markup.indexOf('data-staff-summary')<markup.indexOf('id="schedule-relaxed-shifts"'));
  assert.match(markup,/提前下班人员/);
  const formal=relaxedSummaryHtml({...summary,morningFree:[],afternoonRest:[]},{members:[]});
  assert.deepEqual(rows(formal),[['morning','上午无航班人员（0人）：无'],['afternoon','下午无航班人员（0人）：无'],['half-rest','半休人员（0人）：无']]);
});

test('空表、旧统计与特殊姓名安全显示，不从当前出勤猜归档半休',()=>{
  assert.deepEqual(rows(relaxedSummaryHtml(null,null)),[]);
  const summary={date:'2064-08-24',earlyDepartures:[],afternoonRest:[]};
  assert.deepEqual(rows(relaxedSummaryHtml(summary,{members:[]})),[['morning','上午无航班人员（0人）：无'],['afternoon','下午无航班人员（0人）：无'],['half-rest','半休人员（0人）：无']]);
  const markup=relaxedSummaryHtml({...summary,morningFree:[{memberName:'<甲&乙>'}]},{members:[{name:'<丙>',halfRest:'selected-flights',workFlightNos:['<F1>']}]});
  assert.match(markup,/&lt;甲&amp;乙&gt;/);
  assert.match(markup,/&lt;丙&gt;（勾选航班：&lt;F1&gt;）/);
  assert.doesNotMatch(markup,/<甲|<丙|<F1>/);
});
