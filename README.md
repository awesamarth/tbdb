# TBDB — The Book Database

**The open book API Goodreads never gave you.** IMDb for books, but free and open source.

A clean book catalog with a REST API and an MCP server, so your app or your AI agent can look
up any book: keyword search, ISBN lookup, editions, authors, similar books, and "vibe" search
("cozy fantasy with found family"). No API key, no sign-up.

Goodreads shut its API in 2020 and never had an MCP server. TBDB is the open data layer for
the next generation of reading apps and agents.

## Status

Early, and live at **https://tbdb.awesamarth.dev**. ~96k of the most-read books, 1.25M editions and
963k ISBNs, cleaned and deduplicated from the [Open Library data dumps](https://openlibrary.org/developers/dumps) (CC0)
and ranked by reading activity. ISBN lookup covers more: every ISBN in the full Open Library dump
(~35M), plus the Library of Congress catalog for books Open Library doesn't have yet.

On 8,478 ISBNs from real Goodreads libraries, ISBN lookup finds 85%; Open Library finds
81%. For books published since 2025 the gap is wider (about 72% vs 52%).

## MCP

Tools: `search_books`, `discover_books` (vibe search), `get_book`, `lookup_isbn`,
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

Local (stdio): `{ "command": "bun", "args": ["/path/to/tbdb/src/mcp-stdio.ts"] }`.

## REST API

Every `{id}` accepts a TBDB id (`893414`) or an Open Library key (`OL893414W`). TBDB ids are
the numeric part of the Open Library key, so they are stable across rebuilds. Works merged as
duplicates keep resolving through redirects.

| Endpoint | |
|---|---|
| `GET /v1/search?q=&subject=&author=&year_from=&year_to=&limit=&offset=` | Ranked, typo-tolerant search over titles and authors. No `q` = browse by popularity |
| `GET /v1/search?mode=vibe&q=` | Semantic search by meaning (same filters) |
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
curl 'https://tbdb.awesamarth.dev/v1/search?mode=vibe&q=hard%20sci-fi%20about%20first%20contact'
```

ISBN `source`: `tbdb` (the curated catalog: full book record), `openlibrary` (the full Open Library
dump: edition, authors, and the book record when it's in the curated catalog) or `loc` (Library of
Congress, looked up on first request and cached: title, authors, publisher, year, pages, language).

Fair-use rate limits: 1,200 requests/min per IP (20/s), 60/min for vibe search (`X-RateLimit-*` headers).

## How it works

- **Catalog:** Postgres. `scripts/ingest.ts` streams the Open Library dumps (filtered with ripgrep,
  so only selected books reach Postgres); `db/transform.sql` cleans them: stable ids, duplicate
  works merged, subjects normalised (characters, places, series and awards split out),
  descriptions stripped of catalogue markup, ISBN-10s normalised to ISBN-13, sane first-publication
  years.
- **Keyword search:** Postgres full-text search + `pg_trgm` for typos, blended with popularity.
- **Vibe search and similar books:** a turbopuffer-compatible backend, via the official
  `@turbopuffer/turbopuffer` SDK. In production that's shoal, a turbopuffer-compatible engine
  (`SEARCH_URL`), with embeddings (bge-small-en-v1.5) computed by the backend. Pointing
  `SEARCH_URL` at turbopuffer cloud works too. If the backend is down, everything except vibe
  search keeps working, and similar books falls back to shared subjects.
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

Download the Open Library dumps (authors, works, editions, ratings, reading-log) into `data/raw/`
(`aria2c -x 16` is much faster than curl; archive.org throttles each connection), then:

```sh
bun run ingest --top 100000
SEARCH_URL=http://127.0.0.1:7181 bun scripts/embed.ts --reset    # index into shoal / turbopuffer
```

Pipeline: `popularity → works → authors → editions → transform`. Each step can be run on its own
(`--steps transform`). `scripts/embed.ts --resume` continues an interrupted index run, and
`scripts/sync-search.ts` copies an index between backends with its vectors (embed on a fast
machine, serve from a small one).

### Deploying

`scripts/deploy.sh` syncs code to the VPS and restarts the `tbdb` systemd unit
(`deploy/tbdb.service`, `deploy/shoald.service`). `scripts/deploy.sh --db` also pushes the
local catalog database.

## Data and license

Code: MIT. Book data: [Open Library](https://openlibrary.org) (CC0) and the
[Library of Congress](https://www.loc.gov) catalog (public domain). Covers are served by the
Open Library Covers API. Ratings and reading counts come from Open Library readers and are a
rough signal, not Goodreads ratings.

## Known data issues

- Some first-publication years are still a later edition's (e.g. *The Lord of the Rings*)
- Vibe search sometimes matches on words rather than meaning (hybrid search is next)
