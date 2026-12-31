# TBDB — The Book Database

**The open book API Goodreads never gave you.** IMDb for books, but free and open source.

A clean book catalog with a REST API and an MCP server, so your app or your AI agent can look
up any book: keyword search, ISBN lookup, editions, authors, similar books, and semantic search
("cozy fantasy with found family"). No API key, no sign-up.

Goodreads shut its API in 2020 and never had an MCP server. TBDB is the open data layer for
the next generation of reading apps and agents.

## Status

Live at **https://tbdb.awesamarth.dev**. The whole [Open Library](https://openlibrary.org/developers/dumps)
catalog (CC0), cleaned and deduplicated, plus new books from the Library of Congress:

| | |
|---|---|
| Books (works) | 39.7M |
| Editions | 57.5M |
| Authors | 14.2M |
| ISBNs | 35.0M |

Every book is searchable, not just popular ones. Semantic search and similar books cover the 13.5M
books with a description, subjects or readers.

**Cleaning, measured:** duplicate works and authors are merged only on agreeing evidence (title,
subtitle, first author, dates, Wikidata/VIAF ids). On a Goodreads benchmark, 0 of 32 merged pairs
were wrong (translations aside, which Goodreads also groups); hand-checked author merges are about
0.3% wrong. Translated titles are searchable ("Kafka on the Shore" finds 海辺のカフカ).

**ISBN lookup:** on 8,478 ISBNs from real Goodreads libraries TBDB finds 85%, Open Library 81%;
for books published since 2025, about 72% vs 52%.

## MCP

Tools: `search_books`, `discover_books` (semantic search), `get_book`, `lookup_isbn`,
`get_book_editions`, `similar_books`, `search_authors`, `get_author`, `browse_subjects`.

```sh
# Claude Code
claude mcp add --transport http tbdb https://tbdb.awesamarth.dev/mcp
```

Claude.ai / Claude Desktop: Settings → Connectors → Add custom connector → `https://tbdb.awesamarth.dev/mcp`.

Other clients:

```json
{ "mcpServers": { "tbdb": { "url": "https://tbdb.awesamarth.dev/mcp" } } }
```

