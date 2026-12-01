import {execFileSync} from 'node:child_process';
import {createServer} from 'node:net';
import {mkdir,mkdtemp,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {existsSync} from 'node:fs';

export const repo=fileURLToPath(new URL('../../',import.meta.url));
export const users={admin:'11111111-1111-4111-8111-111111111111',A:'22222222-2222-4222-8222-222222222222',B:'33333333-3333-4333-8333-333333333333'};
export function initialDocuments(){
 return JSON.parse(execFileSync(process.env.GATE_TEST_PYTHON??join(repo,'.venv-local/Scripts/python.exe'),['-X','utf8','-B','-c',
 `import json
from pathlib import Path
from gate_schedule.browser_runtime import BrowserStore
from gate_schedule.group_workspaces import GroupWorkspaces
from tests.test_balance_configuration import configuration
s=BrowserStore();g=GroupWorkspaces(Path('unused'),store=s);g.initialize()
for name in ('A','B'):
 w=g.workbench(name);w.execute(w.snapshot()['revision'],'import-complete-configuration',configuration())
print(json.dumps(s.documents))`],{cwd:repo,encoding:'utf8'}));
}
export async function startPostgres(t,{groupAccounts=true}={}){
 const tools=process.env.GATE_TEST_PG_TOOLS??join(repo,'.tmp/ab-accounts/postgres-tools');
 let bin=process.env.GATE_TEST_PG_BIN??join(tools,'node_modules/@embedded-postgres/windows-x64/native/bin');
 const {default:pg}=await import(pathToFileURL(join(tools,'node_modules/pg/lib/index.js')).href);
 let parent=join(repo,'.tmp/ab-accounts'),mappedDrive;await mkdir(parent,{recursive:true});
 // PostgreSQL's Windows bootstrap cannot use an ACP Chinese data path with a
 // UTF-8 cluster. SUBST is only an ASCII alias to this repo's .tmp, not a copy.
 if(process.platform==='win32'&&/[^\x00-\x7f]/.test(parent)){
   let drive;
   for(const candidate of ['R:','V:','X:','Y:','Z:']){
    if(existsSync(candidate+'\\'))continue;
    try{execFileSync('subst',[candidate,parent],{windowsHide:true,stdio:'pipe'});drive=candidate;break;}catch{}
   }
   if(!drive)throw Error('需要空闲盘符为仓库内PostgreSQL测试目录建立ASCII别名');
   mappedDrive=drive;
   if(bin.startsWith(parent))bin=drive+bin.slice(parent.length);
   parent=drive+'\\';
 }
 const directory=await mkdtemp(join(parent,'postgres-'));
 const socket=createServer();await new Promise(r=>socket.listen(0,'127.0.0.1',r));const port=socket.address().port;await new Promise(r=>socket.close(r));
 const run=(name,args)=>execFileSync(join(bin,name+(process.platform==='win32'?'.exe':'')),args,{cwd:directory,windowsHide:true,encoding:'utf8',env:{...process.env,TEMP:parent,TMP:parent},stdio:name==='pg_ctl'?'ignore':'pipe'});
 let pool,started=false;const connections=[];
 t.after(async()=>{for(const c of connections){try{c.release();}catch{}}await pool?.end();if(started)run('pg_ctl',['-D',join(directory,'data'),'-w','stop','-m','fast']);if(mappedDrive)execFileSync('subst',[mappedDrive,'/D'],{windowsHide:true});});
 run('initdb',['-D',join(directory,'data'),'-U','postgres','-A','trust','--encoding=UTF8','--locale=C']);
 run('pg_ctl',['-D',join(directory,'data'),'-l',join(directory,'server.log'),'-w','start','-o',`-h 127.0.0.1 -p ${port} -F`]);
 started=true;
 pool=new pg.Pool({host:'127.0.0.1',port,user:'postgres',database:'postgres',max:12,statement_timeout:15000});
 await pool.query(`create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key,email text);create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;insert into auth.users values('${users.admin}','admin@test.invalid'),('${users.A}','A@test.invalid'),('${users.B}','B@test.invalid');`);
 for(const name of ['workspace.sql','202611190001_login_approval.sql'])await pool.query(await readFile(join(repo,'supabase',name),'utf8'));
 await pool.query(`insert into public.gate_admin values(true,'${users.admin}')`);
 await pool.query(`select set_config('request.jwt.claim.sub',$1,false)`,[users.admin]);
 const docs=initialDocuments();await pool.query('select public.gate_save_workspace(0,$1::jsonb)',[JSON.stringify(docs)]);
 if(groupAccounts){
  await pool.query(await readFile(join(repo,'supabase/202611300001_group_accounts.sql'),'utf8'));
  await pool.query(`insert into public.gate_group_accounts values('${users.A}','A'),('${users.B}','B')`);
 }
 const connect=async(user)=>{const c=await pool.connect();connections.push(c);await c.query('set role authenticated');await c.query("select set_config('request.jwt.claim.sub',$1,false)",[users[user]]);return c;};
 const rpc=async(c,name,args=[])=>{if(!/^gate_[a-z_]+$/.test(name))throw Error('Invalid test RPC');return (await c.query(`select public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) as value`,args)).rows[0].value;};
 return {pool,connect,rpc,directory,docs,port,bin};
}
