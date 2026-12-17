/**
 * Covers and author photos, served from a local disk cache in front of the Open Library Covers API.
 * Open Library serves each image through two redirects and unzips it from an Internet Archive item on
 * every request (3-9 s from India, measured); a cover id never changes, so a cached copy is valid forever.
 *
 *   GET /covers/b/{cover_id}-{S|M|L}.jpg   (book covers)
 *   GET /covers/a/{photo_id}-{S|M|L}.jpg   (author photos)
 *
 * Miss: fetch from Open Library, store, serve. Upstream failure or a full cache: redirect to Open Library,
 * so a cover never breaks. Enabled when COVER_CACHE_DIR is set (see coverBase in catalog.ts).
 */
import { mkdir, rename, stat, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Hono } from "hono";

export const COVER_CACHE_DIR = process.env.COVER_CACHE_DIR || null;
const MAX_BYTES = Number(process.env.COVER_CACHE_MAX_GB ?? 20) * 1e9;
const UPSTREAM_TIMEOUT_MS = 20_000;
const IMMUTABLE = "public, max-age=31536000, immutable";

let cachedBytes = 0;
const inflight = new Map<string, Promise<Uint8Array | null>>();

/** Bytes already on disk, counted once at startup (two-level fan-out, so this stays cheap). */
async function countCache(dir: string) {
  let total = 0;
  for (const kind of ["a", "b"]) {
    const kdir = join(dir, kind);
    for (const shard of await readdir(kdir).catch(() => [] as string[]))
      for (const f of await readdir(join(kdir, shard)).catch(() => [] as string[]))
        total += (await stat(join(kdir, shard, f)).catch(() => null))?.size ?? 0;
  }
  return total;
}
if (COVER_CACHE_DIR) countCache(COVER_CACHE_DIR).then((n) => (cachedBytes += n));

const upstream = (kind: string, file: string) => `https://covers.openlibrary.org/${kind}/id/${file}`;
const pathFor = (kind: string, id: string, file: string) =>
  join(COVER_CACHE_DIR!, kind, id.padStart(3, "0").slice(-3), file); // shard by the last 3 digits

async function fetchAndStore(kind: string, id: string, file: string): Promise<Uint8Array | null> {
  // ?default=false: a missing image is a 404, not Open Library's 1x1 placeholder
  const res = await fetch(upstream(kind, file) + "?default=false", {
    redirect: "follow",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    headers: { "user-agent": "TBDB cover cache (https://tbdb.awesamarth.dev)" },
  });
  if (!res.ok || !(res.headers.get("content-type") ?? "").startsWith("image/")) return null;
  const body = new Uint8Array(await res.arrayBuffer());
  if (body.length < 100) return null;
  if (cachedBytes + body.length <= MAX_BYTES) {
    const path = pathFor(kind, id, file);
    await mkdir(join(path, ".."), { recursive: true });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, body);
    await rename(tmp, path); // atomic: readers never see a half-written file
    cachedBytes += body.length;
  }
  return body;
}

export function mountCoverRoutes(app: Hono) {
  if (!COVER_CACHE_DIR) return;
  app.get("/covers/:kind/:file", async (c) => {
    const { kind, file } = c.req.param();
    const m = /^(\d{1,12})-([SML])\.jpg$/.exec(file);
    if ((kind !== "a" && kind !== "b") || !m) return c.json({ error: { code: "not_found", message: "No such cover" } }, 404);
    const id = m[1]!;
    const headers = { "content-type": "image/jpeg", "cache-control": IMMUTABLE };

    const local = Bun.file(pathFor(kind, id, file));
    if (await local.exists()) return new Response(local, { headers: { ...headers, "x-cover-cache": "hit" } });

    const key = `${kind}/${file}`;
    let p = inflight.get(key);
    if (!p) {
      p = fetchAndStore(kind, id, file).catch(() => null).finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    const body = await p;
    if (body) return new Response(body, { headers: { ...headers, "x-cover-cache": "miss" } });
    return c.redirect(upstream(kind, file), 302); // let the browser try Open Library directly
  });
}

export const coverCacheStats = () => ({ dir: COVER_CACHE_DIR, bytes: cachedBytes, max_bytes: MAX_BYTES });
