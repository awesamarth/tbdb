-- Full catalog, step 2: clean the raw tables (from scripts/build-catalog.ts) and build the
-- final catalog tables.
--
--   psql -d tbdb_cat -f db/schema.sql
--   psql -d tbdb_cat -f db/build-catalog.sql
--
-- Cleaning:
--   0. Links to works and authors that Open Library merged (redirects) follow to the survivor.
--   1. Duplicate authors fold into one record when the evidence agrees:
--        - the same Wikidata id, or the same VIAF/ISNI id and surname;
--        - the same normalised name and a shared book title;
--        - one name is a less specific form of the other ("F. Fitzgerald", "Fitzgerald Scott"
--          -> "F. Scott Fitzgerald") and they share a distinctive book title. A short name that
--          fits two different people ("J. Smith": John and James) is left alone.
--   2. Duplicate works: the same title and subtitle (without edition noise such as
--      "(Korean Edition)" or "- Reader's Library Classic", and without bare descriptors such
--      as "a novel") and the same first author fold into the most-read record.
--   3. Editions without a work attach to a matching work, or get a new TBDB work
--      (id >= 1,000,000,000, key TB<n>W) shared by editions of the same title and author.
--   4. Descriptions lose catalogue markup, subjects are classified and canonically cased,
--      first-publication years come from editions, low-content products are flagged.
-- Old keys of merged works and authors (ours and Open Library's) become redirects.
\set ON_ERROR_STOP on
\timing on
set client_min_messages = warning;
set work_mem = '256MB';               -- per sort/hash node and worker: keep the Mac out of swap
set maintenance_work_mem = '4GB';
set max_parallel_workers_per_gather = 4;
\ir functions.sql
\ir clean-functions.sql

drop table if exists generic_titles;

-- ===========================================================================
-- 0. Follow Open Library redirects (ol_redirects, loaded by scripts/build-catalog.ts)
-- ===========================================================================
drop table if exists redir, e_redir cascade;
create unlogged table redir as select kind, src, dst from ol_redirects where kind in ('w', 'a');
create index on redir (kind, src);
analyze redir;
do $$ begin
  for i in 1..6 loop   -- chains: A -> B -> C becomes A -> C
    update redir r set dst = r2.dst
    from redir r2
    where r2.kind = r.kind and r2.src = r.dst and r2.dst <> r.dst and r2.dst <> r.src;
    exit when not found;
  end loop;
end $$;

update wa_raw wa set author_id = r.dst from redir r where r.kind = 'a' and r.src = wa.author_id;
update e_raw e set work_id = r.dst from redir r where r.kind = 'w' and r.src = e.work_id;
create unlogged table e_redir as
select distinct e.id from e_raw e cross join lateral unnest(e.author_ids) x join redir r on r.kind = 'a' and r.src = x;
update e_raw e
set author_ids = (select array_agg(coalesce(r.dst, x) order by o)
                  from unnest(e.author_ids) with ordinality u(x, o) left join redir r on r.kind = 'a' and r.src = x)
from e_redir t where t.id = e.id;
drop table e_redir;

-- ===========================================================================
-- 1. Authors
-- ===========================================================================
drop table if exists a_base, a_titles, a_pairs, a_edges, a_node, a_lab, a_und, am, wa_m cascade;
set client_min_messages = notice;

create unlogged table a_base as
select a.id,
       coalesce(a.name, a.personal_name, 'Unknown') as name,
       norm_name(coalesce(a.name, a.personal_name)) as nn,
       name_tokens(coalesce(a.name, a.personal_name)) as toks,
       a.wikidata,
       nullif(a.remote_ids->>'viaf', '') as viaf,
       nullif(a.remote_ids->>'isni', '') as isni,
       ol_year(a.birth_date) as born,
       ol_year(a.death_date) as died,
       coalesce(c.n, 0) as work_n
from a_raw a
left join (select author_id, count(*) as n from wa_raw group by 1) c on c.author_id = a.id;
create index on a_base (id);
analyze a_base;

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


-- Distinctive title keys per author (shared titles are the evidence for name merges), filed
-- under the surname and under the first name token, so reversed names ("Fitzgerald Scott")
-- meet too. Comparing within a surname keeps famous titles usable: "Pet Sematary" has many
-- credited people, but few named King.
create unlogged table a_titles as
select distinct wa.author_id, s.sur, title_key(w.title, a.toks[cardinality(a.toks)]) as k
from a_base a
cross join lateral (select distinct x as sur from unnest(array[a.toks[cardinality(a.toks)], a.toks[1]]) x
                    where length(x) >= 3) s
join wa_raw wa on wa.author_id = a.id
join w_raw w on w.id = wa.work_id and w.title is not null and w.id < 1000000000;
delete from a_titles where length(k) < 5 or k in (select t from generic_titles);
create index on a_titles (sur, k);
analyze a_titles;

-- Author pairs sharing a title key within a surname group of at most 50; n = shared titles.
create unlogged table a_pairs as
select x, y, count(distinct k) as n
from (select t1.author_id as x, t2.author_id as y, t1.k
      from a_titles t1
      join a_titles t2 on t2.sur = t1.sur and t2.k = t1.k and t2.author_id > t1.author_id
      where (t1.sur, t1.k) in (select sur, k from a_titles group by 1, 2 having count(*) between 2 and 50)) z
group by x, y;
analyze a_pairs;
drop table a_titles;

-- Merge edges: b folds into a's group.
create unlogged table a_edges (a bigint, b bigint, kind text);
insert into a_edges
select anchor, id, 'wikidata'
from (select id, min(id) over (partition by wikidata) as anchor from a_base where wikidata ~ '^Q\d+$') x
where id <> anchor;
insert into a_edges
select x.anchor, x.id, 'viaf'
from (select id, toks, min(id) over (partition by viaf) as anchor from a_base where viaf ~ '^\d+$') x
join a_base an on an.id = x.anchor
where x.id <> x.anchor and an.toks[cardinality(an.toks)] = x.toks[cardinality(x.toks)];
insert into a_edges
select x.anchor, x.id, 'isni'
from (select id, toks, min(id) over (partition by isni) as anchor from a_base where isni ~ '^\d{15}[\dX]$') x
join a_base an on an.id = x.anchor
where x.id <> x.anchor and an.toks[cardinality(an.toks)] = x.toks[cardinality(x.toks)];
insert into a_edges
select p.x, p.y, 'name'
from a_pairs p join a_base ax on ax.id = p.x join a_base ay on ay.id = p.y
where length(ax.nn) >= 4 and ax.nn = ay.nn and p.n >= least(2, ax.work_n, ay.work_n);
insert into a_edges
select case when c_yx then p.x else p.y end, case when c_yx then p.y else p.x end, 'cov'
from (select p.x, p.y, name_covered(ay.toks, ax.toks) as c_yx, name_covered(ax.toks, ay.toks) as c_xy
      from a_pairs p join a_base ax on ax.id = p.x join a_base ay on ay.id = p.y
      -- one shared title is enough for a one-book name variant; otherwise two (a single
      -- misattributed edition must not merge two people)
      where ax.nn <> ay.nn and p.n >= least(2, ax.work_n, ay.work_n)) p
where c_yx or c_xy;
create index on a_edges (b);
analyze a_edges;
-- A short name that fits two different fuller names ("J. Smith": John / James) stays separate.
delete from a_edges e
using (select distinct e1.b
       from a_edges e1
       join a_edges e2 on e2.b = e1.b and e2.a > e1.a and e2.kind = 'cov'
       join a_base x1 on x1.id = e1.a join a_base x2 on x2.id = e2.a
       where e1.kind = 'cov' and x1.nn <> x2.nn
         and not name_covered(x1.toks, x2.toks) and not name_covered(x2.toks, x1.toks)) bad
where e.b = bad.b and e.kind = 'cov';
-- Evidence against: different life dates (> 2 years apart) or different authority ids mean
-- different people, whatever the names and titles say. (tbdb.use_death = off holds death
-- years out of the rules, to measure them independently.)
delete from a_edges e using a_base x, a_base y
where x.id = e.a and y.id = e.b and e.kind in ('name', 'cov')
  and (abs(x.born - y.born) > 2
       or (coalesce(current_setting('tbdb.use_death', true), 'on') <> 'off' and abs(x.died - y.died) > 2)
       or (x.viaf ~ '^\d+$' and y.viaf ~ '^\d+$' and x.viaf <> y.viaf)
       or (x.wikidata ~ '^Q\d+$' and y.wikidata ~ '^Q\d+$' and x.wikidata <> y.wikidata));
select kind, count(*) as author_edges from a_edges group by 1 order by 1;

-- Connected groups by label propagation; the group's most prolific author survives.
create or replace procedure author_groups() language plpgsql as $$
begin
  drop table if exists a_node, a_lab, a_und;
  create unlogged table a_und as select a as x, b as y from a_edges union select b, a from a_edges;
  create index on a_und (x);
  create unlogged table a_node as
  select a.id, row_number() over (order by a.work_n desc, (a.wikidata is not null) desc, a.id) as r
  from a_base a where a.id in (select x from a_und);
  create index on a_node (id);
  create index on a_node (r);
  create unlogged table a_lab as select id, r as l from a_node;
  create index on a_lab (id);
  analyze a_und; analyze a_node; analyze a_lab;
  loop
    update a_lab l set l = m.l
    from (select u.x as id, min(l2.l) as l from a_und u join a_lab l2 on l2.id = u.y group by u.x) m
    where m.id = l.id and m.l < l.l;
    exit when not found;
  end loop;
end $$;
-- Groups chained into a conflict (Alan Jones 1933 - undated Alan Jones - Alan Jones 1948):
-- first drop name/initial edges touching records with no dates or ids, then, if a group still
-- conflicts, all of its name/initial edges.
create or replace procedure split_conflicts(strict boolean) language plpgsql as $$
declare use_death boolean := coalesce(current_setting('tbdb.use_death', true), 'on') <> 'off';
begin
  drop table if exists a_badgrp;
  create unlogged table a_badgrp as
  select l.l from a_lab l join a_base b on b.id = l.id
  group by l.l
  having max(b.born) - min(b.born) > 2
      or (use_death and max(b.died) - min(b.died) > 2)
      or count(distinct b.viaf) filter (where b.viaf ~ '^\d+$') > 1
      or count(distinct b.wikidata) filter (where b.wikidata ~ '^Q\d+$') > 1;
  raise notice 'conflicting groups (strict=%): %', strict, (select count(*) from a_badgrp);
  delete from a_edges e
  using a_lab l, a_badgrp g, a_base x, a_base y
  where l.id = e.a and g.l = l.l and x.id = e.a and y.id = e.b and e.kind in ('name', 'cov')
    and (strict
         or (x.born is null and x.died is null and x.viaf is null and x.wikidata is null)
         or (y.born is null and y.died is null and y.viaf is null and y.wikidata is null));
  drop table a_badgrp;
end $$;
call author_groups();
call split_conflicts(false);
call author_groups();
call split_conflicts(true);
call author_groups();

create unlogged table am as
select l.id as dup, n.id as canon from a_lab l join a_node n on n.r = l.l where l.id <> n.id;
create index on am (dup);
analyze am;
-- Groups can chain through short names ("A. Smith" links Andrew Smith and Aaron Smith).
-- Keep a merge only when the merged name fits the survivor's name (or the reverse), or they
-- share an authority id. Split-off authors regroup only with exact name matches from the same
-- group, and a short name that also fits a split-off author stays separate (ambiguous).
drop table if exists am_bad, am_regroup;
create unlogged table am_bad as
select m.dup, m.canon
from am m join a_base d on d.id = m.dup join a_base c on c.id = m.canon
where d.nn <> c.nn
  and not name_covered(d.toks, c.toks) and not name_covered(c.toks, d.toks)
  and not coalesce(d.wikidata = c.wikidata, false)
  and not coalesce(d.viaf = c.viaf, false)
  and not coalesce(d.isni = c.isni, false);
create index on am_bad (canon);
analyze am_bad;
insert into am_bad
select distinct m.dup, m.canon
from am m
join a_base d on d.id = m.dup
join am_bad b on b.canon = m.canon
join a_base x on x.id = b.dup
where m.dup not in (select dup from am_bad)
  and d.nn <> x.nn and name_covered(d.toks, x.toks)
  and not exists (select 1 from a_base c where c.id = m.canon
                  and (coalesce(d.wikidata = c.wikidata, false) or coalesce(d.viaf = c.viaf, false) or coalesce(d.isni = c.isni, false)));
create unlogged table am_regroup as
select dup, new_canon
from (select b.dup, first_value(b.dup) over (partition by b.canon, d.nn order by d.work_n desc, b.dup) as new_canon
      from am_bad b join a_base d on d.id = b.dup) x
where dup <> new_canon;
select (select count(*) from am_bad) as merges_undone, (select count(*) from am_regroup) as regrouped_by_exact_name;
delete from am using am_bad b where am.dup = b.dup;
insert into am (dup, canon) select dup, new_canon from am_regroup;
drop table am_bad, am_regroup;
analyze am;
select count(*) as authors_merged from am;
drop table a_pairs, a_und, a_lab, a_node;

-- Work-author links on surviving authors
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
drop table if exists w_base, e_cnt, e_key, wm, w_canon cascade;
delete from w_raw where id >= 1000000000;   -- TBDB works from a previous run (section 3)
delete from wa_m where work_id >= 1000000000;

create unlogged table e_cnt as
select work_id, count(*) as n from e_raw where work_id is not null group by 1;
create index on e_cnt (work_id);

create unlogged table w_base as
select id, a1, score, eds,
       case when split_part(tk, '|', 1) in (select t from generic_titles) or length(tk) < 4
            then norm_key(title || ' ' || coalesce(subtitle, '')) else tk end as k
from (
  select w.id, w.title, w.subtitle, f.author_id as a1,
         coalesce(p.score, 0) as score, coalesce(c.n, 0) as eds,
         work_key(w.title, w.subtitle, coalesce(ab.toks[cardinality(ab.toks)], '')) as tk
  from w_raw w
  left join (select distinct on (work_id) work_id, author_id from wa_m order by work_id, position, author_id) f on f.work_id = w.id
  left join a_base ab on ab.id = f.author_id
  left join pop p on p.id = w.id
  left join e_cnt c on c.work_id = w.id
  where w.title is not null
) x;
create index on w_base (id);
analyze w_base;
drop table e_cnt;

-- What the work's editions are called, by majority. Open Library often files each volume of a
-- series as a work titled only with the series ("The Unbeatable Squirrel Girl"), with the volume
-- in the edition titles ("... Vol. 8: My Best Friend's Squirrel"); such works must not merge.
create unlogged table e_key as
select work_id, k as ek
from (select e.work_id, work_key(e.title, e.subtitle, coalesce(ab.toks[cardinality(ab.toks)], '')) as k,
             row_number() over (partition by e.work_id order by count(*) desc, length(work_key(e.title, e.subtitle, coalesce(ab.toks[cardinality(ab.toks)], ''))) desc, 2) as rn
      from e_raw e
      join w_base w on w.id = e.work_id
      left join a_base ab on ab.id = w.a1
      where e.title is not null
      group by e.work_id, 2) x
where rn = 1;
create index on e_key (work_id);
analyze e_key;

create unlogged table wm as
select id as dup, canon
from (select w.id, first_value(w.id) over (partition by w.a1, w.k, coalesce(ek.ek, w.k) order by w.score desc, w.eds desc, w.id) as canon
      from w_base w left join e_key ek on ek.work_id = w.id
      where w.a1 is not null and length(w.k) >= 3) x
where id <> canon;
create index on wm (dup);
drop table e_key;
analyze wm;
select count(*) as works_merged from wm;

create unlogged table w_canon as
select w.id, coalesce(wm.canon, w.id) as canon from w_base w left join wm on wm.dup = w.id;
create index on w_canon (id);
analyze w_canon;

-- ===========================================================================
-- 3. Editions -> works
-- ===========================================================================
drop table if exists orphan_key, e_work, e_orph, e_syn cascade;

create unlogged table e_work as
select e.id, c.canon as work_id from e_raw e left join w_canon c on c.id = e.work_id;
create index on e_work (id);
analyze e_work;

-- Editions without a work: first author (surviving id) and title keys
create unlogged table e_orph as
select id, title, subtitle, publishers, author_ids, a1,
       case when split_part(tk, '|', 1) in (select t from generic_titles) or length(tk) < 4
            then norm_key(coalesce(title, '') || ' ' || coalesce(subtitle, '')) else tk end as k
from (
  select e.id, e.title, e.subtitle, e.publishers, e.author_ids, ab.id as a1,
         work_key(e.title, e.subtitle, coalesce(ab.toks[cardinality(ab.toks)], '')) as tk
  from e_raw e
  join e_work ew on ew.id = e.id and ew.work_id is null
  left join am on am.dup = e.author_ids[1]
  left join a_base ab on ab.id = coalesce(am.canon, e.author_ids[1])
) x;
analyze e_orph;

-- Attach to the one existing work with the same title key and first author
create unlogged table orphan_key as
select w.k, w.a1, min(c.canon) as canon
from w_base w join w_canon c on c.id = w.id
where w.a1 is not null
group by w.k, w.a1
having count(distinct c.canon) = 1;
create index on orphan_key (k, a1);
analyze orphan_key;

update e_work ew set work_id = ok.canon
from e_orph o join orphan_key ok on ok.k = o.k and ok.a1 = o.a1
where ew.id = o.id;
delete from e_orph o using e_work ew where ew.id = o.id and ew.work_id is not null;
select count(*) as orphans_left_for_new_works from e_orph;

-- The rest become TBDB works: one per (title key, first author), or (full title, publisher)
-- when there is no author. Editions without any title stay without a work.
create unlogged table e_syn as
select id, 1000000000 + min(id) over (partition by g) as work_id
from (select id,
             case when a1 is not null then 'a' || a1 || ':' || k
                  else 'p' || coalesce(norm_key(publishers[1]), '') || ':' || norm_key(coalesce(title, '') || ' ' || coalesce(subtitle, ''))
             end as g
      from e_orph
      where length(k) >= 1 and btrim(coalesce(title, '')) <> '') x;
create index on e_syn (id);
analyze e_syn;

insert into w_raw (id, title, subtitle)
select s.work_id, o.title, o.subtitle
from e_syn s join e_orph o on o.id = s.id
where s.work_id = 1000000000 + s.id;

insert into wa_m (work_id, author_id, position, role)
select s.work_id, a.author_id, min(a.o - 1)::smallint, null
from e_syn s
join e_orph o on o.id = s.id
cross join lateral (select coalesce(am.canon, x) as author_id, o2 as o
                    from unnest(o.author_ids) with ordinality u(x, o2) left join am on am.dup = x) a
where s.work_id = 1000000000 + s.id and a.author_id in (select id from a_base)
group by s.work_id, a.author_id;

insert into w_canon (id, canon) select distinct work_id, work_id from e_syn;
update e_work ew set work_id = s.work_id from e_syn s where s.id = ew.id;
analyze w_canon; analyze e_work; analyze wa_m;
select (select count(distinct work_id) from e_syn) as tbdb_works_created,
       (select count(*) from e_work where work_id is null) as editions_without_work;
drop table e_orph, e_syn, orphan_key;

-- ===========================================================================
-- 4. Per-work aggregates
-- ===========================================================================
drop table if exists e_stats, w_agg, subj_raw, subj_class, ws, subject_canon, ws_subjects, ws_other, w_lists, w_auth, w_alt cascade;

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

-- Other titles a work is published under: its editions' titles (and merged works' titles)
-- that differ from the work's own, most common first ("Kafka on the Shore" for 海辺のカフカ).
create unlogged table w_alt as
with t as (
  select ew.work_id, e.title, count(*) as n
  from e_raw e join e_work ew on ew.id = e.id
  where ew.work_id is not null and e.title is not null
  group by 1, 2
  union all
  select c.canon, w.title, 1 from w_canon c join w_raw w on w.id = c.id
  where c.id <> c.canon and w.title is not null
),
g as (
  select t.work_id, norm_title(t.title) as nt, sum(t.n) as n, (array_agg(t.title order by t.n desc, t.title))[1] as title
  from t group by 1, 2
),
r as (
  select g.work_id, g.title, g.n, row_number() over (partition by g.work_id order by g.n desc, g.title) as rn
  from g join w_raw w on w.id = g.work_id
  where length(g.nt) >= 2 and g.nt <> norm_title(w.title)
)
select work_id, array_agg(title order by rn) as alt_titles from r where rn <= 8 group by 1;
create index on w_alt (work_id);
analyze w_alt;

