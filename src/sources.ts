/**
 * Outside sources for ISBNs that aren't in the Open Library dump. Each returns the same
 * minimal edition record. Only catalog facts are kept (no descriptions or cover images:
 * those are usually the publisher's copyrighted copy).
 *
 *   loc  Library of Congress catalog (SRU). US government records, public domain.
 *   prh  Penguin Random House title API. Needs PRH_API_KEY and ENABLE_PRH=1: PRH's terms don't
 *        clearly allow storing and redistributing their data, so it stays off until they say yes.
 */

export type ExternalEdition = {
  title: string;
  subtitle: string | null;
  authors: string[];
  publishers: string[];
  publish_date: string | null;
  publish_year: number | null;
  pages: number | null;
  format: string | null;
  languages: string[];
};

export type Source = "loc" | "prh";

const UA = "TBDB (https://tbdb.awesamarth.dev)";
const TIMEOUT_MS = Number(process.env.EXTERNAL_TIMEOUT_MS ?? 4000);

const decode = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
// MARC punctuation: trailing " /", " :", ",", "." and brackets around inferred values.
const clean = (s: string | undefined | null) =>
  s == null ? null : decode(s).replace(/[\s/:;,=]+$/, "").replace(/^\[|\]$/g, "").replace(/\.$/, "").trim() || null;
const yearOf = (s: string | null) => Number(s?.match(/\b(1[5-9]\d\d|20\d\d)\b/)?.[1]) || null;

/** "Buntin, Julie," → "Julie Buntin" */
function invertName(n: string): string | null {
  const s = clean(n);
  if (!s) return null; // namePart that is only punctuation
  const m = s.match(/^([^,]+),\s*([^,]+)$/);
  return m ? `${m[2]} ${m[1]}` : s;
}

// ---------------------------------------------------------------------------- LoC
export const LOC_SRU = "http://lx2.loc.gov:210/LCDB";
export const LOC_UA = UA;

export async function fromLoc(isbn13: string): Promise<ExternalEdition | null> {
  const url = `${LOC_SRU}?version=1.1&operation=searchRetrieve&query=bath.isbn=${isbn13}&maximumRecords=1&recordSchema=mods`;
  const res = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`LoC HTTP ${res.status}`);
  const xml = await res.text();
  if (!/<zs:numberOfRecords>[1-9]/.test(xml)) return null;
  const rec = parseMods(xml.slice(xml.indexOf("<mods"), xml.indexOf("</mods>")));
  if (!rec) return null;
  const { lccn: _l, isbns: _i, author_dates: _d, subjects: _s, description: _x, ...edition } = rec;
  return edition;
}

export type LocRecord = ExternalEdition & {
  lccn: string | null;
  /** every ISBN on the record, as ISBN-13 */
  isbns: string[];
  /** life dates per author, as written ("1947-"), parallel to authors */
  author_dates: (string | null)[];
  /** LC subject headings ("Vampires -- Fiction"), characters and genre terms ("Horror fiction") */
  subjects: string[];
  /** publisher's summary, when the record has one */
  description: string | null;
};

