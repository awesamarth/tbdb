-- Full catalog, step 2: clean the raw tables (from scripts/build-catalog.ts) and build the
-- final catalog tables in one pass each.
--
--   psql -d tbdb_cat -f db/schema.sql
--   psql -d tbdb_cat -f db/build-catalog.sql
--
-- Cleaning:
--   1. Duplicate authors: the same Wikidata id, or the same normalised name plus a shared
--      book title or VIAF/ISNI id, fold into one record.
--   2. Duplicate works: the same normalised main title and the same (merged) first author
--      fold into the most-read record. Generic titles ("Poems", "Works") must match in full.
--   3. Editions with no work, or a deleted one, attach to a work with the same title and
--      author when exactly one exists.
--   4. Descriptions lose catalogue markup, subjects are classified (characters, places,
--      series, awards) and canonically cased, first-publication years come from editions.
-- Old Open Library keys of merged works and authors become redirects.
\set ON_ERROR_STOP on
\timing on
set client_min_messages = warning;
set work_mem = '1GB';
set maintenance_work_mem = '4GB';
set max_parallel_workers_per_gather = 6;
\ir functions.sql

create extension if not exists unaccent;

create or replace function norm_key(t text) returns text
language sql immutable parallel safe as $$
  select regexp_replace(lower(unaccent(t)), '[^[:alnum:]]+', '', 'g')
$$;

-- "Rowling, J. K." and "J.K. Rowling" -> "jkrowling"
create or replace function norm_name(n text) returns text
language sql immutable parallel safe as $$
  select norm_key(case
    when n ~ '^[^,]+,\s*[^,]+$' and n !~* ',\s*(jr|sr|ii|iii|iv|phd|md)\.?$'
      then regexp_replace(n, '^([^,]+),\s*(.+)$', '\2 \1')
    else n end)
$$;

-- Main title: no subtitle, no leading article. "The Great Gatsby: a novel" -> "greatgatsby"
create or replace function norm_title(t text) returns text
language sql immutable parallel safe as $$
  select norm_key(regexp_replace(split_part(split_part(t, ': ', 1), ' / ', 1),
                                 '^\s*(the|a|an|le|la|les|l''|der|die|das|el|los|las|il|lo|gli)\s+', '', 'i'))
$$;

-- ===========================================================================
-- 1. Authors
-- ===========================================================================
drop table if exists a_base, a_titles, am_wd, am, wa_m cascade;

create unlogged table a_base as
select a.id,
       coalesce(a.name, a.personal_name, 'Unknown') as name,
       norm_name(coalesce(a.name, a.personal_name)) as nn,
       a.wikidata,
       nullif(a.remote_ids->>'viaf', '') as viaf,
       nullif(a.remote_ids->>'isni', '') as isni,
       coalesce(c.n, 0) as work_n
from a_raw a
left join (select author_id, count(*) as n from wa_raw group by 1) c on c.author_id = a.id;
create index on a_base (id);
analyze a_base;

-- Same Wikidata id: one person.
create unlogged table am_wd as
select id as dup, canon
from (select id, first_value(id) over (partition by wikidata order by work_n desc, id) as canon
      from a_base where wikidata ~ '^Q\d+$') x
where id <> canon;
create index on am_wd (dup);

-- Same normalised name: merge into the group's most prolific author when they share a
-- book title or a VIAF/ISNI id. (Names alone are not enough: there are many John Smiths.)
create unlogged table a_titles as
select distinct wa.author_id, norm_title(w.title) as t
from wa_raw wa
join w_raw w on w.id = wa.work_id
join (select nn from a_base where length(nn) >= 4 group by nn having count(*) > 1) g on true
join a_base a on a.id = wa.author_id and a.nn = g.nn
where w.title is not null and length(norm_title(w.title)) >= 3;
create index on a_titles (author_id, t);
analyze a_titles;

