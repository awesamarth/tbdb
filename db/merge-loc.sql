-- Library of Congress records -> catalog (run after db/build-catalog.sql, on the build database).
--
--   bun scripts/harvest-loc.ts --parse && bun scripts/harvest-loc.ts --load
--   psql -d tbdb_cat -f db/merge-loc.sql            -- dry run: resolves + measures, changes nothing
--   psql -d tbdb_cat -v apply=1 -f db/merge-loc.sql -- also writes the rows (loc_d_* delta tables + catalog)
--
-- A record whose ISBN the catalog already has is skipped (Open Library has that edition). The rest:
--   authors  match an existing author with the same normalised name when the evidence agrees:
--              * 'title': the author already has a work with the same title key (a new edition), or
--              * 'dates': both give a birth year and they agree, or
--              * 'unique': no other author has that name and no dates conflict
--            (each rule is measured below on records the catalog already has; see loc_eval).
--            Life dates that disagree by more than 2 years never match. Unmatched authors become
--            new authors, shared by records with the same name and birth year (or publisher).
--   works    a record joins its first author's existing work with the same title key (a new
--            edition of a known book); otherwise records with the same title key and first author
--            share a new work.
-- Ids are stable across runs, from the LCCN: editions 20e9 + LCCN (key LC<lccn>M), works 30e9 +
-- LCCN (LC<lccn>W), authors 40e9 + LCCN*100 + position (LC<n>A; a record can list more than 10 authors). Re-running replaces earlier LoC rows.
\set ON_ERROR_STOP on
\timing on
set client_min_messages = warning;
set work_mem = '256MB';
set max_parallel_workers_per_gather = 4;
\ir functions.sql
\ir clean-functions.sql
\if :{?apply}
\else
  \set apply 0
\endif

-- ===========================================================================
-- 0. Records
-- ===========================================================================
drop table if exists loc, loc_auth, loc_key, ak, loc_cand, loc_eval cascade;
create unlogged table loc as
select (d->>'lccn')::bigint as lccn,
       array(select jsonb_array_elements_text(d->'isbns')) as isbns,
       d->>'title' as title,
       nullif(d->>'subtitle', '') as subtitle,
       array(select jsonb_array_elements_text(d->'authors')) as authors,
       array(select coalesce(x, '') from jsonb_array_elements_text(d->'author_dates') x) as author_dates,
       array(select jsonb_array_elements_text(d->'publishers')) as publishers,
       d->>'publish_date' as publish_date,
       (d->>'publish_year')::int as publish_year,
       (d->>'pages')::int as pages,
       array(select jsonb_array_elements_text(d->'languages')) as languages,
       array(select jsonb_array_elements_text(d->'subjects')) as subjects,
       nullif(d->>'description', '') as description
from loc_json
where d->>'lccn' ~ '^[0-9]{10}$' and jsonb_array_length(d->'isbns') > 0;
create index on loc (lccn);

-- known: an ISBN is already in the catalog (skipped, but used to measure the matching)
alter table loc add column known_edition bigint;
update loc l set known_edition = (select i.edition_id from isbns i where i.isbn13 = any(l.isbns) limit 1);
analyze loc;
select count(*) as records, count(*) filter (where known_edition is null) as new_editions,
       count(*) filter (where known_edition is not null) as already_in_catalog
from loc;

-- ===========================================================================
-- 1. Authors
-- ===========================================================================
-- Each author of each record, with life dates ("1947-", "1947-2020")
create unlogged table loc_auth as
select l.lccn, a.pos::int - 1 as pos, a.name, norm_name(a.name) as nn, name_tokens(a.name) as toks,
       case when d.dt ~ '^[0-9]{4}' then left(d.dt, 4)::int end as born,
       (regexp_match(d.dt, '^[0-9]{4}\??-([0-9]{4})'))[1]::int as died
