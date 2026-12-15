/**
 * Build a ground-truth set for ISBN lookups from real Goodreads libraries: the exact edition
 * people shelved (ISBN, title, author, pages, format, publication date). Reviewers of a spread
 * of seed books supply the public libraries.
 *
 *   bun bench/collect-goodreads.ts [--users 40] [--per-user 300]
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
// Needs a checkout of github.com/awesamarth/goodreads-mcp (GOODREADS_API_DIR, default ../goodreads-api).
const gr: any = await import(join(process.env.GOODREADS_API_DIR ?? join(import.meta.dir, "../../goodreads-api"), "src/goodreads.ts"));

const { values: a } = parseArgs({ options: { users: { type: "string", default: "40" }, "per-user": { type: "string", default: "300" } } });
const OUT = join(import.meta.dir, "data", "goodreads-editions.jsonl");
const SEEDS = [
  "Middlemarch", "The Three-Body Problem", "Pachinko", "Gitanjali Tagore", "The God of Small Things", "Godaan Premchand",
  "Cien años de soledad", "Der Steppenwolf", "Norwegian Wood Murakami", "Fourth Wing", "Atomic Habits", "A Brief History of Time",
  "Wings of Fire Abdul Kalam", "The Guns of August", "Beloved Toni Morrison", "Dune Frank Herbert", "Watchmen Alan Moore",
  "One Piece Volume 1", "The Very Hungry Caterpillar", "Sapiens Harari", "The Odyssey Homer", "Le Petit Prince", "Things Fall Apart",
  "The Silent Patient", "Ponniyin Selvan",
];
const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

const done = new Set<number>();
if (existsSync(OUT)) for (const l of readFileSync(OUT, "utf8").split("\n")) if (l) done.add(JSON.parse(l).user_id);

const reviewers = new Map<number, string>();
for (const q of SEEDS) {
  try {
    const s: any = await gr.search(q, 1);
    const id = s.results?.[0]?.book_id;
    if (!id) continue;
    const r: any = await gr.reviews(id, { limit: 20 });
    // Skip the most prolific reviewers: their libraries are huge and skew to review copies.
    for (const x of r.reviews) if (x.reviewer.user_id && (x.reviewer.reviews ?? 0) < 1500) reviewers.set(x.reviewer.user_id, q);
    log(`${q}: ${reviewers.size} reviewers so far`);
  } catch (e) {
    log(`${q}: ${(e as Error).message}`);
  }
}

let users = done.size, rows = 0;
for (const [uid, seed] of reviewers) {
  if (users >= Number(a.users)) break;
  if (done.has(uid)) continue;
  try {
    const lib: any = await gr.libraryAll({ userId: uid, shelf: "all", maxBooks: Number(a["per-user"]) });
    const books = lib.books.filter((b: any) => b.isbn13 || b.isbn);
    for (const b of books)
      appendFileSync(OUT, JSON.stringify({
        user_id: uid, seed, gr_book_id: b.book_id, isbn13: b.isbn13 ?? null, isbn10: b.isbn ?? null, title: b.title, author: b.author,
        pages: b.pages ?? null, format: b.format ?? null, edition_published: b.edition_published ?? null, published: b.published ?? null,
        ratings_count: b.ratings_count ?? null,
      }) + "\n");
    users++;
    rows += books.length;
    log(`user ${uid} (${seed}): ${lib.books.length} books, ${books.length} with ISBN — ${users} users, ${rows} rows`);
  } catch (e) {
    log(`user ${uid}: ${(e as Error).message.slice(0, 80)}`);
  }
}
log(`done: ${users} users`);
process.exit(0);
