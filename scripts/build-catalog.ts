#!/usr/bin/env node
/**
 * Full catalog, step 1: stream the Open Library dumps into compact relational tables
 * (a_raw, w_raw, wa_raw, e_raw) in the build database. No JSON staging: each record is
 * parsed once here and only the fields the catalog uses are kept.
 * Step 2 (cleaning + final tables) is db/build-catalog.sql.
 *
 * Runs on Node (type stripping), not Bun: Bun's subprocess streams dropped or crashed on these
 * multi-GB dumps. Here gzip is decoded in-process and every line count is checked.
 *
 *   createdb tbdb_cat
 *   node scripts/build-catalog.ts --only authors      # run authors, works, editions in parallel
 *   node scripts/build-catalog.ts --only works
 *   node scripts/build-catalog.ts --only editions
 *   node scripts/build-catalog.ts --only redirects
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { createGunzip } from "node:zlib";

const ROOT = join(import.meta.dirname, "..");
const RAW = join(ROOT, "data", "raw");
const PG_BIN = process.env.PG_BIN ?? "/opt/homebrew/opt/postgresql@18/bin";
const DB = process.env.CAT_DATABASE_URL ?? "postgres://localhost:5432/tbdb_cat";

const { values: args } = parseArgs({
  options: {
    "dump-date": { type: "string", default: "2026-11-30" },
    only: { type: "string" },
    limit: { type: "string" },
  },
});
const LIMIT = args.limit ? Number(args.limit) : Infinity;
const dump = (name: string) => join(RAW, `ol_dump_${name}_${args["dump-date"]}.txt.gz`);
const t0 = performance.now();
const log = (m: string) => console.log(`[${args.only ?? "-"} ${((performance.now() - t0) / 1000).toFixed(0).padStart(5)}s] ${m}`);

function run(cmd: string, args: string[]) {
  return new Promise<void>((ok, fail) => {
    const p = spawn(cmd, args, { stdio: "inherit" });
    p.on("exit", (code) => (code === 0 ? ok() : fail(new Error(`${cmd} exited ${code}`))));
  });
}
const psql = (sqlText: string) => run(join(PG_BIN, "psql"), ["-d", DB, "-v", "ON_ERROR_STOP=1", "-q", "-c", sqlText]);

// ------------------------------------------------------------------ COPY writer
const esc = (s: string) =>
  s.replace(/\u0000/g, "").replace(/[\\\t\n\r]/g, (c) => (c === "\\" ? "\\\\" : c === "\t" ? "\\t" : c === "\n" ? "\\n" : "\\r"));
type Cell = string | number | null | undefined;
class Copy {
  private buf: string[] = [];
  private size = 0;
  rows = 0;
  private proc: ChildProcess;
  private done: Promise<number | null>;
  constructor(table: string) {
    this.proc = spawn(join(PG_BIN, "psql"), ["-d", DB, "-v", "ON_ERROR_STOP=1", "-q", "-c", `\\copy ${table} from stdin`], {
      stdio: ["pipe", "inherit", "inherit"],
    });
    this.done = once(this.proc, "exit").then(([code]) => code as number | null);
  }
  /** Cells are already-escaped COPY text or null. */
  async row(cells: Cell[]) {
    const line = cells.map((c) => (c == null || c === "" ? "\\N" : String(c))).join("\t") + "\n";
    this.buf.push(line);
    this.size += line.length;
    this.rows++;
    if (this.size > 4 << 20) await this.flush();
  }
  private async flush() {
    if (!this.buf.length) return;
    const chunk = this.buf.join("");
    this.buf = [];
    this.size = 0;
    if (!this.proc.stdin!.write(chunk)) await once(this.proc.stdin!, "drain");
  }
  async close() {
    await this.flush();
    this.proc.stdin!.end();
    if ((await this.done) !== 0) throw new Error("COPY failed");
  }
}

