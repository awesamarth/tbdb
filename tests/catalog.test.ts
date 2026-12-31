import { afterAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { app } from "../src/api";
import { normalizeIsbn } from "../src/catalog";
import { sql } from "../src/db";
import { createMcpServer } from "../src/mcp";

const get = async (path: string) => {
  const res = await app.request(path);
  return { status: res.status, body: (await res.json()) as any };
};

afterAll(() => sql.close());

describe("normalizeIsbn", () => {
  test("ISBN-13 passes through, dashes stripped", () => {
    expect(normalizeIsbn("978-0-441-17271-9")).toBe("9780441172719");
  });
  test("ISBN-10 converts to ISBN-13 with correct check digit", () => {
    expect(normalizeIsbn("0441172717")).toBe("9780441172719");
    expect(normalizeIsbn("0-306-40615-2")).toBe("9780306406157");
  });
  test("ISBN-10 with X check digit", () => {
    expect(normalizeIsbn("080442957X")).toBe("9780804429573");
  });
  test("rejects garbage", () => {
    expect(normalizeIsbn("hello")).toBeNull();
    expect(normalizeIsbn("12345")).toBeNull();
  });
});

describe("REST API", () => {
  test("index lists endpoints and stats", async () => {
    const { status, body } = await get("/");
    expect(status).toBe(200);
    expect(body.stats.works).toBeGreaterThan(0);
  });

  test("search ranks the obvious match first", async () => {
    const { body } = await get("/v1/search?q=harry%20potter%20chamber");
    expect(body.results[0].title).toContain("Chamber of Secrets");
    expect(body.results[0].authors[0].name).toBe("J. K. Rowling");
  });

  test("search is typo tolerant", async () => {
    const { body } = await get("/v1/search?q=harry%20poter");
    expect(body.results.length).toBeGreaterThan(0);
    expect(body.results[0].title.toLowerCase()).toContain("harry potter");
  });

  test("search matches author names", async () => {
    const { body } = await get("/v1/search?q=colleen%20hoover&limit=5");
    expect(body.results.length).toBeGreaterThan(0);
    for (const w of body.results) expect(w.authors.map((a: any) => a.name)).toContain("Colleen Hoover");
  });

  test("browse without a query is ordered by popularity", async () => {
    const { body } = await get("/v1/search?limit=5");
    const pops = body.results.map((w: any) => w.popularity);
    expect(pops).toEqual([...pops].sort((a, b) => b - a));
  });

  test("work by TBDB id and by Open Library key return the same record", async () => {
    const { body: search } = await get("/v1/search?q=wuthering%20heights&limit=1");
    const hit = search.results[0];
    const byId = await get(`/v1/works/${hit.id}`);
    const byKey = await get(`/v1/works/${hit.openlibrary_id}`);
    expect(byId.status).toBe(200);
    expect(byKey.body.id).toBe(byId.body.id);
    expect(byId.body.reading_log).toBeDefined();
  });

  test("ids are stable: TBDB id is the numeric part of the Open Library key", async () => {
    const { body } = await get("/v1/search?q=dune%20herbert&limit=1");
    const w = body.results[0];
    expect(w.openlibrary_id).toBe(`OL${w.id}W`);
  });

  test("merged duplicate works redirect to the canonical work", async () => {
    const [r] = await sql`select ol_key, target from redirects limit 1`;
    if (!r) return;
    const { status, body } = await get(`/v1/works/${r.ol_key}`);
    expect(status).toBe(200);
    expect(body.openlibrary_id).toBe(r.target);
    const eds = await get(`/v1/works/${r.ol_key}/editions?limit=1`);
    expect(eds.status).toBe(200);
  });

  test("subjects are cleaned: no catalogue junk, characters moved out", async () => {
    const [junk] = await sql`
      select count(*)::int as n from subjects
      where name ~* '^(nyt|award|series|lexile):' or name in ('Large type books', 'New York Times bestseller', 'Accessible book')
         or name ~* '\\(fictitious character'`;
    expect(junk.n).toBe(0);
  });

  test("ISBN lookup resolves edition and work, from ISBN-10 or ISBN-13", async () => {
    // an edition with both ISBNs, found through the isbns index (a scan of 57M editions is too slow)
    const [row] = await sql`
      select i.isbn13, e.isbn_10[1] as isbn10 from isbns i join editions e on e.id = i.edition_id
      where i.isbn13 in ('9780441172719', '9780590353427', '9780061120084') and cardinality(e.isbn_10) > 0
        and i.isbn13 = any(e.isbn_13) limit 1`;
    if (!row) return; // no editions loaded yet
    const a = await get(`/v1/isbn/${row.isbn13}`);
    expect(a.status).toBe(200);
    expect(a.body.edition.isbn_13).toContain(row.isbn13);
    expect(a.body.source).toBe("tbdb");
    const b = await get(`/v1/isbn/${row.isbn10}`);
    expect(b.status).toBe(200);
  });

  test("editions Open Library never grouped get a TBDB work (TB key, no Open Library id)", async () => {
    const [row] = await sql`select id, ol_key from works where id >= 1000000000 limit 1`;
    if (!row) return; // curated slice only
    const byKey = await get(`/v1/works/${row.ol_key}`);
    expect(byKey.status).toBe(200);
    expect(byKey.body.id).toBe(Number(row.id));
    expect(byKey.body.openlibrary_id).toBeNull();
    const eds = await get(`/v1/works/${row.ol_key}/editions?limit=1`);
    expect(eds.body.results.length).toBe(1);
  });

  test("search leaves blank notebooks and puzzle books out of the top results", async () => {
    const { body } = await get("/v1/search?q=notebook&limit=10");
    for (const w of body.results) expect(w.title).not.toMatch(/dot[ -]?grid|lined|blank|college ruled/i);
  });

  test("invalid ISBN is a 400, unknown ids are 404s", async () => {
    expect((await get("/v1/isbn/notanisbn")).status).toBe(400);
    expect((await get("/v1/works/999999999")).status).toBe(404);
    expect((await get("/v1/works/garbage")).status).toBe(404);
    expect((await get("/v1/nope")).status).toBe(404);
  });

  test("similar books excludes the book itself", async () => {
    const { body: search } = await get("/v1/search?q=a%20game%20of%20thrones&limit=1");
    const id = search.results[0].id;
    const { status, body } = await get(`/v1/works/${id}/similar?limit=5`);
    expect(status).toBe(200);
    expect(body.results.map((w: any) => w.id)).not.toContain(id);
  });

  test("author search, author and author works", async () => {
    const { body } = await get("/v1/authors?q=rowling");
    const rowling = body.results.find((a: any) => a.name === "J. K. Rowling");
    expect(rowling).toBeDefined();
    const works = await get(`/v1/authors/${rowling.id}/works?limit=5`);
    expect(works.body.results.length).toBeGreaterThan(0);
  });

  test("author search: the author people read first, alternate names, typos", async () => {
    for (const [q, name] of [["herbert", "Frank Herbert"], ["tolkein", "Tolkien"], ["agatha christy", "Agatha Christie"]] as const) {
      const { body } = await get("/v1/authors?q=" + encodeURIComponent(q));
      expect(body.results[0]?.name).toContain(name);
    }
    const { body } = await get("/v1/authors?q=" + encodeURIComponent("haruki murakami"));
    expect(body.results.some((a: any) => a.id === 382524)).toBe(true); // 村上春樹, found by alternate name
  });

  test("limits are clamped", async () => {
    const { body } = await get("/v1/search?q=the&limit=100000");
    expect(body.limit).toBe(100);
  });
});

describe("MCP", () => {
  async function connect() {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    return client;
  }

  test("exposes the catalog tools", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["browse_subjects", "discover_books", "get_author", "get_book", "get_book_editions", "lookup_isbn", "search_authors", "search_books", "similar_books"].sort(),
    );
    await client.close();
  });

  test("search_books -> get_book round trip", async () => {
    const client = await connect();
    const search: any = await client.callTool({ name: "search_books", arguments: { query: "brave new world", limit: 3 } });
    const first = JSON.parse(search.content[0].text).results[0];
    expect(first.title).toContain("Brave New World");
    const book: any = await client.callTool({ name: "get_book", arguments: { id: String(first.id) } });
    const detail = JSON.parse(book.content[0].text);
    expect(detail.authors[0].name).toBe("Aldous Huxley");
    await client.close();
  });

  test("get_author accepts a name", async () => {
    const client = await connect();
    const res: any = await client.callTool({ name: "get_author", arguments: { id: "Aldous Huxley", works: 3 } });
    expect(JSON.parse(res.content[0].text).name).toBe("Aldous Huxley");
    await client.close();
  });

  test("errors are reported as tool errors, not exceptions", async () => {
    const client = await connect();
    const res: any = await client.callTool({ name: "lookup_isbn", arguments: { isbn: "nope" } });
    expect(res.isError).toBe(true);
    await client.close();
  });
});