-- Author names per canonical work (merged members' authors, first-seen order)
create unlogged table w_auth as
select c.canon as work_id, wa.author_id, min(wa.position + case when c.id = c.canon then 0 else 100 end) as position, min(wa.role) as role
from w_canon c join wa_m wa on wa.work_id = c.id
group by 1, 2;
create index on w_auth (work_id);
analyze w_auth;

-- ===========================================================================
-- 5. Final tables (one insert each; secondary indexes are built on the server).
--    Intermediate tables are dropped as soon as nothing below needs them (disk).
-- ===========================================================================
drop table if exists ws, subj_class, subject_canon;
truncate subjects, isbns, editions, work_authors, works, authors, redirects cascade;
drop index if exists authors_name_trgm, works_search_idx, works_title_trgm, works_popularity_idx, works_subjects_idx,
  work_authors_author_idx, editions_work_idx, subjects_name_trgm;
-- Build database only: no foreign keys (the cleaning above guarantees them) and no WAL;
-- the server loads the rows with COPY and recreates its own constraints.
do $$ declare r record; begin
  for r in select conrelid::regclass as t, conname from pg_constraint where contype = 'f'
           and conrelid::regclass::text in ('works','authors','work_authors','editions','isbns','redirects','subjects') loop
    execute format('alter table %s drop constraint %I', r.t, r.conname);
  end loop;
end $$;
-- The build database may predate alt_titles / author_aliases: recreate search_vector to match schema.sql
alter table works add column if not exists alt_titles text[] not null default '{}';
alter table works add column if not exists author_aliases text[] not null default '{}';
alter table works drop column if exists search_vector;
alter table works add column search_vector tsvector generated always as (
    setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(subtitle, '')), 'B') ||
    setweight(to_tsvector('simple', coalesce(immutable_array_to_string(author_names, ' '), '')), 'B') ||
    setweight(to_tsvector('simple', coalesce(immutable_array_to_string(alt_titles, ' '), '')), 'B') ||
    setweight(to_tsvector('simple', coalesce(immutable_array_to_string(author_aliases, ' '), '')), 'C')
  ) stored;
