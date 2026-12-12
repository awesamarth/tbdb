/**
 * ISBN lookup benchmark against editions people actually shelved on Goodreads.
 *
 * For every ISBN in bench/data/goodreads-editions.jsonl, compare what each source returns
 * with the Goodreads edition (title, author, publication year, pages):
 *   tbdb        the live catalog today (local `tbdb` database, popular slice)
 *   full        whole Open Library dump (`tbdb_full`), TBDB's rule: lowest edition id wins
 *   full-any    whole dump, best of all editions sharing the ISBN (upper bound for a smarter pick)
 *   openlibrary the live Open Library API (/isbn/{isbn}.json), on a sample
 *
 *   bun bench/compare.ts [--ol-sample 400]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SQL } from "bun";

const { values: a } = parseArgs({ options: { "ol-sample": { type: "string", default: "400" } } });
const DIR = join(import.meta.dir, "data");
const cur = new SQL("postgres://localhost:5432/tbdb");
const full = new SQL("postgres://localhost:5432/tbdb_full");

// ------------------------------------------------------------ normalisation
function isbn13From(raw: string | null): string | null {
  const s = (raw ?? "").replace(/[^0-9Xx]/g, "").toUpperCase();
  if (s.length === 13 && /^97[89]\d{10}$/.test(s)) return s;
  if (s.length === 10 && /^\d{9}[\dX]$/.test(s)) {
    const body = "978" + s.slice(0, 9);
    let t = 0;
    for (let i = 0; i < 12; i++) t += Number(body[i]) * (i % 2 ? 3 : 1);
    return body + ((10 - (t % 10)) % 10);
  }
  return null;
}
const norm = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const mainTitle = (t: string) =>
  norm(t.replace(/\s*\([^)]*#[^)]*\)\s*$/, "").split(/:\s/)[0]!)
    .replace(/^(the|a|an) /, "");
function titleMatch(gr: string, x: string | null) {
  if (!x) return false;
  const p = mainTitle(gr), q = mainTitle(x);
  if (!p || !q) return false;
  if (p === q || (Math.min(p.length, q.length) >= 6 && (p.startsWith(q) || q.startsWith(p)))) return true;
  const A = new Set(p.split(" ")), B = new Set(q.split(" "));
  const inter = [...A].filter((w) => B.has(w)).length;
  return inter / new Set([...A, ...B]).size >= 0.6;
}
const surname = (name: string) => {
  const n = name.includes(",") ? name.split(",")[0]! : name.split(/\s+/).pop()!;
  return norm(n.replace(/\*/g, ""));
};
function authorMatch(gr: string | null, names: string[]) {
  if (!gr || !names.length) return null; // unknown
  const s = surname(gr);
  if (s.length < 2) return null;
  return names.some((n) => norm(n).split(" ").includes(s) || norm(n).replace(/ /g, "").includes(s.replace(/ /g, "")));
}
const yearOf = (d: string | null) => Number(d?.match(/\b(1[0-9]{3}|20[0-9]{2})\b/)?.[1]) || null;
const pagesClose = (x: number | null, y: number | null) => (x && y ? Math.abs(x - y) <= Math.max(5, 0.05 * x) : null);

type Truth = { isbn13: string; title: string; author: string | null; pages: number | null; year: number | null; ratings_count: number | null };
type Cand = { title: string | null; authors: string[]; year: number | null; pages: number | null };

function judge(t: Truth, c: Cand | null) {
  if (!c) return { found: false } as const;
  const tm = titleMatch(t.title, c.title);
  const am = authorMatch(t.author, c.authors);
  const book = tm && am !== false ? "right" : !tm && am === false ? "wrong" : "partial";
  return { found: true, book, year: t.year && c.year ? t.year === c.year : null, pages: pagesClose(t.pages, c.pages) } as const;
}

// ------------------------------------------------------------ ground truth
const seen = new Set<string>();
const truth: Truth[] = [];
for (const line of readFileSync(join(DIR, "goodreads-editions.jsonl"), "utf8").split("\n")) {
  if (!line) continue;
  const r = JSON.parse(line);
  const isbn = isbn13From(r.isbn13) ?? isbn13From(r.isbn10);
  if (!isbn || seen.has(isbn)) continue;
  seen.add(isbn);
  truth.push({ isbn13: isbn, title: r.title, author: r.author, pages: r.pages, year: yearOf(r.edition_published), ratings_count: r.ratings_count });
}
console.log(`ground truth: ${truth.length} distinct ISBNs`);

// ------------------------------------------------------------ sources
async function fromCurrent(isbn: string): Promise<Cand | null> {
  const [r] = await cur`select e.title, e.publish_year, e.number_of_pages, w.author_names
    from isbns i join editions e on e.id = i.edition_id left join works w on w.id = e.work_id where i.isbn13 = ${isbn}`;
  return r ? { title: r.title, authors: r.author_names ?? [], year: r.publish_year, pages: r.number_of_pages } : null;
}

async function names(ids: number[] | null) {
  if (!ids?.length) return [];
  return (await full`select name from authors where id = any(${`{${ids.join(",")}}`}::bigint[])`).map((r: any) => r.name).filter(Boolean);
}
async function fullCandidates(isbn: string): Promise<(Cand & { id: number })[]> {
  const rows = await full`select e.id, e.title, e.publish_year, e.pages, coalesce(e.author_ids, w.author_ids) as author_ids
    from isbns i join editions e on e.id = i.edition_id left join works w on w.id = e.work_id
    where i.isbn13 = ${Number(isbn)} order by e.id`;
  const out = [];
  for (const r of rows) out.push({ id: Number(r.id), title: r.title, authors: await names(r.author_ids?.map(Number)), year: r.publish_year, pages: r.pages });
  return out;
}

