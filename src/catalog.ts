/**
 * Catalog queries + response shapes. Shared by the REST API and the MCP server.
 */
import { sql } from "./db";
import { SearchUnavailable, semanticNeighbours, semanticSearch } from "./search";
import { type ExternalEdition, lookupExternal } from "./sources";

// ---------------------------------------------------------------------------
// Response types
// ---------------------------------------------------------------------------
export type Cover = { small: string; medium: string; large: string } | null;

export type AuthorRef = { id: number; openlibrary_id: string | null; name: string };

export type WorkSummary = {
  id: number;
  /** null for TBDB works (editions Open Library never grouped into a work) */
  openlibrary_id: string | null;
  title: string;
  subtitle: string | null;
  authors: AuthorRef[];
  first_publish_year: number | null;
  cover: Cover;
  rating: { average: number | null; count: number };
  edition_count: number;
  popularity: number;
  series: string[];
  subjects: string[];
};

export type Work = WorkSummary & {
  description: string | null;
  /** other titles its editions are published under, most common first */
  alt_titles: string[];
  awards: string[];
  subjects: string[];
  subject_people: string[];
  subject_places: string[];
  subject_times: string[];
  reading_log: { want_to_read: number; currently_reading: number; read: number };
};

export type Edition = {
  /** null for editions that came from a catalog other than Open Library */
  id: number | null;
  openlibrary_id: string | null;
  work_id: number | null;
  title: string;
  subtitle: string | null;
  publishers: string[];
  publish_date: string | null;
  publish_year: number | null;
  number_of_pages: number | null;
  physical_format: string | null;
  languages: string[];
  isbn_13: string[];
  isbn_10: string[];
  cover: Cover;
  identifiers: Record<string, string[]>;
};

export type Author = {
  id: number;
  openlibrary_id: string | null;
  name: string;
  personal_name: string | null;
  alternate_names: string[];
  birth_date: string | null;
  death_date: string | null;
  bio: string | null;
  photo: Cover;
  wikidata_id: string | null;
  remote_ids: Record<string, string>;
  links: { title?: string; url: string }[];
  work_count: number;
};

export type Page<T> = { results: T[]; total: number | null; limit: number; offset: number };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// Covers come from our own cache (src/covers.ts) when it is enabled, else straight from Open Library.
const COVER_BASE =
  process.env.COVER_CACHE_DIR && process.env.PUBLIC_URL ? `${process.env.PUBLIC_URL.replace(/\/$/, "")}/covers` : null;
const coverUrl = (kind: "b" | "a", id: number, size: "S" | "M" | "L") =>
  COVER_BASE ? `${COVER_BASE}/${kind}/${id}-${size}.jpg` : `https://covers.openlibrary.org/${kind}/id/${id}-${size}.jpg`;
const coverUrls = (id: number | null, kind: "b" | "a" = "b"): Cover =>
  id ? { small: coverUrl(kind, id, "S"), medium: coverUrl(kind, id, "M"), large: coverUrl(kind, id, "L") } : null;

const round2 = (n: number | null) => (n == null ? null : Math.round(n * 100) / 100);

export const clamp = (n: unknown, min: number, max: number, fallback: number) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : fallback;
};

/** Accepts a TBDB numeric id, an Open Library key (OL45883W, /works/OL45883W), or a TBDB (TB123W) or Library of Congress (LC2025012345W) key. */
function parseId(raw: string, suffix: "W" | "M" | "A"): { id?: number; ol_key?: string } | null {
  const s = raw.trim();
  if (/^\d{1,12}$/.test(s)) return { id: Number(s) };
  const m = new RegExp(`((?:OL|TB|LC)\\d+${suffix})$`, "i").exec(s);
  return m ? { ol_key: m[1]!.toUpperCase() } : null;
}

/** Normalises any ISBN-10/13 (with dashes/spaces) to ISBN-13. Returns null if invalid. */
export function normalizeIsbn(raw: string): string | null {
  const s = raw.replace(/[^0-9Xx]/g, "").toUpperCase();
  if (/^\d{13}$/.test(s)) return s;
  if (/^\d{9}[\dX]$/.test(s)) {
    const core = "978" + s.slice(0, 9);
    let total = 0;
    for (let i = 0; i < 12; i++) total += Number(core[i]) * (i % 2 ? 3 : 1);
    return core + ((10 - (total % 10)) % 10);
  }
  return null;
}

