param([Parameter(Mandatory)][int]$Port, [Parameter(Mandatory)][string]$FixtureDirectory,
    [Parameter(Mandatory)][string]$FixtureId, [Parameter(Mandatory)][string]$PgBin)
$ErrorActionPreference='Stop'
$repo=Split-Path -Parent $PSScriptRoot
. (Join-Path $repo 'scripts/upgrade-database.ps1')
$AccountCollaboration=$true
$taskBin=$PgBin
Get-ChildItem Env:PG* | ForEach-Object { Remove-Item -LiteralPath ('Env:'+$_.Name) }
$env:PGHOST='127.0.0.1';$env:PGPORT=[string]$Port;$env:PGUSER='postgres'
$env:PGDATABASE='postgres';$env:PGSSLMODE='disable';$env:PGCLIENTENCODING='UTF8'
if ($FixtureId -notmatch '^[a-f0-9]{32}$' -or (Invoke-GateSql "select current_setting('gate.fixture_id',true);") -cne $FixtureId) { throw 'Expected isolated database fixture.' }
$taskRoot=Join-Path $FixtureDirectory 'account-checkout'
$taskTemp=Join-Path $FixtureDirectory 'account-queries'
[void][IO.Directory]::CreateDirectory((Join-Path $taskRoot 'supabase'))
$source=Join-Path $repo 'supabase/202612010001_account_collaboration.sql'
$target=Join-Path $taskRoot 'supabase/202612010001_account_collaboration.sql'
$sql=[IO.File]::ReadAllText($source)
$before=Get-GateFingerprint
if (Test-GateUpgrade) { throw 'Expected pre-upgrade fixture' }
[IO.File]::WriteAllText($target,$sql.Replace("notify pgrst,'reload schema';",'select 1/0;'),$taskUtf8)
try { Invoke-GateUpgrade | Out-Null; throw 'Expected rollback' } catch { if ($_.Exception.Message -notlike '*psql failed*') { throw } }
if ((Get-GateFingerprint) -cne $before -or (Invoke-GateSql "select to_regclass('public.gate_accounts') is null;") -ne 't') { throw 'Failed migration changed data' }
[IO.File]::WriteAllText($target,$sql,$taskUtf8)
$result=Invoke-GateUpgrade
if (!$result.Applied -or !$result.Verified -or !$result.DataUnchangedAtCheck) { throw 'Upgrade verification failed' }
$again=Invoke-GateUpgrade
if ($again.Applied -or !$again.Verified) { throw 'Repeated upgrade must be a no-op' }
Invoke-GateSql 'create database gate_account_restore;'
$env:PGDATABASE='gate_account_restore'
Invoke-GateSql @'
create schema auth;create table auth.users(id uuid primary key,email text);
create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
insert into auth.users values('11111111-1111-4111-8111-111111111111','admin@test.invalid'),('22222222-2222-4222-8222-222222222222','A@test.invalid'),('33333333-3333-4333-8333-333333333333','B@test.invalid');
'@
$dump=Join-Path $result.Backup 'public-before.dump'
$list=Join-Path $FixtureDirectory 'account-restore-list.txt'
$entries=@(Invoke-GatePg 'pg_restore' @('--list',$dump) | Where-Object { $_ -notmatch ' SCHEMA - public ' })
[IO.File]::WriteAllLines($list,[string[]]$entries,$taskUtf8)
Invoke-GatePg 'pg_restore' @('-w','--exit-on-error','--no-owner','--dbname=gate_account_restore','--use-list',$list,$dump) | Out-Null
if ((Get-GateFingerprint) -cne $before -or (Test-GateUpgrade)) { throw 'Independent restore did not recover original database' }
Write-Host 'Passed: backup, rollback, original scope data, old accounts, repeat upgrade, independent restore.'
