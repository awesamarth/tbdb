/** How many benchmark misses does the Penguin Random House metadata API have? Needs PRH_API_KEY. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const KEY = process.env.PRH_API_KEY;
if (!KEY) throw new Error("PRH_API_KEY not set");
const r = JSON.parse(readFileSync(join(import.meta.dir, "data", "results.json"), "utf8"));
const misses = r.rows.filter((x: any) => !x.candidates);
const out: any[] = [];
let hit = 0;
const byYear: Record<string, [number, number]> = {};
for (const t of misses) {
  let d: any = null;
  for (const domain of ["PRH.US", "PRH.UK", "PRH.CA"]) {
    const res = await fetch(`https://api.penguinrandomhouse.com/resources/v2/title/domains/${domain}/titles/${t.isbn13}?api_key=${KEY}`, { signal: AbortSignal.timeout(20000) }).catch(() => null);
    const j: any = res?.ok ? await res.json().catch(() => null) : null;
    d = j?.data?.titles?.[0] ?? null;
    if (d) break;
    await Bun.sleep(150);
  }
  const y = t.year >= 2025 ? "2025+" : t.year >= 2020 ? "2020-24" : t.year ? "<2020" : "?";
  byYear[y] ??= [0, 0];
  byYear[y][1]++;
  if (d) { hit++; byYear[y][0]++; }
  out.push({ isbn: t.isbn13, gr: t.title, prh: d ? { title: d.title, author: d.author, onsale: d.onsale, format: d.format?.description, pages: d.pages } : null });
  if (out.length % 200 === 0) console.log(`${out.length}/${misses.length}: ${hit} found`);
}
console.log(`PRH has ${hit}/${misses.length} of the misses`, byYear);
writeFileSync(join(import.meta.dir, "data", "probe-prh.json"), JSON.stringify(out, null, 1));
