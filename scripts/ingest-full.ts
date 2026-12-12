#!/usr/bin/env bun
/**
 * Lean import of the *whole* Open Library dump: every edition, ISBN, work and author, with only
 * the fields an ISBN/edition lookup needs. Goes into its own database (default tbdb_full) so the
 * curated catalog in `tbdb` is untouched.
 *
 *   createdb tbdb_full
 *   bun scripts/ingest-full.ts [--dump-date 2026-11-30] [--only editions,works,authors] [--limit N]
 */
import { join } from "node:path";
import { parseArgs } from "node:util";

const ROOT = join(import.meta.dir, "..");
const RAW = join(ROOT, "data", "raw");
const PG_BIN = process.env.PG_BIN ?? "/opt/homebrew/opt/postgresql@18/bin";
const DB = process.env.FULL_DATABASE_URL ?? "postgres://localhost:5432/tbdb_full";

const { values: args } = parseArgs({
  options: {
    "dump-date": { type: "string", default: "2026-11-30" },
    only: { type: "string", default: "editions,works,authors" },
    // Re-import a slice of the editions dump (plain text, one record per line) into the existing tables.
    "editions-append": { type: "string" },
    limit: { type: "string" },
  },
});
const LIMIT = args.limit ? Number(args.limit) : Infinity;
const dump = (name: string) => join(RAW, `ol_dump_${name}_${args["dump-date"]}.txt.gz`);

const t0 = performance.now();
const log = (m: string) => console.log(`[${((performance.now() - t0) / 1000).toFixed(0).padStart(5)}s] ${m}`);

async function psql(sqlText: string) {
  const p = Bun.spawn([join(PG_BIN, "psql"), "-d", DB, "-v", "ON_ERROR_STOP=1", "-q", "-c", sqlText], { stdout: "inherit", stderr: "inherit" });
  if ((await p.exited) !== 0) throw new Error(`psql failed: ${sqlText.slice(0, 80)}`);
}

class Copy {
  private buf: string[] = [];
  private size = 0;
  rows = 0;
  private constructor(private proc: Bun.Subprocess<"pipe", "inherit", "inherit">) {}
  static open(cmd: string) {
    return new Copy(
      Bun.spawn([join(PG_BIN, "psql"), "-d", DB, "-v", "ON_ERROR_STOP=1", "-q", "-c", cmd], {
        stdin: "pipe",
        stdout: "inherit",
        stderr: "inherit",
      }) as Bun.Subprocess<"pipe", "inherit", "inherit">,
    );
  }
  async row(fields: (string | number | null | undefined)[]) {
    const line = fields.map((f) => (f == null || f === "" ? "\\N" : typeof f === "number" ? String(f) : esc(f))).join("\t") + "\n";
    this.buf.push(line);
    this.size += line.length;
    this.rows++;
    if (this.size > 4 << 20) await this.flush();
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
const esc = (s: string) => s.replace(/\u0000/g, "").replace(/[\\\t\n\r]/g, (c) => (c === "\\" ? "\\\\" : c === "\t" ? "\\t" : c === "\n" ? "\\n" : "\\r"));
// Postgres array literal of free text.
const textArray = (xs: string[]) => (xs.length ? `{${xs.map((x) => `"${x.replace(/[\\"]/g, (c) => "\\" + c)}"`).join(",")}}` : null);

/**
 * Lines of a dump. A second, independent `wc -l` checks the count: Bun's subprocess stream once
 * silently dropped two ~2 GB stretches of the editions dump while the consumer was busy.
 */
async function* lines(file: string): AsyncGenerator<string> {
  const cat = file.endsWith(".gz") ? `gzip -dc "$1"` : `cat "$1"`;
  const counter = Bun.spawn(["bash", "-c", `${cat} | wc -l`, "_", file], { stdout: "pipe" });
  let seen = 0;
  for await (const l of rawLines(file)) {
    seen++;
    yield l;
  }
  const expected = Number((await new Response(counter.stdout).text()).trim());
  if (seen !== expected && LIMIT === Infinity) throw new Error(`${file}: read ${seen} lines, file has ${expected}`);
  log(`  ${file.split("/").pop()}: ${seen.toLocaleString()} lines, verified`);
}

