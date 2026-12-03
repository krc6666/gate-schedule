import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
const bundle=await build({entryPoints:[fileURLToPath(new URL('../src/work-rules.ts',import.meta.url))],bundle:true,write:false,format:'esm'});
const {workRulesHtml}=await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('通用分担与原岗位设置同处维护，保留正常一次接续，长期当天开关各自显示',()=>{
  const state={flowRuleRoles:['接机','登机'],configuration:{roleConfigs:[]},workRules:{pairs:[],baggage:[],staffingBalanceEnabled:true}};
  const day={workRulesOverride:true,workRules:{pairs:[],baggage:[],staffingBalanceEnabled:false}};
  const before=structuredClone({state,day});
  const markup=workRulesHtml(state,day,null);
  assert.match(markup,/data-staffing-balance[^>]*checked/);
  assert.match(markup,/通用人员分担/);
  assert.match(markup,/一次正常接续/);
  assert.match(markup,/不会仅为多用一个人拆开正常接续/);
  assert.match(markup,/全部航班（旧设置）/);
  assert.match(markup,/data-work-editor="day"[\s\S]*data-staffing-balance(?![^>]*checked)/);
  assert.deepEqual({state,day},before);
  const legacy=workRulesHtml({...state,workRules:{pairs:[],baggage:[]}},null,null);
  assert.match(legacy,/data-staffing-balance/);
  assert.doesNotMatch(legacy,/data-staffing-balance[^>]*checked/);
});

test('航班分担范围多选、空选择、旧全部和当天值分别显示，失效模板选择不丢失',()=>{
  const state={flowRuleRoles:[],configuration:{roleConfigs:[]},flightLibrary:[{flightNo:'CX937'},{flightNo:'MF8683'}],workRules:{pairs:[],baggage:[],staffingBalanceEnabled:true,staffingBalanceFlights:['CX937','KE0166']}};
  const day={workRulesOverride:true,workRules:{pairs:[],baggage:[],staffingBalanceEnabled:true,staffingBalanceFlights:[]}};
  const before=structuredClone({state,day}),markup=workRulesHtml(state,day,null);
  assert.match(markup,/data-staffing-balance-flight="CX937" checked/);
  assert.match(markup,/data-staffing-balance-flight="KE0166" checked/);
  assert.match(markup,/data-staffing-balance-flight="MF8683"\s*\/>/);
  assert.match(markup,/未选择航班/);
  assert.match(markup,/未勾选航班沿原流动接续/);
  assert.deepEqual({state,day},before);
});

test('优先分人与禁止同人独立显示，组合、范围、启停可核对且打开不改输入',()=>{
  const rules={pairs:[],baggage:[],staffingPreferences:[
    {flightNo:'*',firstRole:'督导',secondRole:'接机2',enabled:true},
    {flightNo:'KE*',firstRole:'督导',secondRole:'接机2',enabled:false},
  ]};
  const state={flowRuleRoles:['督导','接机2'],configuration:{roleConfigs:[]},workRules:rules};
  const before=structuredClone(state);
  const markup=workRulesHtml(state,null,null);
  assert.match(markup,/优先分人/);
  assert.match(markup,/缺人允许兼任/);
  assert.match(markup,/data-staffing-rule="0"/);
  assert.match(markup,/data-staffing-rule="1"/);
  assert.match(markup,/data-staffing-enabled[^>]*checked/);
  assert.match(markup,/data-staffing-exception-flight/);
  assert.match(markup,/data-staffing-add-common/);
  assert.deepEqual(state,before);
});

test('旧配置无规则也提供入口，当天独立偏好不被长期覆盖，旧姓名转义',()=>{
  const state={flowRuleRoles:['督导','接机2'],configuration:{roleConfigs:[]},workRules:{pairs:[],baggage:[]}};
  assert.match(workRulesHtml(state,null,null),/data-staffing-add-common/);
  const day={workRulesOverride:true,workRules:{pairs:[],baggage:[],staffingPreferences:[{flightNo:'KE0166',firstRole:'<旧岗>',secondRole:'接机2',enabled:true}]}};
  const markup=workRulesHtml(state,day,null);
  assert.match(markup,/data-work-editor="day"/);
  assert.match(markup,/&lt;旧岗&gt;/);
  assert.doesNotMatch(markup,/<旧岗>/);
});

test('单岗位第二项可留空，摘要和说明明确独立安排，不把空岗位显示为旧引用',()=>{
  const state={flowRuleRoles:['督导','接机2'],configuration:{roleConfigs:[]},workRules:{pairs:[],baggage:[],staffingPreferences:[
    {flightNo:'KE0166',firstRole:'接机2',secondRole:'',enabled:true},
  ]}};
  const markup=workRulesHtml(state,null,null);
  assert.match(markup,/接机2 · 优先独立安排/);
  assert.match(markup,/搭配岗位（可选）/);
  assert.match(markup,/不选：优先独立安排/);
  assert.match(markup,/当前保障时段/);
  assert.doesNotMatch(markup,/接机2 ＋/);
});