alter table authors set unlogged;
alter table works set unlogged;
alter table work_authors set unlogged;
alter table editions set unlogged;
alter table isbns set unlogged;
alter table redirects set unlogged;
alter table subjects set unlogged;

-- Surviving authors keep the merged records' names as alternate names.
insert into authors (id, ol_key, name, personal_name, alternate_names, birth_date, death_date, bio, photo_id,
                     wikidata_id, remote_ids, links, work_count)
select a.id, 'OL' || a.id || 'A', coalesce(a.name, a.personal_name, 'Unknown'), a.personal_name,
       array_remove(dedupe_ci(coalesce(a.alternate_names, '{}') || coalesce(dn.names, '{}'), 50), coalesce(a.name, a.personal_name)),
       a.birth_date, a.death_date, clean_description(a.bio), a.photo_id,
       a.wikidata, coalesce(a.remote_ids, '{}'), coalesce(a.links, '[]'),
       coalesce(n.n, 0)
from a_raw a
left join (select author_id, count(*) as n from w_auth group by 1) n on n.author_id = a.id
left join (select am.canon, array_agg(distinct b.name) as names from am join a_base b on b.id = am.dup group by am.canon) dn
  on dn.canon = a.id
where not exists (select 1 from am where am.dup = a.id);

insert into works (id, ol_key, title, subtitle, description, first_publish_year, cover_id,
                   subjects, subject_people, subject_places, subject_times, series, awards, author_names,
                   edition_count, want_to_read_count, reading_count, read_count, ratings_count, ratings_avg, popularity,
                   low_content, alt_titles, author_aliases)