const UA = "TBDB benchmark (https://tbdb.awesamarth.dev; contact via x.com/awesamarth_)";
const olTimes: number[] = [];
async function fromOpenLibrary(isbn: string): Promise<Cand | null | "error"> {
  const t = performance.now();
  try {
    const r = await fetch(`https://openlibrary.org/isbn/${isbn}.json`, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(30000) });
    olTimes.push(performance.now() - t);
    if (r.status === 404) return null;
    if (!r.ok) return "error";
    const d: any = await r.json();
    const olNum = (k: string) => Number(k?.match(/OL(\d+)/)?.[1]) || null;
    let ids = (d.authors ?? []).map((x: any) => olNum(x.key)).filter(Boolean);
    if (!ids.length && d.works?.[0]?.key) {
      const [w] = await full`select author_ids from works where id = ${olNum(d.works[0].key)}`;
      ids = w?.author_ids?.map(Number) ?? [];
    }
    return { title: d.title ?? null, authors: await names(ids), year: yearOf(d.publish_date ?? null), pages: d.number_of_pages ?? null };
  } catch {
    return "error";
  }
}

// ------------------------------------------------------------ run
type J = ReturnType<typeof judge>;
const res: Record<string, J[]> = { tbdb: [], full: [], "full-any": [] };
let ambiguous = 0, ambiguousPickWorse = 0;
const misses: string[] = [];
const rows: any[] = [];
for (const t of truth) {
  const c = await fromCurrent(t.isbn13);
  const cands = await fullCandidates(t.isbn13);
  const jc = judge(t, c);
  const jf = judge(t, cands[0] ?? null);
  const js = cands.map((x) => judge(t, x));
  const score = (j: J) => (j.found ? (j.book === "right" ? 4 : j.book === "partial" ? 2 : 0) + (j.year ? 1 : 0) + (j.pages ? 1 : 0) : -1);
  const best = js.length ? js.reduce((p, q) => (score(q) > score(p) ? q : p)) : judge(t, null);
  if (cands.length > 1) {
    ambiguous++;
    if (score(best) > score(jf)) ambiguousPickWorse++;
  }
  res.tbdb!.push(jc);
  res.full!.push(jf);
  res["full-any"]!.push(best);
  if (!cands.length) misses.push(`${t.isbn13}  ${t.title} — ${t.author}`);
  rows.push({ ...t, candidates: cands.length, tbdb: jc, full: jf, full_pick: cands[0] ?? null });
}

const N = Number(a["ol-sample"]);
const sample = [...truth].sort(() => Math.random() - 0.5).slice(0, N);
const olRes: J[] = [], fullOnSample: J[] = [];
let olErrors = 0;
for (const t of sample) {
  const o = await fromOpenLibrary(t.isbn13);
  if (o === "error") {
    olErrors++;
    continue;
  }
  olRes.push(judge(t, o));
  fullOnSample.push(res.full![truth.indexOf(t)]!);
  await Bun.sleep(350);
}

// ------------------------------------------------------------ report
const pct = (x: number, n: number) => (n ? `${((100 * x) / n).toFixed(1)}%` : "–");
function summary(name: string, js: J[]) {
  const f = js.filter((j) => j.found) as Extract<J, { found: true }>[];
  const y = f.filter((j) => j.year !== null), p = f.filter((j) => j.pages !== null);
  return {
    source: name,
    n: js.length,
    found: pct(f.length, js.length),
    right_book: pct(f.filter((j) => j.book === "right").length, js.length),
    wrong_book: pct(f.filter((j) => j.book === "wrong").length, js.length),
    unsure: pct(f.filter((j) => j.book === "partial").length, js.length),
    year_agrees: `${pct(y.filter((j) => j.year).length, y.length)} of ${y.length}`,
    pages_agree: `${pct(p.filter((j) => j.pages).length, p.length)} of ${p.length}`,
  };
}
const table = [summary("tbdb (today)", res.tbdb!), summary("full dump, lowest id", res.full!), summary("full dump, best candidate", res["full-any"]!), summary("full dump (OL sample)", fullOnSample), summary("openlibrary api (sample)", olRes)];
console.table(table);
const sorted = [...olTimes].sort((x, y) => x - y);
console.log(`ISBNs with more than one edition in the dump: ${ambiguous} (${pct(ambiguous, truth.length)}); lowest-id pick worse than another candidate: ${ambiguousPickWorse}`);
console.log(`Open Library API: ${olRes.length} answered, ${olErrors} errors; median ${sorted[Math.floor(sorted.length / 2)]?.toFixed(0)} ms, p90 ${sorted[Math.floor(sorted.length * 0.9)]?.toFixed(0)} ms`);
writeFileSync(join(DIR, "results.json"), JSON.stringify({ table, ambiguous, ambiguousPickWorse, olErrors, olTimes: sorted, misses, rows }, null, 1));
console.log(`misses in full dump: ${misses.length}; sample:\n  ${misses.slice(0, 15).join("\n  ")}`);
process.exit(0);
