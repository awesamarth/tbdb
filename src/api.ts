import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import * as catalog from "./catalog";
import { handleMcpRequest } from "./mcp";
import { SearchUnavailable } from "./search";
import { landingPage } from "./landing";
import { discoveryLinks, jsonLd, llmsTxt, mountAgentRoutes } from "./agents";
import { mountCoverRoutes } from "./covers";

export const app = new Hono();

const REPO_URL = process.env.PUBLIC_REPO_URL || null;

/** Public origin, for copy-paste snippets on the landing page. */
function publicBaseUrl(c: Context) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, "");
  const url = new URL(c.req.url);
  const proto = c.req.header("x-forwarded-proto") ?? url.protocol.replace(":", "");
  return `${proto}://${c.req.header("host") ?? url.host}`;
}

const VERSION = "0.1.2";

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------
app.use("*", cors({ origin: "*", exposeHeaders: ["X-RateLimit-Limit", "X-RateLimit-Remaining", "Mcp-Session-Id"] }));

/** Fixed-window, per-IP rate limits. In-memory: good enough for a single instance. */
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MIN ?? 1200);
// Semantic search (mode=semantic, or the older mode=vibe) embeds the query on the server's CPU, so it gets its own, tighter budget.
const VIBE_RATE_LIMIT = Number(process.env.VIBE_RATE_LIMIT_PER_MIN ?? 60);
/** `semantic` is the documented name; `vibe` is the original one and keeps working. */
const isSemanticMode = (m: string | undefined) => m === "semantic" || m === "vibe";
const windows = new Map<string, { start: number; count: number }>();
setInterval(() => {
  const cutoff = Date.now() - 60_000;
  for (const [key, w] of windows) if (w.start < cutoff) windows.delete(key);
}, 60_000).unref();

// Caddy sets X-Real-IP to the client (CF-Connecting-IP when the request came through Cloudflare's
// ranges, else the peer), overwriting anything the client sent. X-Forwarded-For's first entry is
// client-controlled behind Cloudflare, so it is only a fallback for running without Caddy.
const clientIp = (c: Context) =>
  c.req.header("x-real-ip") || c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";

/** Counts one request against `bucket`. Returns a 429 response if over the limit. */
function limit(c: Context, bucket: string, max: number) {
  const key = `${bucket}:${clientIp(c)}`;
  const now = Date.now();
  let w = windows.get(key);
  if (!w || now - w.start >= 60_000) windows.set(key, (w = { start: now, count: 0 }));
  w.count++;
  c.header("X-RateLimit-Limit", String(max));
  c.header("X-RateLimit-Remaining", String(Math.max(0, max - w.count)));
  if (w.count <= max) return null;
  c.header("Retry-After", String(Math.ceil((w.start + 60_000 - now) / 1000)));
  return error(c, 429, "rate_limited", `Rate limit of ${max} requests/minute exceeded`);
}

app.use("/v1/*", async (c, next) => {
  const limited =
    limit(c, "api", RATE_LIMIT) ??
    (c.req.path === "/v1/search" && isSemanticMode(c.req.query("mode")) ? limit(c, "vibe", VIBE_RATE_LIMIT) : null);
  if (limited) return limited;
  await next();
  if (c.req.method === "GET" && c.res.status === 200) c.header("Cache-Control", "public, max-age=3600");
});

// Cover images: a page of results is ~20 of them, and browsers cache each one for good.
app.use("/covers/*", async (c, next) => {
  const limited = limit(c, "covers", RATE_LIMIT);
  if (limited) return limited;
  await next();
});

app.use("/mcp", async (c, next) => {
  const limited = limit(c, "mcp", RATE_LIMIT) ?? ((await callsVibeTool(c)) ? limit(c, "vibe", VIBE_RATE_LIMIT) : null);
  if (limited) return limited;
  await next();
});

/** Whether an MCP request calls discover_books (semantic search), which shares the semantic-search budget. */
async function callsVibeTool(c: Context) {
  if (c.req.method !== "POST") return false;
  try {
    const body = await c.req.raw.clone().json();
    return (Array.isArray(body) ? body : [body]).some((m: any) => m?.method === "tools/call" && m?.params?.name === "discover_books");
  } catch {
    return false;
  }
}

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
app.get("/", async (c) => {
  const accept = c.req.header("accept") ?? "";
  c.header("Link", discoveryLinks);
  c.header("Vary", "Accept");
  if (accept.includes("text/markdown") || c.req.query("format") === "md") return c.body(llmsTxt(publicBaseUrl(c), agentOpts), 200, { "content-type": "text/markdown; charset=utf-8" });
  const wantsHtml = accept.includes("text/html") && c.req.query("format") !== "json";
  if (wantsHtml) {
    const base = publicBaseUrl(c);
    const head =
      `<link rel="alternate" type="text/markdown" href="/llms.txt" title="Guide for AI agents">\n` +
      `<link rel="service-desc" type="application/vnd.oai.openapi+json" href="/openapi.json">\n` +
      `<script type="application/ld+json">${JSON.stringify(jsonLd(base)).replace(/</g, "\\u003c")}</script>\n</head>`;
    return c.html(landingPage({ baseUrl: base, stats: await catalog.stats(), repoUrl: REPO_URL }).replace("</head>", head));
  }
  return c.json({
    name: "TBDB — The Book Database",
    version: VERSION,
    data: "Catalog bootstrapped from Open Library (openlibrary.org), CC0.",
    stats: await catalog.stats(),
    endpoints: {
      search: "/v1/search?q=dune",
      semantic_search: "/v1/search?mode=semantic&q=cozy fantasy with found family",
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
    source: REPO_URL ?? undefined,
  });
});

app.get("/health", (c) => c.json({ ok: true }));

app.get("/v1/stats", async (c) => c.json(await catalog.stats()));

app.get("/v1/search", async (c) => {
  const q = c.req.query();
  if (isSemanticMode(q.mode)) {
    if (!q.q?.trim()) return error(c, 400, "missing_query", 'mode=semantic needs ?q=, e.g. "cozy fantasy with found family"');
    return c.json(
      await catalog.vibeSearch(q.q, {
        subject: q.subject,
        year_from: int(q.year_from),
        year_to: int(q.year_to),
        limit: int(q.limit),
        offset: int(q.offset),
        descriptions: (q.include ?? "").split(",").map((s) => s.trim()).includes("description"),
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

// llms.txt, OpenAPI, robots/sitemap, API catalog, MCP server card
const agentOpts = { version: VERSION, repoUrl: REPO_URL, baseUrl: publicBaseUrl, rateLimit: RATE_LIMIT, vibeRateLimit: VIBE_RATE_LIMIT };
mountAgentRoutes(app, agentOpts);
mountCoverRoutes(app);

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