/** One MODS record (the text between <mods ...> and </mods>). */
export function parseMods(mods: string): LocRecord | null {
  const first = (re: RegExp, s = mods) => s.match(re)?.[1];

  // Main title is the first <titleInfo> without a type attribute.
  const ti = mods.match(/<titleInfo>([\s\S]*?)<\/titleInfo>/)?.[1] ?? "";
  const nonSort = first(/<nonSort[^>]*>([^<]*)/, ti)?.trim();
  const main = first(/<title>([^<]*)/, ti);
  const title = clean(nonSort ? `${nonSort} ${main ?? ""}` : main);
  if (!title) return null;

  const authors: string[] = [];
  const author_dates: (string | null)[] = [];
  for (const m of mods.matchAll(/<name[^>]*type="personal"[^>]*>([\s\S]*?)<\/name>/g)) {
    const block = m[1]!;
    const role = block.match(/<roleTerm[^>]*>([^<]*)/)?.[1] ?? "author";
    if (!/author|creator|^$/i.test(role) && authors.length) continue;
    const part = block.match(/<namePart>([^<]*)/)?.[1];
    if (!part) continue;
    const name = invertName(part);
    if (!name || authors.includes(name)) continue;
    authors.push(name);
    author_dates.push(clean(block.match(/<namePart type="date">([^<]*)/)?.[1]));
  }
  const origin = mods.match(/<originInfo(?![^>]*eventType="(?:copyright|manufacture)")[^>]*>([\s\S]*?)<\/originInfo>/g) ?? [];
  const publishers = [
    ...new Set(
      origin
        .flatMap((o) => [...o.matchAll(/<publisher>([^<]*)/g), ...o.matchAll(/<agent>\s*<namePart>([^<]*)/g)].map((x) => clean(x[1])))
        .filter((p): p is string => Boolean(p))
        // "Hershey, PA : IGI Global, 2026" (a whole imprint statement) -> "IGI Global"
        .map((p) => clean(p.match(/^[^:]+:\s*(.+?),\s*\[?c?\d{4}\]?\.?$/)?.[1]) ?? p)
    ),
  ];
  const date = clean(origin.map((o) => o.match(/<dateIssued>([^<]*)/)?.[1]).find(Boolean));
  const pages = Number(first(/<extent>[^<]*?(\d+)\s*(?:pages|p\.)/)) || null;
  const languages = [...new Set([...mods.matchAll(/<languageTerm[^>]*type="code"[^>]*>([a-z]{3})</g)].map((m) => m[1]!))];
  const isbns = [
    ...new Set(
      [...mods.matchAll(/<identifier type="isbn"(?![^>]*invalid)[^>]*>([^<]*)/g)]
        .map((m) => toIsbn13(m[1]!))
        .filter((x): x is string => Boolean(x)),
    ),
  ];
  const subjects: string[] = [];
  for (const m of mods.matchAll(/<subject[^>]*authority="lcsh"[^>]*>([\s\S]*?)<\/subject>/g)) {
    const parts = [...m[1]!.matchAll(/<(topic|geographic|temporal|namePart)(?: type="termsOfAddress")?>([^<]*)</g)].map((x) => clean(x[2]));
    const genre = [...m[1]!.matchAll(/<genre>([^<]*)</g)].map((x) => clean(x[1]));
    const head = parts.filter(Boolean).join(" -- ");
    if (head) subjects.push([head, ...genre.filter(Boolean)].join(" -- "));
  }
  for (const m of mods.matchAll(/<genre[^>]*authority="lcgft"[^>]*>([^<]*)</g)) {
    const g = clean(m[1]);
    if (g) subjects.push(g);
  }
  const summary = clean(first(/<abstract[^>]*>([\s\S]*?)<\/abstract>/));
  return {
    title,
    subtitle: clean(first(/<subTitle>([^<]*)/, ti)),
    authors,
    author_dates,
    subjects: [...new Set(subjects)],
    // '"A collectible edition of ..."-- Provided by publisher' -> 'A collectible edition of ...'
    description: summary?.replace(/^"([\s\S]*)"\s*--\s*Provided by publisher\.?$/i, "$1").replace(/\s*--\s*Provided by publisher\.?$/i, "") || null,
    publishers,
    publish_date: date,
    publish_year: yearOf(date) ?? yearOf(first(/<dateIssued encoding="marc">([^<]*)/) ?? null),
    pages,
    format: null,
    languages,
    lccn: clean(first(/<identifier type="lccn">([^<]*)/)),
    isbns,
  };
}

