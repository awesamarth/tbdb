-- Random sample of stubs whose normalised name matches exactly one real author: stub's top book, the
-- real author's Goodreads id (if known) and top book. For checking same-person on Goodreads.
set work_mem = '512MB';
create temp table an as
  select id, name, lower(regexp_replace(name, '[^[:alnum:]]+', '', 'g')) as k, work_count, remote_ids->>'goodreads' as gr,
    (wikidata_id is not null or remote_ids <> '{}'::jsonb or coalesce(birth_date, '') ~ '[0-9]'
     or coalesce(death_date, '') ~ '[0-9]' or work_count >= 3) as real
  from authors where work_count > 0;
create index on an (k); analyze an;
create temp table pair as
  select s.id as stub, s.name as stub_name, r.id as real, r.name as real_name, r.gr
  from an s join an r on r.k = s.k and r.real
  where not s.real and length(s.k) >= 6
    and (select count(*) from an r2 where r2.k = s.k and r2.real) = 1;
create temp table top as
  select distinct on (wa.author_id) wa.author_id, w.title, w.popularity
  from work_authors wa join works w on w.id = wa.work_id
  where wa.author_id in (select stub from pair union select real from pair)
  order by wa.author_id, w.popularity desc, w.id;
\copy (select * from ((select p.stub, p.stub_name, st.title, st.popularity, p.real, p.real_name, p.gr, rt.title from pair p join top st on st.author_id = p.stub join top rt on rt.author_id = p.real where st.popularity > 0 order by md5(p.stub::text) limit 60) union all (select p.stub, p.stub_name, st.title, st.popularity, p.real, p.real_name, p.gr, rt.title from pair p join top st on st.author_id = p.stub join top rt on rt.author_id = p.real where st.popularity = 0 order by md5(p.stub::text) limit 40)) x) to '/tmp/stubchk/sample.tsv' with (format csv, delimiter E'\t', header)
