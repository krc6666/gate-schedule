import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const bundle=await build({entryPoints:[fileURLToPath(new URL('../src/duty-statistics.ts',import.meta.url))],bundle:true,write:false,format:'esm',target:'es2022'});
const {dutyReportHtml,statisticsPage}=await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('月度候选消费可用资质、允许同排交换，旧错误安排保留显示供修复',()=>{
  const people=[['a','甲',true,true,true],['b','乙',true,true,true],['c','病假人',true,true,false],['d','无值班资质',false,true,true]]
    .map(([memberId,memberName,dutyQualified,standbyQualified,available])=>({memberId,memberName,dutyQualified,standbyQualified,available,dutyCount:0,standbyCount:0,dutyDates:[],standbyDates:[]}));
  const row={date:'2064-08-24',standbyDate:'2064-08-25',dutyMemberIds:['a',null],standbyMemberIds:['b',null],issues:[],adjusted:false};
  const data={month:'2064-08',people,rows:[row],dutyDifference:0,standbyDifference:0};
  const state={people:people.map(p=>({id:p.memberId,name:p.memberName})),dutyRoster:{dutyMemberIds:['a','b','c'],standbyMemberIds:['a','b','c','d']}};
  const select=(text,slot)=>text.match(new RegExp(`<select[^>]*data-duty-slot="${slot}"[^>]*>(.*?)</select>`))[1];
  let text=dutyReportHtml(data,state);
  assert.match(select(text,'duty-0'),/value="a"/);assert.match(select(text,'duty-0'),/value="b"/);
  assert.doesNotMatch(select(text,'duty-0'),/value="c"|value="d"/);
  assert.match(select(text,'standby-0'),/value="a"/);assert.doesNotMatch(select(text,'standby-0'),/value="c"/);
  assert.match(select(text,'standby-0'),/value="b"/);assert.match(select(text,'standby-0'),/value="d"/);
  row.dutyMemberIds=['c',null];row.issues=['值班：病假人当前病假'];
  text=dutyReportHtml(data,state);
  assert.match(select(text,'duty-0'),/value="c" selected>病假人（需复核）/);
});

test('统计页提供人员资质入口，轮换设置保存不再维护另一份人员勾选',()=>{
  const state={people:[],dutyRoster:{enabled:true,anchorDate:'2064-08-24',dutyMemberIds:[],standbyMemberIds:[],overrides:[]}};
  const text=statisticsPage(state,null,'2064-08-24');
  assert.match(text,/data-go="config">配置人员资质/);
  assert.doesNotMatch(text,/data-duty-qualification=|data-duty-select-all=/);
});
