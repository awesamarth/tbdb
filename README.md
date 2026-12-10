# TBDB — The Book Database

An open book catalog with a first-class API and MCP server. Think TMDB, for books.

## Status

Prototype. Catalog is bootstrapped from the [Open Library data dumps](https://openlibrary.org/developers/dumps) (CC0).

## Local setup

```sh
brew install postgresql@18 pgvector && brew services start postgresql@18
createdb tbdb
psql -d tbdb -f db/schema.sql
bun install
```

Download the dumps (authors, works, editions, ratings, reading-log) into `data/raw/`, then:

```sh
bun scripts/ingest.ts --top 100000
```

Steps: `popularity → works → authors → editions → transform`. Run a subset with `--steps works,transform`.