/** "9780441172719 (paperback)" or "0-441-17271-7" -> ISBN-13 with a valid check digit, else null. */
function toIsbn13(raw: string): string | null {
  const s = (raw.match(/[0-9][0-9Xx -]{8,}[0-9Xx]/)?.[0] ?? "").replace(/[^0-9Xx]/g, "").toUpperCase();
  const check13 = (d: string) => {
    let t = 0;
    for (let i = 0; i < 12; i++) t += Number(d[i]) * (i % 2 ? 3 : 1);
    return (10 - (t % 10)) % 10;
  };
  if (/^97[89]\d{10}$/.test(s)) return check13(s) === Number(s[12]) ? s : null;
  if (/^\d{9}[\dX]$/.test(s)) {
    let t = 0;
    for (let i = 0; i < 9; i++) t += Number(s[i]) * (10 - i);
    t += s[9] === "X" ? 10 : Number(s[9]);
    if (t % 11) return null;
    const core = "978" + s.slice(0, 9);
    return core + check13(core);
  }
  return null;
}

// ---------------------------------------------------------------------------- PRH
export const prhEnabled = () => Boolean(process.env.PRH_API_KEY && process.env.ENABLE_PRH === "1");

export async function fromPrh(isbn13: string): Promise<ExternalEdition | null> {
  if (!prhEnabled()) return null;
  for (const domain of ["PRH.US", "PRH.UK", "PRH.CA"]) {
    const res = await fetch(
      `https://api.penguinrandomhouse.com/resources/v2/title/domains/${domain}/titles/${isbn13}?api_key=${process.env.PRH_API_KEY}`,
      { headers: { "user-agent": UA }, signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`PRH HTTP ${res.status}`);
    const t = ((await res.json()) as any)?.data?.titles?.[0];
    if (!t) continue;
    const date = t.onsale ?? null;
    return {
      title: t.title,
      subtitle: t.subtitle || null,
      authors: t.author ? String(t.author).split(/\s*(?:,| and )\s*/).filter(Boolean) : [],
      publishers: [t.imprint?.description, t.publisher?.description].filter(Boolean),
      publish_date: date,
      publish_year: yearOf(date),
      pages: Number(t.pages) || null,
      format: t.format?.description ?? null,
      languages: /^[a-z]{3}$/i.test(String(t.language ?? "")) ? [String(t.language).toLowerCase()] : [],
    };
  }
  return null;
}

// Shared budget for outside lookups, so TBDB can't be used to hammer the Library of Congress.
const PER_MINUTE = Number(process.env.EXTERNAL_PER_MINUTE ?? 60);
const MAX_INFLIGHT = 4;
let windowStart = 0, used = 0, inflight = 0;
function take() {
  const now = Date.now();
  if (now - windowStart > 60_000) (windowStart = now), (used = 0);
  if (used >= PER_MINUTE || inflight >= MAX_INFLIGHT) return false;
  used++;
  inflight++;
  return true;
}

/**
 * Ask every enabled source at once; the first in priority order that has the ISBN wins.
 * "error" means some source failed or the budget is spent: don't cache that as a miss.
 */
export async function lookupExternal(isbn13: string): Promise<{ source: Source; edition: ExternalEdition } | null | "error"> {
  if (!take()) return "error";
  try {
    return await ask(isbn13);
  } finally {
    inflight--;
  }
}

async function ask(isbn13: string): Promise<{ source: Source; edition: ExternalEdition } | null | "error"> {
  const tries: [Source, Promise<ExternalEdition | null>][] = [["loc", fromLoc(isbn13)]];
  if (prhEnabled()) tries.push(["prh", fromPrh(isbn13)]);
  const settled = await Promise.allSettled(tries.map(([, p]) => p));
  let errors = 0;
  for (let i = 0; i < settled.length; i++) {
    const s = settled[i]!;
    if (s.status === "fulfilled" && s.value) return { source: tries[i]![0], edition: s.value };
    if (s.status === "rejected") errors++;
  }
  // Only remember a miss when every source actually answered.
  return errors ? "error" : null;
}
