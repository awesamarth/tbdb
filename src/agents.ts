/**
 * Discovery and docs for agents and answer engines: /llms.txt, /openapi.json, robots.txt, sitemap.xml,
 * RFC 9727 API catalog, MCP Server Card (SEP-2127) + AI Catalog, and JSON-LD for the landing page.
 * Everything is generated from the request's base URL so it is right on any host.
 */
import type { Hono } from "hono";

type Opts = { version: string; repoUrl: string | null; baseUrl: (c: any) => string; rateLimit: number; vibeRateLimit: number };

const SECURITY_CONTACT = process.env.SECURITY_CONTACT ?? "samarth@awesamarth.dev";

const json = (body: unknown, type: string) =>
  new Response(JSON.stringify(body, null, 2), { headers: { "content-type": type, "cache-control": "public, max-age=3600" } });
const text = (body: string, type: string) =>
  new Response(body, { headers: { "content-type": `${type}; charset=utf-8`, "cache-control": "public, max-age=3600" } });

export function llmsTxt(base: string, o: Opts) {
  return `# TBDB — The Book Database

> Free, open book API and MCP server: 39.7M books (works), 57.5M editions, 14.2M authors and 35M ISBNs from the full Open Library catalog (cleaned and deduplicated) plus Library of Congress records for new books. Keyword search, ISBN lookup, editions, authors, similar books and semantic search by meaning. No API key, no sign-up.

Base URL: ${base}/

## Key facts

- Auth: none. Every endpoint is a plain GET returning JSON. CORS is open (\`*\`).
- Rate limits: ${o.rateLimit} requests/minute per IP (REST and MCP), and ${o.vibeRateLimit}/minute for semantic search (\`mode=semantic\` or the \`discover_books\` tool). Over the limit: HTTP 429 with \`Retry-After\`. Headers: \`X-RateLimit-Limit\`, \`X-RateLimit-Remaining\`.
- Errors: \`{"error": {"code": "...", "message": "..."}}\` with 400 (bad input), 404 (unknown id), 429, 500, 503 (semantic search backend down).
- A "work" is the book (Dune); an "edition" is one printing (with ISBNs, publisher, pages, language).
- Ids: every \`{id}\` accepts a TBDB numeric id (\`893414\`) or a key: Open Library (\`OL893414W\` works, \`OL7353617M\` editions, \`OL79034A\` authors), Library of Congress (\`LC2026938716W\`) or TBDB (\`TB1000000001W\`). Ids are stable; merged duplicates resolve to the canonical work.
- Ratings, reading counts and \`popularity\` come from Open Library readers: a rough signal, not Goodreads ratings.
- Covers are Open Library Covers API URLs.

## MCP server

Streamable HTTP at \`${base}/mcp\` (stateless, no auth).

- Claude Code: \`claude mcp add --transport http tbdb ${base}/mcp\`
- Claude.ai / Claude Desktop: Settings → Connectors → Add custom connector → \`${base}/mcp\`
- Other clients: \`{"mcpServers": {"tbdb": {"url": "${base}/mcp"}}}\`

Tools: \`search_books\`, \`discover_books\` (semantic search), \`get_book\`, \`lookup_isbn\`, \`get_book_editions\`, \`similar_books\`, \`search_authors\`, \`get_author\`, \`browse_subjects\`.

## REST endpoints

- \`GET /v1/search?q=&subject=&author=&year_from=&year_to=&limit=&offset=\`: ranked, typo-tolerant keyword search over titles, other-language titles and author names. No \`q\` = browse by popularity. limit 1–100 (default 20). Returns \`{results, total, limit, offset}\`.
- \`GET /v1/search?mode=semantic&q=&subject=&year_from=&year_to=&limit=&offset=\`: search by meaning ("cozy fantasy with found family", "like The Martian but funnier"). limit 1–50 (default 20), offset up to 150. Each result has \`match\`: cosine similarity, usually 0.55–0.85. Compare it within one query (rank, gaps); it is not a calibrated confidence, so a fixed threshold across queries is not meaningful. Add \`include=description\` to get the opening of each book's description (up to ~600 characters), e.g. to re-rank the list with your own model or reranker; the MCP tool has \`include_descriptions\`.
- \`GET /v1/works/{id}\`: one book: title, subtitle, authors, first_publish_year, description, series, awards, subjects, characters (subject_people), places, cover, rating, reading_log, alt_titles (titles in other languages).
- \`GET /v1/works/{id}/editions?language=eng&limit=&offset=\`: editions of a book, limit 1–100. \`language\` is a MARC code (eng, spa, fre, ger, jpn...).
- \`GET /v1/works/{id}/similar?limit=\`: similar books: well-read books close in meaning, at most one more by the same author, limit 1–50 (default 10).
- \`GET /v1/editions/{id}\`: one edition.
- \`GET /v1/isbn/{isbn}\`: ISBN-10 or ISBN-13 (dashes ok) → \`{isbn13, source, edition, work, authors}\`. \`source\` is \`tbdb\` (catalog), \`loc\` (Library of Congress record) or an external source looked up on first request and cached.
- \`GET /v1/authors?q=&limit=\`: author search (names and aliases), limit 1–50.
- \`GET /v1/authors/{id}\`: author details (bio, dates, alternate names, Wikidata id, links).
- \`GET /v1/authors/{id}/works?limit=&offset=\`: an author's books, most popular first.
- \`GET /v1/subjects?q=&limit=\`: subjects / genres with book counts, limit 1–200. Use a name as \`subject=\` in search.
- \`GET /v1/stats\`: catalog counts.

## Examples

\`\`\`sh
curl '${base}/v1/search?q=harry%20poter&limit=3'
curl '${base}/v1/search?mode=semantic&q=hard%20sci-fi%20about%20first%20contact&limit=5'
curl '${base}/v1/search?q=kafka%20on%20the%20shore'    # finds 海辺のカフカ
curl  ${base}/v1/isbn/0441172717
curl '${base}/v1/works/OL893414W/similar?limit=5'
\`\`\`

Search result (one item of \`results\`):

\`\`\`json
{"id": 893414, "openlibrary_id": "OL893414W", "title": "Dune", "subtitle": null,
 "authors": [{"id": 79034, "openlibrary_id": "OL79034A", "name": "Frank Herbert"}],
 "first_publish_year": 1965, "cover": {"small": "...", "medium": "...", "large": "..."},
 "rating": {"average": 4.32, "count": 469}, "edition_count": 159, "popularity": 7396,
 "series": [], "subjects": ["Fiction"]}
\`\`\`

## Docs

- [OpenAPI 3.1 spec](${base}/openapi.json): every endpoint, parameter and response schema
- [MCP Server Card](${base}/mcp/server-card)
- [API catalog (RFC 9727)](${base}/.well-known/api-catalog)
${o.repoUrl ? `- [Source code](${o.repoUrl})\n` : ""}
## Data and license

Book data: Open Library (CC0) and the Library of Congress catalog (public domain). Translations of a book are separate works (searchable by either title). Some first-publication years are a later edition's.
`;
}

