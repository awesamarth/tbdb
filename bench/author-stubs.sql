-- Read-only count: author "stubs" (1-2 works, no dates, no ids) that share a normalised name with
-- a "real" author record (dates, Wikidata/VIAF ids, or 3+ works). Decides whether a stub merge is worth it.
set work_mem = '512MB';
create temp table an as
  select id, lower(regexp_replace(name, '[^[:alnum:]]+', '', 'g')) as k, work_count,
    (wikidata_id is not null or remote_ids <> '{}'::jsonb or coalesce(birth_date, '') ~ '[0-9]'
     or coalesce(death_date, '') ~ '[0-9]' or work_count >= 3) as real
  from authors where work_count > 0;
create index on an (k);
analyze an;

create temp table stub as
  select s.id, s.k, (select count(*) from an r where r.k = s.k and r.real) as reals
  from an s
  where not s.real and length(s.k) >= 6
    and exists (select 1 from an r where r.k = s.k and r.real);

create temp table stub_pop as
  select s.id, s.reals, coalesce(sum(w.popularity), 0) as readers
  from stub s left join work_authors wa on wa.author_id = s.id left join works w on w.id = wa.work_id
  group by 1, 2;

select case when reals = 1 then 'one real author with that name'
            when reals <= 3 then '2-3 real authors (needs more evidence)'
            else '4+ real authors (common name)' end as case,
       count(*) as stubs, count(*) filter (where readers > 0) as stubs_with_readers, sum(readers) as readers
from stub_pop group by 1 order by 1;
