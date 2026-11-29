-- PROPOSAL ONLY: not a CLI-generated migration; never applied to production.
-- Baseline: Koutacode/tracklog-pwa @ 248b2f9ec3f99d654863efd881bb43a8b60e928a.
-- Only new operation-plan tables, indexes, policies, and invoker triggers are created.
-- No existing table, policy, function, grant, authentication or distribution setting changes.
-- Source prerequisite: 20260708094500_tracklog_edge_function_privileged_lockdown.sql
-- grants authenticated USAGE on tracklog_private and EXECUTE on its is_tracklog_admin().
-- The public.is_tracklog_admin() helper has EXECUTE revoked from authenticated there;
-- use the existing private helper without changing either helper's privileges.
-- Live helper definitions/grants must be checked before any separately authorized apply.
-- Plans can be registered only AFTER the actual trip header has synced to the server.
-- This minimal version does not register a dispatch plan before trip start.
--
-- Existing device/trip rows are read only at insertion. No FK is added to those tables:
-- adding RESTRICT/CASCADE would alter existing deletion or account-migration behavior.
-- Historical plans do not follow device ownership changes. Current profile approval is
-- checked on every driver read/insert, so a former owner cannot use the old device.
-- No client UPDATE/DELETE is granted. Cleanup/retention is a separate reviewed design.
-- No subscription, polling, background worker or paid resource is created.

begin;

do $operation_plan_preflight$
begin
  if to_regprocedure('tracklog_private.is_tracklog_admin()') is null then
    raise exception 'Existing private admin helper is required';
  end if;
  if not has_schema_privilege('authenticated', 'tracklog_private', 'USAGE')
     or not has_function_privilege('authenticated', 'tracklog_private.is_tracklog_admin()', 'EXECUTE')
     or not has_table_privilege('authenticated', 'public.device_profiles', 'SELECT')
     or not has_table_privilege('authenticated', 'public.trip_events', 'SELECT')
     or not has_table_privilege('authenticated', 'public.trip_headers', 'SELECT') then
    raise exception 'Existing authenticated read/helper privileges differ from the verified source; stop';
  end if;
end;
$operation_plan_preflight$;

create table public.tracklog_operation_plans (
  id uuid primary key,
  owner_user_id uuid not null,
  device_id text not null check (length(device_id) between 1 and 180),
  trip_id text not null,
  body jsonb not null,
  confirmed_by uuid not null default auth.uid(),
  confirmed_at timestamptz not null default statement_timestamp()
);

-- All indexing is on new tables. No indexes are created on existing trip/profile rows.
create unique index tracklog_operation_plans_owner_device_trip_idx
  on public.tracklog_operation_plans(owner_user_id, device_id, trip_id);
alter table public.tracklog_operation_plans enable row level security;

-- Clear any platform default table grants, including service_role's defaults.
-- The frontend uses the existing authenticated user's JWT, never a service key.
revoke all on table public.tracklog_operation_plans from public, anon, authenticated, service_role;
grant select, insert on table public.tracklog_operation_plans to authenticated;

create policy tracklog_operation_plans_read
on public.tracklog_operation_plans for select to authenticated
using (
  (select auth.uid()) is not null
  and coalesce(((select auth.jwt()) ->> 'is_anonymous')::boolean, false) = false
  and (tracklog_private.is_tracklog_admin() or owner_user_id = (select auth.uid()))
  and exists (
    select 1 from public.device_profiles p
    where p.device_id = tracklog_operation_plans.device_id
      and p.auth_user_id = tracklog_operation_plans.owner_user_id
      and p.approval_status = 'approved'
  )
  and exists (
    select 1 from public.trip_headers t
    where t.trip_id = tracklog_operation_plans.trip_id
      and t.device_id = tracklog_operation_plans.device_id
      and t.owner_user_id = tracklog_operation_plans.owner_user_id
      and t.status = 'active' and t.end_ts is null
  )
);

create policy tracklog_operation_plans_insert
on public.tracklog_operation_plans for insert to authenticated
with check (
  (select auth.uid()) is not null
  and coalesce(((select auth.jwt()) ->> 'is_anonymous')::boolean, false) = false
  and tracklog_private.is_tracklog_admin()
  and confirmed_by = (select auth.uid())
  and exists (
    select 1 from public.device_profiles p
    where p.device_id = tracklog_operation_plans.device_id
      and p.auth_user_id = tracklog_operation_plans.owner_user_id
      and p.approval_status = 'approved'
  )
  and exists (
    select 1 from public.trip_headers t
    where t.trip_id = tracklog_operation_plans.trip_id
      and t.device_id = tracklog_operation_plans.device_id
      and t.owner_user_id = tracklog_operation_plans.owner_user_id
      and t.status = 'active' and t.end_ts is null
  )
);