const idParam = (what: string) => ({
  name: "id", in: "path", required: true, schema: { type: "string" },
  description: `TBDB numeric id or key of the ${what} (e.g. ${what === "work" ? "893414 or OL893414W" : what === "edition" ? "7525230 or OL7525230M" : "79034 or OL79034A"})`,
});
const q = (name: string, description: string, schema: object = { type: "string" }, required = false) => ({ name, in: "query", required, description, schema });
const limitP = (max: number, def: number) => q("limit", `Results per page (1–${max}, default ${def})`, { type: "integer", minimum: 1, maximum: max, default: def });
const offsetP = q("offset", "Results to skip", { type: "integer", minimum: 0, default: 0 });
const ok = (schema: object, description = "OK") => ({ description, content: { "application/json": { schema } } });
const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
const list = (item: string, paged = false) => ({
  type: "object", required: ["results"],
  properties: { results: { type: "array", items: ref(item) }, ...(paged ? { total: { type: "integer" }, limit: { type: "integer" }, offset: { type: "integer" } } : {}) },
});
const errs = { "400": { $ref: "#/components/responses/Error" }, "404": { $ref: "#/components/responses/Error" }, "429": { $ref: "#/components/responses/RateLimited" } };

export function openapi(base: string, o: Opts) {
  const op = (operationId: string, summary: string, description: string, parameters: object[], schema: object) => ({
    get: { operationId, summary, description, parameters, responses: { "200": ok(schema), ...errs } },
  });
  return {
    openapi: "3.1.0",
    info: {
      title: "TBDB — The Book Database",
      version: o.version,
      description:
        `Free, open book API: 39.7M books, 57.5M editions, 14.2M authors and 35M ISBNs (Open Library, cleaned, plus Library of Congress). No API key. Rate limits: ${o.rateLimit} requests/minute per IP, ${o.vibeRateLimit}/minute for semantic search. Also an MCP server at ${base}/mcp. Agent guide: ${base}/llms.txt`,
      license: { name: "CC0-1.0 (Open Library data); Library of Congress records are public domain", identifier: "CC0-1.0" },
    },
    security: [], // no auth: every endpoint is public
    servers: [{ url: base }],
    paths: {
      "/v1/search": op("searchBooks", "Search books (keyword or semantic)",
        "Keyword mode (default): ranked, typo-tolerant search over titles, other-language titles and author names; without `q` browses by popularity. Semantic mode (`mode=semantic`; `mode=vibe` is an alias): search by meaning from a description; `q` required, limit up to 50, offset up to 150, results carry `match` (0–1); `include=description` adds the opening of each description (up to ~600 characters), for re-ranking with your own model.",
        [q("q", "Query: title/author words, or a description in semantic mode"), q("mode", "`semantic` for search by meaning (`vibe` is an older alias)", { type: "string", enum: ["semantic", "vibe"] }),
         q("subject", "Subject / genre name (see /v1/subjects), case-insensitive"), q("author", "Author name (keyword mode)"),
         q("year_from", "Earliest first-publication year", { type: "integer" }), q("year_to", "Latest first-publication year", { type: "integer" }),
         q("include", "Semantic mode: `description` adds the opening of each book's description", { type: "string", enum: ["description"] }),
         limitP(100, 20), offsetP],
        list("WorkSummary", true)),
      "/v1/works/{id}": op("getBook", "Get a book (work)", "Full record: description, authors, series, awards, subjects, characters, places, ratings, other-language titles.", [idParam("work")], ref("Work")),
      "/v1/works/{id}/editions": op("getBookEditions", "Editions of a book", "Editions (printings) of a work, with ISBNs, publishers, pages and languages.",
        [idParam("work"), q("language", "MARC language code, e.g. eng, spa, fre"), limitP(100, 20), offsetP], list("Edition", true)),
      "/v1/works/{id}/similar": op("similarBooks", "Similar books", "Well-read books closest in meaning to this one; at most one more book by the same author, 3 per other author.", [idParam("work"), limitP(50, 10)], list("WorkSummary")),
      "/v1/editions/{id}": op("getEdition", "Get an edition", "One edition (printing).", [idParam("edition")], ref("Edition")),
      "/v1/isbn/{isbn}": op("lookupIsbn", "Look up an ISBN", "ISBN-10 or ISBN-13 (dashes allowed) to its edition and book.",
        [{ name: "isbn", in: "path", required: true, schema: { type: "string" }, description: "ISBN-10 or ISBN-13, e.g. 0441172717" }], ref("IsbnResult")),
      "/v1/authors": op("searchAuthors", "Search authors", "Author search over names and alternate names.", [q("q", "Author name", { type: "string" }, true), limitP(50, 10)], list("Author")),
      "/v1/authors/{id}": op("getAuthor", "Get an author", "Author details.", [idParam("author")], ref("Author")),
      "/v1/authors/{id}/works": op("getAuthorWorks", "An author's books", "An author's books, most popular first.", [idParam("author"), limitP(100, 20), offsetP], list("WorkSummary", true)),
      "/v1/subjects": op("browseSubjects", "Subjects / genres", "Subjects with their book counts, most used first.", [q("q", "Filter by name"), limitP(200, 50)],
        { type: "object", properties: { results: { type: "array", items: { type: "object", properties: { name: { type: "string" }, work_count: { type: "integer" } } } } } }),
      "/v1/stats": op("stats", "Catalog counts", "Number of works, editions, authors, ISBNs and subjects.", [],
        { type: "object", properties: Object.fromEntries(["works", "editions", "authors", "isbns", "subjects"].map((k) => [k, { type: "integer" }])) }),
    },
    components: {
      schemas: {
        AuthorRef: { type: "object", properties: { id: { type: "integer" }, openlibrary_id: { type: ["string", "null"] }, name: { type: "string" } } },
        Cover: { type: ["object", "null"], properties: { small: { type: "string" }, medium: { type: "string" }, large: { type: "string" } } },
        WorkSummary: {
          type: "object",
          properties: {
            id: { type: "integer" }, openlibrary_id: { type: ["string", "null"] }, title: { type: "string" }, subtitle: { type: ["string", "null"] },
            authors: { type: "array", items: ref("AuthorRef") }, first_publish_year: { type: ["integer", "null"] }, cover: ref("Cover"),
            rating: { type: ["object", "null"], properties: { average: { type: "number" }, count: { type: "integer" } } },
            edition_count: { type: "integer" }, popularity: { type: "integer", description: "Open Library reading activity" },
            series: { type: "array", items: { type: "string" } }, subjects: { type: "array", items: { type: "string" } },
            match: { type: "number", description: "Semantic search and similar books only: cosine similarity (usually 0.55–0.85). Relative within one query, not a calibrated confidence" },
            description: { type: ["string", "null"], description: "Semantic search with `include=description` only: the opening of the description (up to ~600 characters)" },
          },
        },
        Work: {
          allOf: [ref("WorkSummary"), {
            type: "object",
            properties: {
              description: { type: ["string", "null"] }, alt_titles: { type: "array", items: { type: "string" }, description: "Titles in other languages / editions" },
              awards: { type: "array", items: { type: "string" } }, subject_people: { type: "array", items: { type: "string" } },
              subject_places: { type: "array", items: { type: "string" } }, subject_times: { type: "array", items: { type: "string" } },
              reading_log: { type: ["object", "null"], properties: { want_to_read: { type: "integer" }, currently_reading: { type: "integer" }, read: { type: "integer" } } },
            },
          }],
        },
        Edition: {
          type: "object",
          properties: {
            id: { type: "integer" }, openlibrary_id: { type: ["string", "null"] }, work_id: { type: ["integer", "null"] }, title: { type: "string" }, subtitle: { type: ["string", "null"] },
            publishers: { type: "array", items: { type: "string" } }, publish_date: { type: ["string", "null"] }, publish_year: { type: ["integer", "null"] },
            number_of_pages: { type: ["integer", "null"] }, physical_format: { type: ["string", "null"] }, languages: { type: "array", items: { type: "string" } },
            isbn_13: { type: "array", items: { type: "string" } }, isbn_10: { type: "array", items: { type: "string" } }, cover: ref("Cover"),
            identifiers: { type: "object", additionalProperties: { type: "array", items: { type: "string" } }, description: "e.g. goodreads, librarything" },
          },
        },
        IsbnResult: {
          type: "object",
          properties: {
            isbn13: { type: "string" }, source: { type: "string", description: "tbdb, loc, or an external source cached on first lookup" },
            edition: ref("Edition"), work: { oneOf: [ref("Work"), { type: "null" }] }, authors: { type: "array", items: { type: "string" } },
          },
        },
        Author: {
          type: "object",
          properties: {
            id: { type: "integer" }, openlibrary_id: { type: ["string", "null"] }, name: { type: "string" }, personal_name: { type: ["string", "null"] },
            alternate_names: { type: "array", items: { type: "string" } }, birth_date: { type: ["string", "null"] }, death_date: { type: ["string", "null"] },
            bio: { type: ["string", "null"] }, photo: { type: ["string", "null"] }, wikidata_id: { type: ["string", "null"] }, work_count: { type: "integer" },
          },
        },
        Error: { type: "object", properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } } } },
      },
      responses: {
        Error: ok(ref("Error"), "Bad input or not found"),
        RateLimited: { ...ok(ref("Error"), "Rate limit exceeded; see Retry-After"), headers: { "Retry-After": { schema: { type: "integer" } } } },
      },
    },
  };
}

