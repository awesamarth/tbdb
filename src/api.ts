import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import * as catalog from "./catalog";
import { handleMcpRequest } from "./mcp";
import { SearchUnavailable } from "./search";

export const app = new Hono();

const VERSION = "0.1.0";

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------
app.use("*", cors({ origin: "*", exposeHeaders: ["X-RateLimit-Limit", "X-RateLimit-Remaining", "Mcp-Session-Id"] }));

/** Fixed-window, per-IP rate limit. In-memory: good enough for a single instance. */
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MIN ?? 120);
const windows = new Map<string, { start: number; count: number }>();
setInterval(() => {
  const cutoff = Date.now() - 60_000;
  for (const [ip, w] of windows) if (w.start < cutoff) windows.delete(ip);
}, 60_000).unref();

app.use("/v1/*", async (c, next) => {
  const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || c.req.header("x-real-ip") || "local";
  const now = Date.now();
  let w = windows.get(ip);
  if (!w || now - w.start >= 60_000) windows.set(ip, (w = { start: now, count: 0 }));
  w.count++;
  c.header("X-RateLimit-Limit", String(RATE_LIMIT));
  c.header("X-RateLimit-Remaining", String(Math.max(0, RATE_LIMIT - w.count)));
  if (w.count > RATE_LIMIT) {
    c.header("Retry-After", String(Math.ceil((w.start + 60_000 - now) / 1000)));
    return error(c, 429, "rate_limited", `Rate limit of ${RATE_LIMIT} requests/minute exceeded`);
  }
  await next();
  if (c.req.method === "GET" && c.res.status === 200) c.header("Cache-Control", "public, max-age=3600");
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function error(c: Context, status: 400 | 404 | 429 | 500 | 503, code: string, message: string) {
  return c.json({ error: { code, message } }, status);
}

const int = (v: string | undefined) => (v == null || v === "" ? undefined : Number(v));

function found<T>(c: Context, value: T | null, what: string) {
  return value == null ? error(c, 404, "not_found", `${what} not found`) : c.json(value as object);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.get("/", async (c) =>
  c.json({
    name: "TBDB — The Book Database",
    version: VERSION,
    data: "Catalog bootstrapped from Open Library (openlibrary.org), CC0.",
    stats: await catalog.stats(),
    endpoints: {
      search: "/v1/search?q=dune",
      vibe_search: "/v1/search?mode=vibe&q=cozy fantasy with found family",
      work: "/v1/works/{id}",
      work_editions: "/v1/works/{id}/editions",
      similar: "/v1/works/{id}/similar",
      edition: "/v1/editions/{id}",
      isbn: "/v1/isbn/{isbn}",
      authors: "/v1/authors?q=herbert",
      author: "/v1/authors/{id}",
      author_works: "/v1/authors/{id}/works",
      subjects: "/v1/subjects?q=fantasy",
      mcp: "/mcp",
    },
    ids: "Every {id} accepts a TBDB id (e.g. 893414) or an Open Library key (e.g. OL893414W). TBDB ids are stable.",
  }),
);

app.get("/health", (c) => c.json({ ok: true }));

app.get("/v1/stats", async (c) => c.json(await catalog.stats()));

app.get("/v1/search", async (c) => {
  const q = c.req.query();
  if (q.mode === "vibe") {
    if (!q.q?.trim()) return error(c, 400, "missing_query", 'mode=vibe needs ?q=, e.g. "cozy fantasy with found family"');
    return c.json(
      await catalog.vibeSearch(q.q, {
        subject: q.subject,
        year_from: int(q.year_from),
        year_to: int(q.year_to),
        limit: int(q.limit),
        offset: int(q.offset),
      }),
    );
  }
  return c.json(
    await catalog.searchWorks({
      q: q.q,
      subject: q.subject,
      author: q.author,
      year_from: int(q.year_from),
      year_to: int(q.year_to),
      limit: int(q.limit),
      offset: int(q.offset),
    }),
  );
});

app.get("/v1/works/:id", async (c) => found(c, await catalog.getWork(c.req.param("id")), "Work"));

app.get("/v1/works/:id/editions", async (c) =>
  found(
    c,
    await catalog.getWorkEditions(c.req.param("id"), {
      limit: int(c.req.query("limit")),
      offset: int(c.req.query("offset")),
      language: c.req.query("language"),
    }),
    "Work",
  ),
);

app.get("/v1/works/:id/similar", async (c) => {
  const results = await catalog.similarWorks(c.req.param("id"), int(c.req.query("limit")));
  return results == null ? error(c, 404, "not_found", "Work not found") : c.json({ results });
});

app.get("/v1/editions/:id", async (c) => found(c, await catalog.getEdition(c.req.param("id")), "Edition"));

app.get("/v1/isbn/:isbn", async (c) => {
  const isbn = c.req.param("isbn");
  if (!catalog.normalizeIsbn(isbn)) return error(c, 400, "invalid_isbn", `"${isbn}" is not a valid ISBN-10 or ISBN-13`);
  return found(c, await catalog.lookupIsbn(isbn), "ISBN");
});

app.get("/v1/authors", async (c) => {
  const q = c.req.query("q");
  if (!q?.trim()) return error(c, 400, "missing_query", "Pass ?q= to search authors");
  return c.json({ results: await catalog.searchAuthors(q, int(c.req.query("limit"))) });
});

app.get("/v1/authors/:id", async (c) => found(c, await catalog.getAuthor(c.req.param("id")), "Author"));

app.get("/v1/authors/:id/works", async (c) =>
  found(
    c,
    await catalog.getAuthorWorks(c.req.param("id"), {
      limit: int(c.req.query("limit")),
      offset: int(c.req.query("offset")),
    }),
    "Author",
  ),
);

app.get("/v1/subjects", async (c) =>
  c.json({ results: await catalog.listSubjects({ q: c.req.query("q"), limit: int(c.req.query("limit")) }) }),
);

// MCP over Streamable HTTP (stateless)
app.all("/mcp", (c) => handleMcpRequest(c.req.raw));

app.notFound((c) => error(c, 404, "not_found", `No route for ${c.req.method} ${c.req.path}`));

app.onError((err, c) => {
  if (err instanceof SearchUnavailable) {
    console.warn("semantic search unavailable:", (err.cause as Error)?.message ?? err.message);
    return error(c, 503, "search_unavailable", err.message);
  }
  console.error(err);
  return error(c, 500, "internal_error", "Something went wrong");
});
