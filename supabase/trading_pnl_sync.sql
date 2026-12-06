begin;

alter table public.bloom_user_data add column pnl_accounts jsonb not null default '{}';
alter table public.wealth_profiles add column sync_revision bigint not null default 0;

-- The existing Trade snapshot is canonical. An empty map baselines all existing entries.
create function public.wbb_pnl_target()
returns table(profile_id uuid, account_id text)
language sql stable security invoker set search_path = ''
as $$
  select w.id, a->>'historyId'
  from public.wealth_profiles w
  cross join lateral jsonb_array_elements(w.assets) a
  where w.owner_id = (select auth.uid())
    and a->>'type' = 'Asset' and a->>'currency' = 'USD'
    and a->>'name' ~* '(ibkr|interactive brokers)'
    and coalesce(a->>'historyId','') <> ''
  order by (lower(trim(w.name)) = 'my wealth') desc, w.id,
    (a->>'name' ~* 'cash') desc, lower(a->>'name'), a->>'historyId'
  limit 1
$$;

create function public.wbb_pnl_prepare()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  old_entries jsonb := '[]';
  old_accounts jsonb := '{}';
  entry jsonb;
  entry_id text;
  target record;
  historical_count integer;
  booked_count integer;
  historical_total numeric;
begin
  if tg_op = 'UPDATE' then
    old_entries := coalesce(old.data->'entries','[]');
    old_accounts := old.pnl_accounts;
  end if;
  new.updated_at := clock_timestamp();
  new.pnl_accounts := old_accounts;
  if coalesce(new.data->'entries','[]') = old_entries then return new; end if;
  if current_setting('wbb.trade_write',true) is distinct from 'on' then
    raise exception 'Reload WBB Trade to update Trading P&L.';
  end if;
  if jsonb_typeof(new.data->'entries') is distinct from 'array'
    or exists (
      select 1 from jsonb_array_elements(new.data->'entries') e
      where coalesce(e->>'id','') = '' or jsonb_typeof(e->'amount') is distinct from 'number'
        or coalesce(e->>'date','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        or to_char((e->>'date')::date, 'YYYY-MM-DD') is distinct from e->>'date'
        or jsonb_typeof(e->'category') is distinct from 'string'
    )
    or exists (select 1 from jsonb_array_elements(new.data->'entries') e
      group by e->>'id' having count(*) > 1) then
    raise exception 'Invalid or duplicate P&L entry.';
  end if;
  select * into target from public.wbb_pnl_target();
  new.pnl_accounts := '{}';
  for entry in select value from jsonb_array_elements(new.data->'entries') loop
    entry_id := entry->>'id';
    if old_accounts ? entry_id then
      new.pnl_accounts := new.pnl_accounts || jsonb_build_object(entry_id, old_accounts->entry_id);
    elsif target.profile_id is not null and entry->'pnlStatsOnly' is distinct from 'true'::jsonb
      and not exists(select 1 from jsonb_array_elements(old_entries) e where e->>'id' = entry_id) then
      -- Preserve any historical amount represented by a daily-total replacement.
      select count(*) filter(where not (old_accounts ? (e->>'id'))),
        count(*) filter(where old_accounts ? (e->>'id')),
        coalesce(sum(round((e->>'amount')::numeric,2)) filter(where not (old_accounts ? (e->>'id'))),0)
      into historical_count,booked_count,historical_total
      from jsonb_array_elements(old_entries) e
      where jsonb_typeof(entry->'pnlReplaces')='array' and (entry->'pnlReplaces') ? (e->>'id')
        and e->>'date'=entry->>'date'
        and not exists(select 1 from jsonb_array_elements(new.data->'entries') active where active->>'id'=e->>'id');
      if historical_count=0 or booked_count>0 then
        new.pnl_accounts := new.pnl_accounts || jsonb_build_object(entry_id,
          jsonb_build_object('profile',target.profile_id,'asset',target.account_id,'baseline',historical_total));
      end if;
    end if;
  end loop;
  return new;
end $$;

create function public.wbb_pnl_apply()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  old_entries jsonb := '[]';
  old_accounts jsonb := '{}';
  adjustment record;
  profile public.wealth_profiles%rowtype;
  account_index integer;
  account jsonb;
begin
  if tg_op = 'UPDATE' then
    old_entries := coalesce(old.data->'entries','[]');
    old_accounts := old.pnl_accounts;
  end if;
  if coalesce(new.data->'entries','[]') = old_entries then return null; end if;
  for adjustment in
    with effects as (
      select new.pnl_accounts->(e->>'id') as target, round((e->>'amount')::numeric,2) - coalesce((new.pnl_accounts->(e->>'id')->>'baseline')::numeric,0) as amount
        from jsonb_array_elements(new.data->'entries') e
      union all
      select old_accounts->(e->>'id'), -round((e->>'amount')::numeric,2) + coalesce((old_accounts->(e->>'id')->>'baseline')::numeric,0)
        from jsonb_array_elements(old_entries) e
    )
    select target->>'profile' as profile_id, target->>'asset' as account_id, sum(amount) as delta
    from effects where target is not null
    group by 1,2 having sum(amount) <> 0 order by 1,2
  loop
    select * into profile from public.wealth_profiles w
      where w.id = adjustment.profile_id::uuid and w.owner_id = new.user_id for update;
    if not found then raise exception 'The linked Wealth profile is unavailable.'; end if;
    select (n-1)::integer, a into account_index, account
      from jsonb_array_elements(profile.assets) with ordinality as entries(a,n)
      where a->>'historyId' = adjustment.account_id and a->>'type' = 'Asset' and a->>'currency' = 'USD';
    if not found then raise exception 'The linked USD IBKR account is unavailable.'; end if;
    perform set_config('wbb.wealth_write','on',true);
    update public.wealth_profiles
      set assets = jsonb_set(assets,array[account_index::text,'amount'],
         to_jsonb(round((account->>'amount')::numeric + adjustment.delta,2)))
      where id = profile.id;
  end loop;
  return null;
end $$;

create trigger wbb_pnl_prepare before insert or update on public.bloom_user_data
for each row execute function public.wbb_pnl_prepare();
create trigger wbb_pnl_apply after insert or update on public.bloom_user_data
for each row execute function public.wbb_pnl_apply();

create function public.wbb_wealth_revision()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  if (select auth.uid()) is not null and old.assets is distinct from new.assets
    and current_setting('wbb.wealth_write',true) is distinct from 'on' then
    raise exception 'Reload WBB Wealth to update account balances.';
  end if;
  new.sync_revision := old.sync_revision + 1;
  return new;
end $$;
create trigger wbb_wealth_revision before update on public.wealth_profiles
for each row execute function public.wbb_wealth_revision();

create function public.wbb_trade_save(snapshot jsonb, expected_version timestamptz)
returns timestamptz language plpgsql security invoker set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  version timestamptz;
begin
  if uid is null then raise exception 'Sign in to save P&L.'; end if;
  perform set_config('wbb.trade_write','on',true);
  if expected_version is null then
    insert into public.bloom_user_data(user_id,data,updated_at)
      values(uid,snapshot,clock_timestamp()) on conflict(user_id) do nothing
      returning updated_at into version;
  else
    update public.bloom_user_data set data=snapshot, updated_at=clock_timestamp()
      where user_id=uid and updated_at=expected_version returning updated_at into version;
  end if;
  if version is null then raise exception 'Cloud data changed. Reload before saving again.'; end if;
  return version;
end $$;

create function public.wbb_wealth_save(profile_id uuid, expected_revision bigint, snapshot jsonb)
returns bigint language plpgsql security invoker set search_path = ''
as $$
declare revision bigint;
begin
  perform set_config('wbb.wealth_write','on',true);
  update public.wealth_profiles w set
    name=snapshot->>'name', rate=(snapshot->>'rate')::numeric, assets=snapshot->'assets',
    expenses=snapshot->'expenses', wealth_history=snapshot->'wealth_history'
  where w.id=profile_id and w.owner_id=(select auth.uid()) and w.sync_revision=expected_revision
  returning sync_revision into revision;
  if revision is null then raise exception 'Cloud data changed. Reload before saving again.'; end if;
  return revision;
end $$;

create function public.wbb_wealth_pnl(profile_id uuid, entry_id text, expected jsonb, replacement jsonb)
returns void language plpgsql security invoker set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  snapshot jsonb;
  current_entry jsonb;
  entries jsonb;
  version timestamptz;
begin
  if not exists(select 1 from public.wbb_pnl_target() t where t.profile_id=wbb_wealth_pnl.profile_id) then
    raise exception 'This profile is not linked to your USD IBKR P&L.';
  end if;
  select data,updated_at into snapshot,version from public.bloom_user_data where user_id=uid for update;
  snapshot := coalesce(snapshot,'{"entries":[],"categories":["Stocks","Options"],"bg":"#ffdce9","calendar":"#ffffff","stickers":{}}');
  entries := snapshot->'entries';
  select e into current_entry from jsonb_array_elements(entries) e where e->>'id'=entry_id;
  if current_entry is not distinct from replacement then return; end if;
  if current_entry is distinct from expected then raise exception 'P&L changed. Reload and try again.'; end if;
  if replacement is not null and exists(select 1 from jsonb_array_elements(entries) e
    where e->>'date'=replacement->>'date' and e->>'id'<>entry_id and coalesce(e->>'ticker','')=''
    and (current_entry is null or current_entry->>'date' is distinct from replacement->>'date')) then
    raise exception 'This date already has a daily P&L entry. Edit the existing record.';
  end if;
  if replacement is not null and replacement->>'id' is distinct from entry_id then
    raise exception 'Invalid P&L entry ID.';
  end if;
  select coalesce(jsonb_agg(case when e->>'id'=entry_id then replacement else e end order by n),'[]')
    into entries from jsonb_array_elements(entries) with ordinality as z(e,n)
    where replacement is not null or e->>'id'<>entry_id;
  if current_entry is null and replacement is not null then entries := entries || jsonb_build_array(replacement); end if;
  perform public.wbb_trade_save(jsonb_set(snapshot,'{entries}',entries),version);
end $$;

revoke execute on function public.wbb_pnl_prepare(), public.wbb_pnl_apply(), public.wbb_wealth_revision() from public, anon, authenticated;
revoke execute on function public.wbb_trade_save(jsonb,timestamptz), public.wbb_wealth_save(uuid,bigint,jsonb), public.wbb_wealth_pnl(uuid,text,jsonb,jsonb), public.wbb_pnl_target() from public, anon;
grant execute on function public.wbb_trade_save(jsonb,timestamptz), public.wbb_wealth_save(uuid,bigint,jsonb), public.wbb_wealth_pnl(uuid,text,jsonb,jsonb), public.wbb_pnl_target() to authenticated;

commit;
