-- Staging tables for the Open Library import. UNLOGGED = fast, throwaway.
set client_min_messages = warning;
drop table if exists stg_ratings, stg_reading_log, stg_popular, stg_works, stg_authors, stg_editions;

create unlogged table stg_ratings (
  work_key     text,
  edition_key  text,
  rating       smallint,
  rated_on     date
);

create unlogged table stg_reading_log (
  work_key     text,
  edition_key  text,
  shelf        text,          -- 'Want to Read' | 'Currently Reading' | 'Already Read'
  logged_on    date
);

create unlogged table stg_popular (
  ol_key         text primary key,   -- bare key, e.g. OL45883W
  want_to_read   integer not null,
  reading        integer not null,
  read           integer not null,
  ratings_count  integer not null,
  ratings_avg    real,
  score          real not null
);

create unlogged table stg_works    (ol_key text primary key, data jsonb not null);
create unlogged table stg_authors  (ol_key text primary key, data jsonb not null);
create unlogged table stg_editions (ol_key text primary key, work_key text not null, data jsonb not null);
