-- Transform staged Open Library JSON into the clean catalog tables.
-- Safe to re-run: it rebuilds the catalog from staging.
\set ON_ERROR_STOP 1
\timing on
set client_min_messages = warning;

\ir functions.sql

-- ===========================================================================
-- Rebuild
-- ===========================================================================
truncate subjects, isbns, editions, work_authors, works, authors, redirects cascade;

-- Authors -------------------------------------------------------------------
insert into authors (id, ol_key, name, personal_name, alternate_names, birth_date, death_date,
                     bio, photo_id, wikidata_id, remote_ids, links)
select
  ol_id(s.ol_key),
  s.ol_key,
  coalesce(nullif(btrim(d->>'name'), ''), nullif(btrim(d->>'personal_name'), ''), 'Unknown'),
  nullif(btrim(d->>'personal_name'), ''),
  ol_text_array(d->'alternate_names', 50),
  nullif(btrim(d->>'birth_date'), ''),
  nullif(btrim(d->>'death_date'), ''),
  clean_description(ol_text(d->'bio')),
  ol_first_id(d->'photos'),
  d->'remote_ids'->>'wikidata',
  case when jsonb_typeof(d->'remote_ids') = 'object' then d->'remote_ids' else '{}' end,
  case when jsonb_typeof(d->'links') = 'array' then d->'links' else '[]' end
from stg_authors s, lateral (select s.data as d) x;

-- Works ---------------------------------------------------------------------
insert into works (id, ol_key, title, subtitle, description, first_publish_year, cover_id,
                   subjects, subject_people, subject_places, subject_times,
                   want_to_read_count, reading_count, read_count, ratings_count, ratings_avg, popularity)
select
  ol_id(s.ol_key),
  s.ol_key,
  btrim(d->>'title'),
  nullif(btrim(d->>'subtitle'), ''),
  clean_description(ol_text(d->'description')),
  ol_year(d->>'first_publish_date'),
  ol_first_id(d->'covers'),
  ol_text_array(d->'subjects', 150),          -- raw; cleaned below
  ol_text_array(d->'subject_people', 40),
  ol_text_array(d->'subject_places', 40),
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
insert into editions (id, ol_key, work_id, title, subtitle, publishers, publish_date, publish_year,
                      number_of_pages, physical_format, languages, cover_id, isbn_13, isbn_10, identifiers)
select
  ol_id(s.ol_key),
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

-- ===========================================================================
-- Merge duplicate works
-- Same normalised title + subtitle and same primary author. The most-read record
-- is canonical; the rest fold into it (reader counts, ratings, editions, subjects)
-- and their Open Library keys become redirects.
-- Normalisation strips punctuation/whitespace with POSIX classes, which are
-- Unicode-aware, so non-Latin titles are compared properly.
-- ===========================================================================
create temp table dup_map as
with k as (
  select w.id, w.popularity,
         (select count(*) from editions e where e.work_id = w.id) as eds,
         regexp_replace(lower(w.title || ' ' || coalesce(w.subtitle, '')), '[[:punct:][:space:]]+', '', 'g') as nt,
         (select author_id from work_authors wa where wa.work_id = w.id order by position limit 1) as a1
  from works w
),
ranked as (
  select id, first_value(id) over (partition by nt, a1 order by popularity desc, eds desc, id) as canon
  from k
  where a1 is not null and length(nt) >= 3
)
select id as dup_id, canon as canon_id from ranked where id <> canon;

create index on dup_map (canon_id);
analyze dup_map;

update works c set
  want_to_read_count = c.want_to_read_count + m.want,
  reading_count      = c.reading_count + m.reading,
  read_count         = c.read_count + m.read,
  ratings_avg        = case when c.ratings_count + m.rc > 0
                            then ((coalesce(c.ratings_avg, 0) * c.ratings_count + m.rsum) / (c.ratings_count + m.rc))::real end,
  ratings_count      = c.ratings_count + m.rc,
  popularity         = c.popularity + m.pop,
  description        = coalesce(c.description, m.description),
  cover_id           = coalesce(c.cover_id, m.cover_id),
  first_publish_year = least(c.first_publish_year, m.year),
  subjects           = c.subjects || m.subjects,
  subject_people     = c.subject_people || m.people,
  subject_places     = c.subject_places || m.places,
  subject_times      = c.subject_times || m.times