Listed in the official [MCP Registry](https://registry.modelcontextprotocol.io) as `dev.awesamarth/tbdb` (`server.json`; publish with `mcp-publisher publish` after a DNS login for awesamarth.dev).

Local (stdio): `{ "command": "bun", "args": ["/path/to/tbdb/src/mcp-stdio.ts"] }`.

For agents and crawlers: [`/llms.txt`](https://tbdb.awesamarth.dev/llms.txt) (how to use the API),
[`/openapi.json`](https://tbdb.awesamarth.dev/openapi.json) (OpenAPI 3.1), the MCP Server Card at
`/mcp/server-card` (also listed in `/.well-known/ai-catalog.json`), an RFC 9727 API catalog at
`/.well-known/api-catalog`, `robots.txt` (everyone allowed) and `sitemap.xml`. `GET /` with
`Accept: text/markdown` returns the llms.txt guide.

## REST API

Every `{id}` accepts a TBDB id (`893414`) or a key: Open Library (`OL893414W`), Library of Congress
(`LC2026938716W`) or TBDB (`TB1000000001W`, editions Open Library never grouped into a work). TBDB ids
are the numeric part of the key, so they are stable across rebuilds. Works merged as duplicates keep
resolving through redirects.

| Endpoint | |
|---|---|
| `GET /v1/search?q=&subject=&author=&year_from=&year_to=&limit=&offset=` | Ranked, typo-tolerant search over titles and authors. No `q` = browse by popularity |
| `GET /v1/search?mode=semantic&q=` | Semantic search by meaning (same filters; `mode=vibe` also works). `include=description` adds the opening of each description, to re-rank the results with your own model |
| `GET /v1/works/{id}` | Book (work): description, authors, series, awards, subjects, characters, places, ratings |
| `GET /v1/works/{id}/editions?language=eng` | Editions of a book |
| `GET /v1/works/{id}/similar` | Similar books |
| `GET /v1/editions/{id}` | One edition |
| `GET /v1/isbn/{isbn}` | ISBN-10 or ISBN-13 → edition + book. `source` says where it came from (below) |
| `GET /v1/authors?q=` | Author search |
| `GET /v1/authors/{id}` | Author details |
| `GET /v1/authors/{id}/works` | An author's books, most popular first |
| `GET /v1/subjects?q=` | Subjects / genres with counts |

```sh
curl 'https://tbdb.awesamarth.dev/v1/search?q=harry%20poter&limit=3'
curl  https://tbdb.awesamarth.dev/v1/isbn/0441172717
curl 'https://tbdb.awesamarth.dev/v1/search?mode=semantic&q=hard%20sci-fi%20about%20first%20contact'
```

ISBN `source`: `tbdb` (the catalog), `loc` (a Library of Congress record in the catalog), or an
external source looked up on first request and cached (title, authors, publisher, year, pages, language).

Fair-use rate limits: 1,200 requests/min per IP (20/s) for REST and MCP each, and 60/min for semantic search (`mode=semantic` or the MCP `discover_books` tool). `X-RateLimit-*` headers; 429 with `Retry-After` when over.

## How it works

- **Catalog:** Postgres, built from the full Open Library dumps (`scripts/build-catalog.ts`,
  `db/build-catalog.sql`): follows Open Library's redirects, merges duplicate authors and works on
  agreeing evidence, gives orphan editions a work, normalises subjects, and flags notebook-style
  junk (`low_content`, demoted in search, not deleted). Library of Congress records for 2025–26 are
  harvested (`scripts/harvest-loc.ts`) and merged (`db/merge-loc.sql`, which measures its own
  matching error).
- **Keyword search:** Postgres full-text search over titles, other titles and author aliases, a
  compact ranking table for the most-read books (`db/search-hot.sql`), `pg_trgm` for typos, and
  always the full catalog for anything else.
- **Semantic search and similar books:** shoal, a turbopuffer-compatible
  engine, via the official `@turbopuffer/turbopuffer` SDK (`SEARCH_URL`; turbopuffer cloud works
  too). 13.5M bge-small-en-v1.5 vectors with 1-bit IVF codes and f16 storage (13 GB). Semantic search
  merges the nearest across the catalog with the nearest well-read books; similar books draws from
  the well-read books. If the backend is down, everything except semantic search keeps working.
- **API + MCP:** Bun + Hono; MCP over Streamable HTTP at `/mcp` and over stdio.

## Development

```sh
brew install postgresql@18 pgvector ripgrep && brew services start postgresql@18
createdb tbdb && psql -d tbdb -f db/schema.sql
bun install
bun run dev          # API + /mcp + landing page on http://localhost:3000
bun test             # needs a loaded database; set SEARCH_URL to include semantic tests
```

### Loading data

```sh
node scripts/build-catalog.ts                  # Open Library dumps -> build database (tbdb_cat)
psql -d tbdb_cat -f db/build-catalog.sql       # clean + merge
bun scripts/harvest-loc.ts --years 2025,2026 && bun scripts/harvest-loc.ts --parse && bun scripts/harvest-loc.ts --load
psql -d tbdb_cat -v apply=1 -f db/merge-loc.sql
```

Vectors: `scripts/embed.ts --to-file DIR --embed-url http://127.0.0.1:7190` embeds on a GPU
(`scripts/embed-server.py`, same vectors as shoal's), then `scripts/load-vectors.ts` loads them.

### Deploying

Any host with Postgres and Bun: `bun src/server.ts` (env: `DATABASE_URL`, `PORT`, `HOST`, `SEARCH_URL`,
`PUBLIC_URL`). Load the catalog database built above, then run `db/search-hot.sql` and
`db/author-search.sql` on it.

## Data and license

Code: MIT. Book data: [Open Library](https://openlibrary.org) (CC0) and the
[Library of Congress](https://www.loc.gov) catalog (public domain). Covers are served by the
Open Library Covers API. Ratings and reading counts come from Open Library readers and are a
rough signal, not Goodreads ratings.

## Known data issues

- Some first-publication years are still a later edition's (e.g. *The Lord of the Rings*)
- Semantic search uses a small embedding model and sometimes matches words rather than meaning
- New books come from the Library of Congress for 2025–26; there is no monthly refresh yet