/**
 * "harry pot" -> "harry & pot:*". The last word is a prefix (it may still be being typed);
 * short prefixes would match millions of works, so they stay whole words.
 */
function prefixTsQuery(q: string): string | null {
  const tokens = q.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.slice(0, 12);
  if (!tokens?.length) return null;
  return tokens.map((t, i) => (i === tokens.length - 1 && t.length >= 3 ? `${t}:*` : t)).join(" & ");
}

// Columns + author refs for work summaries. `w` must be the works alias.
const WORK_SUMMARY_COLUMNS = sql`
  w.id, w.ol_key, w.title, w.subtitle, w.first_publish_year, w.cover_id,
  w.ratings_avg, w.ratings_count, w.edition_count, w.popularity, w.series, w.subjects[1:10] as subjects,
  coalesce((
    select json_agg(json_build_object('id', a.id, 'openlibrary_id', case when a.ol_key like 'OL%' then a.ol_key end, 'name', a.name) order by wa.position)
    from work_authors wa join authors a on a.id = wa.author_id
    where wa.work_id = w.id
  ), '[]'::json) as authors`;

function toWorkSummary(r: any): WorkSummary {
  return {
    id: Number(r.id),
    openlibrary_id: String(r.ol_key).startsWith("OL") ? r.ol_key : null,
    title: r.title,
    subtitle: r.subtitle,
    authors: (typeof r.authors === "string" ? JSON.parse(r.authors) : r.authors).map((a: any) => ({
      ...a,
      id: Number(a.id),
    })),
    first_publish_year: r.first_publish_year,
    cover: coverUrls(r.cover_id),
    rating: { average: round2(r.ratings_avg), count: r.ratings_count },
    edition_count: r.edition_count,
    popularity: r.popularity,
    series: r.series ?? [],
    subjects: r.subjects ?? [],
  };
}

function toEdition(r: any): Edition {
  return {
    id: Number(r.id),
    openlibrary_id: String(r.ol_key).startsWith("OL") ? r.ol_key : null,
    work_id: r.work_id == null ? null : Number(r.work_id),
    title: r.title,
    subtitle: r.subtitle,
    publishers: r.publishers,
    publish_date: r.publish_date,
    publish_year: r.publish_year,
    number_of_pages: r.number_of_pages,
    physical_format: r.physical_format,
    languages: r.languages,
    isbn_13: r.isbn_13,
    isbn_10: r.isbn_10,
    cover: coverUrls(r.cover_id),
    identifiers: r.identifiers ?? {},
  };
}

function toAuthor(r: any): Author {
  return {
    id: Number(r.id),
    openlibrary_id: String(r.ol_key).startsWith("OL") ? r.ol_key : null,
    name: r.name,
    personal_name: r.personal_name,
    alternate_names: r.alternate_names,
    birth_date: r.birth_date,
    death_date: r.death_date,
    bio: r.bio,
    photo: coverUrls(r.photo_id, "a"),
    wikidata_id: r.wikidata_id,
    remote_ids: r.remote_ids ?? {},
    links: (r.links ?? []).filter((l: any) => l && typeof l.url === "string").map((l: any) => ({ title: l.title, url: l.url })),
    work_count: r.work_count,
  };
}

// ---------------------------------------------------------------------------
// Works
// ---------------------------------------------------------------------------
export type SearchParams = {
  q?: string;
  subject?: string;
  author?: string;
  year_from?: number;
  year_to?: number;
  limit?: number;
  offset?: number;
};

/** Summaries, study guides and workbooks that ride on popular titles; demoted in search. */
const LOW_VALUE_TITLE =
  "^(an? )?(summary|summary guide|study guide|workbook|analysis|sparknotes|cliffsnotes|quicklet|book summary)\\M";

/**
 * Every work is searched. Well-known works (read on Open Library or published in 3+ editions, minus
 * blank notebooks and puzzle books) are ranked from search_hot: a compact copy of what ranking
 * needs, small enough to stay cached; up to COLD_CANDIDATES other matches come from works.
 * Only the final page is read in full.
 */
const HOT_CANDIDATES = 2000;
const FUZZY_CANDIDATES = 50;
/**
 * Typos are matched among the most-read works only (popularity >= 5, about 0.9M; partial index
 * search_hot_typo_trgm), and only for queries with a word of 4+ letters: trigrams of short or
 * common words match millions of titles, and exact words still find every book.
 */