create function public.tracklog_operation_plan_validate_insert()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog
as $operation_plan_validate$
declare
  v_stop jsonb;
  v_key text;
  v_value numeric;
  v_ids text[] := array[]::text[];
  v_uuid_pattern constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
begin
  if auth.uid() is null
     or coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false)
     or not tracklog_private.is_tracklog_admin() then
    raise exception 'A current non-anonymous administrator is required' using errcode = '42501';
  end if;

  if jsonb_typeof(new.body) is distinct from 'object'
     or octet_length(new.body::text) > 65536
     or new.body - array['id','tripId','serviceNumber','verificationId','confirmedBy','confirmedAt','stops'] <> '{}'::jsonb then
    raise exception 'Invalid plan object' using errcode = '22023';
  end if;
  if jsonb_typeof(new.body -> 'id') is distinct from 'string'
     or new.body ->> 'id' is distinct from new.id::text
     or jsonb_typeof(new.body -> 'tripId') is distinct from 'string'
     or new.body ->> 'tripId' is distinct from new.trip_id
     or new.trip_id !~ v_uuid_pattern
     or jsonb_typeof(new.body -> 'serviceNumber') is distinct from 'string'
     or length(btrim(new.body ->> 'serviceNumber')) not between 1 and 100
     or jsonb_typeof(new.body -> 'stops') is distinct from 'array' then
    raise exception 'Plan identifiers, service number or stops are invalid' using errcode = '22023';
  end if;
  if new.body ? 'verificationId' and (jsonb_typeof(new.body -> 'verificationId') is distinct from 'string' or length(btrim(new.body ->> 'verificationId')) not between 1 and 100) then
    raise exception 'Invalid verification identifier' using errcode = '22023';
  end if;
  if jsonb_array_length(new.body -> 'stops') not between 1 and 30 then
    raise exception 'Plan must contain 1 to 30 stops' using errcode = '22023';
  end if;

  -- The client may omit confirmation fields. The database attributes confirmation
  -- to the current administrator and statement time, not a user-entered identity.
  if new.confirmed_by is distinct from auth.uid()
     or (new.body ? 'confirmedBy' and (
       jsonb_typeof(new.body -> 'confirmedBy') is distinct from 'string'
       or new.body ->> 'confirmedBy' is distinct from auth.uid()::text
     )) then
    raise exception 'Confirmation identity must match the current administrator' using errcode = '42501';
  end if;
  if new.body ? 'confirmedAt' and jsonb_typeof(new.body -> 'confirmedAt') is distinct from 'string' then
    raise exception 'confirmedAt must be omitted or a string; server assigns the actual time' using errcode = '22023';
  end if;
  new.confirmed_at := statement_timestamp();
  new.body := new.body || jsonb_build_object(
    'confirmedBy', new.confirmed_by::text,
    'confirmedAt', to_char(new.confirmed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );

  for v_stop in select value from jsonb_array_elements(new.body -> 'stops')
  loop
    if jsonb_typeof(v_stop) is distinct from 'object'
       or v_stop - array['id','kind','label','scheduledAt','windowStart','windowEnd','lat','lng','radiusM'] <> '{}'::jsonb
       or jsonb_typeof(v_stop -> 'id') is distinct from 'string'
       or coalesce(v_stop ->> 'id', '') !~ v_uuid_pattern
       or jsonb_typeof(v_stop -> 'kind') is distinct from 'string'
       or coalesce(v_stop ->> 'kind', '') not in ('load','unload')
       or jsonb_typeof(v_stop -> 'label') is distinct from 'string'
       or length(btrim(v_stop ->> 'label')) not between 1 and 200 then
      raise exception 'Invalid stop object' using errcode = '22023';
    end if;
    if (v_stop ->> 'id') = any(v_ids) then
      raise exception 'Stop ids must be unique in a plan' using errcode = '22023';
    end if;
    v_ids := array_append(v_ids, v_stop ->> 'id');
    foreach v_key in array array['scheduledAt','windowStart','windowEnd','lat','lng','radiusM']
    loop
      if jsonb_typeof(v_stop -> v_key) is distinct from 'number' then
        raise exception 'Stop numeric field is missing or invalid: %', v_key using errcode = '22023';
      end if;
      v_value := (v_stop ->> v_key)::numeric;
      if v_key in ('scheduledAt','windowStart','windowEnd') and
         (v_value <> trunc(v_value) or v_value < 0 or v_value > 253402300799999) then
        raise exception 'Stop epoch milliseconds are invalid' using errcode = '22023';
      end if;
    end loop;
    if (v_stop ->> 'windowStart')::numeric > (v_stop ->> 'scheduledAt')::numeric
       or (v_stop ->> 'scheduledAt')::numeric > (v_stop ->> 'windowEnd')::numeric
       or (v_stop ->> 'lat')::numeric not between -90 and 90
       or (v_stop ->> 'lng')::numeric not between -180 and 180
       or (v_stop ->> 'radiusM')::numeric < 1
       or (v_stop ->> 'radiusM')::numeric > 1000 then
      raise exception 'Stop window, coordinate or radius is invalid' using errcode = '22023';
    end if;
  end loop;

  if not exists (
    select 1 from public.device_profiles p
    where p.device_id = new.device_id
      and p.auth_user_id = new.owner_user_id
      and p.approval_status = 'approved'
  ) or not exists (
    select 1 from public.trip_headers t
    where t.trip_id = new.trip_id and t.device_id = new.device_id
      and t.owner_user_id = new.owner_user_id
      and t.status = 'active' and t.end_ts is null
  ) then
    raise exception 'An approved matching owner/device and existing synced trip are required' using errcode = '42501';
  end if;
  return new;
end;
$operation_plan_validate$;

revoke all on function public.tracklog_operation_plan_validate_insert() from public, anon, authenticated, service_role;
create trigger tracklog_operation_plan_validate_insert before insert on public.tracklog_operation_plans
for each row execute function public.tracklog_operation_plan_validate_insert();
-- Manual confirmation is an insert-only association between already synced facts.
create table public.tracklog_operation_links (
  plan_id uuid not null references public.tracklog_operation_plans(id),
  pair_id uuid not null,
  stop_id uuid not null,
  start_id text not null,
  end_id text not null,
  start_at timestamptz not null,
  end_at timestamptz not null,
  primary key (plan_id, pair_id),
  unique (plan_id, stop_id),
  unique (plan_id, start_id),
  unique (plan_id, end_id),
  check (start_id <> end_id and start_at <= end_at)
);
alter table public.tracklog_operation_links enable row level security;
revoke all on public.tracklog_operation_links from public, anon, authenticated, service_role;
grant select, insert on public.tracklog_operation_links to authenticated;

-- The parent plan's SELECT policy applies its current approval and active-trip checks.
create policy operation_links_read on public.tracklog_operation_links
for select to authenticated using (
  exists (select 1 from public.tracklog_operation_plans p where p.id = plan_id)
);
create policy operation_links_confirm on public.tracklog_operation_links
for insert to authenticated with check (
  exists (
    select 1 from public.tracklog_operation_plans p
    cross join lateral jsonb_array_elements(p.body->'stops') stop
    join public.trip_events first_event on first_event.id = tracklog_operation_links.start_id
    join public.trip_events last_event on last_event.id = tracklog_operation_links.end_id
    where p.id = tracklog_operation_links.plan_id and p.owner_user_id = (select auth.uid())
      and stop->>'id' = tracklog_operation_links.stop_id::text
      and first_event.trip_id = p.trip_id and last_event.trip_id = p.trip_id
      and first_event.device_id = p.device_id and last_event.device_id = p.device_id
      and first_event.owner_user_id = p.owner_user_id and last_event.owner_user_id = p.owner_user_id
      and first_event.type = (stop->>'kind') || '_start'
      and last_event.type = (stop->>'kind') || '_end'
      and first_event.ts = tracklog_operation_links.start_at and last_event.ts = tracklog_operation_links.end_at
      and first_event.extras->>((stop->>'kind') || 'SessionId') = tracklog_operation_links.pair_id::text
      and last_event.extras->>((stop->>'kind') || 'SessionId') = tracklog_operation_links.pair_id::text
      and not exists (
        select 1 from public.trip_events extra
        where extra.trip_id = p.trip_id and extra.owner_user_id = p.owner_user_id and extra.device_id = p.device_id
          and extra.type in ('load_start','load_end','unload_start','unload_end')
          and extra.extras->>(split_part(extra.type, '_', 1) || 'SessionId') = tracklog_operation_links.pair_id::text
          and extra.id not in (first_event.id, last_event.id)
      )
  )
);
commit;
