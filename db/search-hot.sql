-- search_hot: the well-known works (read on Open Library or in 3+ editions, not low-content), with
-- only what search ranking needs, ordered by popularity. Small enough to stay in memory, so search
-- doesn't read the big works table at random. Rebuild after loading or changing works.
--   psql -d tbdb -f db/search-hot.sql
\set ON_ERROR_STOP on
\timing on
set maintenance_work_mem = '1GB';
set work_mem = '512MB';
begin;
drop table if exists search_hot_new;
create table search_hot_new as
-- titles / authors: everything ranking compares the query with (alternative titles, author aliases)
select w.id, w.popularity, w.title,
       concat_ws(' | ', w.title, nullif(immutable_array_to_string(w.alt_titles, ' | '), '')) as titles,
       concat_ws(' | ', nullif(immutable_array_to_string(w.author_names, ' '), ''), nullif(immutable_array_to_string(w.author_aliases, ' | '), '')) as authors,
       w.search_vector, w.subjects, w.first_publish_year as year
from works w
where (w.popularity > 0 or w.edition_count >= 3) and not w.low_content
order by w.popularity desc, w.id;
alter table search_hot_new add primary key (id);
create index on search_hot_new using gin (search_vector);
create index on search_hot_new using gin (subjects);
create index on search_hot_new (popularity desc, id);
create index on search_hot_new using gin (titles gin_trgm_ops) where popularity >= 5;   -- typo matching (TYPO_MIN_POPULARITY)
drop table if exists search_hot;
alter table search_hot_new rename to search_hot;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'tbdb_api') then grant select on search_hot to tbdb_api; end if;
end $$;
commit;
analyze search_hot;
select pg_size_pretty(pg_total_relation_size('search_hot')) as size, count(*) as works from search_hot;