const TYPO_MIN_POPULARITY = 5;
const COLD_CANDIDATES = 500;
/** `total` and paging stop here for text queries; browsing stops at BROWSE_MAX. */
export const SEARCH_MAX = HOT_CANDIDATES + FUZZY_CANDIDATES + COLD_CANDIDATES;
const BROWSE_MAX = 10_000;

/** Subjects are stored canonically cased ("Science fiction"); match any casing. */
async function canonicalSubject(name: string): Promise<{ name: string; works: number } | null> {
  const [r] = await sql`select name, work_count from subjects where lower(name) = lower(${name}) order by work_count desc limit 1`;
  return r ? { name: r.name as string, works: Number(r.work_count) } : null;
}

/** Fetch full summaries for ranked ids, keeping their order. */
async function summariesInOrder(ids: number[]): Promise<WorkSummary[]> {
  const rows = await worksByIds(ids);
  return ids.map((id) => rows.get(id)).filter(Boolean).map(toWorkSummary);
}

/**
 * Ranked book search. Blends:
 *  - full-text match over title, subtitle and author names (the last word as a prefix)
 *  - trigram similarity on titles, so typos still find the book ("harry poter")
 *  - word similarity of the query to the title or author names
 *  - a penalty for summaries / study guides ("Summary of Verity by Colleen Hoover")
 *    and for low-content products (blank notebooks, puzzle books)
 *  - an exact-title bonus
 *  - log-scaled popularity, so "Dune" finds Herbert before a 1970s pamphlet
 * With no query it becomes a "browse" endpoint ordered by popularity.
 * `total` counts ranked candidates, so it stops at SEARCH_MAX (BROWSE_MAX when browsing).
 */
