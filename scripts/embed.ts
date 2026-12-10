#!/usr/bin/env bun
/**
 * Index works into the semantic search backend (shoal / turbopuffer).
 * The backend computes the embeddings (schema `embed`), so this script only ships text.
 *
 *   SEARCH_URL=http://127.0.0.1:7181 bun scripts/embed.ts [--reset | --resume | --after-id N] [--batch 256] [--concurrency 2] [--limit N]
 */
import { parseArgs } from "node:util";
import { sql } from "../src/db";
import { EMBED_MODEL, NAMESPACE, SEARCH_URL, ns, workDocument } from "../src/search";

const { values: args } = parseArgs({
  options: {
    reset: { type: "boolean", default: false },
    batch: { type: "string", default: "256" },
    concurrency: { type: "string", default: "2" },
    limit: { type: "string" },
    "after-id": { type: "string" },
    resume: { type: "boolean", default: false },
  },
});

if (!SEARCH_URL) {
  console.error("Set SEARCH_URL (e.g. http://127.0.0.1:7181)");
  process.exit(1);
}

const BATCH = Number(args.batch);
const CONCURRENCY = Number(args.concurrency);
const LIMIT = args.limit ? Number(args.limit) : Infinity;

const t0 = performance.now();
const log = (msg: string) => console.log(`[${((performance.now() - t0) / 1000).toFixed(1).padStart(7)}s] ${msg}`);

const SCHEMA = {
  text: { type: "string", embed: EMBED_MODEL },
  subjects: { type: "[]string", filterable: true },
  year: { type: "int", filterable: true },
  popularity: { type: "float", filterable: false },
};

const namespace = ns();

if (args.reset) {
  try {
    await namespace.deleteAll();
    log(`reset namespace ${NAMESPACE}`);
  } catch {
    log(`namespace ${NAMESPACE} did not exist`);
  }
}

// --resume continues after the highest id already in the namespace (we write in id order)
let startAfter = args["after-id"] ? Number(args["after-id"]) : 0;
if (args.resume) {
  const res = await namespace.query({ rank_by: ["id", "desc"] as any, top_k: 1, include_attributes: false as any });
  startAfter = Number((res.rows?.[0] as any)?.id ?? 0);
  log(`resuming after id ${startAfter}`);
}

const [{ total }] = await sql`select count(*)::int as total from works where id > ${startAfter}`;
const target = Math.min(total, LIMIT);
log(`indexing ${target.toLocaleString()} works into ${NAMESPACE} @ ${SEARCH_URL} (model ${EMBED_MODEL})`);

let lastId = startAfter;
let done = 0;
let first = true;
const inflight = new Set<Promise<void>>();

async function writeBatch(rows: any[]) {
  const body: any = { upsert_rows: rows };
  body.distance_metric = "cosine_distance";
  body.schema = SCHEMA;
  for (let attempt = 1; ; attempt++) {
    try {
      await namespace.write(body);
      return;
    } catch (err) {
      if (attempt >= 4) throw err;
      log(`  write failed (attempt ${attempt}), retrying: ${(err as Error).message}`);
      await Bun.sleep(1000 * attempt);
    }
  }
}

while (done < target) {
  const rows = await sql`
    select id, title, subtitle, author_names, series, subjects, subject_people, subject_places,
           description, first_publish_year, popularity
    from works where id > ${lastId}
    order by id
    limit ${Math.min(BATCH, target - done)}`;
  if (!rows.length) break;
  lastId = Number(rows[rows.length - 1].id);

  const docs = rows.map((w: any) => ({
    id: Number(w.id),
    text: workDocument(w),
    subjects: w.subjects.slice(0, 40),
    year: w.first_publish_year ?? 0,
    popularity: w.popularity,
  }));

  // First write alone: it creates the namespace and schema.
  if (first) {
    await writeBatch(docs);
    first = false;
  } else {
    const p = writeBatch(docs).finally(() => inflight.delete(p));
    inflight.add(p);
    if (inflight.size >= CONCURRENCY) await Promise.race(inflight);
  }
  done += rows.length;
  if (done % (BATCH * 20) < BATCH || done === target) {
    const rate = done / ((performance.now() - t0) / 1000);
    log(`  ${done.toLocaleString()} / ${target.toLocaleString()}  (${rate.toFixed(0)} docs/s, ETA ${((target - done) / rate / 60).toFixed(1)} min)`);
  }
}
await Promise.all(inflight);
log("done");
await sql.close();
