-- TBDB catalog schema (v0)
-- Source of truth for the prototype is the Open Library dump.
-- Every row keeps its Open Library key (ol_key) so we can re-sync and credit the source.
--
-- IDs are stable across rebuilds: a TBDB id is the numeric part of the Open Library key
-- (OL45883W -> work 45883). Records that don't come from Open Library will be allocated
-- from a separate range (>= 10^10).

create extension if not exists pg_trgm;
create extension if not exists vector;

-- array_to_string is only STABLE; generated columns need IMMUTABLE
create or replace function immutable_array_to_string(text[], text)
  returns text language sql immutable parallel safe
  as $$ select array_to_string($1, $2) $$;

-- ---------------------------------------------------------------------------
-- Authors
-- ---------------------------------------------------------------------------
create table if not exists authors (
  id               bigint primary key,              -- stable: numeric part of the Open Library key
  ol_key           text not null unique,            -- e.g. OL23919A
  name             text not null,
  personal_name    text,
  alternate_names  text[] not null default '{}',
  birth_date       text,                            -- OL dates are free text ("31 July 1965", "c. 1800")
  death_date       text,
  bio              text,
  photo_id         integer,                         -- covers.openlibrary.org/a/id/<photo_id>-M.jpg
  wikidata_id      text,
  remote_ids       jsonb not null default '{}',     -- viaf, isni, goodreads, librarything, ...
  links            jsonb not null default '[]',
  work_count       integer not null default 0,
  updated_at       timestamptz not null default now()
);

create index if not exists authors_name_trgm on authors using gin (name gin_trgm_ops);
create index if not exists authors_known_name_trgm on authors using gin (name gin_trgm_ops) where work_count >= 3;

-- ---------------------------------------------------------------------------
-- Works: the abstract book ("Dune"), independent of any printing
-- ---------------------------------------------------------------------------
create table if not exists works (
  id                  bigint primary key,           -- stable: numeric part of the Open Library key
  ol_key              text not null unique,         -- e.g. OL45883W
  title               text not null,
  subtitle            text,
  description         text,
  first_publish_year  integer,
  cover_id            integer,                      -- covers.openlibrary.org/b/id/<cover_id>-L.jpg
  subjects            text[] not null default '{}',
  subject_people      text[] not null default '{}',
  subject_places      text[] not null default '{}',
  subject_times       text[] not null default '{}',
  series              text[] not null default '{}', -- e.g. {"Hardy Boys"}
  awards              text[] not null default '{}', -- e.g. {"Hugo Award (Novel)"}
  author_names        text[] not null default '{}', -- denormalised for search + list responses
  edition_count       integer not null default 0,
  -- popularity signals (Open Library reading log + ratings)
  want_to_read_count  integer not null default 0,
  reading_count       integer not null default 0,
  read_count          integer not null default 0,
  ratings_count       integer not null default 0,
  ratings_avg         real,
  popularity          real not null default 0,
  low_content         boolean not null default false, -- blank notebooks, planners, puzzle books
  search_vector       tsvector generated always as (
    setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(subtitle, '')), 'B') ||
    setweight(to_tsvector('simple', coalesce(immutable_array_to_string(author_names, ' '), '')), 'B')
  ) stored,
  embedding           vector(768),                  -- reserved for semantic search / similar_books
  updated_at          timestamptz not null default now()
);

alter table works add column if not exists low_content boolean not null default false;

create index if not exists works_search_idx on works using gin (search_vector);
-- "Hot" works (read on Open Library or in 3+ editions, not low-content) are searched first;
-- the predicate must match HOT in src/catalog.ts.
create index if not exists works_hot_search_idx on works using gin (search_vector)
  where (popularity > 0 or edition_count >= 3) and not low_content;
create index if not exists works_hot_title_trgm on works using gin (title gin_trgm_ops)
  where (popularity > 0 or edition_count >= 3) and not low_content;
create index if not exists works_popularity_idx on works (popularity desc);
create index if not exists works_subjects_idx on works using gin (subjects);

create table if not exists work_authors (
  work_id    bigint not null references works(id) on delete cascade,
  author_id  bigint not null references authors(id) on delete cascade,
  position   smallint not null default 0,
  role       text,
  primary key (work_id, author_id)
);

create index if not exists work_authors_author_idx on work_authors (author_id);

-- ---------------------------------------------------------------------------
-- Editions: a specific printing (2019 paperback, ISBN ...)
-- ---------------------------------------------------------------------------
create table if not exists editions (
  id               bigint primary key,              -- stable: numeric part of the Open Library key
  ol_key           text not null unique,            -- e.g. OL7353617M
  work_id          bigint references works(id) on delete cascade,
  title            text not null,
  subtitle         text,
  publishers       text[] not null default '{}',
  publish_date     text,
  publish_year     integer,
  number_of_pages  integer,
  physical_format  text,                            -- paperback, hardcover, ebook, ...
  languages        text[] not null default '{}',    -- ISO 639-2 codes (eng, fre, ...)
  cover_id         integer,
  isbn_13          text[] not null default '{}',
  isbn_10          text[] not null default '{}',
  identifiers      jsonb not null default '{}',     -- goodreads, librarything, amazon, ...
  updated_at       timestamptz not null default now()
);

create index if not exists editions_work_idx on editions (work_id);

-- One row per ISBN (ISBN-10s normalised to ISBN-13) for O(1) lookup
create table if not exists isbns (
  isbn13      text primary key,
  edition_id  bigint not null references editions(id) on delete cascade
);

-- ---------------------------------------------------------------------------
-- Subjects: frequency table, used for browsing and to weight similarity
-- (a shared "Wizards" says far more than a shared "Fiction")
-- ---------------------------------------------------------------------------
create table if not exists subjects (
  name        text primary key,
  work_count  integer not null
);

create index if not exists subjects_name_trgm on subjects using gin (name gin_trgm_ops);
create index if not exists subjects_lower_idx on subjects (lower(name));
create index if not exists subjects_count_idx on subjects (work_count desc);

-- ---------------------------------------------------------------------------
-- Redirects: duplicate works merged by TBDB (and, later, Open Library merges).
-- Old keys stay resolvable: /v1/works/OL1234W -> the canonical work.
-- ---------------------------------------------------------------------------
create table if not exists redirects (
  ol_key  text primary key,
  target  text not null
);


-- ISBNs outside the curated catalog
\ir isbn-tables.sql
