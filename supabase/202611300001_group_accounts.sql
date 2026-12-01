-- Apply after workspace.sql and 202611190001_login_approval.sql, in one transaction.
-- Never enroll users automatically. Keep the original full workspace as a migration backup.
begin;
do $$ begin
  if to_regclass('public.gate_accounts') is not null then
    raise exception 'NEWER_ACCOUNT_SCHEMA_INSTALLED: use the account collaboration migration';
  end if;
  if to_regclass('public.gate_workspace') is null or to_regclass('public.gate_admin') is null
    or to_regprocedure('public.gate_read_workspace_session(text)') is null
    or to_regclass('public.autoschedule_workspace') is not null then
    raise exception 'Expected dedicated gate database with existing login approval installed';
  end if;
end $$;
create table if not exists public.gate_group_accounts (
  user_id uuid primary key references auth.users(id) on delete restrict,
  group_id text not null check(group_id in ('A','B'))
);
create table if not exists public.gate_cloud_scopes (
  scope text primary key check(scope in ('A','B','shared')),
  revision bigint not null check(revision>=0),
  document jsonb,
  updated_at timestamptz not null default now(),
  check ((revision=0 and document is null) or (revision>0 and jsonb_typeof(document)='object'))
);
create table if not exists public.gate_account_sessions (
  user_id uuid primary key references auth.users(id) on delete restrict,
  session_id text,
  expires_at timestamptz
);
create table if not exists public.gate_account_login_requests (
  request_id text primary key,
  user_id uuid not null references auth.users(id) on delete restrict,
  requester text not null, holder text not null,
  status text not null check(status in ('pending','approved','rejected','expired','cancelled')),
  expires_at timestamptz not null
);
create unique index if not exists gate_account_one_request on public.gate_account_login_requests(user_id) where status='pending';
alter table public.gate_group_accounts enable row level security;
alter table public.gate_cloud_scopes enable row level security;
alter table public.gate_account_sessions enable row level security;
alter table public.gate_account_login_requests enable row level security;
revoke all on public.gate_group_accounts,public.gate_cloud_scopes,public.gate_account_sessions,public.gate_account_login_requests from public,anon,authenticated;
-- Re-running neither resets split data nor replays the retained legacy snapshot.
do $$ declare w public.gate_workspace%rowtype; k text; d jsonb;
begin
  lock table public.gate_workspace in access exclusive mode;
  if not exists(select 1 from public.gate_cloud_scopes) then
    select * into w from public.gate_workspace where singleton;
    if found then perform public.gate_validate_documents(w.documents); end if;
    foreach k in array array['shared','A','B'] loop
      d:=case when k='shared' then w.documents->'group-workspaces-v1'->'shared'
              else w.documents->'group-workspaces-v1'->'groups'->k end;
      insert into public.gate_cloud_scopes(scope,revision,document) values(k,coalesce(w.revision,0),d);
    end loop;
  elsif (select count(*) from public.gate_cloud_scopes)<>3 then
    raise exception 'INVALID_SCOPE_MIGRATION';
  end if;
end $$;

create or replace function public.gate_allowed_groups() returns text[]
language sql stable security definer set search_path='' as $$
 select case when public.gate_is_admin() then array['A','B']
 else coalesce((select array[group_id] from public.gate_group_accounts where user_id=auth.uid()),array[]::text[]) end;
$$;
create or replace function public.gate_lock_session(p_session text) returns void
language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null or cardinality(public.gate_allowed_groups())=0 then raise exception 'GROUP_FORBIDDEN' using errcode='42501'; end if;
  if p_session is null or char_length(p_session) not between 16 and 200 then raise exception 'SESSION_INVALID'; end if;
  insert into public.gate_account_sessions(user_id) values(auth.uid()) on conflict do nothing;
  perform 1 from public.gate_account_sessions where user_id=auth.uid() for update;
end $$;
create or replace function public.gate_require_session(p_session text) returns void
language plpgsql security definer set search_path='' as $$
begin
  -- Read-only saves do not take the account login mutex: data locks own concurrency.
  if auth.uid() is null or cardinality(public.gate_allowed_groups())=0 then raise exception 'GROUP_FORBIDDEN' using errcode='42501'; end if;
  perform 1 from public.gate_account_sessions where user_id=auth.uid() and session_id=p_session and expires_at>now() for share;
  if not found then raise exception 'SESSION_EXPIRED'; end if;
