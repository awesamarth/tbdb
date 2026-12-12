/** How many benchmark misses (ISBNs absent from the whole Open Library dump) does the Library of Congress catalog have? */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const r = JSON.parse(readFileSync(join(import.meta.dir, "data", "results.json"), "utf8"));
const misses = r.rows.filter((x: any) => !x.candidates);
const sample = process.argv[2] === "all" ? misses : misses.sort(() => Math.random() - 0.5).slice(0, Number(process.argv[2] ?? 150));
let hit = 0, titleOk = 0, byYear: Record<string, [number, number]> = {};
const out = [];
for (const t of sample) {
  const xml = await (await fetch(`http://lx2.loc.gov:210/LCDB?version=1.1&operation=searchRetrieve&query=bath.isbn=${t.isbn13}&maximumRecords=1&recordSchema=dc`, { signal: AbortSignal.timeout(20000) })).text().catch(() => "");
  const n = Number(xml.match(/<zs:numberOfRecords>(\d+)/)?.[1] ?? 0);
  const title = xml.match(/<title[^>]*>([^<]*)/)?.[1]?.replace(/\s*[/:;]\s*$/, "").trim() ?? null;
  const creator = xml.match(/<creator[^>]*>([^<]*)/)?.[1] ?? null;
  const y = t.year >= 2025 ? "2025+" : t.year >= 2020 ? "2020-24" : t.year ? "<2020" : "?";
  byYear[y] ??= [0, 0];
  byYear[y][1]++;
  if (n > 0) { hit++; byYear[y][0]++; }
  const key = (x: string) => x.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "").slice(0, 8);
  if (n > 0 && title && key(title) === key(t.title)) titleOk++;
  out.push({ isbn: t.isbn13, gr: t.title, gr_author: t.author, year: t.year, loc: title, loc_creator: creator, n });
  if (out.length % 200 === 0) console.log(`${out.length}/${sample.length}: ${hit} found`);
  await Bun.sleep(700);
}
console.log(`LoC has ${hit}/${sample.length} of the misses (title prefix agrees on ${titleOk})`, byYear);
writeFileSync(join(import.meta.dir, "data", "probe-loc.json"), JSON.stringify(out, null, 1));