export function serverCard(base: string, o: Opts) {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: "dev.awesamarth/tbdb",
    version: o.version,
    title: "TBDB — The Book Database",
    description: "Search 39.7M books by title, ISBN or meaning; editions, authors, similar books. No key.",
    websiteUrl: `${base}/`,
    ...(o.repoUrl?.startsWith("https://github.com/") ? { repository: { url: o.repoUrl, source: "github" } } : {}),
    icons: [
      { src: `${base}/icon.png`, mimeType: "image/png", sizes: ["512x512"] },
      { src: `${base}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
    ],
    remotes: [{ type: "streamable-http", url: `${base}/mcp`, supportedProtocolVersions: ["2025-11-25", "2025-06-18", "2025-03-26"] }],
  };
}

export function jsonLd(base: string) {
  return {
    "@context": "https://schema.org",
    "@type": "WebAPI",
    name: "TBDB — The Book Database",
    description: "Free, open book API and MCP server: 39.7M books, 57.5M editions and 35M ISBNs. Keyword, ISBN and semantic search. No API key.",
    url: `${base}/`,
    documentation: `${base}/llms.txt`,
    isAccessibleForFree: true,
    potentialAction: { "@type": "SearchAction", target: `${base}/v1/search?q={query}`, "query-input": "required name=query" },
  };
}

/** Headers that point crawlers and agents at the machine-readable docs (RFC 8288). */
export const discoveryLinks = [
  '</.well-known/api-catalog>; rel="api-catalog"',
  '</openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json"',
  '</llms.txt>; rel="service-doc"; type="text/markdown"',
].join(", ");

export function mountAgentRoutes(app: Hono, o: Opts) {
  // Icon (MCP server card / registry listing, and anyone else who wants one)
  const pub = new URL("../public/", import.meta.url).pathname;
  app.get("/icon.svg", () => new Response(Bun.file(pub + "icon.svg"), { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" } }));
  app.get("/icon.png", () => new Response(Bun.file(pub + "icon.png"), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } }));
  const llms = (c: any) => text(llmsTxt(o.baseUrl(c), o), "text/markdown");
  app.get("/llms.txt", llms);
  app.get("/.well-known/llms.txt", llms);
  app.get("/openapi.json", (c) => json(openapi(o.baseUrl(c), o), "application/vnd.oai.openapi+json"));
  app.get("/robots.txt", (c) =>
    text(`# Everyone, AI crawlers and agents included, is welcome.\nUser-agent: *\nAllow: /\n\nSitemap: ${o.baseUrl(c)}/sitemap.xml\n`, "text/plain"));
  app.get("/sitemap.xml", (c) => {
    const b = o.baseUrl(c);
    const urls = ["/", "/llms.txt", "/openapi.json"].map((p) => `  <url><loc>${b}${p}</loc></url>`).join("\n");
    return text(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`, "application/xml");
  });
  app.get("/.well-known/api-catalog", (c) => {
    const b = o.baseUrl(c);
    return json({
      linkset: [
        { anchor: `${b}/.well-known/api-catalog`, item: [{ href: `${b}/v1`, title: "TBDB REST API" }, { href: `${b}/mcp`, title: "TBDB MCP server" }] },
        {
          anchor: `${b}/v1`,
          "service-desc": [{ href: `${b}/openapi.json`, type: "application/vnd.oai.openapi+json" }],
          "service-doc": [{ href: `${b}/llms.txt`, type: "text/markdown" }, { href: `${b}/`, type: "text/html" }],
          status: [{ href: `${b}/health`, type: "application/json" }],
        },
        { anchor: `${b}/mcp`, "service-desc": [{ href: `${b}/mcp/server-card`, type: "application/mcp-server-card+json" }] },
      ],
    }, 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"');
  });
  // RFC 9116. Expires is required (< 1 year ahead); generated, since the contact is the only content.
  const security = (c: any) => {
    const expires = new Date(Date.now() + 180 * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z");
    return text(`Contact: mailto:${SECURITY_CONTACT}\nExpires: ${expires}\nPreferred-Languages: en, hi\nCanonical: ${o.baseUrl(c)}/.well-known/security.txt\n`, "text/plain");
  };
  app.get("/.well-known/security.txt", security);
  app.get("/security.txt", security);
  const card = (c: any) => json(serverCard(o.baseUrl(c), o), "application/mcp-server-card+json");
  app.get("/mcp/server-card", card);
  app.get("/.well-known/mcp/server-card.json", card);
  app.get("/.well-known/mcp.json", card);
  app.get("/.well-known/ai-catalog.json", (c) => {
    const b = o.baseUrl(c);
    return json({
      specVersion: "1.0",
      entries: [{ identifier: `urn:air:${new URL(b).host}:mcp:tbdb`, type: "application/mcp-server-card+json", url: `${b}/mcp/server-card` }],
    }, "application/ai-catalog+json");
  });
}
