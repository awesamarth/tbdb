/**
 * Author search eval: top-1 on well-known authors (surname, full name, typos) and recall@10 for random
 * obscure authors searched by full name (they must stay findable). Compares the live searchAuthors with
 * a candidate. Run on a server with the catalog: bun bench/authors-eval.ts
 */
import { sql } from "../src/db";
import { searchAuthors } from "../src/catalog";

// query -> acceptable top-1 names (lowercased substring match)
const KNOWN: [string, string[]][] = [
  ["herbert", ["frank herbert"]], ["frank herbert", ["frank herbert"]], ["king", ["stephen king"]],
  ["stephen king", ["stephen king"]], ["martin", ["george r. r. martin", "george r.r. martin"]],
  ["tolkien", ["tolkien"]], ["tolkein", ["tolkien"]], ["austen", ["jane austen"]], ["rowling", ["rowling"]],
  ["murakami", ["haruki murakami", "村上春樹"]], ["le guin", ["le guin"]], ["sanderson", ["brandon sanderson"]],
  ["brandon sandersen", ["brandon sanderson"]], ["christie", ["agatha christie"]], ["agatha christy", ["agatha christie"]],
  ["orwell", ["george orwell"]], ["pratchett", ["terry pratchett"]], ["atwood", ["margaret atwood"]],
  ["gaiman", ["neil gaiman"]], ["asimov", ["isaac asimov"]], ["dickens", ["charles dickens"]],
  ["tolstoy", ["tolstoy"]], ["hemingway", ["ernest hemingway"]], ["colleen hoover", ["colleen hoover"]],
  ["hoover", ["colleen hoover"]], ["sally rooney", ["sally rooney"]], ["weir", ["andy weir"]],
  ["sarah j maas", ["sarah j. maas"]], ["maas", ["sarah j. maas"]], ["dostoevsky", ["dostoevsky", "dostoyevsky", "dostoievski", "достоевский"]],
  ["haruki", ["haruki murakami", "村上春樹"]], ["haruki murakami", ["村上春樹"]], ["rick riordan", ["rick riordan"]], ["riordan", ["rick riordan"]],
  ["kafka", ["franz kafka"]], ["camus", ["albert camus"]], ["neil gaimen", ["neil gaiman"]],
];

type Search = (q: string, limit: number) => Promise<{ name: string; id: number }[]>;

export async function evaluate(label: string, search: Search, obscure: { id: number; name: string }[]) {
  let top1 = 0, ms: number[] = [];
  const misses: string[] = [];
  for (const [q, ok] of KNOWN) {
    const t = performance.now();
    const r = await search(q, 10);
    ms.push(performance.now() - t);
    const first = (r[0]?.name ?? "").toLowerCase();
    if (ok.some((o) => first.includes(o))) top1++;
    else misses.push(`${q} -> ${r[0]?.name ?? "(none)"}`);
  }
  let found = 0;
  const lost: string[] = [];
  for (const a of obscure) {
    const t = performance.now();
    const r = await search(a.name, 10);
    ms.push(performance.now() - t);
    if (r.some((x) => Number(x.id) === a.id)) found++;
    else lost.push(a.name);
  }
  ms.sort((a, b) => a - b);
  console.log(`${label}: top-1 ${top1}/${KNOWN.length}, obscure recall@10 ${found}/${obscure.length}, ` +
    `median ${ms[ms.length >> 1]!.toFixed(0)} ms, p90 ${ms[Math.floor(ms.length * 0.9)]!.toFixed(0)} ms, max ${ms[ms.length - 1]!.toFixed(0)} ms`);
  if (misses.length) console.log("  misses:", misses.join("; "));
  if (lost.length) console.log("  obscure not found:", lost.join("; "));
}

if (import.meta.main) {
  // random authors nobody reads (no popularity), with a distinctive-enough name, fixed sample
  const obscure = (await sql`
    select a.id::int as id, a.name from authors a
    where a.work_count between 1 and 5 and length(a.name) between 8 and 40 and a.name ~ ' '
      and a.popularity = 0
      and a.id % 997 = 13
    limit 20`) as { id: number; name: string }[];
  const { searchAuthorsOld } = await import("./authors-old");
  await evaluate("old", (q, n) => searchAuthorsOld(q, n), obscure);
  await evaluate("new", (q, n) => searchAuthors(q, n) as any, obscure);
  await sql.close();
}
