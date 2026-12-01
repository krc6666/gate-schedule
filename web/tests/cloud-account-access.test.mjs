import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFile} from 'node:fs/promises';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

test('账号权限回执拒绝缺失/伪造状态，权限变更可识别',async()=>{
 const bundle=await build({entryPoints:[fileURLToPath(new URL('../src/cloud-accounts.ts',import.meta.url))],bundle:true,write:false,format:'esm'});
 const {parseAccount,sameAccess}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
 const a={id:'person',name:'甲',status:'approved',groupId:'A',requestedGroup:'A',canWrite:false,admin:false};
 assert.deepEqual(parseAccount(a),a);
 for(const patch of [{canWrite:undefined},{status:'other'},{groupId:null},{admin:true}])assert.throws(()=>parseAccount({...a,...patch}));
 assert.equal(sameAccess(a,{...a,name:'改名'}),true);
 for(const patch of [{canWrite:true},{status:'disabled'},{groupId:'B'}])assert.equal(sameAccess(a,{...a,...patch}),false);
});

test('注册审批迁移可移植数据库回归：默认待审、审批只读、撤权、旧接口不能绕过',async t=>{
 const db=new PGlite();t.after(()=>db.close());
 const admin='11111111-1111-4111-8111-111111111111',member='22222222-2222-4222-8222-222222222222';
 await db.exec(`create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb);create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;insert into auth.users values('${admin}','admin@test.invalid','{}'),('${member}','new@test.invalid','{"name":"申请人","requestedGroup":"B"}');`);
 for(const file of ['workspace.sql','202611190001_login_approval.sql','202611300001_group_accounts.sql'])await db.exec(await readFile(new URL('../../supabase/'+file,import.meta.url),'utf8'));
 await db.exec(`insert into public.gate_admin values(true,'${admin}')`);
 const sql=await readFile(new URL('../../supabase/202612010001_account_collaboration.sql',import.meta.url),'utf8');
 await assert.rejects(db.exec(sql.replace("notify pgrst,'reload schema';",'select 1/0;')),/division by zero/);await db.exec('rollback');
 assert.equal((await db.query("select to_regclass('gate_accounts') as t")).rows[0].t,null);
 await db.exec(sql);await db.exec(sql);await db.exec(`set role authenticated;set request.jwt.claim.sub='${member}'`);
 const rpc=async(name,args=[]) => (await db.query(`select public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) as v`,args)).rows[0].v;
 const account=await rpc('gate_account_status');assert.equal(account.status,'pending');assert.equal(account.name,'申请人');assert.equal(account.requestedGroup,'B');assert.equal(account.canWrite,false);
 await assert.rejects(rpc('gate_read_scopes_session',['test-member-session']),/GROUP_FORBIDDEN/);
 await assert.rejects(db.query('select * from gate_accounts'),/permission denied/);
 await assert.rejects(rpc('gate_account_manage',['test-member-session',admin,'disabled','A',true]),/GROUP_FORBIDDEN/);
 await db.exec(`set request.jwt.claim.sub='${admin}'`);await rpc('gate_acquire_session',['test-admin-session']);
 await rpc('gate_account_manage',['test-admin-session',member,'approved','B',false]);
 await db.exec(`set request.jwt.claim.sub='${member}'`);await rpc('gate_acquire_session',['test-member-session']);
 assert.equal((await rpc('gate_read_scopes_session',['test-member-session'])).canWrite,false);
 await assert.rejects(rpc('gate_save_scopes_session',['test-member-session',0,'{}']),/READ_ONLY/);
 await assert.rejects(rpc('gate_save_scopes_unchecked',['test-member-session',0,'{}']),/permission denied/);
 await assert.rejects(rpc('gate_assign_group_account_session',['test-member-session','new@test.invalid','A']),/permission denied/);
 await db.exec(`set request.jwt.claim.sub='${admin}'`);await rpc('gate_account_manage',['test-admin-session',member,'disabled','B',false]);
 await db.exec(`set request.jwt.claim.sub='${member}'`);await assert.rejects(rpc('gate_read_scopes_session',['test-member-session']),/GROUP_FORBIDDEN/);
 await db.exec('reset role;set role anon');await assert.rejects(rpc('gate_account_status'),/permission denied/);
});
