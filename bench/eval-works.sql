-- Work merge precision on the Goodreads benchmark (bench/data/goodreads-editions.jsonl loaded
-- into table gr): pairs of benchmark ISBNs that were separate Open Library works but share a
-- TBDB work. A pair disagrees when Goodreads gives a different title or author.
drop table if exists gr_map;
create unlogged table gr_map as
select g.isbn13, g.title, g.author,
       norm_title(regexp_replace(g.title, '\s*\([^)]*#[^)]*\)\s*$', '')) as gt,
       name_surname(g.author) as gs,
       e.id as edition_id, e.work_id as tbdb_work, r.work_id as ol_work
from gr g join isbns i on i.isbn13 = g.isbn13 join editions e on e.id = i.edition_id
left join e_raw r on r.id = e.id;
select a.title t1, a.author a1, b.title t2, b.author a2,
       ((a.gt = b.gt or a.gt like b.gt || '%' or b.gt like a.gt || '%') and a.gs = b.gs) as agree
from gr_map a join gr_map b on b.tbdb_work = a.tbdb_work and b.isbn13 > a.isbn13
where a.ol_work is distinct from b.ol_work
order by agree, t1;