from (
  select dm.canon_id,
         sum(d.want_to_read_count) as want, sum(d.reading_count) as reading, sum(d.read_count) as read,
         sum(d.ratings_count) as rc, sum(coalesce(d.ratings_avg, 0) * d.ratings_count) as rsum,
         sum(d.popularity) as pop, min(d.first_publish_year) as year,
         (array_agg(d.description order by d.popularity desc) filter (where d.description is not null))[1] as description,
         (array_agg(d.cover_id order by d.popularity desc) filter (where d.cover_id is not null))[1] as cover_id,
         (select coalesce(array_agg(x), '{}') from works d2 join dup_map m2 on m2.dup_id = d2.id, unnest(d2.subjects) x where m2.canon_id = dm.canon_id) as subjects,
         (select coalesce(array_agg(x), '{}') from works d2 join dup_map m2 on m2.dup_id = d2.id, unnest(d2.subject_people) x where m2.canon_id = dm.canon_id) as people,
         (select coalesce(array_agg(x), '{}') from works d2 join dup_map m2 on m2.dup_id = d2.id, unnest(d2.subject_places) x where m2.canon_id = dm.canon_id) as places,
         (select coalesce(array_agg(x), '{}') from works d2 join dup_map m2 on m2.dup_id = d2.id, unnest(d2.subject_times) x where m2.canon_id = dm.canon_id) as times
  from dup_map dm join works d on d.id = dm.dup_id
  group by dm.canon_id
) m
where c.id = m.canon_id;

update editions e set work_id = m.canon_id from dup_map m where e.work_id = m.dup_id;

insert into redirects (ol_key, target)
select d.ol_key, c.ol_key
from dup_map m join works d on d.id = m.dup_id join works c on c.id = m.canon_id;

delete from works w using dup_map m where w.id = m.dup_id;

-- ===========================================================================
-- Clean subjects: classify, canonicalise casing, dedupe; split out characters,
-- places, series and awards.
-- ===========================================================================
create temp table ws as
select w.id as work_id, o.ord, c.kind, c.value
from works w
cross join lateral unnest(w.subjects) with ordinality as o(raw, ord)
cross join lateral classify_subject(o.raw) c
where c.kind is not null and c.value is not null and c.value <> '';

create index on ws (work_id);
analyze ws;   -- temp tables are never auto-analyzed; without stats the planner picks nested seq scans

-- Display form for each subject = its most common spelling across the catalog
create temp table subject_canon as
select distinct on (k) k, value
from (select lower(value) as k, value, count(*) as n from ws where kind = 'subject' group by 1, 2) x
order by k, n desc, value;

create index on subject_canon (k);
analyze subject_canon;

-- Pre-aggregate per work once (instead of six correlated subqueries per row)
create temp table ws_subjects as
select work_id, array_agg(value order by first_ord) as subjects
from (
  select ws.work_id, sc.value, min(ws.ord) as first_ord,
         row_number() over (partition by ws.work_id order by min(ws.ord)) as rn
  from ws join subject_canon sc on sc.k = lower(ws.value)
  where ws.kind = 'subject'
  group by ws.work_id, sc.value
) s
where rn <= 40
group by work_id;

create temp table ws_other as
select work_id,
       coalesce(array_agg(value order by ord) filter (where kind = 'person'), '{}') as people,
       coalesce(array_agg(value order by ord) filter (where kind = 'place'),  '{}') as places,
       coalesce(array_agg(value order by ord) filter (where kind = 'series'), '{}') as series,
       coalesce(array_agg(value order by ord) filter (where kind = 'award'),  '{}') as awards
from ws
where kind <> 'subject'
group by work_id;

create index on ws_subjects (work_id);
create index on ws_other (work_id);
analyze ws_subjects;
analyze ws_other;


update works w set
  subjects       = coalesce(s.subjects, '{}'),
  subject_people = dedupe_ci(w.subject_people || coalesce(o.people, '{}'), 30),
  subject_places = dedupe_ci(w.subject_places || coalesce(o.places, '{}'), 30),
  subject_times  = dedupe_ci(w.subject_times, 20),
  series         = dedupe_ci(coalesce(o.series, '{}'), 10),
  awards         = dedupe_ci(coalesce(o.awards, '{}'), 20)
from works w2
left join ws_subjects s on s.work_id = w2.id
left join ws_other o on o.work_id = w2.id
where w2.id = w.id;

-- ===========================================================================
-- Lookups and denormalised fields
-- ===========================================================================
-- ISBN lookup (ISBN-10 normalised to 13; first edition wins on collisions)
insert into isbns (isbn13, edition_id)
select isbn13, min(edition_id)
from (
  select unnest(isbn_13) as isbn13, id as edition_id from editions
  union all
  select isbn10_to_13(unnest(isbn_10)), id from editions
) z
where isbn13 is not null
group by isbn13;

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

update authors a set work_count = coalesce(sub.n, 0)
from (select author_id, count(*) as n from work_authors group by author_id) sub
where sub.author_id = a.id;

insert into subjects (name, work_count)
select s, count(*) from works, unnest(subjects) s group by s;

analyze subjects; analyze authors; analyze works; analyze work_authors; analyze editions; analyze isbns; analyze redirects;

select (select count(*) from works) as works,
       (select count(*) from authors) as authors,
       (select count(*) from editions) as editions,
       (select count(*) from isbns) as isbns,
       (select count(*) from redirects) as merged,
       (select count(*) from subjects) as subjects;
