-- Author search: authors.popularity (sum of the author's works' popularity) and author_hot, a compact
-- copy of the authors people read with searchable names (name + alternate names, so "Haruki Murakami"
-- finds 村上春樹) and a trigram index, small enough to stay in memory (like search_hot for works).
-- Run after the catalog is loaded (scripts/ship-catalog.sh index). Idempotent.
set work_mem = '256MB';

alter table authors add column if not exists popularity bigint not null default 0;
alter table authors drop column if exists search_names;

create temp table author_pop as
  select wa.author_id as id, sum(w.popularity)::bigint as popularity
  from works w join work_authors wa on wa.work_id = w.id
  where w.popularity > 0
  group by 1;
alter table author_pop add primary key (id);

update authors a set popularity = 0
where a.popularity > 0 and not exists (select 1 from author_pop p where p.id = a.id);

update authors a
set popularity = p.popularity
from author_pop p
where p.id = a.id and a.popularity <> p.popularity;

drop table if exists author_hot;
create table author_hot as
  select id, name, popularity,
    left(name || coalesce(' | ' || nullif(array_to_string(alternate_names[1:10], ' | '), ''), ''), 1000) as search_names
  from authors where popularity > 0;
alter table author_hot add primary key (id);
create index author_hot_names_trgm on author_hot using gin (search_names gin_trgm_ops);
analyze author_hot;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'tbdb_api') then grant select on author_hot to tbdb_api; end if;
end $$;

-- exact-name lookups among all authors
create index if not exists authors_lower_name on authors (lower(name));
analyze authors;
