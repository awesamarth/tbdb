/**
 * Catalog queries + response shapes. Shared by the REST API and the MCP server.
 */
import { sql } from "./db";

// ---------------------------------------------------------------------------
// Response types
// ---------------------------------------------------------------------------
export type Cover = { small: string; medium: string; large: string } | null;

export type AuthorRef = { id: number; openlibrary_id: string; name: string };

export type WorkSummary = {
  id: number;
  openlibrary_id: string;
  title: string;
  subtitle: string | null;
  authors: AuthorRef[];
  first_publish_year: number | null;
  cover: Cover;
  rating: { average: number | null; count: number };
  edition_count: number;
  popularity: number;
  subjects: string[];
};

export type Work = WorkSummary & {
  description: string | null;
  subjects: string[];
  subject_people: string[];
  subject_places: string[];
  subject_times: string[];
  reading_log: { want_to_read: number; currently_reading: number; read: number };
};

export type Edition = {
  id: number;
  openlibrary_id: string;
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
  openlibrary_id: string;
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
const coverUrls = (id: number | null, kind: "b" | "a" = "b"): Cover =>
  id
    ? {
        small: `https://covers.openlibrary.org/${kind}/id/${id}-S.jpg`,
        medium: `https://covers.openlibrary.org/${kind}/id/${id}-M.jpg`,
        large: `https://covers.openlibrary.org/${kind}/id/${id}-L.jpg`,
      }
    : null;

const round2 = (n: number | null) => (n == null ? null : Math.round(n * 100) / 100);

export const clamp = (n: unknown, min: number, max: number, fallback: number) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : fallback;
};

