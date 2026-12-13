-- Matching helpers for db/build-catalog.sql (full-catalog cleaning).
create extension if not exists unaccent;

create or replace function norm_key(t text) returns text
language sql immutable parallel safe as $$
  select regexp_replace(lower(unaccent(t)), '[^[:alnum:]]+', '', 'g')
$$;

-- "Rowling, J. K." and "J.K. Rowling" -> "jkrowling"
create or replace function norm_name(n text) returns text
language sql immutable parallel safe as $$
  select norm_key(case
    when n ~ '^[^,]+,\s*[^,]+$' and n !~* ',\s*(jr|sr|ii|iii|iv|phd|md)\.?$'
      then regexp_replace(n, '^([^,]+),\s*(.+)$', '\2 \1')
    else n end)
$$;

-- Name as ordered lowercase tokens, given names first: "Rowling, J.K." -> {j,k,rowling};
-- "JRR Tolkien" -> {j,r,r,tolkien}. Titles and suffixes are dropped.
create or replace function name_tokens(n text) returns text[]
language sql immutable parallel safe as $$
  select coalesce(array_agg(t order by o), '{}')
  from regexp_split_to_table(
         lower(unaccent(
           regexp_replace(
             regexp_replace(
               case when n ~ '^[^,]+,\s*[^,]+$' and n !~* ',\s*(jr|sr|ii|iii|iv|phd|md)\.?$'
                    then regexp_replace(n, '^([^,]+),\s*(.+)$', '\2 \1') else n end,
               '\m([A-Z])([A-Z])([A-Z])?\M', '\1 \2 \3', 'g'),       -- JRR -> J R R
             '\([^)]*\)', ' ', 'g'))),                                -- (Joanne)
         '[^[:alnum:]]+') with ordinality as x(t, o)
  where t <> '' and t not in ('dr','mr','mrs','ms','sir','prof','professor','jr','sr','ii','iii','iv','phd','md','rev','lord','lady','st')
$$;

-- Last name token ("surname" for matching), '' if none.
create or replace function name_surname(n text) returns text
language sql immutable parallel safe as $$
  select coalesce((name_tokens(n))[cardinality(name_tokens(n))], '')
$$;

-- True when every token of b matches a distinct token of a (exactly, or as an initial of it),
-- and a's surname (last token, 3+ letters) appears in b exactly.
-- "F. Fitzgerald" ⊑ "F. Scott Fitzgerald"; "Fitzgerald Scott" ⊑ "F. Scott Fitzgerald".
create or replace function name_covered(b text[], a text[]) returns boolean
language plpgsql immutable parallel safe as $$
declare
  used boolean[] := array_fill(false, array[cardinality(a)]);
  full_hit boolean := false;
  i int; j int; hit int;
begin
  -- a bare surname ("Fitzgerald") is too weak to merge on
  if cardinality(b) < 2 or cardinality(a) = 0 or cardinality(b) > cardinality(a) then return false; end if;
  if length(a[cardinality(a)]) < 3 or not (a[cardinality(a)] = any(b)) then return false; end if;
  for i in 1..cardinality(b) loop
    hit := 0;
    for j in 1..cardinality(a) loop                       -- exact first
      if not used[j] and a[j] = b[i] then hit := j; exit; end if;
    end loop;
    if hit > 0 then
      if length(b[i]) >= 3 then full_hit := true; end if;
    else
      for j in 1..cardinality(a) loop                     -- then b's initial for a's full name (never the reverse)
        if not used[j] and length(b[i]) = 1 and left(a[j], 1) = b[i] then
          hit := j; exit;
        end if;
      end loop;
    end if;
    if hit = 0 then return false; end if;
    used[hit] := true;
  end loop;
  return full_hit;
end $$;

-- Main title: no subtitle, no leading article. "The Great Gatsby: a novel" -> "greatgatsby"
create or replace function norm_title(t text) returns text
language sql immutable parallel safe as $$
  select norm_key(regexp_replace(split_part(split_part(t, ': ', 1), ' / ', 1),
                                 '^\s*(the|a|an|le|la|les|l''|der|die|das|el|los|las|il|lo|gli)\s+', '', 'i'))
$$;

-- Words that mark edition/packaging noise in a title rather than a different book.
create or replace function edition_noise() returns text
language sql immutable parallel safe as $$
  select '(editions?|ed\.|classics?|library|annotated|illustrated|unabridged|abridged|hardcover|hardback|paperback|'
      || 'reprint|large print|translated|translation|version|ebook|e-book|audio ?books?|cds?|mp3|bilingual|'
      || 'class set|readers|level \d|complete and unabridged|with ebook|facsimile|centennial|anniversary|'
      || 'deluxe|collector''?s|wordsworth|penguin|vintage|signet|bantam|dover|everyman''?s|scribner|norton|'
      || 'oxford world''?s|modern library|franklin library|reader''?s library|spanish|french|german|italian|'
      || 'chinese|korean|japanese|russian|hindi|arabic|portuguese|english)'
$$;