export async function searchWorks(p: SearchParams): Promise<Page<WorkSummary>> {
  const limit = clamp(p.limit, 1, 100, 20);
  const q = p.q?.trim().slice(0, 200) || null;
  const subjectRaw = p.subject?.trim() || null;
  const author = p.author?.trim() || null;
  const yearFrom = p.year_from ?? null;
  const yearTo = p.year_to ?? null;

  const subject = subjectRaw ? await canonicalSubject(subjectRaw) : null;
  if (subjectRaw && !subject) return { results: [], total: 0, limit, offset: clamp(p.offset, 0, BROWSE_MAX, 0) };

  // Conditional fragments (not "$1 is null or ..."), so generic plans still use the indexes.
  // `h` is search_hot, `w` is works; both have id, subjects and a year column.
  const filters = (t: "h" | "w") => {
    const year = t === "h" ? sql`h.year` : sql`w.first_publish_year`;
    const id = t === "h" ? sql`h.id` : sql`w.id`;
    const subjects = t === "h" ? sql`h.subjects` : sql`w.subjects`;
    return sql`
      ${subject ? sql`and ${subjects} @> ${sql.array([subject.name], "text")}` : sql``}
      ${author ? sql`and ${id} in (select wa.work_id from work_authors wa join authors a on a.id = wa.author_id
                                   where a.name ilike ${"%" + author + "%"})` : sql``}
      ${yearFrom != null ? sql`and ${year} >= ${yearFrom}` : sql``}
      ${yearTo != null ? sql`and ${year} <= ${yearTo}` : sql``}`;
  };
  const HOT = sql`(w.popularity > 0 or w.edition_count >= 3) and not w.low_content`;

  if (!q) {
    const offset = clamp(p.offset, 0, BROWSE_MAX - limit, 0);
    const hot = await sql`
      select h.id from search_hot h where true ${filters("h")}
      order by h.popularity desc, h.id limit ${limit} offset ${offset}`;
    const [hc] = await sql`select count(*)::int as n from (select 1 from search_hot h where true ${filters("h")} limit ${BROWSE_MAX}) x`;
    let ids = hot.map((r: any) => Number(r.id));
    let total = hc?.n ?? 0;
    // Past the well-known works (rare subjects, obscure authors): the rest, by popularity
    if (ids.length < limit && (subject || author || yearFrom != null || yearTo != null)) {
      const cold = await sql`
        select w.id from works w where not (${HOT}) and not w.low_content ${filters("w")}
        order by w.popularity desc, w.id limit ${limit - ids.length} offset ${Math.max(0, offset - total)}`;
      const [cc] = await sql`select count(*)::int as n from (select 1 from works w where not (${HOT}) and not w.low_content ${filters("w")} limit ${BROWSE_MAX}) x`;
      ids = [...ids, ...cold.map((r: any) => Number(r.id))];
      total = Math.min(BROWSE_MAX, total + (cc?.n ?? 0));
    }
    return { results: await summariesInOrder(ids), total, limit, offset };
  }

  const offset = clamp(p.offset, 0, SEARCH_MAX - limit, 0);
  const tsq = prefixTsQuery(q) ?? "";
  const typo = /[\p{L}\p{N}]{4,}/u.test(q);
  const rows = await sql`
    with hot as (
      select h.id, h.popularity, h.title, h.titles, h.authors, h.search_vector
      from search_hot h
      where h.search_vector @@ to_tsquery('simple', ${tsq}) ${filters("h")}
      order by h.popularity desc
      limit ${HOT_CANDIDATES}
    ),
    fuzzy as (
      select h.id, h.popularity, h.title, h.titles, h.authors, h.search_vector
      from search_hot h
      where ${typo ? sql`h.popularity >= ${TYPO_MIN_POPULARITY} and ${q} <% h.titles` : sql`false`} ${filters("h")}
      order by word_similarity(${q}, h.titles) desc, h.popularity desc
      limit ${FUZZY_CANDIDATES}
    ),
    cold as (
      select w.id, w.popularity, w.title,
             concat_ws(' | ', w.title, nullif(immutable_array_to_string(w.alt_titles, ' | '), '')) as titles,
             concat_ws(' | ', nullif(immutable_array_to_string(w.author_names, ' '), ''), nullif(immutable_array_to_string(w.author_aliases, ' | '), '')) as authors,
             w.search_vector
      from works w
      where w.search_vector @@ to_tsquery('simple', ${tsq}) and not (${HOT}) ${filters("w")}
      limit ${COLD_CANDIDATES}
    ),
    cand as (
      select distinct on (id) * from (select * from hot union all select * from fuzzy union all select * from cold) u
    ),
    scored as (
      select c.id, c.popularity,
             (case when c.search_vector @@ to_tsquery('simple', ${tsq})
                   then 1.0 + ts_rank_cd(c.search_vector, to_tsquery('simple', ${tsq}), 32) else 0 end)
             + greatest(word_similarity(${q}, c.titles), word_similarity(${q}, c.authors)) * 1.5
             + (case when lower(c.title) = lower(${q}) or position(' | ' || lower(${q}) || ' | ' in ' | ' || lower(c.titles) || ' | ') > 0
                     then 1.0 else 0 end)
             - (case when c.title ~* ${LOW_VALUE_TITLE} then 1.5 else 0 end)
             + ln(1 + c.popularity) / 5 as score
      from cand c
    )
    select id, count(*) over () as total
    from scored
    order by score desc, popularity desc, id
    limit ${limit} offset ${offset}`;
  return {
    results: await summariesInOrder(rows.map((r: any) => Number(r.id))),
    total: rows[0] ? Number(rows[0].total) : 0,
    limit,
    offset,
  };
}

/** Merged duplicates keep resolving: OL1234W (merged) -> its canonical work. */
async function followRedirect(ref: { id?: number; ol_key?: string }) {
  const key = ref.ol_key ?? `OL${ref.id}W`;
  const [r] = await sql`select target from redirects where ol_key = ${key}`;
  return r ? { ol_key: r.target as string } : null;
}

export async function getWork(idOrKey: string): Promise<Work | null> {
  let ref = parseId(idOrKey, "W");
  if (!ref) return null;
  const query = (ref: { id?: number; ol_key?: string }) => sql`
    select ${WORK_SUMMARY_COLUMNS}, w.subjects as all_subjects, w.description, w.awards, w.alt_titles,
           w.subject_people, w.subject_places, w.subject_times,
           w.want_to_read_count, w.reading_count, w.read_count
    from works w
    where ${ref.id != null ? sql`w.id = ${ref.id}` : sql`w.ol_key = ${ref.ol_key!}`}`;
  let [r] = await query(ref);
  if (!r) {
    const target = await followRedirect(ref);
    if (target) [r] = await query(target);
  }
  if (!r) return null;
  return {
    ...toWorkSummary(r),
    subjects: r.all_subjects,
    description: r.description,
    alt_titles: r.alt_titles ?? [],
    awards: r.awards ?? [],
    subject_people: r.subject_people,
    subject_places: r.subject_places,
    subject_times: r.subject_times,
    reading_log: { want_to_read: r.want_to_read_count, currently_reading: r.reading_count, read: r.read_count },
  };
}

