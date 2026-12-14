-- Write the Library of Congress delta (loc_d_* tables from db/merge-loc.sql) into the catalog,
-- replacing LoC rows from an earlier run. Runs on the build database and on the server.
\set ON_ERROR_STOP on
begin;

-- Works and authors whose counts change: those touched before and after this run
create temp table touched_works as
select distinct work_id from editions where id >= 20000000000 and work_id is not null
union select distinct work_id from loc_d_editions where work_id is not null;
create temp table touched_authors as
select distinct author_id from work_authors where work_id in (select work_id from touched_works)
union select distinct author_id from loc_d_work_authors;

-- Earlier LoC rows (ids: editions 20e9+, works 30e9+, authors 40e9+)
delete from isbns where edition_id >= 20000000000;
delete from editions where id >= 20000000000;
delete from work_authors where work_id >= 30000000000 and work_id < 40000000000;
delete from redirects where target like 'LC%';
delete from works where id >= 30000000000 and id < 40000000000;
delete from authors where id >= 40000000000;

insert into authors (id, ol_key, name, birth_date, death_date)
select id, 'LC' || n || 'A', name, born::text, died::text from loc_d_authors;

insert into works (id, ol_key, title, subtitle, description, first_publish_year, subjects, subject_people, subject_places,
                   author_names, low_content)
select id, ol_key, title, subtitle, description, first_publish_year, subjects, subject_people, subject_places,
       author_names, low_content
from loc_d_works;

insert into work_authors (work_id, author_id, position)
select work_id, author_id, position from loc_d_work_authors;

insert into editions (id, ol_key, work_id, title, subtitle, publishers, publish_date, publish_year, number_of_pages,
                      languages, isbn_13, identifiers)
select id, ol_key, work_id, title, subtitle, publishers, publish_date, publish_year, pages, languages, isbn_13, identifiers
from loc_d_editions;

insert into isbns (isbn13, edition_id)
select isbn13, edition_id from loc_d_isbns
on conflict (isbn13) do nothing;

-- one grouped pass each (no per-row count: the build database has no index on editions.work_id)
update works w set edition_count = coalesce(c.n, 0)
from touched_works t
left join (select work_id, count(*) as n from editions where work_id in (select work_id from touched_works) group by 1) c
  on c.work_id = t.work_id
where w.id = t.work_id;
update authors a set work_count = coalesce(c.n, 0)
from touched_authors t
left join (select author_id, count(*) as n from work_authors where author_id in (select author_id from touched_authors) group by 1) c
  on c.author_id = t.author_id
where a.id = t.author_id;
insert into subjects (name, work_count)
select s, count(*) from loc_d_works, unnest(subjects) s group by s
on conflict (name) do nothing;

select (select count(*) from loc_d_editions) as editions_added,
       (select count(*) from loc_d_editions where work_id < 30000000000) as joined_existing_works,
       (select count(*) from loc_d_works) as new_works,
       (select count(*) from loc_d_authors) as new_authors,
       (select count(*) from loc_d_isbns) as isbns_added;
commit;
-- the build database skips this (the server rebuilds search_hot when the catalog ships)
\if :{?no_search_hot}
\else
\ir search-hot.sql
\endif
analyze works; analyze editions; analyze authors; analyze isbns; analyze work_authors;
