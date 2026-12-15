// The author search before popularity ranking, for bench/authors-eval.ts.
import { sql } from "../src/db";

export async function searchAuthorsOld(q: string, limitRaw = 10): Promise<any[]> {
  const query = q.trim().slice(0, 200);
  if (!query) return [];
  const limit = limitRaw;
  // Authors with 3+ works first (small partial index), then everyone else.
  const tier = (known: boolean, n: number) => sql`
    select a.* from (
      select a.* from authors a
      where ${known ? sql`a.work_count >= 3` : sql`a.work_count < 3`}
        and (a.name ilike ${"%" + query + "%"} or ${query} <% a.name)
      limit 2000
    ) a
    order by (lower(a.name) = lower(${query})) desc,
             word_similarity(${query}, a.name) + ln(1 + a.work_count) / 4 desc, a.id
    limit ${n}`;
  const rows = [...(await tier(true, limit))];
  if (rows.length < limit) rows.push(...(await tier(false, limit - rows.length)));
  return rows;
}
