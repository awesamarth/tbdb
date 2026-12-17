#!/usr/bin/env bun
/**
 * Fill the cover cache (src/covers.ts) with the medium covers of the most-read books, through a running
 * server, so the first view of a popular book is fast too. Gentle on Open Library: a few at a time.
 *
 *   bun scripts/prewarm-covers.ts [--top 100000] [--size M] [--base http://127.0.0.1:3100] [--concurrency 4]
 */
import { parseArgs } from "node:util";
import { sql } from "../src/db";

const { values: a } = parseArgs({
  options: { top: { type: "string", default: "100000" }, size: { type: "string", default: "M" },
    base: { type: "string", default: "http://127.0.0.1:3100" }, concurrency: { type: "string", default: "4" } },
});
const rows = await sql`select cover_id from works where cover_id is not null order by popularity desc limit ${Number(a.top)}`;
const ids = [...new Set(rows.map((r: any) => Number(r.cover_id)))];
console.log(`${ids.length} covers to warm`);
let done = 0, hit = 0, miss = 0, fail = 0, bytes = 0;
const t0 = Date.now();
async function worker() {
  while (ids.length) {
    const id = ids.shift()!;
    try {
      const res = await fetch(`${a.base}/covers/b/${id}-${a.size}.jpg`, { redirect: "manual" });
      if (res.status === 200) {
        bytes += (await res.arrayBuffer()).byteLength;
        res.headers.get("x-cover-cache") === "hit" ? hit++ : miss++;
      } else fail++;
    } catch { fail++; }
    if (++done % 1000 === 0) {
      const s = (Date.now() - t0) / 1000;
      console.log(`${done} done (${miss} fetched, ${hit} cached, ${fail} unavailable), avg ${((bytes / Math.max(1, hit + miss)) / 1024).toFixed(1)} KB, ${(done / s).toFixed(1)}/s`);
    }
  }
}
await Promise.all(Array.from({ length: Number(a.concurrency) }, worker));
console.log(`finished: ${done} (${miss} fetched, ${hit} cached, ${fail} unavailable), ${(bytes / 1e9).toFixed(2)} GB served`);
await sql.close();