create unlogged table am as
with grp as (
  select a.id, a.nn, a.viaf, a.isni,
         first_value(a.id) over (partition by a.nn order by a.work_n desc, a.id) as anchor
  from a_base a
  where length(a.nn) >= 4 and a.nn in (select nn from a_base where length(nn) >= 4 group by nn having count(*) > 1)
),
name_merges as (
  select g.id as dup, g.anchor as canon
  from grp g
  join a_base an on an.id = g.anchor
  where g.id <> g.anchor
    and ((g.viaf is not null and g.viaf = an.viaf)
      or (g.isni is not null and g.isni = an.isni)
      or exists (select 1 from a_titles t1 join a_titles t2 on t2.t = t1.t
                 where t1.author_id = g.id and t2.author_id = g.anchor))
)
-- compose: Wikidata merge first, then name merge on the result
select a.id as dup,
       coalesce(nm2.canon, wd2.canon, nm.canon, wd.canon) as canon
from a_base a
left join am_wd wd on wd.dup = a.id
left join name_merges nm on nm.dup = coalesce(wd.canon, a.id)
left join am_wd wd2 on wd2.dup = nm.canon
left join name_merges nm2 on nm2.dup = wd2.canon
where coalesce(nm2.canon, wd2.canon, nm.canon, wd.canon) is not null
  and coalesce(nm2.canon, wd2.canon, nm.canon, wd.canon) <> a.id;
create index on am (dup);
analyze am;
select count(*) as authors_merged from am;

-- Work-author links on canonical authors
create unlogged table wa_m as
select work_id, author_id, min(position) as position, min(role) as role
from (select wa.work_id, coalesce(am.canon, wa.author_id) as author_id, wa.position, wa.role
      from wa_raw wa left join am on am.dup = wa.author_id) x
where author_id in (select id from a_base)
group by work_id, author_id;
create index on wa_m (work_id);
analyze wa_m;

-- ===========================================================================
-- 2. Works
-- ===========================================================================
drop table if exists w_base, e_cnt, wm, generic_titles, w_canon cascade;

create unlogged table e_cnt as
select work_id, count(*) as n from e_raw where work_id is not null group by 1;
create index on e_cnt (work_id);

create unlogged table w_base as
select w.id,
       norm_title(w.title) as ntm,
       norm_key(w.title || ' ' || coalesce(w.subtitle, '')) as ntf,
       a1.author_id as a1,
       coalesce(p.score, 0) as score,
       coalesce(c.n, 0) as eds
from w_raw w
left join (select distinct on (work_id) work_id, author_id from wa_m order by work_id, position, author_id) a1 on a1.work_id = w.id
left join pop p on p.id = w.id
left join e_cnt c on c.work_id = w.id
where w.title is not null;
create index on w_base (id);
analyze w_base;

-- Titles too generic to merge on the main title alone.
create unlogged table generic_titles (t text primary key);
insert into generic_titles
select norm_key(x) from unnest(array[
  'works', 'complete works', 'collected works', 'selected works', 'poems', 'collected poems', 'selected poems',
  'complete poems', 'poetry', 'stories', 'short stories', 'collected stories', 'selected stories', 'plays',
  'complete plays', 'novels', 'essays', 'selected essays', 'letters', 'selected letters', 'writings', 'selected writings',
  'papers', 'speeches', 'sermons', 'journal', 'journals', 'diary', 'diaries', 'memoirs', 'autobiography', 'notebooks',
  'lectures', 'tales', 'fables', 'sonnets', 'songs', 'hymns', 'prose', 'fiction', 'anthology', 'reader', 'omnibus',
  'oeuvres', 'oeuvres completes', 'werke', 'gesammelte werke', 'obras', 'obras completas', 'opere', 'sochineniia',
  'bibliography', 'catalogue', 'catalog', 'report', 'annual report', 'proceedings', 'untitled', 'book', 'volume'
]) x on conflict do nothing;

create unlogged table wm as
select id as dup, canon
from (
  select w.id,
         first_value(w.id) over (
           partition by w.a1, case when w.ntm in (select t from generic_titles) or length(w.ntm) < 4 then w.ntf else w.ntm end
           order by w.score desc, w.eds desc, w.id) as canon
  from w_base w
  where w.a1 is not null and length(w.ntf) >= 3
) x
where id <> canon;
create index on wm (dup);
create index on wm (canon);
analyze wm;
select count(*) as works_merged from wm;

