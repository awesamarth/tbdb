#!/usr/bin/env bun
/**
 * Open Library → TBDB import.
 *
 *   bun scripts/ingest.ts [--top 100000] [--steps popularity,works,authors,editions,transform]
 *                         [--allow-partial] [--dump-date 2026-11-30]
 *
 * Steps:
 *   popularity  load ratings + reading-log dumps, rank works, keep top N
 *   works       stream works dump, stage selected works
 *   authors     stream authors dump, stage authors of selected works
 *   editions    stream editions dump, stage editions of selected works
 *   transform   build clean catalog tables from staging
 *
 * --allow-partial lets you test against a dump that is still downloading.
 */
import { parseArgs } from "node:util";
import { join } from "node:path";
import { SQL } from "bun";

const ROOT = join(import.meta.dir, "..");
const RAW = join(ROOT, "data", "raw");
const PG_BIN = process.env.PG_BIN ?? "/opt/homebrew/opt/postgresql@18/bin";
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://localhost:5432/tbdb";

const { values: args } = parseArgs({
  options: {
    top: { type: "string", default: "100000" },
    steps: { type: "string", default: "popularity,works,authors,editions,transform" },
    "allow-partial": { type: "boolean", default: false },
    "dump-date": { type: "string", default: "2026-11-30" },
  },
});

const TOP_N = Number(args.top);
const STEPS = new Set(args.steps!.split(","));
const ALLOW_PARTIAL = args["allow-partial"]!;
const dump = (name: string) => join(RAW, `ol_dump_${name}_${args["dump-date"]}.txt.gz`);

const sql = new SQL(DATABASE_URL);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const t0 = performance.now();
const log = (msg: string) =>
  console.log(`[${((performance.now() - t0) / 1000).toFixed(1).padStart(7)}s] ${msg}`);