select w.id,
       case when w.id >= 1000000000 then 'TB' || (w.id - 1000000000) || 'W' else 'OL' || w.id || 'W' end,
       w.title, w.subtitle,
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
       g.score,
       is_low_content(w.title, w.subtitle),
       coalesce(alt.alt_titles, '{}'),
       coalesce((select dedupe_ci(array_agg(n order by wa.position, o), 10)
                 from w_auth wa join authors ar on ar.id = wa.author_id
                 cross join lateral unnest(ar.alternate_names || array[ar.personal_name]) with ordinality u(n, o)
                 where wa.work_id = w.id and wa.position < 3 and n is not null), '{}')
from w_raw w
join w_agg g on g.id = w.id
left join e_stats s on s.work_id = w.id
left join ws_subjects sj on sj.work_id = w.id
left join ws_other o on o.work_id = w.id
left join w_lists l on l.id = w.id
left join w_alt alt on alt.work_id = w.id
where w.title is not null;
drop table w_agg, e_stats, ws_subjects, ws_other, w_lists, w_alt;

insert into work_authors (work_id, author_id, position, role)
select wa.work_id, wa.author_id,
       (row_number() over (partition by wa.work_id order by wa.position, wa.author_id) - 1)::smallint, wa.role
from w_auth wa
where exists (select 1 from authors a where a.id = wa.author_id)
  and exists (select 1 from works w where w.id = wa.work_id);