async function* rawLines(file: string): AsyncGenerator<string> {
  const proc = Bun.spawn(file.endsWith(".gz") ? ["gzip", "-dc", file] : ["cat", file], { stdout: "pipe", stderr: "inherit" });
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of proc.stdout) {
    buf += dec.decode(chunk, { stream: true });
    let s = 0;
    let i: number;
    while ((i = buf.indexOf("\n", s)) !== -1) {
      yield buf.slice(s, i);
      s = i + 1;
    }
    buf = buf.slice(s);
  }
  if (buf) yield buf;
  if ((await proc.exited) !== 0) throw new Error(`reading ${file} failed`);
}

// OL keys are /books/OL123M, /works/OL45W, /authors/OL6A → 123, 45, 6.
const olNum = (k: unknown) => {
  const m = typeof k === "string" ? k.match(/OL(\d+)[MWA]$/) : null;
  return m ? Number(m[1]) : null;
};
const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "object" && v && "value" in v ? String((v as any).value).trim() : null);
const year = (d: string | null) => {
  const m = d?.match(/\b(1[0-9]{3}|20[0-9]{2})\b/);
  return m ? Number(m[1]) : null;
};
const int = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v < 100000 ? Math.round(v) : null);

// ---------------------------------------------------------------- ISBN
function isbn13From(raw: string): string | null {
  const s = raw.replace(/[^0-9Xx]/g, "").toUpperCase();
  if (s.length === 13 && /^97[89]\d{10}$/.test(s)) {
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(s[i]) * (i % 2 ? 3 : 1);
    return (10 - (sum % 10)) % 10 === Number(s[12]) ? s : null;
  }
  if (s.length === 10 && /^\d{9}[\dX]$/.test(s)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += (s[i] === "X" ? 10 : Number(s[i])) * (10 - i);
    if (sum % 11) return null;
    const body = "978" + s.slice(0, 9);
    let t = 0;
    for (let i = 0; i < 12; i++) t += Number(body[i]) * (i % 2 ? 3 : 1);
    return body + ((10 - (t % 10)) % 10);
  }
  return null;
}

// ---------------------------------------------------------------- steps
async function editions(src = dump("editions"), ed_t = "editions", is_t = "isbns") {
  await psql(`drop table if exists ${ed_t}, ${is_t};
    create unlogged table ${ed_t} (
      id bigint, work_id bigint, title text, subtitle text, author_ids bigint[], publishers text[],
      publish_date text, publish_year smallint, pages integer, format text, languages text[], cover_id bigint);
    create unlogged table ${is_t} (isbn13 bigint, edition_id bigint, from_isbn10 boolean);`);
  const ed = Copy.open(`\\copy ${ed_t} from stdin`);
  const ib = Copy.open(`\\copy ${is_t} from stdin`);
  let n = 0, bad = 0, invalidIsbn = 0, noWork = 0;
  for await (const line of lines(src)) {
    if (n >= LIMIT) break;
    const tab = line.lastIndexOf("\t");
    let d: any;
    try {
      d = JSON.parse(line.slice(tab + 1));
    } catch {
      bad++;
      continue;
    }
    const id = olNum(d.key);
    if (!id) continue;
    n++;
    const work = olNum(d.works?.[0]?.key);
    if (!work) noWork++;
    const date = str(d.publish_date);
    await ed.row([
      id,
      work,
      str(d.title),
      str(d.subtitle),
      (() => {
        const a = (d.authors ?? []).map((x: any) => olNum(x?.key)).filter(Boolean);
        return a.length ? `{${a.join(",")}}` : null;
      })(),
      textArray((d.publishers ?? []).filter((p: unknown) => typeof p === "string" && p.trim()).map((p: string) => p.trim())),
      date,
      year(date),
      int(d.number_of_pages),
      str(d.physical_format),
      (() => {
        const l = (d.languages ?? []).map((x: any) => String(x?.key ?? "").split("/").pop()).filter((x: string) => /^[a-z]{2,4}$/.test(x));
        return l.length ? `{${l.join(",")}}` : null;
      })(),
      (d.covers ?? []).find((c: unknown) => typeof c === "number" && c > 0) ?? null,
    ]);
    const seen = new Set<string>();
    for (const [list, from10] of [[d.isbn_13, false], [d.isbn_10, true]] as const) {
      for (const raw of Array.isArray(list) ? list : []) {
        const i13 = typeof raw === "string" ? isbn13From(raw) : null;
        if (!i13) {
          invalidIsbn++;
          continue;
        }
        if (seen.has(i13)) continue;
        seen.add(i13);
        await ib.row([i13, id, from10 ? "t" : "f"]);
      }
    }
    if (n % 5_000_000 === 0) log(`  editions ${n.toLocaleString()}`);
  }
  await ed.close();
  await ib.close();
  log(`editions: ${n.toLocaleString()} (no work: ${noWork.toLocaleString()}, bad json: ${bad}); isbn rows ${ib.rows.toLocaleString()}, invalid isbns skipped ${invalidIsbn.toLocaleString()}`);
}