async function resolveWorkId(idOrKey: string): Promise<number | null> {
  const ref = parseId(idOrKey, "W");
  if (!ref) return null;
  const lookup = async (ref: { id?: number; ol_key?: string }) => {
    const [r] = ref.id != null
      ? await sql`select id from works where id = ${ref.id}`
      : await sql`select id from works where ol_key = ${ref.ol_key!}`;
    return r ? Number(r.id) : null;
  };
  const id = await lookup(ref);
  if (id != null) return id;
  const target = await followRedirect(ref);
  return target ? lookup(target) : null;
}

export async function getWorkEditions(
  idOrKey: string,
  opts: { limit?: number; offset?: number; language?: string } = {},
): Promise<Page<Edition> | null> {
  const workId = await resolveWorkId(idOrKey);
  if (workId == null) return null;
  const limit = clamp(opts.limit, 1, 100, 20);
  const offset = clamp(opts.offset, 0, 100_000, 0);
  const language = opts.language?.trim().toLowerCase() || null;
  const rows = await sql`
    select e.*, count(*) over () as total
    from editions e
    where e.work_id = ${workId}
      and (${language}::text is null or ${language} = any(e.languages))
    order by (e.cover_id is not null) desc, cardinality(e.isbn_13) > 0 desc, e.publish_year desc nulls last, e.id
    limit ${limit} offset ${offset}`;
  return { results: rows.map(toEdition), total: rows[0] ? Number(rows[0].total) : 0, limit, offset };
}

async function worksByIds(ids: number[], withDescription = false): Promise<Map<number, any>> {
  if (!ids.length) return new Map();
  const rows = withDescription
    ? await sql`select ${WORK_SUMMARY_COLUMNS}, w.description from works w where w.id = any(${sql.array(ids, "int8")})`
    : await sql`select ${WORK_SUMMARY_COLUMNS} from works w where w.id = any(${sql.array(ids, "int8")})`;
  return new Map(rows.map((r: any) => [Number(r.id), r]));
}

export type VibeResult = WorkSummary & { match: number; description?: string | null };

/** Opening of a description, cut at a word boundary: enough to judge a book, e.g. for reranking. */
const DESCRIPTION_EXCERPT = 600;
export function descriptionExcerpt(d: string | null | undefined): string | null {
  const t = d?.replace(/\s+/g, " ").trim();
  if (!t) return null;
  if (t.length <= DESCRIPTION_EXCERPT) return t;
  const cut = t.slice(0, DESCRIPTION_EXCERPT);
  const space = cut.lastIndexOf(" ");
  return (space > DESCRIPTION_EXCERPT * 0.8 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "") + "…";
}

/**
 * Semantic search (mode=semantic; formerly "vibe"): describe what you want to read in plain language.
 * Nearest neighbours by meaning (embeddings computed by the search backend), with a
 * light popularity prior so well-loved books win near-ties, and summaries demoted.
 */
export async function vibeSearch(
  q: string,
  p: { subject?: string; year_from?: number; year_to?: number; limit?: number; offset?: number; descriptions?: boolean } = {},
): Promise<Page<VibeResult>> {
  const limit = clamp(p.limit, 1, 50, 20);
  const offset = clamp(p.offset, 0, 150, 0);
  const text = q.trim().slice(0, 500);
  // Rank a wide pool by similarity + how widely read: over 13.5M works the raw nearest are mostly
  // obscure title-alikes ("Vampire Romance" x3 for "vampire romance"). Weight 0.04 picked on 30 queries
  // (0.012 → title-alikes, 0.04 → Vampire Kisses, How to Be a Stoic, Horrorstör; 0.05+ drifts to
  // merely popular books). Obscure works still win when they match clearly better.
  const oversample = Math.max(100, (offset + limit) * 2);
  const hits = await semanticSearch(text, oversample, {
    // the index stores subjects as the catalog spells them ("Fiction"): match case-insensitively
    subject: p.subject?.trim() ? ((await canonicalSubject(p.subject.trim()))?.name ?? p.subject.trim()) : undefined,
    year_from: p.year_from,
    year_to: p.year_to,
  });
  const rows = await worksByIds(hits.map((h) => h.id), p.descriptions);
  const lowValue = new RegExp(LOW_VALUE_TITLE.replace("\\M", "\\b"), "i");
  const ranked = hits
    .filter((h) => rows.has(h.id))
    .map((h) => {
      const r = rows.get(h.id)!;
      const similarity = 1 - h.distance;
      const score = similarity + Math.log1p(r.popularity) * 0.04 - (lowValue.test(r.title) ? 0.1 : 0);
      return { r, similarity, score };
    })
    .sort((a, b) => b.score - a.score);
  return {
    results: ranked.slice(offset, offset + limit).map(({ r, similarity }) => ({
      ...toWorkSummary(r),
      match: Math.round(similarity * 1000) / 1000,
      ...(p.descriptions ? { description: descriptionExcerpt(r.description) } : {}),
    })),
    total: null,
    limit,
    offset,
  };
}