from loc l
cross join lateral unnest(l.authors) with ordinality a(name, pos)
left join lateral (select l.author_dates[a.pos::int] as dt) d on true
where length(norm_name(a.name)) >= 4;
create index on loc_auth (nn);
create index on loc_auth (lccn, pos);
analyze loc_auth;

-- Catalog authors with one of those names
create unlogged table ak as
select a.id, x.nn, name_surname(a.name) as surname, ol_year(a.birth_date) as born, ol_year(a.death_date) as died, a.work_count
from authors a
cross join lateral (select norm_name(a.name) as nn) x
where a.name ilike any (select distinct '%' || t || '%' from loc_auth, lateral (select toks[cardinality(toks)] as t) s where length(t) >= 3)
  and x.nn in (select nn from loc_auth);
create index on ak (nn);
analyze ak;

-- Title key of each record, and of the works of candidate authors
create unlogged table loc_key as
select l.lccn,
       case when split_part(wk, '|', 1) in (select t from generic_titles) or length(wk) < 4
            then norm_key(l.title || ' ' || coalesce(l.subtitle, '')) else wk end as k
from loc l
cross join lateral (select work_key(l.title, l.subtitle,
                                    coalesce((select toks[cardinality(toks)] from loc_auth la where la.lccn = l.lccn and la.pos = 0), ''))) w(wk);
create index on loc_key (lccn);

create unlogged table loc_cand as
select wa.author_id, w.id as work_id, w.popularity,
       case when split_part(wk, '|', 1) in (select t from generic_titles) or length(wk) < 4
            then norm_key(w.title || ' ' || coalesce(w.subtitle, '')) else wk end as k
from (select distinct id from ak) c
join work_authors wa on wa.author_id = c.id
join works w on w.id = wa.work_id
cross join lateral (select work_key(w.title, w.subtitle, coalesce(name_surname(w.author_names[1]), ''))) x(wk);
create index on loc_cand (author_id, k);
analyze loc_cand;

-- Resolve: title > dates > unique; conflicting life dates never match
alter table loc_auth add column author_id bigint, add column how text;
update loc_auth la set author_id = r.id, how = r.how
from (
  select distinct on (la.lccn, la.pos) la.lccn, la.pos, c.id,
         case when exists (select 1 from loc_cand lc join loc_key lk on lk.k = lc.k where lc.author_id = c.id and lk.lccn = la.lccn) then 'title'
              when la.born is not null and c.born is not null then 'dates'
              else 'unique' end as how
  from loc_auth la
  join ak c on c.nn = la.nn
  where not coalesce(abs(la.born - c.born) > 2, false)
    and not coalesce(abs(la.died - c.died) > 2, false)
  order by la.lccn, la.pos,
           exists (select 1 from loc_cand lc join loc_key lk on lk.k = lc.k where lc.author_id = c.id and lk.lccn = la.lccn) desc,
           (la.born is not null and c.born = la.born) desc, c.work_count desc, c.id
) r
where r.lccn = la.lccn and r.pos = la.pos;
-- 'unique' only when no other catalog author shares the name (after the date filter)
update loc_auth la set author_id = null, how = null
where la.how = 'unique'
  and (select count(*) from ak c where c.nn = la.nn
         and not coalesce(abs(la.born - c.born) > 2, false) and not coalesce(abs(la.died - c.died) > 2, false)) > 1;
-- the surname must agree too: norm_name drops spaces, so "Mark C Layton" = "Mark Clayton"
update loc_auth la set author_id = null, how = null
from ak c
where c.id = la.author_id and c.surname is distinct from name_surname(la.name);
-- 'dates' needs the birth years to agree, not just both be present
update loc_auth la set author_id = null, how = null
from ak c
where la.how = 'dates' and c.id = la.author_id and abs(la.born - c.born) > 0;

