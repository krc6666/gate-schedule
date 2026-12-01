import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startPostgres} from './cloud-postgres-fixture.mjs';

test('真实PostgreSQL多连接：A/B并行与管理员/员工同组撞车，锁后CAS无覆盖',{timeout:120000},async t=>{
 const {pool,connect,rpc,directory}=await startPostgres(t);
 const clients={};for(const name of ['admin','A','B']){clients[name]=await connect(name);await rpc(clients[name],'gate_acquire_session',['test-session-for-'+name]);}
 const read=name=>rpc(clients[name],'gate_read_scopes_session',['test-session-for-'+name]);
 const change=(read,group,label)=>({[group]:{expectedRevision:read.versions[group],document:{...read.documents['group-workspaces-v1'].groups[group],testMarker:label}}});
 const save=(name,r,changes)=>rpc(clients[name],'gate_save_scopes_session',['test-session-for-'+name,r.versions.shared,JSON.stringify(changes)]);
 // Audit actual row UPDATEs, not just the final JSON. An A write must never touch B.
 await pool.query(`create table public.test_scope_audit(scope text);create function public.test_scope_audit() returns trigger language plpgsql as $$begin insert into public.test_scope_audit values(new.scope);return new;end$$;create trigger test_scope_audit after update on public.gate_cloud_scopes for each row execute function public.test_scope_audit();`);
 await t.test('A事务尚未提交时B仍可完成自己的保存，互不触碰对方行',async()=>{
   const a=await read('A'),b=await read('B');await clients.A.query('begin');
   await save('A',a,change(a,'A','A-concurrent'));
   await clients.B.query("set statement_timeout='2000ms'");await save('B',b,change(b,'B','B-concurrent'));
   await clients.A.query('commit');
   const final=await read('admin');assert.equal(final.documents['group-workspaces-v1'].groups.A.testMarker,'A-concurrent');assert.equal(final.documents['group-workspaces-v1'].groups.B.testMarker,'B-concurrent');
   assert.deepEqual((await pool.query('select scope from public.test_scope_audit order by scope')).rows,[{scope:'A'},{scope:'B'}]);
 });
 for(const [winner,loser] of [['admin','A'],['A','admin']])await t.test(`${winner}先保存：${loser}真实等待行锁后必须40001，不能覆盖`,async()=>{
   const r=await read('admin');await clients[winner].query('begin');
   await save(winner,r,change(r,'A',winner+'-winner'));
   let rejected=false;
   const blocked=save(loser,r,change(r,'A',loser+'-stale')).then(()=>({success:true}),e=>{rejected=true;return e;});
   const until=Date.now()+3000;let waiting=false;while(Date.now()<until){waiting=(await pool.query("select exists(select 1 from pg_stat_activity where wait_event_type='Lock' and query like '%gate_save_scopes_session%') as yes")).rows[0].yes;if(waiting)break;await new Promise(r=>setTimeout(r,20));}
   assert.equal(waiting,true,'第二连接确实与未提交事务撞车');assert.equal(rejected,false);
   await clients[winner].query('commit');const error=await blocked;assert.equal(error.code,'40001');assert.match(error.message,/WORKSPACE_CONFLICT/);
   assert.equal((await read('admin')).documents['group-workspaces-v1'].groups.A.testMarker,winner+'-winner');
 });
 await t.test('同时提交20轮，每轮同组只能一方成功，另一方保留冲突',async()=>{
   for(let i=0;i<20;i++){
     const r=await read('admin');const results=await Promise.allSettled([save('admin',r,change(r,'A','race-admin-'+i)),save('A',r,change(r,'A','race-A-'+i))]);
     assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.code,'40001');
     const final=await read('admin');assert.equal(final.versions.A,r.versions.A+1);assert.equal(final.versions.B,r.versions.B);
   }
 });
 await t.test('管理员多组保存一组过期则全部回滚，其他组与共用资料保持',async()=>{
   const r=await read('admin');const changes={...change(r,'A','must-rollback'),...change(r,'B','must-rollback')};changes.B.expectedRevision--;
   await assert.rejects(save('admin',r,changes),e=>e.code==='40001');assert.deepEqual(await read('admin'),r);
   await assert.rejects(save('A',r,change(r,'B','forbidden')),e=>e.code==='42501');assert.deepEqual(await read('admin'),r);
 });
 console.log('真实PostgreSQL 17.10并发、阻塞证据及数据保留全部通过；'+directory);
});
