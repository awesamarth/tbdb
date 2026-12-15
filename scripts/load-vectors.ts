#!/usr/bin/env bun
/**
 * Load vectors saved by `scripts/embed.ts --to-file` into a semantic search namespace, with the
 * filter attributes (subjects, year, popularity) read from the catalog. Nothing is embedded again.
 *
 *   SEARCH_URL=http://127.0.0.1:7181 bun scripts/load-vectors.ts --from data/vectors/bge-small-v1 \
 *     --ns tbdb-works-v2 [--f16] [--batch 1000] [--concurrency 3] [--limit N] [--skip N]
 *
 * --f16 stores the vectors as [384]f16 (half the disk; same search within f16 precision).
 * Resumes with --skip <rows already loaded> (rows are written in file order, i.e. id order).
 */
import Turbopuffer from "@turbopuffer/turbopuffer";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { sql } from "../src/db";
import { EMBED_MODEL } from "../src/search";

const { values: a } = parseArgs({
  options: {
    from: { type: "string" },
    ns: { type: "string" },
    f16: { type: "boolean", default: false },
    batch: { type: "string", default: "1000" },
    concurrency: { type: "string", default: "3" },
    limit: { type: "string" },
    skip: { type: "string", default: "0" },
  },
});
const SEARCH_URL = process.env.SEARCH_URL;
if (!a.from || !a.ns || !SEARCH_URL) {
  console.error("usage: SEARCH_URL=... bun scripts/load-vectors.ts --from DIR --ns NAME [--f16]");
  process.exit(1);
}

const DIMS = 384;
const BATCH = Number(a.batch);
const CONCURRENCY = Number(a.concurrency);
const total = Math.floor(statSync(`${a.from}/ids.u64`).size / 8);
const skip = Number(a.skip);
const end = Math.min(total, a.limit ? skip + Number(a.limit) : total);

const ns = new Turbopuffer({ baseURL: SEARCH_URL, apiKey: process.env.SEARCH_API_KEY ?? "local", timeout: 300_000, maxRetries: 3 }).namespace(a.ns);
const SCHEMA = {
  text: { type: "string", embed: { model: EMBED_MODEL, vector_type: a.f16 ? "f16" : "f32" }, filterable: false },
  subjects: { type: "[]string", filterable: true },
  year: { type: "int", filterable: true },
  popularity: { type: "float", filterable: false },
};

const t0 = performance.now();
const log = (m: string) => console.log(`[${((performance.now() - t0) / 1000).toFixed(1).padStart(7)}s] ${m}`);
const idsFd = openSync(`${a.from}/ids.u64`, "r");
const vecsFd = openSync(`${a.from}/vecs.f32`, "r");

function read(start: number, n: number): { ids: number[]; vecs: Float32Array } {
  const ib = Buffer.alloc(n * 8);
  readSync(idsFd, ib, 0, ib.length, start * 8);
  const vb = Buffer.alloc(n * DIMS * 4);
  readSync(vecsFd, vb, 0, vb.length, start * DIMS * 4);
  const ids = Array.from({ length: n }, (_, i) => Number(ib.readBigUInt64LE(i * 8)));
  return { ids, vecs: new Float32Array(vb.buffer, vb.byteOffset, n * DIMS) };
}

async function load(start: number, n: number) {
  const { ids, vecs } = read(start, n);
  const attrs = await sql`select id, subjects, first_publish_year, popularity from works where id = any(${sql.array(ids, "int8")})`;
  const byId = new Map(attrs.map((r: any) => [Number(r.id), r]));
  const rows = ids.flatMap((id, i) => {
    const w: any = byId.get(id);
    if (!w) return []; // gone from the catalog since embedding
    return [{
      id,
      subjects: (w.subjects ?? []).slice(0, 40),
      year: w.first_publish_year ?? 0,
      popularity: w.popularity ?? 0,
      embed_text: Array.from(vecs.subarray(i * DIMS, (i + 1) * DIMS)),
    }];
  });
  for (let attempt = 1; ; attempt++) {
    try {
      await ns.write({ upsert_rows: rows, distance_metric: "cosine_distance", schema: SCHEMA } as any);
      return rows.length;
    } catch (e) {
      if (attempt >= 5) throw e;
      log(`  write failed (attempt ${attempt}): ${(e as Error).message}`);
      await Bun.sleep(2000 * attempt);
    }
  }
}

log(`loading rows ${skip.toLocaleString()}..${end.toLocaleString()} of ${total.toLocaleString()} into ${a.ns} @ ${SEARCH_URL} (${a.f16 ? "f16" : "f32"})`);
let next = skip;
let done = 0;
const inflight = new Set<Promise<void>>();
// the first write alone: it creates the namespace and schema
done += await load(next, Math.min(BATCH, end - next));
next += Math.min(BATCH, end - next);
while (next < end) {
  const n = Math.min(BATCH, end - next);
  const p: Promise<void> = load(next, n).then((k) => {
    done += k;
  }).finally(() => inflight.delete(p));
  inflight.add(p);
  next += n;
  if (inflight.size >= CONCURRENCY) await Promise.race(inflight);
  if ((next - skip) % (BATCH * 50) === 0) {
    const rate = (next - skip) / ((performance.now() - t0) / 1000);
    log(`  ${next.toLocaleString()} / ${end.toLocaleString()} (${rate.toFixed(0)} rows/s, ETA ${((end - next) / rate / 60).toFixed(1)} min)`);
  }
}
await Promise.all(inflight);
closeSync(idsFd);
closeSync(vecsFd);
log(`done: ${done.toLocaleString()} rows (next --skip ${end})`);
await sql.close();