-- ===========================================================================
-- 2. Measure on records the catalog already has (truth: the edition's work and its authors)
-- ===========================================================================
create unlogged table loc_eval as
select l.lccn, la.how, la.author_id,
       e.work_id as true_work,
       la.author_id in (select author_id from work_authors where work_id = e.work_id) as author_ok,
       (select lc.work_id from loc_cand lc join loc_key lk on lk.k = lc.k
        where lk.lccn = l.lccn and lc.author_id = la.author_id order by lc.popularity desc, lc.work_id limit 1) as matched_work
from loc l
join loc_auth la on la.lccn = l.lccn and la.pos = 0
join editions e on e.id = l.known_edition
where l.known_edition is not null;
-- Testable: the true work lists an author with the LoC name's surname (Open Library often lists only
-- editors, an organisation or nobody). Wrong: the matched author is not on the work and no author on it
-- has a compatible name (Open Library keeps "Brian P. Muhs" and "Brian Paul Muhs" apart; that is the
-- same person, not a wrong match). Hand checks of what remains (14 Dec): nicknames (Tom/Thomas),
-- surname-only and pen names, so the real error is lower still.
alter table loc_eval add column testable boolean, add column compatible boolean;
update loc_eval e set
  testable = exists (select 1 from work_authors wa join authors t on t.id = wa.author_id
                     where wa.work_id = e.true_work and name_surname(t.name) = name_surname(la.name)),
  compatible = exists (select 1 from work_authors wa join authors t on t.id = wa.author_id join authors m on m.id = e.author_id
                       where wa.work_id = e.true_work
                         and (norm_name(t.name) = norm_name(m.name) or name_covered(name_tokens(t.name), name_tokens(m.name))
                              or name_covered(name_tokens(m.name), name_tokens(t.name))))
from loc_auth la where la.lccn = e.lccn and la.pos = 0;
\echo '--- first-author matching on records already in the catalog (precision per rule)'
select coalesce(how, 'new author') as how, count(*) as n,
       count(*) filter (where author_id is not null and testable) as testable,
       count(*) filter (where testable and author_ok is false and not compatible) as wrong,
       round(100.0 * count(*) filter (where testable and author_ok is false and not compatible)
             / nullif(count(*) filter (where author_id is not null and testable), 0), 2) as wrong_pct
from loc_eval group by 1 order by 1;
\echo '--- work matching (a new edition of a known work)'
select count(*) filter (where matched_work is not null) as matched,
       count(*) filter (where matched_work = true_work) as right_work,
       round(100.0 * count(*) filter (where matched_work is not null and matched_work <> true_work)
             / nullif(count(*) filter (where matched_work is not null), 0), 2) as wrong_pct,
       count(*) as records
from loc_eval;

\if :apply
-- ===========================================================================
-- 3. Rows for the new records
-- ===========================================================================
drop table if exists loc_new, loc_d_authors, loc_d_works, loc_d_work_authors, loc_d_editions, loc_d_isbns cascade;
create unlogged table loc_new as
select l.*, lk.k, fa.author_id as a1, fa.nn as a1_nn, fa.born as a1_born
from loc l
join loc_key lk on lk.lccn = l.lccn
left join loc_auth fa on fa.lccn = l.lccn and fa.pos = 0
where l.known_edition is null;
create index on loc_new (lccn);
-- an ISBN on two records: keep the newer record
delete from loc_new n
using (select distinct a.lccn
       from (select lccn, unnest(isbns) as i from loc_new) a
       join (select lccn, unnest(isbns) as i from loc_new) b on b.i = a.i and b.lccn > a.lccn) d
where n.lccn = d.lccn;

-- New authors, one per (name, birth year) or (name, first publisher) among unmatched names
create unlogged table loc_d_authors as
select 40000000000 + min(la.lccn * 100 + la.pos) as id,
       min(la.lccn * 100 + la.pos) as n,
       la.nn, coalesce(la.born::text, 'p:' || coalesce(norm_key(l.publishers[1]), '')) as grp,
       (array_agg(la.name order by la.lccn))[1] as name,
       min(la.born) as born, min(la.died) as died
