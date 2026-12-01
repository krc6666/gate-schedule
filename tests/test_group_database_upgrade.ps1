param([Parameter(Mandatory)][int]$Port, [Parameter(Mandatory)][string]$FixtureDirectory,
    [Parameter(Mandatory)][string]$FixtureId, [Parameter(Mandatory)][string]$PgBin)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
. (Join-Path $repo 'scripts/upgrade-database.ps1')
$GroupAccounts = $true
$taskBin = $PgBin
Get-ChildItem Env:PG* | ForEach-Object { Remove-Item -LiteralPath ('Env:' + $_.Name) }
$env:PGHOST='127.0.0.1'; $env:PGPORT=[string]$Port; $env:PGUSER='postgres'
$env:PGDATABASE='postgres'; $env:PGSSLMODE='disable'; $env:PGCLIENTENCODING='UTF8'
if ($FixtureId -notmatch '^[a-f0-9]{32}$' -or (Invoke-GateSql "select current_setting('gate.fixture_id',true);") -cne $FixtureId) { throw 'Expected isolated PostgreSQL fixture token.' }
$taskRoot=Join-Path $FixtureDirectory 'checkout'
$taskTemp=Join-Path $FixtureDirectory 'queries'
[void][IO.Directory]::CreateDirectory((Join-Path $taskRoot 'supabase'))
function Assert-GroupUpgrade($condition, [string]$label) {
    if (!$condition) { throw "Failed: $label" }
    Write-Host "Passed: $label"
}
$source=Join-Path $repo 'supabase/202611300001_group_accounts.sql'
$target=Join-Path $taskRoot 'supabase/202611300001_group_accounts.sql'
$sql=[IO.File]::ReadAllText($source)
$before=Get-GateFingerprint
Assert-GroupUpgrade (!(Test-GateUpgrade)) 'legacy database needs group update'
[IO.File]::WriteAllText($target,$sql.Replace("notify pgrst,'reload schema';",'select 1/0;'),$taskUtf8)
try { Invoke-GateUpgrade | Out-Null; throw 'Expected rollback' } catch { if ($_.Exception.Message -notlike '*psql failed*') { throw } }
Assert-GroupUpgrade ((Get-GateFingerprint) -ceq $before -and (Invoke-GateSql "select to_regclass('public.gate_cloud_scopes') is null;") -eq 't') 'failed group update rolls back all schema and data'
[IO.File]::WriteAllText($target,$sql,$taskUtf8)
$result=Invoke-GateUpgrade
Assert-GroupUpgrade ($result.Applied -and $result.Verified -and $result.DataUnchangedAtCheck) 'backup and actual group migration pass'
Assert-GroupUpgrade ((Invoke-GateSql "select count(*)=3 and bool_and(revision=(select revision from public.gate_workspace where singleton)) from public.gate_cloud_scopes;") -eq 't') 'all three scopes migrated with original versions'
$again=Invoke-GateUpgrade
Assert-GroupUpgrade (!$again.Applied -and $again.Verified) 'repeat group update is a no-op'
Invoke-GateSql 'create database gate_restore;'
$env:PGDATABASE='gate_restore'
Invoke-GateSql 'create schema auth; create table auth.users(id uuid primary key,email text); create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid$$; insert into auth.users values(''11111111-1111-4111-8111-111111111111'',''admin@test.invalid'');'
$dump=Join-Path $result.Backup 'public-before.dump'
$list=Join-Path $FixtureDirectory 'restore-list.txt'
$entries=@(Invoke-GatePg 'pg_restore' @('--list',$dump) | Where-Object { $_ -notmatch ' SCHEMA - public ' })
[IO.File]::WriteAllLines($list,[string[]]$entries,$taskUtf8)
Invoke-GatePg 'pg_restore' @('-w','--exit-on-error','--no-owner','--dbname=gate_restore','--use-list',$list,$dump) | Out-Null
Assert-GroupUpgrade ((Get-GateFingerprint) -ceq $before -and !(Test-GateUpgrade)) 'independent restore recovers complete pre-upgrade database'
