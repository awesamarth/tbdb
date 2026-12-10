# TBDB — The Book Database

An open book catalog with a first-class REST API and MCP server. Think TMDB, for books.

Goodreads shut its API in 2020 and has never had an MCP server. TBDB is the open data layer
underneath: a clean catalog of works, editions and authors that anyone (or any agent) can query.

## Status

Prototype. ~100k most-read books, bootstrapped from the
[Open Library data dumps](https://openlibrary.org/developers/dumps) (CC0) and ranked by
Open Library reading-log and ratings activity.

## API

Every `{id}` accepts a TBDB id (`55041`) or an Open Library key (`OL893414W`).

| Endpoint | |
|---|---|
| `GET /v1/search?q=&subject=&author=&year_from=&year_to=&limit=&offset=` | Ranked, typo-tolerant book search. No `q` = browse by popularity |
| `GET /v1/works/{id}` | Book (work) details |
| `GET /v1/works/{id}/editions?language=eng` | Editions of a book |
| `GET /v1/works/{id}/similar` | Similar books |
| `GET /v1/editions/{id}` | One edition |
| `GET /v1/isbn/{isbn}` | ISBN-10 or ISBN-13 → edition + book |
| `GET /v1/authors?q=` | Author search |
| `GET /v1/authors/{id}` | Author details |
| `GET /v1/authors/{id}/works` | An author's books, most popular first |
| `GET /v1/subjects?q=` | Subjects / genres with counts |

```sh
curl 'localhost:3000/v1/search?q=harry%20poter&limit=3'
curl  localhost:3000/v1/isbn/0441172717
```

Anonymous requests are rate limited to 120/min per IP (`X-RateLimit-*` headers).

## MCP

Tools: `search_books`, `get_book`, `lookup_isbn`, `get_book_editions`, `similar_books`,
`search_authors`, `get_author`, `browse_subjects`.

**Remote (Streamable HTTP):** point any MCP client at `https://<host>/mcp`.

**Local (stdio):**

```json
{
  "mcpServers": {
    "tbdb": { "command": "bun", "args": ["/path/to/tbdb/src/mcp-stdio.ts"] }
  }
}
```

## Development

```sh
brew install postgresql@18 pgvector && brew services start postgresql@18
createdb tbdb && psql -d tbdb -f db/schema.sql
bun install
bun run dev          # API + /mcp on http://localhost:3000
bun test             # needs a loaded database
```

### Loading data

Download the Open Library dumps (authors, works, editions, ratings, reading-log) into `data/raw/`, then:

```sh
bun run ingest --top 100000
```

Pipeline: `popularity → works → authors → editions → transform`. Each step can be run on its own
(`--steps editions,transform`). The big dumps are streamed and filtered, so only the selected books
ever reach Postgres. See `db/transform.sql` for how the raw JSON is cleaned.

### Deploying

`scripts/deploy.sh` syncs code to the VPS and restarts the `tbdb` systemd unit
(`deploy/tbdb.service`). `scripts/deploy.sh --db` also pushes the local catalog database.

## Known data issues

- Open Library has duplicate works for some classics (e.g. two *Pride and Prejudice* records)
- First-publication years are sometimes a later edition's year
- Similar-books is subject-based for now; embeddings (pgvector) are next
