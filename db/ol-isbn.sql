-- Build the lean ISBN lookup table from the full Open Library import (database tbdb_full,
-- loaded by scripts/ingest-full.ts). One row per ISBN-13, with author names resolved, so the
-- server needs neither the 57M-row editions table nor the 15M-row authors table.
--
--   psql -d tbdb_full -f db/ol-isbn.sql
--   psql -d tbdb_full -c "\copy ol_isbn to program 'gzip > data/ol_isbn.tsv.gz'"
set client_min_messages = warning;
set work_mem = '512MB';
set maintenance_work_mem = '2GB';

drop table if exists ol_isbn_pick, ol_isbn;

-- When several editions carry the same ISBN (about 10% of ISBNs), keep the most complete record.
create unlogged table ol_isbn_pick as
select distinct on (i.isbn13)
  i.isbn13, e.*
from isbns i
join editions e on e.id = i.edition_id
order by i.isbn13,
  (e.work_id is not null) desc,
  (e.author_ids is not null) desc,
  (e.pages is not null) desc,
  (e.publish_date is not null) desc,
  (e.cover_id is not null) desc,
  e.id;

create unlogged table ol_isbn as
select
  p.isbn13,
  p.id as edition_id,
  p.work_id,
  p.title,
  p.subtitle,
  coalesce((
    select array_agg(a.name order by u.ord)
    from unnest(coalesce(p.author_ids, w.author_ids)) with ordinality u(id, ord)
    join authors a on a.id = u.id
    where a.name is not null
  ), '{}') as authors,
  coalesce(p.publishers, '{}') as publishers,
  p.publish_date,
  p.publish_year,
  p.pages,
  p.format,
  coalesce(p.languages, '{}') as languages,
  coalesce(p.cover_id, w.cover_id) as cover_id,
  w.title as work_title
from ol_isbn_pick p
left join works w on w.id = p.work_id;

drop table ol_isbn_pick;
select count(*) as rows, pg_size_pretty(pg_total_relation_size('ol_isbn')) as size from ol_isbn;