from loc_auth la join loc_new l on l.lccn = la.lccn
where la.author_id is null and la.pos < 100
group by la.nn, 4;
create index on loc_d_authors (nn, grp);
create index on loc_d_authors (id);
update loc_auth la set author_id = d.id, how = 'new'
from loc_d_authors d, loc_new l
where la.author_id is null and l.lccn = la.lccn and d.nn = la.nn
  and d.grp = coalesce(la.born::text, 'p:' || coalesce(norm_key(l.publishers[1]), ''));
update loc_new n set a1 = la.author_id from loc_auth la where la.lccn = n.lccn and la.pos = 0;

-- Work for each record: the first author's existing work with that key, else a new one
alter table loc_new add column work_id bigint;
update loc_new n set work_id = (select lc.work_id from loc_cand lc where lc.author_id = n.a1 and lc.k = n.k
                                order by lc.popularity desc, lc.work_id limit 1)
where n.a1 < 40000000000;
update loc_new n set work_id = g.id
from (select lccn, 30000000000 + min(lccn) over (partition by coalesce(a1::text, 'p:' || coalesce(norm_key(publishers[1]), '')), k) as id
      from loc_new where work_id is null) g
where g.lccn = n.lccn;
create index on loc_new (work_id);
analyze loc_new;

create unlogged table loc_d_works as
select n.work_id as id, 'LC' || (n.work_id - 30000000000) || 'W' as ol_key, n.title, n.subtitle, n.description,
       n.publish_year as first_publish_year,
       coalesce(sj.subjects, '{}') as subjects, coalesce(sj.people, '{}') as subject_people, coalesce(sj.places, '{}') as subject_places,
       coalesce((select array_agg(coalesce(a.name, d.name) order by la.pos)
                 from loc_auth la left join authors a on a.id = la.author_id left join loc_d_authors d on d.id = la.author_id
                 where la.lccn = n.lccn), '{}') as author_names,
       is_low_content(n.title, n.subtitle) as low_content
from loc_new n
left join lateral (
  select dedupe_ci(array_agg(c.value) filter (where c.kind = 'subject'), 40) as subjects,
         dedupe_ci(array_agg(c.value) filter (where c.kind = 'person'), 30) as people,
         dedupe_ci(array_agg(c.value) filter (where c.kind = 'place'), 30) as places
  from (select m.subjects from loc_new m where m.work_id = n.work_id) s
  cross join lateral unnest(s.subjects) raw
  cross join lateral classify_subject(split_part(raw, ' -- ', 1)) c
) sj on true
where n.work_id >= 30000000000 and n.lccn = n.work_id - 30000000000;

create unlogged table loc_d_work_authors as
select distinct on (n.work_id, la.author_id) n.work_id, la.author_id, la.pos::smallint as position
from loc_new n join loc_auth la on la.lccn = n.lccn
where n.work_id >= 30000000000 and la.author_id is not null
order by n.work_id, la.author_id, la.pos;

create unlogged table loc_d_editions as
select 20000000000 + n.lccn as id, 'LC' || n.lccn || 'M' as ol_key, n.work_id, n.title, n.subtitle, n.publishers,
       n.publish_date, n.publish_year, n.pages, n.languages,
       (select coalesce(array_agg(x), '{}') from unnest(n.isbns) x where x ~ '^97[89]') as isbn_13,
       jsonb_build_object('lccn', jsonb_build_array(n.lccn::text)) as identifiers
from loc_new n;

create unlogged table loc_d_isbns as
select distinct on (x) x as isbn13, 20000000000 + n.lccn as edition_id
from loc_new n cross join lateral unnest(n.isbns) x
where not exists (select 1 from isbns i where i.isbn13 = x)
order by x, n.lccn desc;

-- ===========================================================================
-- 4. Apply here (the delta tables above ship to the server with scripts/ship-catalog.sh loc)
-- ===========================================================================
\set no_search_hot 1
\ir apply-loc.sql
\endif
