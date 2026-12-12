create table if not exists external_isbn (
  isbn13      text primary key,
  found       boolean not null,
  source      text,
  data        jsonb,
  fetched_at  timestamptz not null default now()
);