/** Accepts a TBDB numeric id or an Open Library key (OL45883W, /works/OL45883W). */
function parseId(raw: string, suffix: "W" | "M" | "A"): { id?: number; ol_key?: string } | null {
  const s = raw.trim();
  if (/^\d{1,12}$/.test(s)) return { id: Number(s) };
  const m = new RegExp(`(OL\\d+${suffix})$`, "i").exec(s);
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

/** "harry pot" -> "harry:* & pot:*" (prefix match so partial words work while typing) */
function prefixTsQuery(q: string): string | null {
  const tokens = q.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return tokens?.length ? tokens.slice(0, 12).map((t) => `${t}:*`).join(" & ") : null;
}

// Columns + author refs for work summaries. `w` must be the works alias.
const WORK_SUMMARY_COLUMNS = sql`
  w.id, w.ol_key, w.title, w.subtitle, w.first_publish_year, w.cover_id,
  w.ratings_avg, w.ratings_count, w.edition_count, w.popularity, w.subjects[1:10] as subjects,
  coalesce((
    select json_agg(json_build_object('id', a.id, 'openlibrary_id', a.ol_key, 'name', a.name) order by wa.position)
    from work_authors wa join authors a on a.id = wa.author_id
    where wa.work_id = w.id
  ), '[]'::json) as authors`;

function toWorkSummary(r: any): WorkSummary {
  return {
    id: Number(r.id),
    openlibrary_id: r.ol_key,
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
    subjects: r.subjects ?? [],
  };
}

function toEdition(r: any): Edition {
  return {
    id: Number(r.id),
    openlibrary_id: r.ol_key,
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
    openlibrary_id: r.ol_key,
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
 * Ranked book search. Blends:
 *  - prefix full-text match over title, subtitle and author names
 *  - trigram word similarity on the title or author names (typo tolerance: "harry poter")
 *  - a penalty for summaries / study guides ("Summary of Verity by Colleen Hoover")
 *  - an exact-title bonus
 *  - log-scaled popularity, so "Dune" finds Herbert before a 1970s pamphlet
 * With no query it becomes a "browse" endpoint ordered by popularity.
 */
export async function searchWorks(p: SearchParams): Promise<Page<WorkSummary>> {
  const limit = clamp(p.limit, 1, 100, 20);
  const offset = clamp(p.offset, 0, 10_000, 0);
  const q = p.q?.trim().slice(0, 200) || null;
  const tsq = q ? prefixTsQuery(q) : null;
  const subject = p.subject?.trim() || null;
  const author = p.author?.trim() || null;
  const yearFrom = p.year_from ?? null;
  const yearTo = p.year_to ?? null;

  const filters = sql`
    (${subject}::text is null or exists (select 1 from unnest(w.subjects) s where lower(s) = lower(${subject})))
    and (${author}::text is null or exists (select 1 from unnest(w.author_names) an where an ilike ${"%" + (author ?? "") + "%"}))
    and (${yearFrom}::int is null or w.first_publish_year >= ${yearFrom})
    and (${yearTo}::int is null or w.first_publish_year <= ${yearTo})`;

  if (!q) {
    const rows = await sql`
      select ${WORK_SUMMARY_COLUMNS}, count(*) over () as total
      from works w
      where ${filters}
      order by w.popularity desc, w.id
      limit ${limit} offset ${offset}`;
    return { results: rows.map(toWorkSummary), total: rows[0] ? Number(rows[0].total) : 0, limit, offset };
  }

  // Parameters are inlined (not read from a CTE) so the planner can use the GIN indexes.
  // An empty tsquery string matches nothing, which keeps the typo-tolerant branch working alone.
  const tsqText = tsq ?? "";
  const rows = await sql`
    with candidates as (
      select w.id,
             (case when w.search_vector @@ to_tsquery('simple', ${tsqText})
                   then 1.0 + ts_rank_cd(w.search_vector, to_tsquery('simple', ${tsqText}), 32) else 0 end)
             + greatest(word_similarity(${q}, w.title),
                        word_similarity(${q}, immutable_array_to_string(w.author_names, ' '))) * 1.5
             + (case when lower(w.title) = lower(${q}) then 1.0 else 0 end)
             - (case when w.title ~* ${LOW_VALUE_TITLE} then 1.5 else 0 end)
             + ln(1 + w.popularity) / 5 as score
      from works w
      where (w.search_vector @@ to_tsquery('simple', ${tsqText}) or ${q} <% w.title)
        and ${filters}
    )
    select ${WORK_SUMMARY_COLUMNS}, c.score, count(*) over () as total
    from candidates c join works w on w.id = c.id
    order by c.score desc, w.popularity desc, w.id
    limit ${limit} offset ${offset}`;

  return { results: rows.map(toWorkSummary), total: rows[0] ? Number(rows[0].total) : 0, limit, offset };
}

export async function getWork(idOrKey: string): Promise<Work | null> {
  const ref = parseId(idOrKey, "W");
  if (!ref) return null;
  const [r] = await sql`
    select ${WORK_SUMMARY_COLUMNS}, w.subjects as all_subjects, w.description,
           w.subject_people, w.subject_places, w.subject_times,
           w.want_to_read_count, w.reading_count, w.read_count
    from works w
    where ${ref.id != null ? sql`w.id = ${ref.id}` : sql`w.ol_key = ${ref.ol_key!}`}`;
  if (!r) return null;
  return {
    ...toWorkSummary(r),
    subjects: r.all_subjects,
    description: r.description,
    subject_people: r.subject_people,
    subject_places: r.subject_places,
    subject_times: r.subject_times,
    reading_log: { want_to_read: r.want_to_read_count, currently_reading: r.reading_count, read: r.read_count },
  };
}

async function resolveWorkId(idOrKey: string): Promise<number | null> {
  const ref = parseId(idOrKey, "W");
  if (!ref) return null;
  if (ref.id != null) return ref.id;
  const [r] = await sql`select id from works where ol_key = ${ref.ol_key!}`;
  return r ? Number(r.id) : null;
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

/**
 * "More like this": works sharing specific subjects (IDF-weighted, so niche
 * subjects count far more than "Fiction"), plus a bonus for the same author.
 */
export async function similarWorks(idOrKey: string, limit = 10): Promise<WorkSummary[] | null> {
  const workId = await resolveWorkId(idOrKey);
  if (workId == null) return null;
  const n = clamp(limit, 1, 50, 10);
  const rows = await sql`
    with base as (select id, subjects, author_names from works where id = ${workId}),
    total as (select count(*)::float as n from works),
    base_subjects as (
      select s.name, ln((select n from total) / s.work_count) as idf
      from base
      cross join lateral unnest(base.subjects) as bs(name)
      join subjects s on s.name = bs.name
      where s.work_count > 1 and s.work_count < (select n from total) * 0.05
    ),
    scored as (
      select w.id,
             sum(bs.idf) as subject_score,
             bool_or(w.author_names && (select author_names from base)) as same_author
      from works w
      join lateral unnest(w.subjects) ws(name) on true
      join base_subjects bs on bs.name = ws.name
      where w.id <> ${workId}
      group by w.id
    )
    select ${WORK_SUMMARY_COLUMNS}
    from scored sc join works w on w.id = sc.id
    order by sc.subject_score + (case when sc.same_author then 3 else 0 end) + ln(1 + w.popularity) / 4 desc
    limit ${n}`;
  return rows.map(toWorkSummary);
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

export async function lookupIsbn(raw: string): Promise<{ isbn13: string; edition: Edition; work: Work | null } | null> {
  const isbn13 = normalizeIsbn(raw);
  if (!isbn13) return null;
  const [r] = await sql`select e.* from isbns i join editions e on e.id = i.edition_id where i.isbn13 = ${isbn13}`;
  if (!r) return null;
  const edition = toEdition(r);
  const work = edition.work_id ? await getWork(String(edition.work_id)) : null;
  return { isbn13, edition, work };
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

export async function searchAuthors(q: string, limitRaw?: number): Promise<Author[]> {
  const query = q.trim().slice(0, 200);
  if (!query) return [];
  const limit = clamp(limitRaw, 1, 50, 10);
  const rows = await sql`
    select a.*
    from authors a
    where a.name ilike ${"%" + query + "%"} or ${query} <% a.name
    order by (lower(a.name) = lower(${query})) desc,
             word_similarity(${query}, a.name) + ln(1 + a.work_count) / 4 desc
    limit ${limit}`;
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

export async function stats() {
  const [r] = await sql`
    select (select count(*) from works)::int as works,
           (select count(*) from editions)::int as editions,
           (select count(*) from authors)::int as authors,
           (select count(*) from isbns)::int as isbns,
           (select count(*) from subjects)::int as subjects`;
  return r;
}