end $$;
create or replace function public.gate_acquire_session(p_session text) returns void
language plpgsql security definer set search_path='' as $$
declare lease public.gate_account_sessions%rowtype;
begin
  perform public.gate_lock_session(p_session);
  select * into lease from public.gate_account_sessions where user_id=auth.uid();
  if lease.session_id is not null and lease.expires_at>now() and lease.session_id<>p_session then raise exception 'SESSION_ACTIVE'; end if;
  update public.gate_account_sessions set session_id=p_session,expires_at=now()+interval '90 seconds' where user_id=auth.uid();
end $$;
create or replace function public.gate_touch_session(p_session text) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform public.gate_lock_session(p_session);perform public.gate_require_session(p_session);
  update public.gate_account_sessions set expires_at=now()+interval '90 seconds' where user_id=auth.uid();
end $$;
create or replace function public.gate_release_session(p_session text) returns void
language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null then raise exception 'GROUP_FORBIDDEN' using errcode='42501'; end if;
  update public.gate_account_sessions set session_id=null,expires_at=null where user_id=auth.uid() and session_id=p_session;
end $$;
create or replace function public.gate_poll_login(p_session text,p_request text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.gate_account_login_requests%rowtype; lease public.gate_account_sessions%rowtype;
begin
  perform public.gate_lock_session(p_session);
  select * into lease from public.gate_account_sessions where user_id=auth.uid();
  if p_request is null then
    perform public.gate_require_session(p_session);
    select * into r from public.gate_account_login_requests where user_id=auth.uid() and holder=p_session and status='pending';
  else
    select * into r from public.gate_account_login_requests where user_id=auth.uid() and request_id=p_request and requester=p_session;
    if not found then raise exception 'SESSION_REQUEST_INVALID'; end if;
  end if;
  if r.request_id is null then return null; end if;
  if r.status='pending' and (r.expires_at<=now() or lease.session_id is distinct from r.holder or lease.expires_at<=now()) then
    update public.gate_account_login_requests set status='expired' where request_id=r.request_id returning * into r;
  end if;
  return jsonb_build_object('id',r.request_id,'status',r.status);
end $$;
create or replace function public.gate_request_login(p_session text,p_request text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.gate_account_login_requests%rowtype; lease public.gate_account_sessions%rowtype;
begin
  perform public.gate_lock_session(p_session);
  if p_request is null or char_length(p_request) not between 16 and 200 then raise exception 'SESSION_REQUEST_INVALID'; end if;
  select * into r from public.gate_account_login_requests where request_id=p_request;
  if found then
    if r.user_id<>auth.uid() or r.requester<>p_session then raise exception 'SESSION_REQUEST_INVALID'; end if;
    return public.gate_poll_login(p_session,p_request);
  end if;
  select * into lease from public.gate_account_sessions where user_id=auth.uid();
  if lease.session_id is null or lease.expires_at<=now() or lease.session_id=p_session then raise exception 'SESSION_REQUEST_CLOSED'; end if;
  update public.gate_account_login_requests set status='expired' where user_id=auth.uid() and status='pending' and (expires_at<=now() or holder<>lease.session_id);
  if exists(select 1 from public.gate_account_login_requests where user_id=auth.uid() and status='pending') then raise exception 'SESSION_REQUEST_BUSY'; end if;
  insert into public.gate_account_login_requests values(p_request,auth.uid(),p_session,lease.session_id,'pending',now()+interval '60 seconds') returning * into r;
  return jsonb_build_object('id',r.request_id,'status',r.status);
end $$;
create or replace function public.gate_decide_login(p_session text,p_request text,p_allow boolean) returns void
language plpgsql security definer set search_path='' as $$
declare r public.gate_account_login_requests%rowtype;
begin
  perform public.gate_lock_session(p_session);perform public.gate_require_session(p_session);
  select * into r from public.gate_account_login_requests where user_id=auth.uid() and request_id=p_request;
  if not found or r.holder<>p_session or r.status<>'pending' or r.expires_at<=now() or p_allow is null then raise exception 'SESSION_REQUEST_CLOSED'; end if;
  if p_allow then update public.gate_account_sessions set session_id=r.requester,expires_at=now()+interval '90 seconds' where user_id=auth.uid(); end if;
  update public.gate_account_login_requests set status=case when p_allow then 'approved' else 'rejected' end where request_id=p_request;
end $$;
create or replace function public.gate_cancel_login(p_session text,p_request text) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform public.gate_lock_session(p_session);
  update public.gate_account_login_requests set status='cancelled' where user_id=auth.uid() and request_id=p_request and requester=p_session and status='pending';
end $$;

create or replace function public.gate_read_scopes_session(p_session text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare allowed text[]; docs jsonb; versions jsonb; shared jsonb; n integer;
begin
  perform public.gate_require_session(p_session);allowed:=public.gate_allowed_groups();
  -- One SELECT snapshot for data and versions; never stitch different commits.
  select jsonb_object_agg(scope,document),
    jsonb_object_agg(scope,revision),count(document)
    into docs,versions,n from public.gate_cloud_scopes where scope='shared' or scope=any(allowed);
  shared:=docs->'shared';docs:=docs-'shared';
  if n=0 then docs:=null;
  elsif n<>cardinality(allowed)+1 then raise exception 'INVALID_WORKSPACE_SCOPES';
  else docs:=jsonb_build_object('group-workspaces-v1',jsonb_build_object('formatVersion',3,'revision',0,'activeGroupId',allowed[1],'shared',shared,'groups',docs)); end if;
  return jsonb_build_object('admin',public.gate_is_admin(),'groups',to_jsonb(allowed),'versions',versions,'documents',docs);
end $$;

create or replace function public.gate_save_scopes_session(p_session text,p_shared_revision bigint,p_changes jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare allowed text[]; k text; r public.gate_cloud_scopes%rowtype; s public.gate_cloud_scopes%rowtype;
  changes_shared boolean; versions jsonb:='{}'; g jsonb; templates jsonb; sh jsonb;
  -- Transport-only empty sibling lets the existing envelope validator check a
  -- single scope without duplicating its payload or reading the other group.
  empty_group constant jsonb:='{"stateVersion":2,"timeVersion":2,"revision":0,"selectedPlanId":null,"people":[],"plans":{},"flightLibrary":[],"handoffPreferences":[],"migrationReport":[],"configuration":{"roleConfigs":[]},"displayPreferences":{},"balanceSettings":{},"teamLeaderSettings":{},"halfRestSettings":{},"relaxedShiftSettings":{},"dutyRoster":{}}';
begin
  perform public.gate_require_session(p_session);allowed:=public.gate_allowed_groups();
  if p_changes is null or jsonb_typeof(p_changes)<>'object' or p_changes='{}'::jsonb then raise exception 'INVALID_SCOPE_CHANGES' using errcode='22023'; end if;
  for k in select jsonb_object_keys(p_changes) loop
    if not (k=any(allowed) or k='shared' and public.gate_is_admin()) then raise exception 'GROUP_FORBIDDEN' using errcode='42501'; end if;
  end loop;
  changes_shared:=p_changes ? 'shared';
  if changes_shared and not (p_changes ? 'A' and p_changes ? 'B') then raise exception 'SHARED_REQUIRES_ALL_GROUPS' using errcode='22023'; end if;
  -- Fixed lock order: shared, A, B. SHARE permits independent A/B writers.
  if changes_shared then select * into s from public.gate_cloud_scopes where scope='shared' for update;
  else select * into s from public.gate_cloud_scopes where scope='shared' for share; end if;
  if p_shared_revision is null or p_shared_revision<>s.revision then raise exception 'WORKSPACE_CONFLICT: shared' using errcode='40001'; end if;
  sh:=case when changes_shared then p_changes->'shared'->'document' else s.document end;
  foreach k in array array['shared','A','B'] loop
    if not (p_changes ? k) then continue; end if;
    select * into r from public.gate_cloud_scopes where scope=k for update;
    if jsonb_typeof(p_changes->k->'expectedRevision') is distinct from 'number'
      or p_changes->k->>'expectedRevision' !~ '^[0-9]+$'
      or (p_changes->k->>'expectedRevision')::bigint<>r.revision then
      raise exception 'WORKSPACE_CONFLICT: %',k using errcode='40001';
    end if;
    if k<>'shared' then
      g:=p_changes->k->'document';
      perform public.gate_validate_documents(jsonb_build_object('group-workspaces-v1',jsonb_build_object('formatVersion',3,'revision',0,'activeGroupId',k,'shared',sh,'groups',jsonb_build_object('A',empty_group,'B',empty_group)||jsonb_build_object(k,g))));
      select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('flightNo',f->'flightNo','windowStart',f->'windowStart','windowEnd',f->'windowEnd','previousFlightNos',f->'previousFlightNos')) order by ord),'[]') into templates from jsonb_array_elements(g->'flightLibrary') with ordinality as x(f,ord);
      if templates is distinct from sh->'flightTemplates' or coalesce(g->'weeklyFlightPresets','{}') is distinct from sh->'weeklyFlightPresets' then raise exception 'SHARED_TEMPLATE_FORBIDDEN' using errcode='42501'; end if;
    end if;
    update public.gate_cloud_scopes set document=p_changes->k->'document',revision=revision+1,updated_at=now() where scope=k;
    versions:=versions||jsonb_build_object(k,r.revision+1);
  end loop;
  return jsonb_build_object('versions',jsonb_build_object('shared',s.revision+case when changes_shared then 1 else 0 end)||versions);
end $$;
-- Bind an existing Auth user. This grants no Auth administration capability
-- and never silently reassigns an already-authorized account to another group.
create or replace function public.gate_assign_group_account_session(p_session text,p_email text,p_group text) returns void
language plpgsql security definer set search_path='' as $$
declare target uuid; existing text;
begin
  perform public.gate_require_session(p_session);
  if not public.gate_is_admin() then raise exception 'GROUP_FORBIDDEN' using errcode='42501'; end if;
  if p_group is null or p_group not in ('A','B') or p_email is null or char_length(trim(p_email)) not between 3 and 254 then raise exception 'INVALID_GROUP_ACCOUNT' using errcode='22023'; end if;
  select id into strict target from auth.users where lower(email)=lower(trim(p_email));
  if exists(select 1 from public.gate_admin where user_id=target) then raise exception 'ADMIN_ACCOUNT_CANNOT_BE_REASSIGNED' using errcode='22023'; end if;
  insert into public.gate_group_accounts(user_id,group_id) values(target,p_group) on conflict do nothing;
  select group_id into existing from public.gate_group_accounts where user_id=target for update;
  if existing<>p_group then raise exception 'GROUP_ACCOUNT_ALREADY_ASSIGNED' using errcode='40001'; end if;
end $$;
-- Only fixed-search_path, checked RPCs can see or change rows. Old whole-package
-- paths stay closed even to the administrator, including already-open browsers.
revoke all on function public.gate_read_workspace(),public.gate_save_workspace(bigint,jsonb),public.gate_read_workspace_session(text),public.gate_save_workspace_session(text,bigint,jsonb) from public,anon,authenticated;
revoke all on public.gate_workspace from public,anon,authenticated;
revoke all on function public.gate_acquire_session(text),public.gate_touch_session(text),public.gate_release_session(text),public.gate_poll_login(text,text),public.gate_request_login(text,text),public.gate_decide_login(text,text,boolean),public.gate_cancel_login(text,text) from public,anon,authenticated;
grant execute on function public.gate_acquire_session(text),public.gate_touch_session(text),public.gate_release_session(text),public.gate_poll_login(text,text),public.gate_request_login(text,text),public.gate_decide_login(text,text,boolean),public.gate_cancel_login(text,text) to authenticated;
revoke all on function public.gate_allowed_groups(),public.gate_lock_session(text),public.gate_require_session(text),public.gate_read_scopes_session(text),public.gate_save_scopes_session(text,bigint,jsonb),public.gate_assign_group_account_session(text,text,text) from public,anon,authenticated;
grant execute on function public.gate_read_scopes_session(text),public.gate_save_scopes_session(text,bigint,jsonb),public.gate_assign_group_account_session(text,text,text) to authenticated;
notify pgrst,'reload schema';
commit;