async function psql(args: string[], stdin?: "pipe") {
  return Bun.spawn([join(PG_BIN, "psql"), "-d", DATABASE_URL, "-v", "ON_ERROR_STOP=1", "-q", ...args], {
    stdin: stdin ?? "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
}

async function runPsql(args: string[]) {
  const p = await psql(args);
  if ((await p.exited) !== 0) throw new Error(`psql failed: ${args.join(" ")}`);
}

/**
 * Stream decompressed lines of a .gz dump via the system gzip (faster than zlib in-process).
 * With `prefilter`, lines are first narrowed by ripgrep against a file of fixed strings
 * (Aho-Corasick, tens of thousands of patterns), so JS only ever sees candidate lines.
 */
async function* gzLines(file: string, prefilter?: string): AsyncGenerator<string> {
  if (!(await Bun.file(file).exists())) throw new Error(`missing dump: ${file}`);
  const cmd = prefilter
    ? ["bash", "-c", 'set -o pipefail; gzip -dc "$1" | rg --no-config -F -f "$2"; s=("${PIPESTATUS[@]}"); [ "${s[0]}" = 0 ] && [ "${s[1]}" -le 1 ] || { echo "gzip=${s[0]} rg=${s[1]}" >&2; exit 1; }', "_", file, prefilter]
    : ["gzip", "-dc", file];
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of proc.stdout) {
    buf += decoder.decode(chunk, { stream: true });
    let start = 0;
    let idx: number;
    while ((idx = buf.indexOf("\n", start)) !== -1) {
      yield buf.slice(start, idx);
      start = idx + 1;
    }
    buf = buf.slice(start);
  }
  if (buf.length) yield buf;
  const code = await proc.exited;
  if (code !== 0) {
    const err = (await new Response(proc.stderr).text()).trim();
    if (ALLOW_PARTIAL) log(`  (partial dump, gzip exited ${code}: ${err})`);
    else throw new Error(`gzip failed (${code}) on ${file}: ${err}`);
  }
}

/** COPY text-format writer piping into psql. */
class CopyWriter {
  private buf: string[] = [];
  private size = 0;
  rows = 0;
  private constructor(private proc: Bun.Subprocess<"pipe", "inherit", "inherit">) {}

  static async open(copyCommand: string) {
    const proc = (await psql(["-c", copyCommand], "pipe")) as Bun.Subprocess<"pipe", "inherit", "inherit">;
    return new CopyWriter(proc);
  }

  async write(...fields: string[]) {
    const line = fields.join("\t") + "\n";
    this.buf.push(line);
    this.size += line.length;
    this.rows++;
    if (this.size > 1 << 20) await this.flush();
  }

  private async flush() {
    if (!this.buf.length) return;
    this.proc.stdin.write(this.buf.join(""));
    await this.proc.stdin.flush();
    this.buf = [];
    this.size = 0;
  }

  async close() {
    await this.flush();
    this.proc.stdin.end();
    if ((await this.proc.exited) !== 0) throw new Error("COPY failed");
  }
}

/** Escape a raw JSON document for COPY text format. Drops \u0000, which jsonb rejects. */
const copyJson = (json: string) => json.replaceAll("\\u0000", "").replaceAll("\\", "\\\\");

const bareKey = (k: string) => k.slice(k.lastIndexOf("/") + 1);

async function keySet(query: string): Promise<Set<string>> {
  const rows = await sql.unsafe(query);
  return new Set(rows.map((r: { ol_key: string }) => r.ol_key));
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------
async function stepPopularity() {
  log("staging tables + ratings / reading-log");
  await runPsql(["-f", join(ROOT, "db", "staging.sql")]);
  for (const [name, table] of [["ratings", "stg_ratings"], ["reading-log", "stg_reading_log"]] as const) {
    const w = await CopyWriter.open(`\\copy ${table} from stdin`);
    for await (const line of gzLines(dump(name))) {
      if (line) await w.write(line);
    }
    await w.close();
    log(`  ${name}: ${w.rows.toLocaleString()} rows`);
  }
  await runPsql(["-v", `top_n=${TOP_N}`, "-f", join(ROOT, "db", "popularity.sql")]);
  const [{ n }] = await sql`select count(*)::int as n from stg_popular`;
  log(`  selected top ${n.toLocaleString()} works`);
}

async function stepWorks() {
  const wanted = await keySet("select ol_key from stg_popular");
  log(`works: scanning dump for ${wanted.size.toLocaleString()} works`);
  await sql`truncate stg_works`;
  const w = await CopyWriter.open("\\copy stg_works (ol_key, data) from stdin");
  let scanned = 0;
  for await (const line of gzLines(dump("works"))) {
    if (++scanned % 5_000_000 === 0) log(`  scanned ${scanned.toLocaleString()} lines, kept ${w.rows.toLocaleString()}`);
    const t1 = line.indexOf("\t");
    const t2 = line.indexOf("\t", t1 + 1);
    if (line.slice(0, t1) !== "/type/work") continue;
    const key = bareKey(line.slice(t1 + 1, t2));
    if (!wanted.has(key)) continue;
    const json = line.slice(line.indexOf("\t", line.indexOf("\t", t2 + 1) + 1) + 1);
    await w.write(key, copyJson(json));
  }
  await w.close();
  log(`  works staged: ${w.rows.toLocaleString()} (scanned ${scanned.toLocaleString()})`);
}

async function stepAuthors() {
  const wanted = await keySet(`
    select distinct replace(coalesce(a->'author'->>'key', a->>'author', a->>'key'), '/authors/', '') as ol_key
    from stg_works, jsonb_array_elements(
      case when jsonb_typeof(data->'authors') = 'array' then data->'authors' else '[]'::jsonb end) a`);
  wanted.delete("");
  log(`authors: scanning dump for ${wanted.size.toLocaleString()} authors`);
  await sql`truncate stg_authors`;
  const w = await CopyWriter.open("\\copy stg_authors (ol_key, data) from stdin");
  let scanned = 0;
  for await (const line of gzLines(dump("authors"))) {
    if (++scanned % 5_000_000 === 0) log(`  scanned ${scanned.toLocaleString()} lines, kept ${w.rows.toLocaleString()}`);
    const t1 = line.indexOf("\t");
    const t2 = line.indexOf("\t", t1 + 1);
    if (line.slice(0, t1) !== "/type/author") continue;
    const key = bareKey(line.slice(t1 + 1, t2));
    if (!wanted.has(key)) continue;
    const json = line.slice(line.indexOf("\t", line.indexOf("\t", t2 + 1) + 1) + 1);
    await w.write(key, copyJson(json));
  }
  await w.close();
  log(`  authors staged: ${w.rows.toLocaleString()} (scanned ${scanned.toLocaleString()})`);
}

const WORK_REF = /"works": \[\{"key": "\/works\/(OL\d+W)"/;

async function stepEditions() {
  const wanted = await keySet("select ol_key from stg_works");
  log(`editions: scanning dump for editions of ${wanted.size.toLocaleString()} works`);
  await sql`truncate stg_editions`;
  // ripgrep prefilter: only lines mentioning one of our works reach JS (~5% of the dump)
  const patterns = join(ROOT, "data", "work-keys.txt");
  await Bun.write(patterns, [...wanted].map((k) => `"/works/${k}"`).join("\n") + "\n");
  const w = await CopyWriter.open("\\copy stg_editions (ol_key, work_key, data) from stdin");
  let scanned = 0;
  for await (const line of gzLines(dump("editions"), patterns)) {
    if (++scanned % 500_000 === 0) log(`  candidates ${scanned.toLocaleString()}, kept ${w.rows.toLocaleString()}`);
    const m = WORK_REF.exec(line);
    if (!m || !wanted.has(m[1]!)) continue;
    const t1 = line.indexOf("\t");
    if (line.slice(0, t1) !== "/type/edition") continue;
    const t2 = line.indexOf("\t", t1 + 1);
    const key = bareKey(line.slice(t1 + 1, t2));
    const json = line.slice(line.indexOf("\t", line.indexOf("\t", t2 + 1) + 1) + 1);
    await w.write(key, m[1]!, copyJson(json));
  }
  await w.close();
  log(`  editions staged: ${w.rows.toLocaleString()} (from ${scanned.toLocaleString()} candidate lines)`);
}

async function stepTransform() {
  log("transform: building catalog tables");
  await runPsql(["-f", join(ROOT, "db", "transform.sql")]);
}

// ---------------------------------------------------------------------------
const steps: [string, () => Promise<void>][] = [
  ["popularity", stepPopularity],
  ["works", stepWorks],
  ["authors", stepAuthors],
  ["editions", stepEditions],
  ["transform", stepTransform],
];

try {
  for (const [name, fn] of steps) if (STEPS.has(name)) await fn();
  log("done");
} finally {
  await sql.close();
}