-- Canonical work for every raw work
create unlogged table w_canon as
select w.id, coalesce(wm.canon, w.id) as canon from w_base w left join wm on wm.dup = w.id;
create index on w_canon (id);
analyze w_canon;

-- ===========================================================================
-- 3. Editions -> canonical works; orphans attach on (title, author) when unambiguous
-- ===========================================================================
drop table if exists orphan_key, e_work cascade;

create unlogged table orphan_key as
select key, a1, min(canon) as canon
from (select distinct case when w.ntm in (select t from generic_titles) or length(w.ntm) < 4 then w.ntf else w.ntm end as key,
             w.a1, c.canon
      from w_base w join w_canon c on c.id = w.id
      where w.a1 is not null) x
group by key, a1
having count(distinct canon) = 1;
create index on orphan_key (key, a1);
analyze orphan_key;

create unlogged table e_work as
select e.id,
       coalesce(c.canon, ok.canon) as work_id
from e_raw e
left join w_canon c on c.id = e.work_id
left join lateral (
  select o.canon
  from orphan_key o
  where c.canon is null and e.title is not null and e.author_ids is not null
    and o.a1 = coalesce((select canon from am where dup = e.author_ids[1]), e.author_ids[1])
    and o.key = case when norm_title(e.title) in (select t from generic_titles) or length(norm_title(e.title)) < 4
                     then norm_key(e.title || ' ' || coalesce(e.subtitle, '')) else norm_title(e.title) end
) ok on true;
create index on e_work (id);
analyze e_work;
select count(*) filter (where e.work_id is null or not exists (select 1 from w_canon c where c.id = e.work_id)) as orphans_before,
       count(*) filter (where w.work_id is null) as orphans_after
from e_raw e join e_work w on w.id = e.id;

-- ===========================================================================
-- 4. Per-work aggregates
-- ===========================================================================
drop table if exists e_stats, w_agg, subj_raw, subj_class, ws, subject_canon, ws_subjects, ws_other, w_lists, w_auth cascade;

create unlogged table e_stats as
with y as (
  select ew.work_id, ol_year(e.publish_date) as yr, count(*) as c
  from e_raw e join e_work ew on ew.id = e.id
  where ew.work_id is not null and ol_year(e.publish_date) is not null
  group by 1, 2
),
yr as (
  select work_id, coalesce(min(yr) filter (where c >= 3), min(yr) filter (where c >= 2), min(yr)) as edition_year
  from y group by 1
),
cnt as (
  select ew.work_id, count(*) as n,
         (array_agg(e.cover_id order by ol_year(e.publish_date) desc nulls last) filter (where e.cover_id is not null))[1] as cover_id
  from e_raw e join e_work ew on ew.id = e.id
  where ew.work_id is not null
  group by 1
)
select cnt.work_id, cnt.n, cnt.cover_id, yr.edition_year
from cnt left join yr using (work_id);
create index on e_stats (work_id);
analyze e_stats;

-- Merge members' reader counts, description, cover, year
create unlogged table w_agg as
select c.canon as id,
       sum(coalesce(p.want_to_read, 0)) as want, sum(coalesce(p.reading, 0)) as reading, sum(coalesce(p.read, 0)) as read,
       sum(coalesce(p.ratings_count, 0)) as rc,
       sum(coalesce(p.ratings_avg, 0) * coalesce(p.ratings_count, 0)) as rsum,
       sum(coalesce(p.score, 0)) as score,
       (array_agg(w.description order by (w.id = c.canon) desc, coalesce(p.score, 0) desc) filter (where w.description is not null))[1] as description,
       (array_agg(w.cover_id order by (w.id = c.canon) desc, coalesce(p.score, 0) desc) filter (where w.cover_id is not null))[1] as cover_id,
       min(ol_year(w.first_publish_date)) as year
from w_canon c
join w_raw w on w.id = c.id
left join pop p on p.id = c.id
group by c.canon;
create index on w_agg (id);
analyze w_agg;

-- Subjects: classify each distinct raw string once
create unlogged table subj_raw as
select c.canon as work_id, s.ord + (case when c.id = c.canon then 0 else 1000 end) as ord, s.raw
from w_canon c
join w_raw w on w.id = c.id
cross join lateral unnest(w.subjects) with ordinality as s(raw, ord)
where w.subjects is not null;

