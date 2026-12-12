-- Shared SQL helpers for db/transform.sql (curated slice) and db/build-catalog.sql (full catalog).
-- ===========================================================================
-- Helpers
-- ===========================================================================
create or replace function ol_text(j jsonb) returns text
language sql immutable parallel safe as $$
  -- OL text fields are either "plain" or {"type": "/type/text", "value": "..."}
  select nullif(btrim(case jsonb_typeof(j)
    when 'string' then j #>> '{}'
    when 'object' then j ->> 'value'
    else null end), '')
$$;

-- Distinct, trimmed strings from a JSON array, keeping first-seen order.
create or replace function ol_text_array(j jsonb, max_items int default 100) returns text[]
language sql immutable parallel safe as $$
  select coalesce(array_agg(v order by o), '{}')
  from (
    select v, min(o) as o
    from (
      select nullif(btrim(e #>> '{}'), '') as v, o
      from jsonb_array_elements(case when jsonb_typeof(j) = 'array' then j else '[]'::jsonb end)
           with ordinality as t(e, o)
      where jsonb_typeof(e) = 'string'
    ) a
    where v is not null
    group by v
    order by min(o)
    limit max_items
  ) s
$$;

create or replace function ol_first_id(j jsonb) returns integer
language sql immutable parallel safe as $$
  -- first positive numeric id from a covers/photos array (OL uses -1 as a placeholder)
  select (e #>> '{}')::integer
  from jsonb_array_elements(case when jsonb_typeof(j) = 'array' then j else '[]'::jsonb end) e
  where jsonb_typeof(e) = 'number' and (e #>> '{}')::numeric > 0 and (e #>> '{}')::numeric < 2147483647
  limit 1
$$;

create or replace function ol_year(t text) returns integer
language sql immutable parallel safe as $$
  select case when y between 1000 and extract(year from now())::int + 2 then y end
  from (select (substring(t from '([0-9]{4})'))::int as y) s
$$;

-- Stable TBDB id: numeric part of an Open Library key (OL45883W -> 45883)
create or replace function ol_id(key text) returns bigint
language sql immutable parallel safe as $$
  select substring(key from '([0-9]+)')::bigint
$$;

create or replace function isbn_clean(t text) returns text
language sql immutable parallel safe as $$
  select nullif(upper(regexp_replace(t, '[^0-9Xx]', '', 'g')), '')
$$;

create or replace function isbn10_to_13(isbn10 text) returns text
language plpgsql immutable parallel safe as $$
declare
  core text;
  total int := 0;
  i int;
begin
  if isbn10 is null or isbn10 !~ '^[0-9]{9}[0-9X]$' then return null; end if;
  core := '978' || substr(isbn10, 1, 9);
  for i in 1..12 loop
    total := total + substr(core, i, 1)::int * (case when i % 2 = 0 then 3 else 1 end);
  end loop;
  return core || ((10 - total % 10) % 10)::text;
end
$$;

-- Open Library descriptions are markdown with catalogue trailers:
--   "...story.\n\n([source][2])\n\nPreceded by: [Book 5][1]\n\n----------\nContains:\n[...](https://...)"
create or replace function clean_description(t text) returns text
language plpgsql immutable parallel safe as $$
declare
  s text := t;
begin
  if s is null then return null; end if;
  s := replace(s, E'\r\n', E'\n');
  s := regexp_replace(s, E'\n\\s*-{3,}.*$', '');                         -- "----------" + "Also contained in / Contains" trailer
  s := regexp_replace(s, E'^\\s*\\[\\d+\\]:\\s*\\S+.*$', '', 'gn');      -- markdown reference definitions
  s := regexp_replace(s, E'^\\s*(Preceded|Followed) by:.*$', '', 'gni'); -- series navigation lines
  s := regexp_replace(s, '\(?\[source\]\[\d+\]\)?', '', 'gi');          -- ([source][2])
  s := regexp_replace(s, '\(\s*source:[^)]*\)', '', 'gi');               -- (source: Wikipedia)
  s := regexp_replace(s, '\[([^\]]+)\]\([^)]*\)', '\1', 'g');            -- [text](url) -> text
  s := regexp_replace(s, '\[([^\]]+)\]\[\d+\]', '\1', 'g');              -- [text][1]   -> text
  s := regexp_replace(s, E'[ \t]+\n', E'\n', 'g');
  s := regexp_replace(s, E'\n{3,}', E'\n\n', 'g');
  s := btrim(s, E' \n\t');
  return case when length(s) >= 20 then s end;
end
$$;

-- Classify one raw Open Library subject.
--   kind: subject | person | place | award | series   (null = drop)
create or replace function classify_subject(raw text, out kind text, out value text)
language plpgsql immutable parallel safe as $$
declare
  s text := btrim(raw);
  l text;
  parts text[];
  i int;
begin
  s := btrim(s, ' ,.;:');                      -- "Large type books." must hit the junk list too
  if s is null or s = '' or length(s) > 100 then return; end if;
  l := lower(s);

  -- Several machine tags glued into one string: "Series:BoxcarChildren, collectionID:..."
  if s ~ '[[:alpha:]]:[[:alnum:]].*,.*[[:alpha:]]:[[:alnum:]]' then return; end if;

  -- Structured tags: award:hugo_award=novel, series:HardyBoys, genre:dark fantasy, nyt:..., lexile:...
  if l like 'award:%' then
    kind := 'award';
    value := initcap(replace(split_part(substr(s, 7), '=', 1), '_', ' '));
    if split_part(substr(s, 7), '=', 2) <> '' then
      value := value || ' (' || initcap(replace(split_part(substr(s, 7), '=', 2), '_', ' ')) || ')';
    end if;
    return;
  elsif l like 'series:%' then
    kind := 'series';
    value := btrim(regexp_replace(replace(substr(s, 8), '_', ' '), '([a-z])([A-Z])', '\1 \2', 'g'));
    if value = '' then kind := null; value := null; end if;
    return;
  elsif l like 'genre:%' then
    s := btrim(substr(s, 7));
    s := upper(left(s, 1)) || substr(s, 2);
    l := lower(s);
  elsif l ~ '^[a-z_]+:' then
    return;
  end if;

  -- Catalogue / library metadata that says nothing about the book
  if l ~ '^(large type books|large print books?|new york times (bestseller|reviewed)|open library staff picks|accessible book|protected daisy|in library|lending library|overdrive|juvenile audience|juvenile works|general|readers|textbooks|long now manual for civilization|reading level.*|spanish language materials|translations into .*|english language|fiction in english|internet archive wishlist|bestsellers?|award winner|award-winning|nonfiction novel|ebook|e-?books?|audiobooks?|open_syllabus_project|staff picks)$' then
    return;
  end if;

  -- Characters and imaginary places belong in their own lists
  -- "Harry Potter (Fictitious character)", "Hardy boys (fictitious characters)", "Arthur (fictitious character : brown)"
  -- (the closing paren is optional: some OL subjects are truncated, "Superman (Fictitious character")
  if s ~* '\(fictitious characters?\M' then
    kind := 'person';
    value := btrim(regexp_replace(s, '\s*\(fictitious characters?\M.*$', '', 'i'));
    return;
  end if;
  if s ~* '\(imaginary (place|organization)\)' then
    kind := 'place';
    value := btrim(regexp_replace(s, '\s*\(imaginary (place|organization)\).*$', '', 'i'));
    return;
  end if;

  -- BISAC: "FICTION / Science Fiction / Hard Science Fiction" -> most specific non-"General" part
  if s like '% / %' then
    parts := string_to_array(s, ' / ');
    for i in reverse array_length(parts, 1)..1 loop
      if lower(btrim(parts[i])) <> 'general' then s := btrim(parts[i]); exit; end if;
    end loop;
  end if;

  -- "Fiction, science fiction, general" -> "science fiction";  "Fiction, general" -> "Fiction"
  if s ~* '^fiction,\s*general$' then s := 'Fiction';
  elsif s ~* '^fiction,\s' then
    s := lower(regexp_replace(regexp_replace(s, '^fiction,\s*', '', 'i'), ',\s*general$', '', 'i'));
  end if;

  -- "Magic, fiction" / "Magic in fiction" -> "Magic"
  s := regexp_replace(s, '(,\s*(juvenile )?fiction|\s+in fiction|,\s*juvenile literature)$', '', 'i');
  s := btrim(s, ' ,.;:');

  -- SHOUTING -> Sentence case
  if s = upper(s) and s ~ '[[:upper:]]{4}' then s := upper(left(s, 1)) || lower(substr(s, 2)); end if;

  l := lower(s);
  s := case l
    when 'fantasy fiction'                then 'Fantasy'
    when 'fantasy literature'             then 'Fantasy'
    when 'detective and mystery stories'  then 'Mystery'
    when 'mystery and detective stories'  then 'Mystery'
    when 'mystery & detective'            then 'Mystery'
    when 'mystery fiction'                then 'Mystery'
    when 'love stories'                   then 'Romance'
    when 'romance fiction'                then 'Romance'
    when 'horror tales'                   then 'Horror'
    when 'horror stories'                 then 'Horror'
    when 'horror fiction'                 then 'Horror'
    when 'thrillers'                      then 'Thriller'
    when 'suspense fiction'               then 'Suspense'
    when 'thrillers & suspense'           then 'Thriller'
    when 'science-fiction'                then 'Science fiction'
    when 'sci-fi'                         then 'Science fiction'
    when 'historical fiction'             then 'Historical fiction'
    when 'historical'                     then 'Historical fiction'
    when 'children''s stories'            then 'Children''s fiction'
    when 'nonfiction'                     then 'Nonfiction'
    when 'non-fiction'                    then 'Nonfiction'
    when 'biography & autobiography'      then 'Biography'
    when 'self-help'                      then 'Self-help'
    when 'young adult fiction'            then 'Young adult'
    when 'ya'                             then 'Young adult'
    else s end;

  if s = '' or lower(s) = 'general' then return; end if;
  s := upper(left(s, 1)) || substr(s, 2);   -- "science fiction" -> "Science fiction"
  kind := 'subject';
  value := s;
end
$$;

-- Dedupe a text array case-insensitively, keeping first-seen order.
create or replace function dedupe_ci(a text[], max_items int) returns text[]
language sql immutable parallel safe as $$
  select coalesce(array_agg(v order by o), '{}')
  from (
    select v, o
    from (
      select distinct on (lower(v)) v, o
      from unnest(a) with ordinality as t(v, o)
      where btrim(v) <> ''
      order by lower(v), o
    ) firsts
    order by o
    limit max_items
  ) s
$$;