/**
 * "More like this". Semantic neighbours from the search backend when available
 * (at most 3 books per author, so a series doesn't crowd out everything else);
 * falls back to IDF-weighted shared subjects.
 */
const SIMILAR_POPULARITY_WEIGHT = 0.04;

export async function similarWorks(idOrKey: string, limit = 10): Promise<WorkSummary[] | null> {
  const workId = await resolveWorkId(idOrKey);
  if (workId == null) return null;
  const n = clamp(limit, 1, 50, 10);
  try {
    const hits = await semanticNeighbours(workId, 300);
    if (hits?.length) {
      const rows = await worksByIds(hits.map((h) => h.id));
      // similarity + how widely read (measured: weight 0.04 on log popularity, see search.ts)
      const ranked = hits
        .filter((h) => rows.has(h.id))
        .map((h) => ({ h, s: 1 - h.distance + SIMILAR_POPULARITY_WEIGHT * Math.log1p(rows.get(h.id)!.popularity) }))
        .sort((a, b) => b.s - a.s)
        .map((x) => x.h);
      // At most one more book by the seed's own author (Goodreads' "readers also enjoyed" is ~1.4%
      // same-author; measured on 32 seeds: hits@10 0.106 with 3 per author -> 0.119), 3 per other author.
      const [seed] = (await worksByIds([workId])).values();
      const seedAuthors = new Set((seed ? toWorkSummary(seed).authors : []).map((a) => String(a.id)));
      let seedAuthorBooks = 0;
      const perAuthor = new Map<string, number>();
      const out: WorkSummary[] = [];
      for (const h of ranked) {
        const r = rows.get(h.id);
        if (!r) continue;
        const w = toWorkSummary(r);
        if (w.authors.some((a) => seedAuthors.has(String(a.id)))) {
          if (seedAuthorBooks >= 1) continue;
          seedAuthorBooks++;
        }
        const author = String(w.authors[0]?.id ?? `none-${w.id}`);
        const seen = perAuthor.get(author) ?? 0;
        if (seen >= 3) continue;
        perAuthor.set(author, seen + 1);
        out.push(w);
        if (out.length === n) break;
      }
      return out;
    }
  } catch (err) {
    if (!(err instanceof SearchUnavailable)) throw err;
  }
  return similarWorksBySubject(workId, n);
}

/**
 * Works sharing specific subjects (IDF-weighted: a shared "Wizards" beats a shared "Fiction").
 * Uses the work's 8 rarest subjects and the 1,000 best-known works that share any of them.
 */
async function similarWorksBySubject(workId: number, n: number): Promise<WorkSummary[]> {
  const rows = await sql`
    with base as (select id, subjects, author_names from works where id = ${workId}),
    total as (select greatest(reltuples, 1)::float as n from pg_class where relname = 'works'),
    base_subjects as (
      select s.name, ln((select n from total) / s.work_count) as idf
      from base
      cross join lateral unnest(base.subjects) as bs(name)
      join subjects s on s.name = bs.name
      where s.work_count between 2 and 50000
      order by s.work_count
      limit 8
    ),
    cand as (
      select h.id, h.subjects, h.authors, h.popularity from search_hot h
      where h.subjects && (select coalesce(array_agg(name), '{}') from base_subjects) and h.id <> ${workId}
      order by h.popularity desc
      limit 1000
    )
    select c.id
    from cand c
    cross join lateral (select coalesce(sum(bs.idf), 0) as subject_score from base_subjects bs where bs.name = any(c.subjects)) sc
    order by sc.subject_score
             + (case when exists (select 1 from base, unnest(base.author_names) a where position(a in c.authors) > 0) then 3 else 0 end)
             + ln(1 + c.popularity) / 4 desc
    limit ${n}`;
  return summariesInOrder(rows.map((r: any) => Number(r.id)));
}

