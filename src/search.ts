/**
 * Semantic search over works, via any turbopuffer-compatible backend:
 *   - shoal (shoald) locally / on the VPS:  SEARCH_URL=http://127.0.0.1:7181
 *   - turbopuffer cloud:                    SEARCH_URL=https://gcp-us-central1.turbopuffer.com SEARCH_API_KEY=...
 *
 * Embeddings are computed by the backend (`embed` in the schema, ["Embed", text] in
 * queries), so TBDB never loads a model and index/query always use the same one.
 */
import Turbopuffer from "@turbopuffer/turbopuffer";

export const SEARCH_URL = process.env.SEARCH_URL ?? null;
export const NAMESPACE = process.env.SEARCH_NAMESPACE ?? "tbdb-works-v2";
/**
 * "More like this" draws from the well-read works only (popularity >= 50, ~40k), same vectors.
 * Measured against Goodreads' "readers also enjoyed" for 32 books (share of our top 10 in their
 * list): all 13.5M 0.05, popularity >= 20 0.07, old 96k slice 0.09, popularity >= 50 0.11.
 * Across the full catalog, near-duplicate obscure titles crowd out the books people go on to read.
 */
export const SIMILAR_NAMESPACE = process.env.SEARCH_SIMILAR_NAMESPACE ?? "tbdb-similar-v1";
/**
 * IVF clusters probed per segment (shoal's x_nprobe; ignored by turbopuffer). Measured on the
 * 13.5M-work namespace on the 2-core VPS, warm, against exact search (15 Dec):
 *   unfiltered 16: 66 ms, recall@10 0.92 | 24: 87 ms, 0.94 | 32: 109 ms, 0.95 | default: 159 ms, 0.96
 *   subject-filtered 4: 89 ms, 0.80 | 8: 142 ms, 0.82 | 16: 370 ms, 0.87
 */
const NPROBE = Number(process.env.SEARCH_NPROBE ?? 24);
const NPROBE_FILTERED = Number(process.env.SEARCH_NPROBE_FILTERED ?? 8);
export const EMBED_MODEL = process.env.SEARCH_EMBED_MODEL ?? "baai/bge-small-en-v1.5";

let client: Turbopuffer | null = null;

export function searchClient(): Turbopuffer | null {
  if (!SEARCH_URL) return null;
  client ??= new Turbopuffer({ baseURL: SEARCH_URL, apiKey: process.env.SEARCH_API_KEY ?? "local", maxRetries: 1, timeout: Number(process.env.SEARCH_TIMEOUT_MS ?? 10_000) });
  return client;
}

export class SearchUnavailable extends Error {
  constructor(cause?: unknown) {
    super("Semantic search is not available right now", { cause });
  }
}

export const ns = () => {
  const c = searchClient();
  if (!c) throw new SearchUnavailable();
  return c.namespace(NAMESPACE);
};

/** The text a work is embedded from. Order matters: models truncate (~512 tokens). */
export function workDocument(w: {
  title: string;
  subtitle: string | null;
  author_names: string[];
  series: string[];
  subjects: string[];
  subject_people: string[];
  subject_places: string[];
  description: string | null;
}): string {
  const parts = [
    w.subtitle ? `${w.title}: ${w.subtitle}` : w.title,
    w.author_names.length ? `by ${w.author_names.slice(0, 3).join(", ")}` : "",
    w.series.length ? `Series: ${w.series.join(", ")}.` : "",
    w.subjects.length ? `Genres and themes: ${w.subjects.slice(0, 20).join(", ")}.` : "",
    w.description ? w.description.slice(0, 600) : "", // the opening says what a book is about; longer only costs tokens
    w.subject_people.length ? `Characters: ${w.subject_people.slice(0, 8).join(", ")}.` : "",
    w.subject_places.length ? `Setting: ${w.subject_places.slice(0, 6).join(", ")}.` : "",
  ];
  // toWellFormed: catalog text has the odd lone surrogate, which tokenizers reject
  return parts.filter(Boolean).join("\n").toWellFormed();
}