drop table w_auth;

insert into editions (id, ol_key, work_id, title, subtitle, publishers, publish_date, publish_year,
                      number_of_pages, physical_format, languages, cover_id, isbn_13, isbn_10, identifiers)
select e.id, 'OL' || e.id || 'M', w.id,
       coalesce(e.title, w.title, ''), e.subtitle, coalesce(e.publishers, '{}'), e.publish_date, ol_year(e.publish_date),
       e.pages, nullif(lower(e.format), ''), coalesce(e.languages, '{}'), e.cover_id,
       coalesce(e.isbn_13, '{}'), coalesce(e.isbn_10, '{}'), coalesce(e.identifiers, '{}')
from e_raw e
join e_work ew on ew.id = e.id
left join works w on w.id = ew.work_id;
drop table e_work;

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

-- Old keys keep resolving: works/authors merged here, and Open Library's own redirects.
insert into redirects (ol_key, target)
select 'OL' || dup || 'W', 'OL' || canon || 'W' from wm
union all
select 'OL' || dup || 'A', 'OL' || canon || 'A' from am
on conflict do nothing;
insert into redirects (ol_key, target)
select 'OL' || r.src || 'W', w.ol_key
from redir r join works w on w.id = coalesce((select canon from wm where dup = r.dst), r.dst)
where r.kind = 'w'
on conflict do nothing;
insert into redirects (ol_key, target)
select 'OL' || r.src || 'A', a.ol_key
from redir r join authors a on a.id = coalesce((select canon from am where dup = r.dst), r.dst)
where r.kind = 'a'
on conflict do nothing;

insert into subjects (name, work_count)
select s, count(*) from works, unnest(subjects) s group by s;

analyze authors; analyze works; analyze work_authors; analyze editions; analyze isbns; analyze redirects; analyze subjects;

select (select count(*) from works) as works,
       (select count(*) from works where id >= 1000000000) as tbdb_works,
       (select count(*) from works where low_content) as low_content,
       (select count(*) from authors) as authors,
       (select count(*) from editions) as editions,
       (select count(*) from editions where work_id is null) as editions_without_work,
       (select count(*) from isbns) as isbns,
       (select count(*) from wm) as works_merged,
       (select count(*) from am) as authors_merged,
       (select count(*) from redirects) as redirects,
       (select count(*) from subjects) as subjects;
