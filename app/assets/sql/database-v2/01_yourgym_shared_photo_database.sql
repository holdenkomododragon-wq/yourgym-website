-- YourGym private user-data foundation. Applied to Supabase project yalrviwgtfpontwivylw on 2026-10-26.
-- Passwords are handled by Supabase Auth in auth.users (bcrypt hashes); this schema deliberately has no password column.

begin;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text,
  display_name text,
  avatar_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint profiles_username_format check (username is null or username ~ '^[A-Za-z0-9_.-]{2,32}$')
);
create unique index if not exists profiles_username_lower_unique
  on public.profiles (lower(username)) where username is not null;
alter table public.profiles enable row level security;
revoke all on table public.profiles from anon, authenticated;
grant select, insert, update on table public.profiles to authenticated;
drop policy if exists "Users can read their own profile" on public.profiles;
create policy "Users can read their own profile" on public.profiles
  for select to authenticated using ((select auth.uid()) = id);
drop policy if exists "Users can create their own profile" on public.profiles;
create policy "Users can create their own profile" on public.profiles
  for insert to authenticated with check ((select auth.uid()) = id);
drop policy if exists "Users can update their own profile" on public.profiles;
create policy "Users can update their own profile" on public.profiles
  for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

create or replace function public.handle_new_user_profile()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  raw_username text;
  raw_display_name text;
begin
  raw_username := nullif(btrim(coalesce(new.raw_user_meta_data ->> 'username', '')), '');
  if raw_username is not null and raw_username !~ '^[A-Za-z0-9_.-]{2,32}$' then raw_username := null; end if;
  raw_display_name := nullif(btrim(coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name', '')), '');
  begin
    insert into public.profiles(id, username, display_name)
      values (new.id, raw_username, raw_display_name) on conflict (id) do nothing;
  exception when unique_violation then
    insert into public.profiles(id, username, display_name)
      values (new.id, null, raw_display_name) on conflict (id) do nothing;
  end;
  return new;
end;
$$;
revoke all on function public.handle_new_user_profile() from public, anon, authenticated;
drop trigger if exists on_auth_user_created_profile on auth.users;
create trigger on_auth_user_created_profile after insert on auth.users
  for each row execute function public.handle_new_user_profile();
insert into public.profiles(id) select u.id from auth.users u on conflict (id) do nothing;

create table if not exists public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  settings jsonb not null default '{}'::jsonb check (jsonb_typeof(settings) = 'object'),
  updated_at timestamptz not null default now()
);
alter table public.user_settings enable row level security;
revoke all on table public.user_settings from anon, authenticated;
grant select, insert, update, delete on table public.user_settings to authenticated;
drop policy if exists "Users manage their own settings" on public.user_settings;
create policy "Users manage their own settings" on public.user_settings for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

create table if not exists public.saved_workouts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  workout_data jsonb not null default '{}'::jsonb check (jsonb_typeof(workout_data) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists saved_workouts_user_updated_idx on public.saved_workouts(user_id, updated_at desc);
alter table public.saved_workouts enable row level security;
revoke all on table public.saved_workouts from anon, authenticated;
grant select, insert, update, delete on table public.saved_workouts to authenticated;
drop policy if exists "Users manage their own saved workouts" on public.saved_workouts;
create policy "Users manage their own saved workouts" on public.saved_workouts for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

create table if not exists public.saved_equipment (
  user_id uuid not null references auth.users(id) on delete cascade,
  equipment_id text not null check (char_length(btrim(equipment_id)) between 1 and 120),
  equipment_data jsonb not null default '{}'::jsonb check (jsonb_typeof(equipment_data) = 'object'),
  updated_at timestamptz not null default now(),
  primary key (user_id, equipment_id)
);
alter table public.saved_equipment enable row level security;
revoke all on table public.saved_equipment from anon, authenticated;
grant select, insert, update, delete on table public.saved_equipment to authenticated;
drop policy if exists "Users manage their own saved equipment" on public.saved_equipment;
create policy "Users manage their own saved equipment" on public.saved_equipment for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- Client users can view only their own billing status. Only trusted server/webhook code should write billing fields.
create table if not exists public.billing_subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  stripe_customer_id text unique,
  stripe_subscription_id text unique,
  status text not null default 'inactive'
    check (status in ('inactive','trialing','active','past_due','canceled','unpaid','incomplete','incomplete_expired','paused')),
  price_id text,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.billing_subscriptions enable row level security;
revoke all on table public.billing_subscriptions from anon, authenticated;
grant select on table public.billing_subscriptions to authenticated;
grant all on table public.billing_subscriptions to service_role;
drop policy if exists "Users can read their own subscription status" on public.billing_subscriptions;
create policy "Users can read their own subscription status" on public.billing_subscriptions for select to authenticated
  using ((select auth.uid()) = user_id);

commit;