type Hit = { id: number; distance: number };

type SemanticFilters = { subject?: string; year_from?: number; year_to?: number };

function toFilters(f: SemanticFilters): unknown[] | undefined {
  const clauses: unknown[] = [];
  if (f.subject) clauses.push(["subjects", "Contains", f.subject]);
  if (f.year_from != null) clauses.push(["year", "Gte", f.year_from]);
  if (f.year_to != null) clauses.push(["year", "Lte", f.year_to], ["year", "Gt", 0]); // 0 = unknown year
  if (!clauses.length) return undefined;
  return clauses.length === 1 ? clauses[0] as unknown[] : ["And", clauses];
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SearchUnavailable) throw err;
    throw new SearchUnavailable(err);
  }
}

let embedEndpoint = true;
/** The query's vector from shoal's /x/embed (same model and vectors as ["Embed", text]); null where unsupported. */
async function embedQuery(text: string): Promise<number[] | null> {
  if (!embedEndpoint) return null;
  const res = await fetch(new URL("/x/embed", SEARCH_URL!), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ texts: [text] }),
    signal: AbortSignal.timeout(Number(process.env.SEARCH_TIMEOUT_MS ?? 10_000)),
  });
  if (res.status === 404 || res.status === 405) { embedEndpoint = false; return null; }
  if (!res.ok) throw new Error(`embed failed: ${res.status}`);
  return ((await res.json()) as { vectors: number[][] }).vectors[0] ?? null;
}

/**
 * Nearest works to a free-text description ("cozy fantasy with found family"): the nearest across the
 * whole catalog plus the nearest well-read works (SIMILAR_NAMESPACE), merged. Over 13.5M works the
 * plain nearest are mostly obscure title-alikes, so a book like Harry Potter can be just outside them
 * even when it is what the query describes; the caller ranks the merged pool.
 */
export async function semanticSearch(text: string, topK: number, filters: SemanticFilters = {}): Promise<Hit[]> {
  return run(async () => {
    const f = toFilters(filters) as any;
    const c = searchClient()!;
    // embed once, query both namespaces with the same vector (turbopuffer cloud: the backend embeds)
    const vector = await embedQuery(text);
    const query = (namespace: string, k: number, nprobe: number) =>
      c.namespace(namespace).query({
        rank_by: ["text", "ANN", vector ?? ["Embed", text]] as any,
        top_k: k,
        filters: f,
        include_attributes: false as any,
        ...({ x_nprobe: nprobe } as any),
      });
    const [all, read] = await Promise.all([
      query(NAMESPACE, topK, f ? NPROBE_FILTERED : NPROBE),
      query(SIMILAR_NAMESPACE, 100, 32), // ~40k works: cheap at any nprobe
    ]);
    const hits = new Map<number, Hit>();
    for (const r of [...(all.rows ?? []), ...(read.rows ?? [])] as any[]) hits.set(Number(r.id), { id: Number(r.id), distance: r.$dist });
    return [...hits.values()].sort((a, b) => a.distance - b.distance);
  });
}

/** Well-read works nearest to an existing work (its stored vector). null if the work isn't indexed. */
export async function semanticNeighbours(workId: number, topK: number): Promise<Hit[] | null> {
  return run(async () => {
    const self = await ns().query({
      rank_by: ["id", "asc"] as any,
      top_k: 1,
      filters: ["id", "Eq", workId] as any,
      include_attributes: ["embed_text"] as any,
    });
    const vector = (self.rows?.[0] as any)?.embed_text as number[] | undefined;
    if (!vector) return null;
    const res = await searchClient()!.namespace(SIMILAR_NAMESPACE).query({
      rank_by: ["embed_text", "ANN", vector] as any,
      top_k: topK + 1,
      include_attributes: false as any,
      ...({ x_nprobe: NPROBE } as any),
    });
    return (res.rows ?? [])
      .map((r: any) => ({ id: Number(r.id), distance: r.$dist }))
      .filter((h) => h.id !== workId)
      .slice(0, topK);
  });
}
