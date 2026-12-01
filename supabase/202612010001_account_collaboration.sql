-- Dedicated gate project only. Existing accounts retain their group and editing rights.
begin;
do $$ begin
 if to_regclass('public.gate_cloud_scopes') is null or to_regclass('public.autoschedule_workspace') is not null then
  raise exception 'Expected dedicated gate database with group accounts installed';
 end if;
end $$;
create table if not exists public.gate_accounts (
 user_id uuid primary key references auth.users(id) on delete restrict,
 name text not null check(char_length(name) between 1 and 80),
 status text not null default 'pending' check(status in ('pending','approved','disabled')),
 group_id text check(group_id in ('A','B')),
 requested_group text check(requested_group in ('A','B')),
 can_write boolean not null default false,
 check(status<>'approved' or group_id is not null)
);
alter table public.gate_accounts enable row level security;
revoke all on public.gate_accounts from public,anon,authenticated;
insert into public.gate_accounts(user_id,name,status,group_id,requested_group,can_write)
 select g.user_id,coalesce(nullif(split_part(u.email,'@',1),''),'原有账号'),'approved',g.group_id,g.group_id,true
 from public.gate_group_accounts g join auth.users u on u.id=g.user_id on conflict do nothing;

create or replace function public.gate_account_json(p_user uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('id',u.id,'name',coalesce(a.name,split_part(u.email,'@',1),'管理员'),
 'email',u.email,'status',case when ad.user_id is not null then 'approved' else coalesce(a.status,'pending') end,
 'groupId',a.group_id,'requestedGroup',a.requested_group,'canWrite',ad.user_id is not null or coalesce(a.can_write,false),
 'admin',ad.user_id is not null)
 from auth.users u left join public.gate_accounts a on a.user_id=u.id
 left join public.gate_admin ad on ad.user_id=u.id where u.id=p_user;
$$;
create or replace function public.gate_account_status() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 if auth.uid() is null then raise exception 'GROUP_FORBIDDEN' using errcode='42501'; end if;
 insert into public.gate_accounts(user_id,name,requested_group)
 select u.id,left(coalesce(nullif(trim(to_jsonb(u)->'raw_user_meta_data'->>'name'),''),nullif(split_part(u.email,'@',1),''),'新账号'),80),
 case when to_jsonb(u)->'raw_user_meta_data'->>'requestedGroup' in ('A','B') then to_jsonb(u)->'raw_user_meta_data'->>'requestedGroup' end
 from auth.users u where u.id=auth.uid() and not public.gate_is_admin() on conflict do nothing;
 return public.gate_account_json(auth.uid());
end $$;
create or replace function public.gate_account_apply(p_name text,p_group text) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 perform public.gate_account_status();
 if p_name is null or char_length(trim(p_name)) not between 1 and 80 or p_group is null or p_group not in ('A','B') then
  raise exception 'INVALID_ACCOUNT' using errcode='22023';
 end if;
 update public.gate_accounts set name=trim(p_name),requested_group=p_group where user_id=auth.uid() and status='pending';
 return public.gate_account_json(auth.uid());
end $$;
create or replace function public.gate_allowed_groups() returns text[]
language sql stable security definer set search_path='' as $$
 select case when public.gate_is_admin() then array['A','B'] else
 coalesce((select array[group_id] from public.gate_accounts where user_id=auth.uid() and status='approved'),array[]::text[]) end;
$$;
-- Lock the account row through every read/save so permission changes cannot race a save.
create or replace function public.gate_lock_session(p_session text) returns void
language plpgsql security definer set search_path='' as $$
begin
 perform 1 from public.gate_accounts where user_id=auth.uid() for share;
 if auth.uid() is null or cardinality(public.gate_allowed_groups())=0 then raise exception 'GROUP_FORBIDDEN' using errcode='42501'; end if;
 if p_session is null or char_length(p_session) not between 16 and 200 then raise exception 'SESSION_INVALID'; end if;
 insert into public.gate_account_sessions(user_id) values(auth.uid()) on conflict do nothing;
 perform 1 from public.gate_account_sessions where user_id=auth.uid() for update;
end $$;
create or replace function public.gate_require_session(p_session text) returns void
language plpgsql security definer set search_path='' as $$
begin
 perform 1 from public.gate_accounts where user_id=auth.uid() for share;
 if auth.uid() is null or cardinality(public.gate_allowed_groups())=0 then raise exception 'GROUP_FORBIDDEN' using errcode='42501'; end if;
 perform 1 from public.gate_account_sessions where user_id=auth.uid() and session_id=p_session and expires_at>now() for share;
 if not found then raise exception 'SESSION_EXPIRED'; end if;
end $$;
create or replace function public.gate_account_list(p_session text) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 perform public.gate_require_session(p_session);
 if not public.gate_is_admin() then raise exception 'GROUP_FORBIDDEN' using errcode='42501'; end if;
 -- Include verified Auth users who have not logged in since verifying their email.
 return coalesce((select jsonb_agg(public.gate_account_json(u.id) order by u.email) from auth.users u),'[]');
end $$;
create or replace function public.gate_account_manage(p_session text,p_user uuid,p_status text,p_group text,p_write boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 perform public.gate_require_session(p_session);
 if not public.gate_is_admin() then raise exception 'GROUP_FORBIDDEN' using errcode='42501'; end if;
 if exists(select 1 from public.gate_admin where user_id=p_user) then raise exception 'ADMIN_ACCOUNT_CANNOT_BE_REASSIGNED' using errcode='22023'; end if;
 if p_status is null or p_status not in ('pending','approved','disabled') or p_group is null or p_group not in ('A','B') or p_write is null then
  raise exception 'INVALID_ACCOUNT' using errcode='22023'; end if;
 insert into public.gate_accounts(user_id,name) select id,left(coalesce(nullif(split_part(email,'@',1),''),'新账号'),80) from auth.users where id=p_user on conflict do nothing;
 update public.gate_accounts set status=p_status,group_id=p_group,can_write=p_write where user_id=p_user;
 if not found then raise exception 'INVALID_ACCOUNT' using errcode='22023'; end if;
 delete from public.gate_group_accounts where user_id=p_user;
 if p_status='approved' then insert into public.gate_group_accounts values(p_user,p_group); end if;
 update public.gate_account_sessions set session_id=null,expires_at=null where user_id=p_user;
 update public.gate_account_login_requests set status='cancelled' where user_id=p_user and status='pending';
 return public.gate_account_json(p_user);
end $$;
create or replace function public.gate_account_online(p_session text) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 perform public.gate_require_session(p_session);
 return coalesce((select jsonb_agg(public.gate_account_json(s.user_id)-'email' order by s.user_id)
 from public.gate_account_sessions s where s.expires_at>now() and s.session_id is not null
 and (exists(select 1 from public.gate_admin ad where ad.user_id=s.user_id) or exists(select 1 from public.gate_accounts a where a.user_id=s.user_id and a.status='approved'))),'[]');
end $$;
-- Preserve validated scope/CAS implementation behind unexposed internal functions.
do $$ begin
 if to_regprocedure('public.gate_save_scopes_unchecked(text,bigint,jsonb)') is null then
  alter function public.gate_save_scopes_session(text,bigint,jsonb) rename to gate_save_scopes_unchecked;
  alter function public.gate_read_scopes_session(text) rename to gate_read_scopes_unchecked;
 end if;
end $$;
create or replace function public.gate_read_scopes_session(p_session text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a jsonb; result jsonb;
begin
 perform public.gate_require_session(p_session);
 a:=public.gate_account_json(auth.uid());
 result:=public.gate_read_scopes_unchecked(p_session);
 return result||jsonb_build_object('canWrite',a->'canWrite');
end $$;
create or replace function public.gate_save_scopes_session(p_session text,p_shared_revision bigint,p_changes jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 perform public.gate_require_session(p_session);
 if not public.gate_is_admin() and not coalesce((select can_write from public.gate_accounts where user_id=auth.uid()),false) then
  raise exception 'READ_ONLY' using errcode='42501'; end if;
 return public.gate_save_scopes_unchecked(p_session,p_shared_revision,p_changes);
end $$;
-- Superseded binding cannot bypass status/write permissions.
revoke all on function public.gate_assign_group_account_session(text,text,text) from public,anon,authenticated;
revoke all on function public.gate_account_json(uuid),public.gate_save_scopes_unchecked(text,bigint,jsonb),public.gate_read_scopes_unchecked(text),public.gate_account_status(),public.gate_account_apply(text,text),public.gate_account_list(text),public.gate_account_manage(text,uuid,text,text,boolean),public.gate_account_online(text),public.gate_read_scopes_session(text),public.gate_save_scopes_session(text,bigint,jsonb) from public,anon,authenticated;
grant execute on function public.gate_account_status(),public.gate_account_apply(text,text),public.gate_account_list(text),public.gate_account_manage(text,uuid,text,text,boolean),public.gate_account_online(text),public.gate_read_scopes_session(text),public.gate_save_scopes_session(text,bigint,jsonb) to authenticated;
notify pgrst,'reload schema';
commit;