create unlogged table subj_class as
select raw, k.kind, k.value
from (select distinct raw from subj_raw) d
cross join lateral classify_subject(d.raw) k
where k.kind is not null and k.value is not null and k.value <> '';
create index on subj_class (raw);
analyze subj_class;

create unlogged table ws as
select r.work_id, r.ord, c.kind, c.value
from subj_raw r join subj_class c on c.raw = r.raw;
create index on ws (work_id);
analyze ws;
drop table subj_raw;

create unlogged table subject_canon as
select distinct on (k) k, value
from (select lower(value) as k, value, count(*) as n from ws where kind = 'subject' group by 1, 2) x
order by k, n desc, value;
create index on subject_canon (k);
analyze subject_canon;

create unlogged table ws_subjects as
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
create index on ws_subjects (work_id);

create unlogged table ws_other as
select work_id,
       coalesce(array_agg(value order by ord) filter (where kind = 'person'), '{}') as people,
       coalesce(array_agg(value order by ord) filter (where kind = 'place'),  '{}') as places,
       coalesce(array_agg(value order by ord) filter (where kind = 'series'), '{}') as series,
       coalesce(array_agg(value order by ord) filter (where kind = 'award'),  '{}') as awards
from ws where kind <> 'subject'
group by work_id;
create index on ws_other (work_id);

-- people/places/times lists from members
create unlogged table w_lists as
select c.canon as id,
       coalesce(array_agg(x.v order by x.o) filter (where x.k = 'p'), '{}') as people,
       coalesce(array_agg(x.v order by x.o) filter (where x.k = 'l'), '{}') as places,
       coalesce(array_agg(x.v order by x.o) filter (where x.k = 't'), '{}') as times
from w_canon c
join w_raw w on w.id = c.id
cross join lateral (
  select 'p' as k, v, o from unnest(w.people) with ordinality u(v, o)
  union all select 'l', v, o from unnest(w.places) with ordinality u(v, o)
  union all select 't', v, o from unnest(w.times) with ordinality u(v, o)
) x
group by c.canon;
create index on w_lists (id);
analyze ws_subjects; analyze ws_other; analyze w_lists;