describe("agent discovery", () => {
  test("llms.txt, OpenAPI, robots, sitemap, API catalog, MCP server card", async () => {
    const llms = await app.request("/llms.txt");
    expect(llms.headers.get("content-type")).toContain("text/markdown");
    const md = await llms.text();
    for (const s of ["/mcp", "/v1/search", "mode=semantic", "/openapi.json", "requests/minute"]) expect(md).toContain(s);

    const spec = (await get("/openapi.json")).body;
    expect(spec.openapi).toBe("3.1.0");
    for (const p of ["/v1/search", "/v1/works/{id}", "/v1/isbn/{isbn}", "/v1/authors"]) expect(spec.paths[p]).toBeDefined();

    expect(await (await app.request("/robots.txt")).text()).toContain("Allow: /");
    expect(await (await app.request("/sitemap.xml")).text()).toContain("/llms.txt");
    expect((await get("/.well-known/api-catalog")).body.linkset.length).toBeGreaterThan(1);
    const sec = await (await app.request("/.well-known/security.txt")).text();
    expect(sec).toMatch(/^Contact: mailto:.+@.+$/m);
    expect(new Date(sec.match(/^Expires: (.+)$/m)![1]!).getTime()).toBeGreaterThan(Date.now());

    const card = (await get("/mcp/server-card")).body;
    expect(card.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(card.remotes[0].url).toEndWith("/mcp");
    expect((await get("/.well-known/ai-catalog.json")).body.entries[0].url).toEndWith("/mcp/server-card");
  });

  test("home page: discovery links, markdown for agents, JSON-LD for crawlers", async () => {
    const md = await app.request("/", { headers: { accept: "text/markdown" } });
    expect(md.headers.get("link")).toContain('rel="api-catalog"');
    expect(await md.text()).toStartWith("# TBDB");
    const html = await (await app.request("/", { headers: { accept: "text/html" } })).text();
    expect(html).toContain("application/ld+json");
    expect(html).toContain('href="/llms.txt"');
  });
});

describe("MCP over HTTP", () => {
  test("initialize + tools/list via /mcp", async () => {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const init = await app.request("/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "curl", version: "0" } },
      }),
    });
    expect(init.status).toBe(200);
    expect(((await init.json()) as any).result.serverInfo.name).toBe("tbdb");

    const list = await app.request("/mcp", {
      method: "POST",
      headers: { ...headers, "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(((await list.json()) as any).result.tools.length).toBe(9);
  });
});

describe.skipIf(!process.env.SEARCH_URL)("semantic search (shoal)", () => {
  test("vibe search finds books by meaning", async () => {
    const { status, body } = await get("/v1/search?mode=vibe&q=" + encodeURIComponent("boy discovers he is a wizard and goes to a magic school"));
    expect(status).toBe(200);
    const titles = body.results.slice(0, 5).map((w: any) => w.title);
    expect(titles.some((t: string) => t.includes("Harry Potter"))).toBe(true);
    expect(body.results[0].match).toBeGreaterThan(0);
  });

  test("vibe search respects filters", async () => {
    const { body } = await get("/v1/search?mode=vibe&year_to=1900&q=" + encodeURIComponent("romance and manners in English country society"));
    for (const w of body.results) expect(w.first_publish_year).toBeLessThanOrEqual(1900);
  });

  test("similar books are semantic and diversified across authors", async () => {
    const { body } = await get("/v1/works/OL21745884W/similar?limit=10"); // Project Hail Mary
    expect(body.results.length).toBe(10);
    const byAuthor = new Map<string, number>();
    for (const w of body.results) byAuthor.set(w.authors[0]?.name, (byAuthor.get(w.authors[0]?.name) ?? 0) + 1);
    for (const n of byAuthor.values()) expect(n).toBeLessThanOrEqual(3);
  });

  test("similar books go beyond the seed's own author (at most one more)", async () => {
    const { body } = await get("/v1/works/OL893414W/similar?limit=10"); // Dune
    expect(body.results.filter((w: any) => w.authors.some((a: any) => a.name === "Frank Herbert")).length).toBeLessThanOrEqual(1);
  });

  test("vibe search subject filter is case-insensitive", async () => {
    const { body } = await get("/v1/search?mode=vibe&subject=fiction&q=" + encodeURIComponent("a heist novel"));
    expect(body.results.length).toBeGreaterThan(0);
  });

  test("vibe search can include description excerpts for re-ranking", async () => {
    const q = "/v1/search?mode=vibe&limit=5&q=" + encodeURIComponent("a heist story set in a fantasy city");
    const plain = (await get(q)).body;
    expect(plain.results[0].description).toBeUndefined();
    const { status, body } = await get(q + "&include=description");
    expect(status).toBe(200);
    expect(body.results.map((r: any) => r.id)).toEqual(plain.results.map((r: any) => r.id));
    const withText = body.results.filter((r: any) => typeof r.description === "string");
    expect(withText.length).toBeGreaterThan(0);
    for (const r of withText) expect(r.description.length).toBeLessThanOrEqual(601);
  });

  test("mode=semantic is the documented name and matches mode=vibe", async () => {
    const q = "&limit=5&q=" + encodeURIComponent("a heist story set in a fantasy city");
    const a = await get("/v1/search?mode=semantic" + q);
    const b = await get("/v1/search?mode=vibe" + q);
    expect(a.status).toBe(200);
    expect(a.body.results.map((r: any) => r.id)).toEqual(b.body.results.map((r: any) => r.id));
    expect((await get("/v1/search?mode=semantic")).status).toBe(400);
  });

  test("vibe search without q is a 400", async () => {
    expect((await get("/v1/search?mode=vibe")).status).toBe(400);
  });
});
