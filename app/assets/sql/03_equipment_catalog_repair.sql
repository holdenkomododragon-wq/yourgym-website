-- YourGym shared catalogue and reference-table repair — re-runnable, non-destructive.
-- Review 01_yourgym_shared_photo_database.sql and 02_equipment_catalog_seed.sql first.
-- This migration is a source file only. It is NOT applied by the desktop app.
-- Unknown policies and legacy rows are retained; diagnostics are emitted below.

begin;

create table if not exists public.equipment_catalog (
  id text primary key,
  name text not null,
  body_area text,
  equipment_type text,
  description text,
  instructions text,
  primary_muscles text[] not null default '{}'::text[],
  secondary_muscles text[] not null default '{}'::text[],
  associated_exercises text[] not null default '{}'::text[],
  image_url text,
  image_fallback_url text,
  updated_at timestamptz not null default now(),
  constraint equipment_catalog_name_nonempty check (name is not null and char_length(btrim(name)) between 1 and 160)
);

-- CREATE TABLE IF NOT EXISTS does not repair an older table. Add the missing
-- columns first, then install constraints only when the existing rows permit it.
alter table public.equipment_catalog
  add column if not exists id text,
  add column if not exists name text,
  add column if not exists body_area text,
  add column if not exists equipment_type text,
  add column if not exists description text,
  add column if not exists instructions text,
  add column if not exists primary_muscles text[] default '{}'::text[],
  add column if not exists secondary_muscles text[] default '{}'::text[],
  add column if not exists associated_exercises text[] default '{}'::text[],
  add column if not exists image_url text,
  add column if not exists image_fallback_url text,
  add column if not exists updated_at timestamptz default now();

update public.equipment_catalog set primary_muscles = '{}'::text[] where primary_muscles is null;
update public.equipment_catalog set secondary_muscles = '{}'::text[] where secondary_muscles is null;
update public.equipment_catalog set associated_exercises = '{}'::text[] where associated_exercises is null;
update public.equipment_catalog set updated_at = now() where updated_at is null;
alter table public.equipment_catalog
  alter column primary_muscles set default '{}'::text[],
  alter column primary_muscles set not null,
  alter column secondary_muscles set default '{}'::text[],
  alter column secondary_muscles set not null,
  alter column associated_exercises set default '{}'::text[],
  alter column associated_exercises set not null,
  alter column updated_at set default now(),
  alter column updated_at set not null;

do $$
declare
  has_null_id boolean;
  has_duplicate_id boolean;
  has_invalid_name boolean;
  has_primary_key boolean;
begin
  select exists(select 1 from public.equipment_catalog where id is null) into has_null_id;
  select exists(select 1 from public.equipment_catalog where id is not null group by id having count(*) > 1) into has_duplicate_id;
  select exists(select 1 from public.equipment_catalog where name is null or char_length(btrim(name)) not between 1 and 160) into has_invalid_name;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.equipment_catalog'::regclass and conname = 'equipment_catalog_name_nonempty'
  ) then
    alter table public.equipment_catalog
      add constraint equipment_catalog_name_nonempty
      check (name is not null and char_length(btrim(name)) between 1 and 160) not valid;
  end if;
  if has_invalid_name then
    raise notice 'equipment_catalog has NULL, blank, or overlong names. Existing rows were kept; review them before validating the name constraint.';
  else
    alter table public.equipment_catalog validate constraint equipment_catalog_name_nonempty;
    alter table public.equipment_catalog alter column name set not null;
  end if;

  if has_null_id then
    raise notice 'equipment_catalog contains NULL IDs. Existing rows were kept; resolve them before adding a NOT NULL/unique ID constraint.';
  else
    alter table public.equipment_catalog alter column id set not null;
  end if;
  if has_duplicate_id then
    raise notice 'equipment_catalog contains duplicate IDs. Existing rows were kept; resolve duplicates before adding the unique ID index.';
  elsif not has_null_id then
    create unique index if not exists equipment_catalog_id_unique_idx on public.equipment_catalog (id);
    select exists(select 1 from pg_constraint where conrelid = 'public.equipment_catalog'::regclass and contype = 'p') into has_primary_key;
    if not has_primary_key then
      alter table public.equipment_catalog add constraint equipment_catalog_pkey primary key using index equipment_catalog_id_unique_idx;
    end if;
  end if;
end $$;

create index if not exists equipment_catalog_body_area_idx on public.equipment_catalog (body_area);
create index if not exists equipment_catalog_type_idx on public.equipment_catalog (equipment_type);
create index if not exists equipment_catalog_updated_idx on public.equipment_catalog (updated_at desc);

