-- Review candidate; not applied. Apply only after comparing the live trigger and policies
-- to the original operation plan baseline. No existing grants or admin policies are widened.
begin;
create or replace function public.tracklog_operation_plan_validate_insert()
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
     or (not tracklog_private.is_tracklog_admin() and new.owner_user_id is distinct from auth.uid()) then
    raise exception 'Sign in as the trip owner or as a current administrator' using errcode = '42501';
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

create policy tracklog_operation_plans_owner_insert
on public.tracklog_operation_plans for insert to authenticated
with check (
  (select auth.uid()) is not null
  and not coalesce(((select auth.jwt()) ->> 'is_anonymous')::boolean, false)
  and owner_user_id = (select auth.uid())
  and confirmed_by = (select auth.uid())
  and exists (
    select 1 from public.device_profiles p
    where p.device_id = tracklog_operation_plans.device_id
      and p.auth_user_id = (select auth.uid())
      and p.approval_status = 'approved'
      and p.latest_trip_id = tracklog_operation_plans.trip_id
  )
  and exists (
    select 1 from public.trip_headers t
    where t.trip_id = tracklog_operation_plans.trip_id
      and t.device_id = tracklog_operation_plans.device_id
      and t.owner_user_id = (select auth.uid())
      and t.status = 'active' and t.end_ts is null
  )
);
commit;