// ------------------------------------------------------------------ dump reader (verified)
/** Lines of a gzipped dump, decoded in-process; the count is checked against `gzip -dc | wc -l`. */
async function* lines(file: string): AsyncGenerator<string> {
  let counted = "";
  let counterDone: Promise<unknown> = Promise.resolve();
  if (LIMIT === Infinity) {
    const counter = spawn("bash", ["-c", 'gzip -dc "$1" | wc -l', "_", file], { stdio: ["ignore", "pipe", "inherit"] });
    counter.stdout!.on("data", (d) => (counted += d));
    counterDone = once(counter, "exit");
  }
  const raw = createReadStream(file);
  const gunzip = raw.pipe(createGunzip());
  const rl = createInterface({ input: gunzip, crlfDelay: Infinity });
  let seen = 0;
  try {
    for await (const line of rl) {
      seen++;
      yield line;
    }
  } finally {
    rl.close();
    raw.destroy();
    gunzip.destroy();
  }
  await counterDone;
  const expected = Number(counted.trim());
  if (LIMIT === Infinity && seen !== expected) throw new Error(`${file}: read ${seen} lines, file has ${expected}. Re-run this step.`);
  log(`${file.split("/").pop()}: ${seen.toLocaleString()} lines${LIMIT === Infinity ? ", verified" : ""}`);
}

const doc = (line: string) => {
  try {
    return JSON.parse(line.slice(line.lastIndexOf("\t") + 1));
  } catch {
    return null;
  }
};

// ------------------------------------------------------------------ field helpers
const olNum = (k: unknown) => {
  const m = typeof k === "string" ? /OL(\d+)[MWA]$/.exec(k) : null;
  return m ? Number(m[1]) : null;
};
/** OL text fields are "plain" or {"type": "/type/text", "value": "..."}. Returns escaped text. */
const txt = (v: unknown) => {
  const s = typeof v === "string" ? v : v && typeof v === "object" && "value" in v ? String((v as any).value) : null;
  const t = s?.trim();
  return t ? esc(t) : null;
};
/** Distinct trimmed strings, first-seen order, as an escaped Postgres text[] literal. */
function arr(v: unknown, max = 100) {
  if (!Array.isArray(v)) return null;
  const seen = new Set<string>();
  for (const x of v) {
    if (typeof x !== "string") continue;
    const t = x.trim();
    if (t && !seen.has(t)) seen.add(t);
    if (seen.size >= max) break;
  }
  if (!seen.size) return null;
  return esc(`{${[...seen].map((x) => `"${x.replace(/[\\"]/g, (c) => "\\" + c)}"`).join(",")}}`);
}
const firstId = (v: unknown) => (Array.isArray(v) ? (v.find((x) => typeof x === "number" && x > 0 && x < 2147483647) ?? null) : null);
const pages = (v: unknown) => (typeof v === "number" && v > 0 && v < 100000 ? Math.round(v) : typeof v === "string" && /^\d{1,5}$/.test(v) && +v > 0 ? +v : null);
const jsonCell = (v: unknown, kind: "object" | "array") => {
  const ok = kind === "array" ? Array.isArray(v) && v.length : v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length;
  return ok ? esc(JSON.stringify(v)) : null;
};
const intArr = (xs: (number | null)[]) => {
  const ok = xs.filter((x): x is number => x != null);
  return ok.length ? `{${ok.join(",")}}` : null;
};
const isbns = (v: unknown, re: RegExp) => {
  if (!Array.isArray(v)) return null;
  const out = new Set<string>();
  for (const x of v) if (typeof x === "string") {
    const c = x.replace(/[^0-9Xx]/g, "").toUpperCase();
    if (re.test(c)) out.add(c);
  }
  return out.size ? `{${[...out].join(",")}}` : null;
};

// ------------------------------------------------------------------ steps
async function authors() {
  await psql(`drop table if exists a_raw;
    create unlogged table a_raw (id bigint, name text, personal_name text, alternate_names text[], birth_date text,
      death_date text, bio text, photo_id integer, wikidata text, remote_ids jsonb, links jsonb);`);
  const w = new Copy("a_raw");
  for await (const line of lines(dump("authors"))) {
    if (w.rows >= LIMIT) break;
    const d = doc(line);
    const id = olNum(d?.key);
    if (!id) continue;
    const rid = d.remote_ids && typeof d.remote_ids === "object" ? d.remote_ids : {};
    await w.row([
      id, txt(d.name), txt(d.personal_name), arr(d.alternate_names, 50), txt(d.birth_date), txt(d.death_date),
      txt(d.bio), firstId(d.photos), typeof rid.wikidata === "string" ? esc(rid.wikidata.trim()) : null,
      jsonCell(rid, "object"), jsonCell(d.links, "array"),
    ]);
  }
  await w.close();
  log(`a_raw: ${w.rows.toLocaleString()}`);
}