-- Title key for matching works: the main title without edition noise.
--   "The Great Gatsby (Korean Edition)"                   -> "greatgatsby"
--   "The Great Gatsby - Reader's Library Classic"         -> "greatgatsby"
--   "The Great Gatsby By F. Scott Fitzgerald (Scribners)" -> "greatgatsby"
-- Volume and part numbers are kept: "History of England (Vol. 2)" stays distinct.
create or replace function title_key(t text, surname text) returns text
language plpgsql immutable parallel safe as $$
declare
  s text := t;
  noise text := edition_noise();
  sur text := case when length(surname) >= 3 then surname else null end;
begin
  if s is null then return null; end if;
  if s !~ '[\(\[,.;]|\s-|\mby\M' then return norm_title(s); end if;   -- plain title: nothing to strip
  -- bracketed groups: drop when they hold no digits, or hold edition noise / the author's name,
  -- but never when they number a volume or part
  s := regexp_replace(s, '\s*[\(\[](?![^\)\]]*\m(vol|volume|part|pt|band|bd|tome|teil|book|bk|no|nr)\M)(?![^\)\]]*\d)[^\)\]]*[\)\]]', '', 'gi');
  s := regexp_replace(s, '\s*[\(\[](?![^\)\]]*\m(vol|volume|part|pt|band|bd|tome|teil|book|bk|no|nr)\M)[^\)\]]*\m' || noise || '\M[^\)\]]*[\)\]]', '', 'gi');
  if sur is not null then
    s := regexp_replace(s, '\s*[\(\[][^\)\]]*' || sur || '[^\)\]]*[\)\]]', '', 'gi');
    -- "... by F. Scott Fitzgerald ..." to the end
    s := regexp_replace(s, '\s+by\s+[^,;:]*' || sur || '.*$', '', 'i');
  end if;
  -- trailing " - X", ", X", ". X", "; X" when X is edition noise or the author's name
  s := regexp_replace(s, '(\s+-+\s+|\s*[,.;]\s+)(?=[^,;]*\m' || noise || '\M).*$', '', 'i');
  if sur is not null then
    s := regexp_replace(s, '(\s+-+\s+|\s*[,.;]\s+)(?=[^,;]*' || sur || ').*$', '', 'i');
  end if;
  return norm_title(s);
end $$;

-- Low-content products (blank notebooks, planners, puzzle books) that crowd search results.
create or replace function is_low_content(title text, subtitle text) returns boolean
language sql immutable parallel safe as $$
  select coalesce(
    (title || ' ' || coalesce(subtitle, '')) ~* (
      '^\s*(notebook|sketch ?book|sketchpad|composition (note)?book|journal|planner|log ?book|diary|'
      || 'notizbuch|carnet|cuaderno|quaderno|agenda)\s*[:\-|,(]'
      || '|^\s*(planner|calendar|diary|journal|agenda|notebook)\s+20\d\d|\m20\d\d\s*[-–]\s*20\d\d\s+(weekly|monthly|daily|planner)'
      || '|\m(dot[ -]?grid|graph paper|college ruled|wide ruled|lined (paper|pages|notebook|journal)|'
      || 'blank (pages|paper|book|notebook|journal|sheet music|comic)|\d{2,3} (lined |blank |dot |ruled )?pages|'
      || '6 ?x ?9|8\.5 ?x ?11|5 ?x ?8 ?(inch|in)|password (book|log|keeper|organizer)|address book|guest book|'
      || 'composition notebook|undated planner|weekly planner|daily planner|monthly planner|gratitude journal|'
      || 'word ?search(es)?|sudoku|crossword puzzles?|maze puzzles?|activity book for|coloring book|colouring book|'
      || 'coloring pages|kakuro|cryptogram|large print puzzle)\M'),
    false)
$$;

-- Work matching key: main title and subtitle, both without edition noise. The subtitle only
-- drops when it is a bare descriptor ("a novel", "a memoir", "roman") or edition packaging;
-- otherwise it tells books apart ("Dog Man: A Tale of Two Kitties" vs "Dog Man: Brawl of
-- the Wild", "A Wizard of Earthsea: A Graphic Novel").
create or replace function work_key(title text, subtitle text, surname text) returns text
language plpgsql immutable parallel safe as $$
declare
  main text := title;
  sub text := nullif(btrim(subtitle), '');
begin
  if title is null then return null; end if;
  if sub is null and position(': ' in title) > 0 then
    main := split_part(title, ': ', 1);
    sub := nullif(btrim(substr(title, length(main) + 3)), '');
  end if;
  if sub is not null then
    sub := btrim(lower(unaccent(sub)), ' .,;:-');
    if sub ~ '^((an?|une?|un|el|la|il|ein|eine)\s+)?(novel|novella|novelette|romance|memoir|story|tale|play|poem|comedy|tragedy|thriller|mystery|biography|autobiography|roman|novela|romanzo|erzahlung|kriminalroman)s?(\s+(in|of)\s+[[:alpha:]]+)?$'
       or sub ~ ('^((an?|the)\s+)?' || edition_noise() || '\M')
       or (length(surname) >= 3 and sub ~ ('^(by\s+)?[^,;]*' || surname || '$')) then
      sub := null;
    end if;
  end if;
  return title_key(main, surname) || coalesce('|' || nullif(norm_key(sub), ''), '');
end $$;