// ---------------------------------------------------------------------------
// Editions
// ---------------------------------------------------------------------------
export async function getEdition(idOrKey: string): Promise<Edition | null> {
  const ref = parseId(idOrKey, "M");
  if (!ref) return null;
  const [r] = await sql`
    select * from editions e
    where ${ref.id != null ? sql`e.id = ${ref.id}` : sql`e.ol_key = ${ref.ol_key!}`}`;
  return r ? toEdition(r) : null;
}

/**
 * Where an ISBN was found: "tbdb" (the catalog: Open Library, cleaned), "loc" (Library of Congress)
 * or "prh" (Penguin Random House). "openlibrary" is no longer returned (the full dump is the catalog).
 */
export type IsbnSource = "tbdb" | "openlibrary" | "loc" | "prh";
export type IsbnHit = { isbn13: string; source: IsbnSource; edition: Edition; work: Work | null; authors: string[] };

const MISS_TTL_DAYS = 7;

function editionFrom(isbn13: string, e: ExternalEdition | any, ids?: { id: number; work_id: number | null; cover_id: number | null }): Edition {
  return {
    id: ids?.id ?? null,
    openlibrary_id: ids ? `OL${ids.id}M` : null,
    work_id: ids?.work_id ?? null,
    title: e.title ?? e.work_title ?? "",
    subtitle: e.subtitle ?? null,
    publishers: e.publishers ?? [],
    publish_date: e.publish_date ?? null,
    publish_year: e.publish_year ?? null,
    number_of_pages: e.pages ?? null,
    physical_format: e.format ?? null,
    languages: e.languages ?? [],
    isbn_13: [isbn13],
    isbn_10: [],
    cover: coverUrls(ids?.cover_id ?? null),
    identifiers: {},
  };
}

export async function lookupIsbn(raw: string, opts: { external?: boolean } = {}): Promise<IsbnHit | null> {
  const isbn13 = normalizeIsbn(raw);
  if (!isbn13) return null;

  // 1. Catalog
  const [r] = await sql`select e.* from isbns i join editions e on e.id = i.edition_id where i.isbn13 = ${isbn13}`;
  if (r) {
    const edition = toEdition(r);
    const work = edition.work_id ? await getWork(String(edition.work_id)) : null;
    // Editions from the Library of Congress harvest have ids from 20e9 (LC<lccn>M)
    const source: IsbnSource = edition.id != null && edition.id >= 20_000_000_000 ? "loc" : "tbdb";
    return { isbn13, source, edition, work, authors: work?.authors.map((a) => a.name) ?? [] };
  }

  // 2. Other catalogs, cached
  const [c] = await sql`select * from external_isbn where isbn13 = ${isbn13}`;
  if (c?.found) {
    const d = typeof c.data === "string" ? JSON.parse(c.data) : c.data;
    return { isbn13, source: c.source, edition: editionFrom(isbn13, d), work: null, authors: d.authors ?? [] };
  }
  if (c && Date.now() - new Date(c.fetched_at).getTime() < MISS_TTL_DAYS * 86_400_000) return null;
  if (opts.external === false) return null;

  const hit = await lookupExternal(isbn13).catch(() => "error" as const);
  if (hit === "error") return null;
  await sql`
    insert into external_isbn (isbn13, found, source, data, fetched_at)
    values (${isbn13}, ${Boolean(hit)}, ${hit?.source ?? null}, ${hit ? JSON.stringify(hit.edition) : null}::text::jsonb, now())
    on conflict (isbn13) do update set found = excluded.found, source = excluded.source, data = excluded.data, fetched_at = now()`.catch(
    (e) => console.error("external_isbn cache write failed:", e.message),
  );
  return hit ? { isbn13, source: hit.source, edition: editionFrom(isbn13, hit.edition), work: null, authors: hit.edition.authors } : null;
}

// ---------------------------------------------------------------------------
// Authors
// ---------------------------------------------------------------------------
export async function getAuthor(idOrKey: string): Promise<Author | null> {
  const ref = parseId(idOrKey, "A");
  if (!ref) return null;
  const [r] = await sql`
    select * from authors a
    where ${ref.id != null ? sql`a.id = ${ref.id}` : sql`a.ol_key = ${ref.ol_key!}`}`;
  return r ? toAuthor(r) : null;
}

// Measured on 36 well-known-author queries + 20 obscure authors (bench/authors-eval.ts).
const AUTHOR_POPULARITY_WEIGHT = 0.08;

