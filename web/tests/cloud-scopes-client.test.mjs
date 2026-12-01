import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
const bundle=await build({entryPoints:[fileURLToPath(new URL('../src/cloud-scopes.ts',import.meta.url))],bundle:true,write:false,format:'esm'});
const {CloudScopes}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const docs=()=>({'group-workspaces-v1':{groups:{A:{people:['甲'],revision:0},B:{people:['乙'],revision:0}},shared:{flightTemplates:[]}}});

test('只读账号不能通过范围上传器绕过页面直接保存',async()=>{
 let uploads=0;const original=docs();
 const viewer=new CloudScopes({admin:false,canWrite:false,groups:['A'],versions:{A:1,shared:1},documents:original},async()=>{uploads++;return {};});
 original['group-workspaces-v1'].groups.A.people=['越权修改'];
 await assert.rejects(viewer.save(original),/只能查看/);assert.equal(uploads,0);
});
test('管理员仅改A也只传A，scope版本与B的并发更新互不影响；过期拒绝不更新本地基线',async()=>{
 const original=docs(),writes=[];let fail=false;
 const scopes=new CloudScopes({admin:true,groups:['A','B'],versions:{A:4,B:8,shared:2},documents:original},async(s,c)=>{writes.push(structuredClone(c));assert.equal(s,2);if(fail)throw Error('版本冲突');return {shared:s,...Object.fromEntries(Object.entries(c).map(([k,v])=>[k,v.expectedRevision+1]))};});
 let current=docs();current['group-workspaces-v1'].groups.A.people=['新甲'];await scopes.save(current);
 assert.deepEqual(Object.keys(writes[0]),['A']);assert.equal(writes[0].A.expectedRevision,4);
 current['group-workspaces-v1'].groups.B.people=['新乙'];await scopes.save(current);assert.deepEqual(Object.keys(writes[1]),['B']);assert.equal(writes[1].B.expectedRevision,8);
 current['group-workspaces-v1'].groups.A.people=['再次修改'];fail=true;await assert.rejects(scopes.save(current),/版本冲突/);await assert.rejects(scopes.save(current),/版本冲突/);assert.equal(writes[2].A.expectedRevision,writes[3].A.expectedRevision);
});
test('普通账号只有本组变更集；共用变更拒绝；管理员共用变更必须带两组CAS',async()=>{
 const original=docs(),calls=[];
 const upload=async(s,c)=>{calls.push(c);return {shared:s+Number('shared'in c),...Object.fromEntries(Object.entries(c).map(([k,v])=>[k,v.expectedRevision+1]))};};
 const ordinary=new CloudScopes({admin:false,groups:['A'],versions:{A:1,shared:1},documents:original},upload);
 const current=docs();current['group-workspaces-v1'].groups.A.people=['改甲'];await ordinary.save(current);assert.deepEqual(Object.keys(calls[0]),['A']);
 current['group-workspaces-v1'].shared.flightTemplates=['新模板'];await assert.rejects(ordinary.save(current),/管理员/);
 const admin=new CloudScopes({admin:true,groups:['A','B'],versions:{A:1,B:1,shared:1},documents:original},upload);await admin.save(current);assert.deepEqual(Object.keys(calls[1]).sort(),['A','B','shared']);
});
test('错误/迟到回执不能伪造成功；JSON键顺序变化不误上传',async()=>{
 const original=docs();let writes=0;
 const scopes=new CloudScopes({admin:true,groups:['A','B'],versions:{A:1,B:1,shared:1},documents:original},async()=>{writes++;return {A:999,shared:1};});
 await scopes.save({'group-workspaces-v1':{shared:{flightTemplates:[]},groups:{B:{revision:0,people:['乙']},A:{revision:0,people:['甲']}}}});assert.equal(writes,0);
 original['group-workspaces-v1'].groups.A.people=['新'];await assert.rejects(scopes.save(original),/回执无效/);
});
