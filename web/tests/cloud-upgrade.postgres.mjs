import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {startPostgres,repo} from './cloud-postgres-fixture.mjs';

test('实际升级工具：备份、失败全回滚、三行拆分、重复执行及独立恢复',{timeout:120000},async t=>{
 const {pool,port,directory}=await startPostgres(t,{groupAccounts:false});
 const bin=process.env.GATE_TEST_PG_CLIENT_BIN??join(process.env.LOCALAPPDATA,'AutoscheduleDatabaseTools/pgsql/bin');
 const token=randomUUID().replaceAll('-','');
 await pool.query(`alter database postgres set gate.fixture_id='${token}'`);
 const output=execFileSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',join(repo,'tests/test_group_database_upgrade.ps1'),'-Port',String(port),'-FixtureDirectory',directory,'-FixtureId',token,'-PgBin',bin],{cwd:repo,windowsHide:true,encoding:'utf8',timeout:90000});
 console.log(output);
});

test('注册审批升级工具：备份、失败回滚、旧资料及账号保留、重跑与独立恢复',{timeout:120000},async t=>{
 const {pool,port,directory}=await startPostgres(t);
 const bin=process.env.GATE_TEST_PG_CLIENT_BIN??join(process.env.LOCALAPPDATA,'AutoscheduleDatabaseTools/pgsql/bin');
 const token=randomUUID().replaceAll('-','');await pool.query(`alter database postgres set gate.fixture_id='${token}'`);
 console.log(execFileSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',join(repo,'tests/test_account_database_upgrade.ps1'),'-Port',String(port),'-FixtureDirectory',directory,'-FixtureId',token,'-PgBin',bin],{cwd:repo,windowsHide:true,encoding:'utf8',timeout:90000}));
});