async function works() {
  await psql(`drop table if exists works;
    create unlogged table works (id bigint, title text, subtitle text, author_ids bigint[], first_publish_date text, cover_id bigint);`);
  const w = Copy.open("\\copy works from stdin");
  for await (const line of lines(dump("works"))) {
    if (w.rows >= LIMIT) break;
    let d: any;
    try {
      d = JSON.parse(line.slice(line.lastIndexOf("\t") + 1));
    } catch {
      continue;
    }
    const id = olNum(d.key);
    if (!id) continue;
    const a = (d.authors ?? []).map((x: any) => olNum(x?.author?.key ?? x?.key)).filter(Boolean);
    await w.row([
      id,
      str(d.title),
      str(d.subtitle),
      a.length ? `{${a.join(",")}}` : null,
      str(d.first_publish_date),
      (d.covers ?? []).find((c: unknown) => typeof c === "number" && c > 0) ?? null,
    ]);
  }
  await w.close();
  log(`works: ${w.rows.toLocaleString()}`);
}

async function authors() {
  await psql(`drop table if exists authors; create unlogged table authors (id bigint, name text);`);
  const w = Copy.open("\\copy authors from stdin");
  for await (const line of lines(dump("authors"))) {
    if (w.rows >= LIMIT) break;
    let d: any;
    try {
      d = JSON.parse(line.slice(line.lastIndexOf("\t") + 1));
    } catch {
      continue;
    }
    const id = olNum(d.key);
    if (id) await w.row([id, str(d.name)]);
  }
  await w.close();
  log(`authors: ${w.rows.toLocaleString()}`);
}

if (args["editions-append"]) {
  await editions(args["editions-append"], "editions_add", "isbns_add");
  await psql(`delete from editions_add a using editions e where e.id = a.id;
    delete from isbns_add i where not exists (select 1 from editions_add a where a.id = i.edition_id);
    insert into editions select * from editions_add;
    insert into isbns select * from isbns_add;
    drop table editions_add, isbns_add;
    analyze editions; analyze isbns;`);
  log("appended");
  process.exit(0);
}

const steps = { editions, works, authors } as Record<string, () => Promise<void>>;
const only = args.only!.split(",");
await Promise.all(only.map((s) => steps[s]!()));

log("indexes");
const idx: string[] = [];
if (only.includes("editions"))
  idx.push(
    "alter table editions set logged; alter table isbns set logged",
    "create index isbns_isbn on isbns (isbn13)",
    "alter table editions add primary key (id)",
    "create index editions_work on editions (work_id)",
  );
if (only.includes("works")) idx.push("alter table works set logged", "alter table works add primary key (id)");
if (only.includes("authors")) idx.push("alter table authors set logged", "alter table authors add primary key (id)");
for (const q of idx) {
  await psql(`set maintenance_work_mem = '2GB'; ${q}`);
  log(`  ${q}`);
}
await psql("analyze");
log("done");
