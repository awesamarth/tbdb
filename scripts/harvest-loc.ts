#!/usr/bin/env bun
/**
 * Harvest Library of Congress catalog records (public domain) for books of given publication
 * years that carry an ISBN, through LoC's SRU server. Raw MODS pages are saved gzipped under
 * data/loc/, so the run resumes where it stopped and parsing can be redone without fetching.
 *
 *   bun scripts/harvest-loc.ts --years 2025,2026            # fetch (5 requests at a time)
 *   bun scripts/harvest-loc.ts --years 2025,2026 --parse    # -> data/loc/records.jsonl
 *   bun scripts/harvest-loc.ts --load                       # -> table loc_json in $CAT_DATABASE_URL
 *   then db/merge-loc.sql
 *
 * SRU limits: 50 records per request, and no record past the 10,000th of a result set, so
 * queries split by ISBN prefix until each has at most 10,000 results.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { LOC_SRU, LOC_UA, parseMods } from "../src/sources";

const { values: args } = parseArgs({
  options: {
    years: { type: "string", default: "2025,2026" },
    concurrency: { type: "string", default: "5" },
    parse: { type: "boolean", default: false },
    load: { type: "boolean", default: false },
  },
});
const YEARS = args.years!.split(",").map(Number);
const CONCURRENCY = Math.min(5, Number(args.concurrency));
const PAGE = 50;
const MAX_RESULTS = 10_000;
const DIR = join(import.meta.dir, "..", "data", "loc");
const PAGES = join(DIR, "pages");
mkdirSync(PAGES, { recursive: true });

const t0 = Date.now();
const log = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(5)}s] ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sru(query: string, start: number, max: number): Promise<string> {
  const url = `${LOC_SRU}?version=1.1&operation=searchRetrieve&query=${encodeURIComponent(query)}&startRecord=${start}&maximumRecords=${max}&recordSchema=mods`;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { "user-agent": LOC_UA }, signal: AbortSignal.timeout(180_000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (text.includes("<diag:message>") && max > 0) throw new Error(text.match(/<diag:message>([^<]*)/)![1]);
      return text;
    } catch (e: any) {
      // LoC's answer for a bad record or a position past the end: retrying won't change it
      if (attempt >= 6 || /Permanent system error|out of range/.test(e.message)) throw new Error(`${query} @${start}: ${e.message}`);
      await sleep(5_000 * 2 ** (attempt - 1)); // 5s, 10s, 20s, 40s, 80s
    }
  }
}
const count = async (q: string) => Number((await sru(q, 1, 0)).match(/<zs:numberOfRecords>(\d+)/)?.[1] ?? 0);

/** Queries of at most MAX_RESULTS results each: split the ISBN prefix one digit at a time. */
async function plan(): Promise<{ q: string; n: number }[]> {
  const file = join(DIR, `plan-${YEARS.join("-")}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const out: { q: string; n: number }[] = [];
  const visit = async (year: number, prefix: string) => {
    const q = `dc.date=${year} and bath.isbn=${prefix}*`;
    const n = await count(q);
    if (n === 0) return;
    if (n <= MAX_RESULTS) {
      out.push({ q, n });
      return;
    }
    for (let d = 0; d <= 9; d++) await visit(year, prefix + d);
  };
  for (const y of YEARS) for (const p of ["978", "979"]) await visit(y, p);
  writeFileSync(file, JSON.stringify(out, null, 1));
  return out;
}

const pageFile = (q: string, start: number) =>
  join(PAGES, `${createHash("sha1").update(q).digest("hex").slice(0, 12)}-${String(start).padStart(5, "0")}.xml.gz`);

/** A page fetched in smaller pieces; returns one response holding all the records that could be read. */
async function pageInPieces(q: string, start: number): Promise<string> {
  const recs: string[] = [];
  const grab = (xml: string) => recs.push(...(xml.match(/<zs:record>[\s\S]*?<\/zs:record>/g) ?? []));
  let skipped = 0;
  for (let s = start; s < start + PAGE; s += 10) {
    try {
      grab(await sru(q, s, 10));
    } catch {
      for (let r = s; r < s + 10; r++) {
        try {
          grab(await sru(q, r, 1));
        } catch (e: any) {
          if (/out of range/.test(e.message)) break;
          skipped++;
        }
      }
    }
  }
  log(`${q} @${start}: recovered ${recs.length} records in pieces, ${skipped} unreadable`);
  return `<zs:records>${recs.join("")}</zs:records>`;
}

async function harvest() {
  const queries = await plan();
  const total = queries.reduce((s, x) => s + x.n, 0);
  const tasks = queries.flatMap(({ q, n }) =>
    Array.from({ length: Math.ceil(n / PAGE) }, (_, i) => ({ q, start: 1 + i * PAGE })).filter((t) => !existsSync(pageFile(t.q, t.start))),
  );
  log(`${queries.length} queries, ${total.toLocaleString()} records, ${tasks.length} pages to fetch (${CONCURRENCY} at a time)`);
  let done = 0;
  let failed = 0;
  const worker = async () => {
    while (tasks.length) {
      const t = tasks.shift()!;
      try {
        let xml: string;
        try {
          xml = await sru(t.q, t.start, PAGE);
        } catch (e: any) {
          // LoC fails some pages as a whole ("Permanent system error") because of one bad record:
          // fetch that page 10 records, then 1 record at a time, and skip only what still fails.
          if (!/Permanent system error/.test(e.message)) throw e;
          xml = await pageInPieces(t.q, t.start);
        }
        writeFileSync(pageFile(t.q, t.start), gzipSync(xml));
      } catch (e: any) {
        failed++;
        log(`failed: ${e.message}`);
      }
      if (++done % 100 === 0) log(`pages ${done}/${done + tasks.length}${failed ? `, ${failed} failed` : ""}`);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  log(`fetched ${done} pages, ${failed} failed${failed ? " (run again to retry them)" : ""}`);
}

function parse() {
  const out: string[] = [];
  const seen = new Set<string>();
  let records = 0;
  for (const f of readdirSync(PAGES).filter((f) => f.endsWith(".xml.gz"))) {
    const xml = gunzipSync(readFileSync(join(PAGES, f))).toString("utf8");
    for (const chunk of xml.split("<mods").slice(1)) {
      records++;
      const r = parseMods(chunk.slice(0, chunk.indexOf("</mods>")));
      if (!r || !r.isbns.length) continue;
      const key = r.lccn ?? r.isbns.join(",");
      if (seen.has(key)) continue; // a record matches several prefix queries when it has several ISBNs
      seen.add(key);
      out.push(JSON.stringify(r));
    }
  }
  writeFileSync(join(DIR, "records.jsonl"), out.join("\n") + "\n");
  log(`${records.toLocaleString()} records read, ${out.length.toLocaleString()} distinct with ISBNs -> data/loc/records.jsonl`);
}

/** records.jsonl -> loc_json(d jsonb). CSV with control-character quote/delimiter, so JSON passes unchanged. */
async function load() {
  const db = process.env.CAT_DATABASE_URL ?? "postgres://localhost:5432/tbdb_cat";
  const psql = (process.env.PG_BIN ?? "/opt/homebrew/opt/postgresql@18/bin") + "/psql";
  const run = Bun.spawn([psql, "-d", db, "-v", "ON_ERROR_STOP=1", "-q",
    "-c", "drop table if exists loc_json; create unlogged table loc_json (d jsonb)",
    "-c", `\\copy loc_json from '${join(DIR, "records.jsonl")}' with (format csv, quote e'\\x01', delimiter e'\\x02')`,
    "-c", "select count(*) as loaded from loc_json"], { stdout: "inherit", stderr: "inherit" });
  if ((await run.exited) !== 0) throw new Error("load failed");
}

if (args.parse) parse();
else if (args.load) await load();
else await harvest();
