-- ---------------------------------------------------------------------------
-- ISBNs outside the curated catalog
-- ---------------------------------------------------------------------------
-- Every ISBN in the full Open Library dump, one row each (built by db/ol-isbn.sql,
-- loaded by scripts/load-ol-isbn.sh). Not part of the curated catalog dump.
create table if not exists ol_isbn (
  isbn13        bigint primary key,
  edition_id    bigint not null,
  work_id       bigint,
  title         text,
  subtitle      text,
  authors       text[] not null default '{}',
  publishers    text[] not null default '{}',
  publish_date  text,
  publish_year  smallint,
  pages         integer,
  format        text,
  languages     text[] not null default '{}',
  cover_id      bigint,
  work_title    text
);

-- ISBNs fetched on demand from other catalogs (src/sources.ts). found = false caches a miss.
create table if not exists external_isbn (
  isbn13      text primary key,
  found       boolean not null,
  source      text,
  data        jsonb,
  fetched_at  timestamptz not null default now()
);
