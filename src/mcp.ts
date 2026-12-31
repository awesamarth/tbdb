/**
 * TBDB MCP server. Exposed two ways:
 *   - Streamable HTTP at /mcp on the API server (remote clients, claude.ai connectors)
 *   - stdio via src/mcp-stdio.ts (local clients)
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import * as catalog from "./catalog";
import { SearchUnavailable } from "./search";
import type { Author, Edition, Work, WorkSummary } from "./catalog";

const INSTRUCTIONS = `TBDB is an open book database: 39.7M works, 57.5M editions, 14.2M authors, 35M ISBNs, from the full Open Library catalog (cleaned) plus the Library of Congress.
- A "work" is the abstract book (e.g. Dune); an "edition" is a specific printing with ISBNs.
- IDs: every id argument accepts a TBDB numeric id or an Open Library key (OL45883W works, OL7353617M editions, OL79034A authors).
- search_books finds books by title/author/keywords. discover_books finds books by meaning, from a description of what the reader wants (mood, themes, tropes, "like X but Y").
- Use get_book for full details, similar_books for "more like this", lookup_isbn for a barcode/ISBN.
- Ratings and popularity come from Open Library readers and are a rough signal, not Goodreads ratings.`;

// ---------------------------------------------------------------------------
// Compact shapes for LLM consumption (fewer tokens than the REST payloads)
// ---------------------------------------------------------------------------
const compactWork = (w: WorkSummary) => ({
  id: w.id,
  openlibrary_id: w.openlibrary_id,
  title: w.subtitle ? `${w.title}: ${w.subtitle}` : w.title,
  authors: w.authors.map((a) => a.name),
  series: w.series.length ? w.series : undefined,
  year: w.first_publish_year,
  rating: w.rating.average ? `${w.rating.average}/5 (${w.rating.count})` : null,
  editions: w.edition_count,
  cover: w.cover?.medium ?? null,
});

const compactEdition = (e: Edition) => ({
  id: e.id,
  openlibrary_id: e.openlibrary_id,
  title: e.subtitle ? `${e.title}: ${e.subtitle}` : e.title,
  publisher: e.publishers[0] ?? null,
  year: e.publish_year,
  pages: e.number_of_pages,
  format: e.physical_format,
  languages: e.languages,
  isbn_13: e.isbn_13[0] ?? null,
  isbn_10: e.isbn_10[0] ?? null,
});

const fullWork = (w: Work) => ({
  ...compactWork(w),
  authors: w.authors,
  description: w.description,
  awards: w.awards.length ? w.awards : undefined,
  subjects: w.subjects.slice(0, 25),
  characters: w.subject_people.slice(0, 15),
  places: w.subject_places.slice(0, 10),
  time_periods: w.subject_times.slice(0, 10),
  reading_log: w.reading_log,
});

const compactAuthor = (a: Author) => ({
  id: a.id,
  openlibrary_id: a.openlibrary_id,
  name: a.name,
  born: a.birth_date,
  died: a.death_date,
  works: a.work_count,
});

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 1) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
export function createMcpServer() {
  const server = new McpServer({ name: "tbdb", version: "0.1.2" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "search_books",
    {
      title: "Search books",
      description:
        "Search books by title, author or keywords (typo-tolerant). Filter by subject/genre, author and first-publication year. With no query, lists the most popular books matching the filters.",
      inputSchema: {
        query: z.string().optional().describe('Free text, e.g. "dune", "harry poter", "le guin earthsea"'),
        subject: z.string().optional().describe('Exact subject/genre, e.g. "Fantasy", "Science fiction". Use browse_subjects to find names.'),
        author: z.string().optional().describe("Author name (partial match)"),
        year_from: z.number().int().optional().describe("Earliest first-publication year, e.g. 1950"),
        year_to: z.number().int().optional().describe("Latest first-publication year, e.g. 1999"),
        limit: z.number().int().min(1).max(50).default(10).describe("Results to return (1-50)"),
        offset: z.number().int().min(0).default(0).describe("Results to skip, for paging"),
      },
      annotations: READ_ONLY,
    },
    async (args) => {
      const page = await catalog.searchWorks({ q: args.query, ...args });
      return ok({ total: page.total, offset: page.offset, results: page.results.map(compactWork) });
    },
  );

  server.registerTool(
    "discover_books",
    {
      title: "Semantic search: discover books by description",
      description:
        'Semantic search: describe what you want to read in plain language and get books that match the meaning, not just the words. E.g. "cozy fantasy with found family and low stakes", "hard sci-fi about first contact", "a slow-burn historical romance set in Regency England". Results include a match score (0-1).',
      inputSchema: {
        description: z.string().describe("What the reader is in the mood for"),
        subject: z.string().optional().describe('Optional exact subject filter, e.g. "Fantasy"'),
        year_from: z.number().int().optional().describe("Earliest first-publication year, e.g. 1950"),
        year_to: z.number().int().optional().describe("Latest first-publication year, e.g. 1999"),
        limit: z.number().int().min(1).max(50).default(10).describe("Results to return (1-50)"),
        include_descriptions: z
          .boolean()
          .default(false)
          .describe("Add the opening of each book's description (up to ~600 characters). Useful to judge or re-rank a larger candidate list; costs more tokens"),
      },
      annotations: READ_ONLY,
    },
    async ({ description, include_descriptions, ...rest }) => {
      try {
        const page = await catalog.vibeSearch(description, { ...rest, descriptions: include_descriptions });
        return ok({
          results: page.results.map((w) => ({
            ...compactWork(w),
            match: w.match,
            ...(include_descriptions ? { description: w.description ?? null } : {}),
          })),
        });
      } catch (err) {
        if (err instanceof SearchUnavailable) return fail("Semantic search is temporarily unavailable. Use search_books instead.");
        throw err;
      }
    },
  );

  server.registerTool(
    "get_book",
    {
      title: "Get book details",
      description:
        "Full details for a book (work): description, authors, subjects, characters, places, ratings and its most relevant editions. Accepts a work id, Open Library work key, or an ISBN.",
      inputSchema: {
        id: z.string().describe("TBDB work id, Open Library key (OL45883W) or ISBN-10/13"),
        editions: z.number().int().min(0).max(20).default(5).describe("How many editions to include"),
      },
      annotations: READ_ONLY,
    },
    async ({ id, editions }) => {
      let work = await catalog.getWork(id);
      if (!work && catalog.normalizeIsbn(id)) work = (await catalog.lookupIsbn(id))?.work ?? null;
      if (!work) return fail(`No book found for "${id}". Try search_books.`);
      const eds = editions ? await catalog.getWorkEditions(String(work.id), { limit: editions }) : null;
      return ok({ ...fullWork(work), top_editions: eds?.results.map(compactEdition) ?? [] });
    },
  );

  server.registerTool(
    "lookup_isbn",
    {
      title: "Look up ISBN",
      description: "Find the exact edition (and its book) for an ISBN-10 or ISBN-13. Dashes and spaces are fine.",
      inputSchema: { isbn: z.string().describe("e.g. 978-0-441-17271-9 or 0441172717") },
      annotations: READ_ONLY,
    },
    async ({ isbn }) => {
      if (!catalog.normalizeIsbn(isbn)) return fail(`"${isbn}" is not a valid ISBN-10 or ISBN-13.`);
      const hit = await catalog.lookupIsbn(isbn);
      if (!hit) return fail(`ISBN ${isbn} wasn't found in TBDB, Open Library or the Library of Congress.`);
      return ok({
        isbn13: hit.isbn13,
        source: hit.source,
        authors: hit.authors,
        edition: compactEdition(hit.edition),
        book: hit.work ? compactWork(hit.work) : null,
      });
    },
  );

  server.registerTool(
    "get_book_editions",
    {
      title: "List editions",
      description: "List editions (printings, formats, translations) of a book, with ISBNs, publishers and page counts.",
      inputSchema: {
        id: z.string().describe("TBDB work id or Open Library work key"),
        language: z.string().optional().describe('ISO 639-2 code, e.g. "eng", "spa", "fre", "ger"'),
        limit: z.number().int().min(1).max(50).default(15).describe("Editions to return (1-50)"),
        offset: z.number().int().min(0).default(0).describe("Editions to skip, for paging"),
      },
      annotations: READ_ONLY,
    },
    async ({ id, language, limit, offset }) => {
      const page = await catalog.getWorkEditions(id, { language, limit, offset });
      if (!page) return fail(`No book found for "${id}".`);
      return ok({ total: page.total, offset: page.offset, results: page.results.map(compactEdition) });
    },
  );

  server.registerTool(
    "similar_books",
    {
      title: "Similar books",
      description: "Well-read books similar in meaning to a given book (what readers might enjoy next). At most one more book by the same author, so results reach beyond the series.",
      inputSchema: {
        id: z.string().describe("TBDB work id or Open Library work key"),
        limit: z.number().int().min(1).max(30).default(10).describe("Results to return (1-30)"),
      },
      annotations: READ_ONLY,
    },
    async ({ id, limit }) => {
      const results = await catalog.similarWorks(id, limit);
      if (!results) return fail(`No book found for "${id}".`);
      return ok({ results: results.map(compactWork) });
    },
  );

  server.registerTool(
    "search_authors",
    {
      title: "Search authors",
      description: "Find authors by name (typo-tolerant).",
      inputSchema: {
        query: z.string().describe('Author name or part of it, e.g. "le guin", "murakami"; typos are tolerated'),
        limit: z.number().int().min(1).max(25).default(5).describe("Authors to return (1-25)"),
      },
      annotations: READ_ONLY,
    },
    async ({ query, limit }) => ok({ results: (await catalog.searchAuthors(query, limit)).map(compactAuthor) }),
  );

  server.registerTool(
    "get_author",
    {
      title: "Get author",
      description: "Author bio, dates, links and their most popular books. Accepts an author id, Open Library author key, or a name.",
      inputSchema: {
        id: z.string().describe("TBDB author id, Open Library key (OL79034A) or a name"),
        works: z.number().int().min(0).max(50).default(10).describe("How many of the author's books to include, most-read first (0-50)"),
      },
      annotations: READ_ONLY,
    },
    async ({ id, works }) => {
      const author = (await catalog.getAuthor(id)) ?? (await catalog.searchAuthors(id, 1))[0] ?? null;
      if (!author) return fail(`No author found for "${id}".`);
      const page = works ? await catalog.getAuthorWorks(String(author.id), { limit: works }) : null;
      return ok({
        ...compactAuthor(author),
        personal_name: author.personal_name,
        alternate_names: author.alternate_names.slice(0, 10),
        bio: author.bio,
        wikidata_id: author.wikidata_id,
        links: author.links,
        top_books: page?.results.map(compactWork) ?? [],
      });
    },
  );

  server.registerTool(
    "browse_subjects",
    {
      title: "Browse subjects",
      description: "List subjects/genres in the catalog with book counts, optionally filtered by a substring. Use the exact name with search_books(subject=...).",
      inputSchema: {
        query: z.string().optional().describe('Filter subjects by name, e.g. "fantasy"; omit for the most used subjects'),
        limit: z.number().int().min(1).max(100).default(25).describe("Subjects to return (1-100)"),
      },
      annotations: READ_ONLY,
    },
    async ({ query, limit }) => ok({ results: await catalog.listSubjects({ q: query, limit }) }),
  );

  return server;
}

/** Stateless Streamable HTTP: a fresh server + transport per request. */
export async function handleMcpRequest(req: Request): Promise<Response> {
  const server = createMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    // JSON responses are fully materialised, so the per-request server can be released.
    void transport.close();
    void server.close();
  }
}