-- Author names per canonical work (merged members' authors, first-seen order)
create unlogged table w_auth as
select c.canon as work_id, wa.author_id, min(wa.position + case when c.id = c.canon then 0 else 100 end) as position, min(wa.role) as role
from w_canon c join wa_m wa on wa.work_id = c.id
group by 1, 2;
create index on w_auth (work_id);
analyze w_auth;

-- ===========================================================================
-- 5. Final tables (one insert each; indexes are built afterwards)
-- ===========================================================================
truncate subjects, isbns, editions, work_authors, works, authors, redirects cascade;
drop index if exists authors_name_trgm, works_search_idx, works_title_trgm, works_popularity_idx, works_subjects_idx,
  work_authors_author_idx, editions_work_idx, subjects_name_trgm;
-- Build database only: no foreign keys (the cleaning above guarantees them) and no WAL;
-- the server loads plain COPY files and recreates its own constraints.
do $$ declare r record; begin
  for r in select conrelid::regclass as t, conname from pg_constraint where contype = 'f'
           and conrelid::regclass::text in ('works','authors','work_authors','editions','isbns','redirects','subjects') loop
    execute format('alter table %s drop constraint %I', r.t, r.conname);
  end loop;
end $$;
alter table authors set unlogged;
alter table works set unlogged;
alter table work_authors set unlogged;
alter table editions set unlogged;
alter table isbns set unlogged;
alter table redirects set unlogged;
alter table subjects set unlogged;

insert into authors (id, ol_key, name, personal_name, alternate_names, birth_date, death_date, bio, photo_id,
                     wikidata_id, remote_ids, links, work_count)
select a.id, 'OL' || a.id || 'A', coalesce(a.name, a.personal_name, 'Unknown'), a.personal_name,
       coalesce(a.alternate_names, '{}'), a.birth_date, a.death_date, clean_description(a.bio), a.photo_id,
       a.wikidata, coalesce(a.remote_ids, '{}'), coalesce(a.links, '[]'),
       coalesce(n.n, 0)
from a_raw a
left join (select author_id, count(*) as n from w_auth group by 1) n on n.author_id = a.id
where not exists (select 1 from am where am.dup = a.id);

insert into works (id, ol_key, title, subtitle, description, first_publish_year, cover_id,
                   subjects, subject_people, subject_places, subject_times, series, awards, author_names,
                   edition_count, want_to_read_count, reading_count, read_count, ratings_count, ratings_avg, popularity)
select w.id, 'OL' || w.id || 'W', w.title, w.subtitle,
       clean_description(g.description),
       nullif(least(coalesce(g.year, 9999), coalesce(s.edition_year, 9999)), 9999),
       coalesce(g.cover_id, s.cover_id),
       coalesce(sj.subjects, '{}'),
       dedupe_ci(coalesce(l.people, '{}') || coalesce(o.people, '{}'), 30),
       dedupe_ci(coalesce(l.places, '{}') || coalesce(o.places, '{}'), 30),
       dedupe_ci(coalesce(l.times, '{}'), 20),
       dedupe_ci(coalesce(o.series, '{}'), 10),
       dedupe_ci(coalesce(o.awards, '{}'), 20),
       coalesce((select array_agg(a.name order by wa.position) from w_auth wa join authors a on a.id = wa.author_id
                 where wa.work_id = w.id), '{}'),
       coalesce(s.n, 0), g.want, g.reading, g.read, g.rc,
       case when g.rc > 0 then (g.rsum / g.rc)::real end,
       g.score
from w_raw w
join w_agg g on g.id = w.id
left join e_stats s on s.work_id = w.id
left join ws_subjects sj on sj.work_id = w.id
left join ws_other o on o.work_id = w.id
left join w_lists l on l.id = w.id
where w.title is not null;

insert into work_authors (work_id, author_id, position, role)
select wa.work_id, wa.author_id,
       (row_number() over (partition by wa.work_id order by wa.position, wa.author_id) - 1)::smallint, wa.role
from w_auth wa
where exists (select 1 from authors a where a.id = wa.author_id);

insert into editions (id, ol_key, work_id, title, subtitle, publishers, publish_date, publish_year,
                      number_of_pages, physical_format, languages, cover_id, isbn_13, isbn_10, identifiers)
select e.id, 'OL' || e.id || 'M', ew.work_id,
       coalesce(e.title, w.title, ''), e.subtitle, coalesce(e.publishers, '{}'), e.publish_date, ol_year(e.publish_date),
       e.pages, nullif(lower(e.format), ''), coalesce(e.languages, '{}'), e.cover_id,
       coalesce(e.isbn_13, '{}'), coalesce(e.isbn_10, '{}'), coalesce(e.identifiers, '{}')
from e_raw e
join e_work ew on ew.id = e.id
left join w_raw w on w.id = ew.work_id;

-- ISBN lookup. Several editions can share an ISBN: keep the most complete record.
insert into isbns (isbn13, edition_id)
select distinct on (z.isbn13) z.isbn13, z.id
from (
  select unnest(isbn_13) as isbn13, id from editions
  union all
  select isbn10_to_13(unnest(isbn_10)), id from editions
) z
join editions e on e.id = z.id
where z.isbn13 is not null
order by z.isbn13, (e.work_id is not null) desc, (e.number_of_pages is not null) desc,
         (e.publish_date is not null) desc, (e.cover_id is not null) desc, e.id;

insert into redirects (ol_key, target)
select 'OL' || dup || 'W', 'OL' || canon || 'W' from wm
union all
select 'OL' || dup || 'A', 'OL' || canon || 'A' from am;

insert into subjects (name, work_count)
select s, count(*) from works, unnest(subjects) s group by s;

analyze authors; analyze works; analyze work_authors; analyze editions; analyze isbns; analyze redirects; analyze subjects;

select (select count(*) from works) as works,
       (select count(*) from authors) as authors,
       (select count(*) from editions) as editions,
       (select count(*) from editions where work_id is null) as editions_without_work,
       (select count(*) from isbns) as isbns,
       (select count(*) from wm) as works_merged,
       (select count(*) from am) as authors_merged,
       (select count(*) from subjects) as subjects;
