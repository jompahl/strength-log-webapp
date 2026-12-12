begin;
create table if not exists public.reader_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  token_hash text not null unique,
  scopes text[] not null,
  timezone text not null default 'Europe/Stockholm',
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
alter table public.reader_keys enable row level security;
revoke all on public.reader_keys from anon, authenticated;
grant all on public.reader_keys to service_role;
create table if not exists public.integration_sync (
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null,
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  error_code text,
  lease_id uuid,
  lease_until timestamptz,
  primary key(user_id, provider)
);
alter table public.integration_sync enable row level security;
alter table public.integration_sync add column if not exists lease_id uuid;
alter table public.integration_sync add column if not exists lease_until timestamptz;
revoke all on public.integration_sync from anon, authenticated;
grant all on public.integration_sync to service_role;
alter table public.weights add column if not exists measured_at timestamptz;
alter table public.weights add column if not exists provider_id text;
create unique index if not exists weights_provider_id on public.weights(user_id,provider_id) where provider_id is not null;
alter table public.oura_daily add column if not exists steps integer;
alter table public.oura_daily add column if not exists activity_score integer;
commit;

create or replace function public.acquire_health_sync(p_user_id uuid, p_provider text, p_lease_id uuid)
returns boolean language sql set search_path = '' as $$
  with acquired as (
    insert into public.integration_sync(user_id, provider, lease_id, lease_until)
    values(p_user_id, p_provider, p_lease_id, now() + interval '2 minutes')
    on conflict(user_id,provider) do update
      set lease_id=excluded.lease_id, lease_until=excluded.lease_until
      where public.integration_sync.lease_until is null or public.integration_sync.lease_until < now()
    returning 1
  ) select exists(select 1 from acquired);
$$;
revoke all on function public.acquire_health_sync(uuid,text,uuid) from public,anon,authenticated;
grant execute on function public.acquire_health_sync(uuid,text,uuid) to service_role;