async function works() {
  await psql(`drop table if exists w_raw, wa_raw;
    create unlogged table w_raw (id bigint, title text, subtitle text, description text, first_publish_date text, cover_id integer,
      subjects text[], people text[], places text[], times text[]);
    create unlogged table wa_raw (work_id bigint, author_id bigint, position smallint, role text);`);
  const w = new Copy("w_raw");
  const wa = new Copy("wa_raw");
  for await (const line of lines(dump("works"))) {
    if (w.rows >= LIMIT) break;
    const d = doc(line);
    const id = olNum(d?.key);
    if (!id) continue;
    await w.row([
      id, txt(d.title), txt(d.subtitle), txt(d.description), txt(d.first_publish_date), firstId(d.covers),
      arr(d.subjects, 150), arr(d.subject_people, 40), arr(d.subject_places, 40), arr(d.subject_times, 30),
    ]);
    if (Array.isArray(d.authors)) {
      const seen = new Set<number>();
      let pos = 0;
      for (const a of d.authors) {
        const aid = olNum(a?.author?.key ?? a?.author ?? a?.key);
        if (aid && !seen.has(aid)) {
          seen.add(aid);
          await wa.row([id, aid, pos, typeof a?.role === "string" ? txt(a.role) : null]);
        }
        pos++;
      }
    }
  }
  await w.close();
  await wa.close();
  log(`w_raw: ${w.rows.toLocaleString()}, wa_raw: ${wa.rows.toLocaleString()}`);
}

async function editions() {
  await psql(`drop table if exists e_raw;
    create unlogged table e_raw (id bigint, work_id bigint, title text, subtitle text, publishers text[], publish_date text,
      pages integer, format text, languages text[], cover_id integer, isbn_13 text[], isbn_10 text[], identifiers jsonb, author_ids bigint[]);`);
  const w = new Copy("e_raw");
  for await (const line of lines(dump("editions"))) {
    if (w.rows >= LIMIT) break;
    const d = doc(line);
    const id = olNum(d?.key);
    if (!id) continue;
    const langs = Array.isArray(d.languages)
      ? d.languages.map((l: any) => String(l?.key ?? "").split("/").pop()).filter((x: string) => /^[a-z]{2,4}$/.test(x))
      : [];
    await w.row([
      id, olNum(d.works?.[0]?.key), txt(d.title), txt(d.subtitle), arr(d.publishers, 10), txt(d.publish_date), pages(d.number_of_pages),
      txt(d.physical_format), langs.length ? `{${[...new Set(langs)].join(",")}}` : null, firstId(d.covers),
      isbns(d.isbn_13, /^97[89]\d{10}$/), isbns(d.isbn_10, /^\d{9}[\dX]$/), jsonCell(d.identifiers, "object"),
      intArr(Array.isArray(d.authors) ? d.authors.map((a: any) => olNum(a?.key)) : []),
    ]);
  }
  await w.close();
  log(`e_raw: ${w.rows.toLocaleString()}`);
}

/** Open Library's merged works/authors: old id -> surviving id (followed by db/build-catalog.sql). */
async function redirects() {
  await psql(`drop table if exists ol_redirects;
    create unlogged table ol_redirects (kind char(1), src bigint, dst bigint);`);
  const w = new Copy("ol_redirects");
  const key = /^\/(works|authors|books)\/OL(\d+)[WAM]$/;
  for await (const line of lines(dump("redirects"))) {
    if (w.rows >= LIMIT) break;
    const from = key.exec(line.split("\t", 2)[1] ?? "");
    if (!from) continue;
    const to = key.exec(doc(line)?.location ?? "");
    if (!to || to[1] !== from[1]) continue;
    await w.row([from[1]![0], from[2], to[2]]);
  }
  await w.close();
  await psql("create index on ol_redirects (kind, src); analyze ol_redirects;");
  log(`ol_redirects: ${w.rows.toLocaleString()}`);
}

const steps: Record<string, () => Promise<void>> = { authors, works, editions, redirects };
const only = args.only?.split(",") ?? Object.keys(steps);
for (const s of only) {
  if (!steps[s]) throw new Error(`unknown step ${s}`);
  await steps[s]!();
}
log("done");
