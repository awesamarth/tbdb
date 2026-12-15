#!/usr/bin/env bun
/**
 * Copy the semantic search namespace between turbopuffer-compatible backends, vectors included,
 * so the target never re-embeds (e.g. embed on a fast laptop, serve from a 2-core VPS).
 *
 *   bun scripts/sync-search.ts --from http://127.0.0.1:7181 --to http://127.0.0.1:17181 \
 *     [--ns tbdb-works-v1] [--to-ns tbdb-works-v1] [--page 1000] [--batch 500] [--reset] [--limit N]
 */
import Turbopuffer from "@turbopuffer/turbopuffer";
import { parseArgs } from "node:util";
import { EMBED_MODEL } from "../src/search";

const { values: a } = parseArgs({
  options: {
    from: { type: "string" },
    to: { type: "string" },
    ns: { type: "string", default: "tbdb-works-v1" },
    "to-ns": { type: "string" },
    page: { type: "string", default: "1000" },
    batch: { type: "string", default: "500" },
    reset: { type: "boolean", default: false },
    limit: { type: "string" },
  },
});
if (!a.from || !a.to) {
  console.error("usage: --from URL --to URL");
  process.exit(1);
}

const client = (baseURL: string) =>
  new Turbopuffer({ baseURL, apiKey: process.env.SEARCH_API_KEY ?? "local", timeout: 300_000, maxRetries: 3 });
const src = client(a.from).namespace(a.ns!);
const dst = client(a.to).namespace(a["to-ns"] ?? a.ns!);
const PAGE = Number(a.page);
const BATCH = Number(a.batch);
const LIMIT = a.limit ? Number(a.limit) : Infinity;

const t0 = performance.now();
const log = (m: string) => console.log(`[${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${m}`);

const SCHEMA = {
  text: { type: "string", embed: EMBED_MODEL, filterable: false },
  subjects: { type: "[]string", filterable: true },
  year: { type: "int", filterable: true },
  popularity: { type: "float", filterable: false },
};

if (a.reset) {
  try {
    await dst.deleteAll();
    log("reset target namespace");
  } catch {}
}

let last = 0;
let copied = 0;
while (copied < LIMIT) {
  const res: any = await src.query({
    rank_by: ["id", "asc"] as any,
    top_k: Math.min(PAGE, LIMIT - copied),
    filters: ["id", "Gt", last] as any,
    include_attributes: ["text", "subjects", "year", "popularity", "embed_text"] as any,
  });
  const rows: any[] = res.rows ?? [];
  if (!rows.length) break;
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH).map((r) => {
      if (!Array.isArray(r.embed_text)) throw new Error(`row ${r.id} has no stored vector`);
      return { id: r.id, text: r.text, subjects: r.subjects ?? [], year: r.year ?? 0, popularity: r.popularity ?? 0, embed_text: r.embed_text };
    });
    await dst.write({ upsert_rows: chunk, distance_metric: "cosine_distance", schema: SCHEMA } as any);
    copied += chunk.length;
  }
  last = Number(rows[rows.length - 1].id);
  log(`copied ${copied.toLocaleString()} (last id ${last})`);
}
log(`done: ${copied.toLocaleString()} rows`);