create table if not exists public.equipment_references (
  id uuid primary key default gen_random_uuid(),
  equipment_id text not null,
  image_url text not null,
  title text,
  creator text,
  license text,
  license_url text,
  source_url text,
  sha256 text,
  approved boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.equipment_references
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists equipment_id text,
  add column if not exists image_url text,
  add column if not exists title text,
  add column if not exists creator text,
  add column if not exists license text,
  add column if not exists license_url text,
  add column if not exists source_url text,
  add column if not exists sha256 text,
  add column if not exists approved boolean default false,
  add column if not exists created_at timestamptz default now(),
  add column if not exists updated_at timestamptz default now();

-- Backfill only missing reference IDs and NULL approval flags. No existing
-- reference or approval choice is promoted to approved.
do $$
declare
  id_type text;
  has_duplicate_id boolean;
  has_primary_key boolean;
begin
  select data_type into id_type
  from information_schema.columns
  where table_schema='public' and table_name='equipment_references' and column_name='id';
  if id_type = 'uuid' then
    update public.equipment_references set id = gen_random_uuid() where id is null;
  elsif id_type = 'text' then
    update public.equipment_references set id = gen_random_uuid()::text where id is null;
  else
    raise notice 'equipment_references.id uses an unexpected type (%). Review this table before adding an ID constraint.', id_type;
  end if;
  update public.equipment_references set approved = false where approved is null;
  update public.equipment_references set created_at = now() where created_at is null;
  update public.equipment_references set updated_at = now() where updated_at is null;

  if id_type in ('uuid','text') and not exists(select 1 from public.equipment_references where id is null) then
    alter table public.equipment_references alter column id set not null;
    select exists(select 1 from public.equipment_references group by id having count(*) > 1) into has_duplicate_id;
    if not has_duplicate_id then
      if id_type = 'uuid' then
        alter table public.equipment_references alter column id set default gen_random_uuid();
      elsif id_type = 'text' then
        alter table public.equipment_references alter column id set default gen_random_uuid()::text;
      end if;
      select exists(select 1 from pg_constraint where conrelid = 'public.equipment_references'::regclass and contype = 'p') into has_primary_key;
      if not has_primary_key then
        create unique index if not exists equipment_references_id_unique_idx on public.equipment_references (id);
        alter table public.equipment_references add constraint equipment_references_pkey primary key using index equipment_references_id_unique_idx;
      end if;
    else
      raise notice 'equipment_references contains duplicate IDs. Rows were kept; resolve duplicates before adding a primary/unique ID constraint.';
    end if;
  end if;
end $$;

update public.equipment_references set approved = false where approved is null;
alter table public.equipment_references
  alter column approved set default false,
  alter column approved set not null,
  alter column created_at set default now(),
  alter column created_at set not null,
  alter column updated_at set default now(),
  alter column updated_at set not null;

do $$
declare
  has_null_equipment_id boolean;
  has_null_image_url boolean;
begin
  select exists(select 1 from public.equipment_references where equipment_id is null) into has_null_equipment_id;
  select exists(select 1 from public.equipment_references where image_url is null) into has_null_image_url;
  if not has_null_equipment_id then
    alter table public.equipment_references alter column equipment_id set not null;
  else
    raise notice 'equipment_references contains NULL equipment_id values. Existing rows were kept; resolve them before enforcing NOT NULL.';
  end if;
  if not has_null_image_url then
    alter table public.equipment_references alter column image_url set not null;
  else
    raise notice 'equipment_references contains NULL image_url values. Existing rows were kept; resolve them before enforcing NOT NULL.';
  end if;
end $$;

-- Add the intended foreign key only when the referenced IDs are usable. NOT
-- VALID preserves legacy orphan rows while checking all future writes.
do $$
declare
  catalog_id_ready boolean;
begin
  select (not exists(select 1 from public.equipment_catalog where id is null)
      and not exists(select 1 from public.equipment_catalog group by id having count(*) > 1))
    into catalog_id_ready;
  if catalog_id_ready and not exists (
    select 1 from pg_constraint c
    where c.conrelid='public.equipment_references'::regclass
      and c.contype='f'
      and pg_get_constraintdef(c.oid) ilike 'FOREIGN KEY (equipment_id) REFERENCES equipment_catalog(id)%'
  ) then
    alter table public.equipment_references
      add constraint equipment_references_equipment_id_catalog_fkey
      foreign key (equipment_id) references public.equipment_catalog(id)
      on delete cascade not valid;
  elsif not catalog_id_ready then
    raise notice 'Skipped equipment_references foreign key: equipment_catalog.id is not yet unique and non-NULL. Review the catalogue diagnostics and rerun.';
  end if;
end $$;

create index if not exists equipment_references_equipment_idx on public.equipment_references (equipment_id);
create index if not exists equipment_references_approved_equipment_idx
  on public.equipment_references (equipment_id, updated_at desc)
  where approved is true and image_url is not null;
create index if not exists equipment_references_url_idx on public.equipment_references (image_url);

do $$
begin
  if not exists (
    select 1 from public.equipment_references
    where equipment_id is not null and image_url is not null
    group by equipment_id, lower(btrim(image_url)) having count(*) > 1
  ) then
    create unique index if not exists equipment_references_equipment_url_unique
      on public.equipment_references (equipment_id, lower(btrim(image_url)))
      where image_url is not null;
  else
    raise notice 'Skipped unique equipment/photo index: duplicate equipment_id + normalized image_url pairs exist. Existing rows were kept; review the duplicate diagnostic and rerun.';
  end if;
end $$;

-- Public read remains allowed for catalogue descriptions. Client write grants
-- are revoked and restrictive RLS policies prevent old permissive policies
-- from re-authorizing writes. Existing unknown policies are not dropped.
alter table public.equipment_catalog enable row level security;
revoke all on table public.equipment_catalog from public, anon, authenticated;
grant select on table public.equipment_catalog to anon, authenticated;
grant all on table public.equipment_catalog to service_role;
drop policy if exists "Public can read equipment catalogue" on public.equipment_catalog;
create policy "Public can read equipment catalogue" on public.equipment_catalog
  for select to anon, authenticated using (true);
drop policy if exists "YourGym prevent public catalogue inserts" on public.equipment_catalog;
create policy "YourGym prevent public catalogue inserts" on public.equipment_catalog as restrictive
  for insert to anon, authenticated with check (false);
drop policy if exists "YourGym prevent public catalogue updates" on public.equipment_catalog;
create policy "YourGym prevent public catalogue updates" on public.equipment_catalog as restrictive
  for update to anon, authenticated using (false) with check (false);
drop policy if exists "YourGym prevent public catalogue deletes" on public.equipment_catalog;
create policy "YourGym prevent public catalogue deletes" on public.equipment_catalog as restrictive
  for delete to anon, authenticated using (false);

alter table public.equipment_references enable row level security;
revoke all on table public.equipment_references from public, anon, authenticated;
grant select on table public.equipment_references to anon, authenticated;
grant all on table public.equipment_references to service_role;
drop policy if exists "Public can read approved equipment references" on public.equipment_references;
create policy "Public can read approved equipment references" on public.equipment_references
  for select to anon, authenticated using (approved is true and image_url is not null);
drop policy if exists "YourGym enforce approved reference reads" on public.equipment_references;
create policy "YourGym enforce approved reference reads" on public.equipment_references as restrictive
  for select to anon, authenticated using (approved is true and image_url is not null);
drop policy if exists "YourGym prevent public reference inserts" on public.equipment_references;
create policy "YourGym prevent public reference inserts" on public.equipment_references as restrictive
  for insert to anon, authenticated with check (false);
drop policy if exists "YourGym prevent public reference updates" on public.equipment_references;
create policy "YourGym prevent public reference updates" on public.equipment_references as restrictive
  for update to anon, authenticated using (false) with check (false);
drop policy if exists "YourGym prevent public reference deletes" on public.equipment_references;
create policy "YourGym prevent public reference deletes" on public.equipment_references as restrictive
  for delete to anon, authenticated using (false);

commit;

-- Read-only diagnostics to run after applying this migration:
-- Existing policies (unknown policies are intentionally preserved):
select schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
from pg_policies
where schemaname='public' and tablename in ('equipment_catalog','equipment_references')
order by tablename, policyname;

-- Missing or duplicate catalogue IDs / invalid machine names:
select id, count(*) as row_count from public.equipment_catalog group by id having id is null or count(*) > 1;
select id, name from public.equipment_catalog where name is null or char_length(btrim(name)) not between 1 and 160;

-- Duplicate reference IDs, duplicate machine/photo pairs, and orphan references:
select id, count(*) as row_count from public.equipment_references group by id having id is null or count(*) > 1;
select equipment_id, lower(btrim(image_url)) as normalized_url, count(*) as row_count
from public.equipment_references where equipment_id is not null and image_url is not null
 group by equipment_id, lower(btrim(image_url)) having count(*) > 1;
select r.id, r.equipment_id from public.equipment_references r
left join public.equipment_catalog c on c.id = r.equipment_id
where r.equipment_id is not null and c.id is null;