export async function searchAuthors(q: string, limitRaw?: number): Promise<Author[]> {
  const query = q.trim().slice(0, 200);
  if (!query) return [];
  const limit = clamp(limitRaw, 1, 50, 10);
  const like = "%" + query.replace(/[\\%_]/g, "\\$&") + "%";
  // Authors people read (author_hot: name and alternate names, typo-tolerant) plus anyone with exactly
  // this name, ranked by match + popularity. An alternate-name match counts less than the name itself.
  const read = await sql.begin(async (tx) => {
    await tx`select set_config('pg_trgm.word_similarity_threshold', '0.45', true)`;
    const top = await tx`
      with cand as (
        select h.id, h.name, h.search_names, h.popularity from author_hot h
        where ${query.length >= 3} and (${query} <% h.search_names or h.search_names ilike ${like})
        union
        select a.id, a.name, a.name, a.popularity from authors a
        where lower(a.name) = lower(${query}) and (a.popularity = 0 or ${query.length < 3}) -- else already in author_hot
      )
      select id from cand
      order by greatest(word_similarity(${query}, name), 0.8 * word_similarity(${query}, search_names))
                 + 0.3 * (lower(name) = lower(${query})
                          or (' | ' || lower(search_names) || ' | ') like ${"% | " + query.toLowerCase().replace(/[\\%_]/g, "\\$&") + " | %"})::int
                 + ${AUTHOR_POPULARITY_WEIGHT} * ln(1 + popularity) desc, id
      limit ${limit}`;
    const ids = top.map((r: any) => Number(r.id));
    if (!ids.length) return [];
    const full = new Map((await tx`select * from authors where id = any(${sql.array(ids, "int8")})`).map((r: any) => [Number(r.id), r]));
    return ids.map((id: number) => full.get(id)).filter(Boolean);
  });
  const rows = [...read];
  if (rows.length < limit) {
    // Everyone else (nobody reads their books yet): the closest names.
    const more = await sql`
      select a.* from (
        select a.* from authors a
        where a.popularity = 0 and (a.name ilike ${like} or ${query} <% a.name)
          and a.id <> all(${sql.array(rows.length ? rows.map((r: any) => r.id) : [0], "int8")})
        limit 2000
      ) a
      order by word_similarity(${query}, a.name) + ln(1 + a.work_count) / 4 desc, a.id
      limit ${limit - rows.length}`;
    rows.push(...more);
  }
  return rows.map(toAuthor);
}

export async function getAuthorWorks(
  idOrKey: string,
  opts: { limit?: number; offset?: number } = {},
): Promise<Page<WorkSummary> | null> {
  const author = await getAuthor(idOrKey);
  if (!author) return null;
  const limit = clamp(opts.limit, 1, 100, 20);
  const offset = clamp(opts.offset, 0, 100_000, 0);
  const rows = await sql`
    select ${WORK_SUMMARY_COLUMNS}, count(*) over () as total
    from work_authors wa join works w on w.id = wa.work_id
    where wa.author_id = ${author.id}
    order by w.popularity desc, w.id
    limit ${limit} offset ${offset}`;
  return { results: rows.map(toWorkSummary), total: rows[0] ? Number(rows[0].total) : 0, limit, offset };
}

// ---------------------------------------------------------------------------
// Subjects
// ---------------------------------------------------------------------------
export async function listSubjects(opts: { q?: string; limit?: number } = {}) {
  const limit = clamp(opts.limit, 1, 200, 50);
  const q = opts.q?.trim() || null;
  const rows = await sql`
    select name, work_count from subjects
    where (${q}::text is null or name ilike ${"%" + (q ?? "") + "%"})
    order by work_count desc, name
    limit ${limit}`;
  return rows.map((r: any) => ({ name: r.name, work_count: r.work_count }));
}

/** Catalog size from planner statistics (refreshed by ANALYZE): exact counts take seconds here. */
export async function stats() {
  const rows = await sql`
    select relname, greatest(reltuples, 0)::bigint as n from pg_class
    where relname in ('works', 'editions', 'authors', 'isbns', 'subjects') and relkind = 'r'
      and relnamespace = 'public'::regnamespace`;
  const n = (t: string) => Number(rows.find((r: any) => r.relname === t)?.n ?? 0);
  return { works: n("works"), editions: n("editions"), authors: n("authors"), isbns: n("isbns"), subjects: n("subjects") };
}
