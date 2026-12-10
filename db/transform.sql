-- Transform staged Open Library JSON into the clean catalog tables.
-- Safe to re-run: it rebuilds the catalog from staging.
\set ON_ERROR_STOP 1

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function ol_text(j jsonb) returns text
language sql immutable parallel safe as $$
  -- OL text fields are either "plain" or {"type": "/type/text", "value": "..."}
  select nullif(btrim(case jsonb_typeof(j)
    when 'string' then j #>> '{}'
    when 'object' then j ->> 'value'
    else null end), '')
$$;

create or replace function ol_text_array(j jsonb, max_items int default 100) returns text[]
language sql immutable parallel safe as $$
  select coalesce(array_agg(distinct v) filter (where v is not null), '{}')
  from (
    select nullif(btrim(e #>> '{}'), '') as v
    from jsonb_array_elements(case when jsonb_typeof(j) = 'array' then j else '[]'::jsonb end) e
    where jsonb_typeof(e) = 'string'
    limit max_items
  ) s
$$;

create or replace function ol_first_id(j jsonb) returns integer
language sql immutable parallel safe as $$
  -- first positive numeric id from a covers/photos array (OL uses -1 as a placeholder)
  select (e #>> '{}')::integer
  from jsonb_array_elements(case when jsonb_typeof(j) = 'array' then j else '[]'::jsonb end) e
  where jsonb_typeof(e) = 'number' and (e #>> '{}')::numeric > 0 and (e #>> '{}')::numeric < 2147483647
  limit 1
$$;

create or replace function ol_year(t text) returns integer
language sql immutable parallel safe as $$
  select case when y between 1000 and extract(year from now())::int + 2 then y end
  from (select (substring(t from '(\d{4})'))::int as y) s
$$;

create or replace function isbn_clean(t text) returns text
language sql immutable parallel safe as $$
  select nullif(upper(regexp_replace(t, '[^0-9Xx]', '', 'g')), '')
$$;

create or replace function isbn10_to_13(isbn10 text) returns text
language plpgsql immutable parallel safe as $$
declare
  core text;
  total int := 0;
  i int;
begin
  if isbn10 is null or isbn10 !~ '^\d{9}[\dX]$' then return null; end if;
  core := '978' || substr(isbn10, 1, 9);
  for i in 1..12 loop
    total := total + substr(core, i, 1)::int * (case when i % 2 = 0 then 3 else 1 end);
  end loop;
  return core || ((10 - total % 10) % 10)::text;
end
$$;

-- ---------------------------------------------------------------------------
-- Rebuild
-- ---------------------------------------------------------------------------
truncate subjects, isbns, editions, work_authors, works, authors restart identity cascade;

-- Authors -------------------------------------------------------------------
insert into authors (ol_key, name, personal_name, alternate_names, birth_date, death_date,
                     bio, photo_id, wikidata_id, remote_ids, links)
select
  s.ol_key,
  coalesce(nullif(btrim(d->>'name'), ''), nullif(btrim(d->>'personal_name'), ''), 'Unknown'),
  nullif(btrim(d->>'personal_name'), ''),
  ol_text_array(d->'alternate_names', 50),
  nullif(btrim(d->>'birth_date'), ''),
  nullif(btrim(d->>'death_date'), ''),
  ol_text(d->'bio'),
  ol_first_id(d->'photos'),
  d->'remote_ids'->>'wikidata',
  case when jsonb_typeof(d->'remote_ids') = 'object' then d->'remote_ids' else '{}' end,
  case when jsonb_typeof(d->'links') = 'array' then d->'links' else '[]' end
from stg_authors s, lateral (select s.data as d) x;

-- Works ---------------------------------------------------------------------
insert into works (ol_key, title, subtitle, description, first_publish_year, cover_id,
                   subjects, subject_people, subject_places, subject_times,
                   want_to_read_count, reading_count, read_count, ratings_count, ratings_avg, popularity)
select
  s.ol_key,
  btrim(d->>'title'),
  nullif(btrim(d->>'subtitle'), ''),
  ol_text(d->'description'),
  ol_year(d->>'first_publish_date'),
  ol_first_id(d->'covers'),
  ol_text_array(d->'subjects', 60),
  ol_text_array(d->'subject_people', 30),
  ol_text_array(d->'subject_places', 30),
  ol_text_array(d->'subject_times', 30),
  coalesce(p.want_to_read, 0), coalesce(p.reading, 0), coalesce(p.read, 0),
  coalesce(p.ratings_count, 0), p.ratings_avg, coalesce(p.score, 0)
from stg_works s
cross join lateral (select s.data as d) x
left join stg_popular p on p.ol_key = s.ol_key
where nullif(btrim(d->>'title'), '') is not null;

-- Work ↔ author links ---------------------------------------------------------
insert into work_authors (work_id, author_id, position, role)
select w.id, a.id, (min(e.ord) - 1)::smallint, min(nullif(btrim(e.val->>'role'), ''))
from stg_works s
join works w on w.ol_key = s.ol_key
cross join lateral jsonb_array_elements(
  case when jsonb_typeof(s.data->'authors') = 'array' then s.data->'authors' else '[]'::jsonb end
) with ordinality as e(val, ord)
join authors a on a.ol_key = replace(coalesce(e.val->'author'->>'key', e.val->>'author', e.val->>'key'), '/authors/', '')
group by w.id, a.id;

-- Editions ------------------------------------------------------------------
insert into editions (ol_key, work_id, title, subtitle, publishers, publish_date, publish_year,
                      number_of_pages, physical_format, languages, cover_id, isbn_13, isbn_10, identifiers)
select
  s.ol_key,
  w.id,
  coalesce(nullif(btrim(d->>'title'), ''), w.title),
  nullif(btrim(d->>'subtitle'), ''),
  ol_text_array(d->'publishers', 10),
  nullif(btrim(d->>'publish_date'), ''),
  ol_year(d->>'publish_date'),
  case when (d->>'number_of_pages') ~ '^\d{1,5}$' then (d->>'number_of_pages')::int end,
  nullif(lower(btrim(d->>'physical_format')), ''),
  coalesce((select array_agg(replace(l->>'key', '/languages/', ''))
            from jsonb_array_elements(case when jsonb_typeof(d->'languages') = 'array' then d->'languages' else '[]' end) l
            where l->>'key' is not null), '{}'),
  ol_first_id(d->'covers'),
  coalesce((select array_agg(distinct c) from (select isbn_clean(v) c from unnest(ol_text_array(d->'isbn_13')) v) z where c ~ '^\d{13}$'), '{}'),
  coalesce((select array_agg(distinct c) from (select isbn_clean(v) c from unnest(ol_text_array(d->'isbn_10')) v) z where c ~ '^\d{9}[\dX]$'), '{}'),
  case when jsonb_typeof(d->'identifiers') = 'object' then d->'identifiers' else '{}' end
from stg_editions s
cross join lateral (select s.data as d) x
join works w on w.ol_key = s.work_key;

-- ISBN lookup (ISBN-10 normalised to 13; first edition wins on collisions) ----
insert into isbns (isbn13, edition_id)
select isbn13, min(edition_id)
from (
  select unnest(isbn_13) as isbn13, id as edition_id from editions
  union all
  select isbn10_to_13(unnest(isbn_10)), id from editions
) z
where isbn13 is not null
group by isbn13;

-- Denormalised fields -----------------------------------------------------------
update works w set author_names = sub.names
from (
  select wa.work_id, array_agg(a.name order by wa.position) as names
  from work_authors wa join authors a on a.id = wa.author_id
  group by wa.work_id
) sub
where sub.work_id = w.id;

-- First publication year. Open Library's work-level date is often a later edition's
-- (Wuthering Heights "2000"), and the single oldest edition is often junk (Atomic Habits
-- "2016"). The earliest year attested by 3+ editions is right far more often, falling back
-- to 2+ editions, then any edition; the work-level date still wins if it is earlier.
update works w set edition_count = sub.n,
                   first_publish_year = least(w.first_publish_year, sub.edition_year),
                   cover_id = coalesce(w.cover_id, sub.cover_id)
from (
  select e.work_id,
         count(*) as n,
         (array_agg(e.cover_id order by e.publish_year desc nulls last) filter (where e.cover_id is not null))[1] as cover_id,
         (select coalesce(min(publish_year) filter (where c >= 3),
                          min(publish_year) filter (where c >= 2),
                          min(publish_year))
          from (select publish_year, count(*) as c from editions e2
                where e2.work_id = e.work_id and e2.publish_year is not null
                group by publish_year) years) as edition_year
  from editions e group by e.work_id
) sub
where sub.work_id = w.id;

update authors a set work_count = sub.n
from (select author_id, count(*) as n from work_authors group by author_id) sub
where sub.author_id = a.id;

insert into subjects (name, work_count)
select s, count(*) from works, unnest(subjects) s group by s;

analyze subjects; analyze authors; analyze works; analyze work_authors; analyze editions; analyze isbns;

select (select count(*) from works) as works,
       (select count(*) from authors) as authors,
       (select count(*) from editions) as editions,
       (select count(*) from isbns) as isbns;
