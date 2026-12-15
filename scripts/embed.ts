#!/usr/bin/env bun
/**
 * Index works into the semantic search backend (shoal / turbopuffer).
 * The backend computes the embeddings (schema `embed`), so this script only ships text.
 *
 *   SEARCH_URL=http://127.0.0.1:7181 bun scripts/embed.ts [--reset | --resume | --after-id N] [--batch 256] [--concurrency 2] [--limit N]
 *
 * --embed-url http://127.0.0.1:7190 embeds on this machine's GPU (scripts/embed-server.py, same model and
 * vectors as shoal's) and sends finished vectors, which shoal stores without embedding again. The text is
 * then not stored (only the vector is used), which keeps the namespace small.
 *
 * --to-file DIR (with --embed-url) writes the vectors to DIR/ids.u64 + DIR/vecs.f32 (384 floats per id, same
 * order) instead of a namespace, to load later; it resumes after the last id in the file.
 *
 * Indexes the works semantic search can say something about (EMBEDDABLE): a description, 3+ subjects,
 * or readers / several editions; never notebook-style junk. On the full catalog that is ~13.3M of 39.7M.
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
    "embed-url": { type: "string" },
    "to-file": { type: "string" },
  },
});

const TO_FILE = args["to-file"];
if (TO_FILE && !args["embed-url"]) {
  console.error("--to-file needs --embed-url");
  process.exit(1);
}
if (!SEARCH_URL && !TO_FILE) {
  console.error("Set SEARCH_URL (e.g. http://127.0.0.1:7181)");
  process.exit(1);
}

const EMBED_URL = args["embed-url"];
const BATCH = Number(args.batch);
const CONCURRENCY = Number(args.concurrency);
const LIMIT = args.limit ? Number(args.limit) : Infinity;

const t0 = performance.now();
const log = (msg: string) => console.log(`[${((performance.now() - t0) / 1000).toFixed(1).padStart(7)}s] ${msg}`);

// text is only the embedding input: not filterable, so no filter index over long strings
const SCHEMA = {
  text: { type: "string", embed: EMBED_MODEL, filterable: false },
  subjects: { type: "[]string", filterable: true },
  year: { type: "int", filterable: true },
  popularity: { type: "float", filterable: false },
};

const namespace = TO_FILE ? (null as any) : ns();

if (args.reset && !TO_FILE) {
  try {
    await namespace.deleteAll();
    log(`reset namespace ${NAMESPACE}`);
  } catch {
    log(`namespace ${NAMESPACE} did not exist`);
  }
}

// --resume continues after the highest id already in the namespace (we write in id order)
let startAfter = args["after-id"] ? Number(args["after-id"]) : 0;
const DIMS = 384;
let idsOut: import("node:fs").WriteStream | null = null;
let vecsOut: import("node:fs").WriteStream | null = null;
if (TO_FILE) {
  const fs = await import("node:fs");
  fs.mkdirSync(TO_FILE, { recursive: true });
  const idsPath = `${TO_FILE}/ids.u64`, vecsPath = `${TO_FILE}/vecs.f32`;
  const n = fs.existsSync(idsPath) ? Math.floor(fs.statSync(idsPath).size / 8) : 0;
  // keep the two files consistent: cut both to the rows present in both
  const nv = fs.existsSync(vecsPath) ? Math.floor(fs.statSync(vecsPath).size / (DIMS * 4)) : 0;
  const keep = Math.min(n, nv);
  if (fs.existsSync(idsPath)) fs.truncateSync(idsPath, keep * 8);
  if (fs.existsSync(vecsPath)) fs.truncateSync(vecsPath, keep * DIMS * 4);
  if (keep > 0) {
    // resume after the largest id written (not the last: older runs could write batches out of order)
    const all = new BigUint64Array(fs.readFileSync(idsPath).buffer.slice(0, keep * 8));
    let max = 0n;
    for (const id of all) if (id > max) max = id;
    startAfter = Math.max(startAfter, Number(max));
    log(`resuming ${TO_FILE} after id ${startAfter} (${keep.toLocaleString()} vectors there)`);
  }
  idsOut = fs.createWriteStream(idsPath, { flags: "a" });
  vecsOut = fs.createWriteStream(vecsPath, { flags: "a" });
}
const fileQueue: Promise<{ ids: number[]; vecs: number[][] }>[] = [];
if (args.resume && !TO_FILE) {
  const res = await namespace.query({ rank_by: ["id", "desc"] as any, top_k: 1, include_attributes: false as any });
  startAfter = Number((res.rows?.[0] as any)?.id ?? 0);
  log(`resuming after id ${startAfter}`);
}

const EMBEDDABLE = sql`not low_content and (description is not null or cardinality(subjects) >= 3 or popularity > 0 or edition_count >= 3)`;
const [{ total }] = await sql`select count(*)::int as total from works where id > ${startAfter} and ${EMBEDDABLE}`;
const target = Math.min(total, LIMIT);
log(`indexing ${target.toLocaleString()} works into ${NAMESPACE} @ ${SEARCH_URL} (model ${EMBED_MODEL})`);

let lastId = startAfter;
let done = 0;
let first = true;
const inflight = new Set<Promise<void>>();

async function embedHere(texts: string[]): Promise<number[][]> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${EMBED_URL}/embed`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ texts }) });
      const out: any = await res.json();
      if (!res.ok || out.vectors?.length !== texts.length) throw new Error(out.error ?? `HTTP ${res.status}`);
      return out.vectors;
    } catch (err) {
      if (attempt >= 4) throw err;
      log(`  embed failed (attempt ${attempt}), retrying: ${(err as Error).message}`);
      await Bun.sleep(1000 * attempt);
    }
  }
}

/**
 * Batches finish out of order; the files must stay in id order, so write them in submission order.
 * Several batches call this concurrently: run one drain at a time (two interleaved drains could
 * write a later batch first, or ids and vectors of different batches in different orders).
 */
let draining: Promise<void> = Promise.resolve();
function drainFile(final = false): Promise<void> {
  draining = draining.then(() => drainNow(final));
  return draining;
}
async function drainNow(final: boolean) {
  while (fileQueue.length && (final || fileQueue.length > CONCURRENCY)) {
    const { ids, vecs } = await fileQueue.shift()!;
    const ib = Buffer.alloc(ids.length * 8);
    ids.forEach((id, i) => ib.writeBigUInt64LE(BigInt(id), i * 8));
    const vb = Buffer.from(new Float32Array(vecs.flat()).buffer);
    if (!idsOut!.write(ib)) await new Promise((r) => idsOut!.once("drain", r));
    if (!vecsOut!.write(vb)) await new Promise((r) => vecsOut!.once("drain", r));
  }
}

async function writeBatch(rows: any[]) {
  if (TO_FILE) {
    fileQueue.push(embedHere(rows.map((r) => r.text)).then((vecs) => {
      if (vecs.some((v) => v.length !== DIMS)) throw new Error("unexpected vector size");
      return { ids: rows.map((r) => r.id), vecs };
    }));
    await drainFile();
    return;
  }
  if (EMBED_URL) {
    const vecs = await embedHere(rows.map((r) => r.text));
    rows = rows.map(({ text: _t, ...r }, i) => ({ ...r, embed_text: vecs[i] }));
  }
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
    from works where id > ${lastId} and ${EMBEDDABLE}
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
if (TO_FILE) {
  await drainFile(true);
  await Promise.all([new Promise((r) => idsOut!.end(r)), new Promise((r) => vecsOut!.end(r))]);
}
log("done");
await sql.close();
