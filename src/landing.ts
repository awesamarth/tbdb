/**
 * The page served at / for browsers. Self-contained: no build step, no external assets
 * (covers come from Open Library). The search box calls the public API directly.
 */

type Stats = { works: number; editions: number; authors: number; isbns: number; subjects: number };

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

const compact = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 2)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);

export function landingPage({ baseUrl, stats, repoUrl }: { baseUrl: string; stats: Stats; repoUrl: string | null }) {
  const base = esc(baseUrl);
  const mcpUrl = `${base}/mcp`;
  const repo = repoUrl ? esc(repoUrl) : null;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TBDB: the open book API Goodreads never gave you</title>
<meta name="description" content="Free, open book database with a REST API and an MCP server. ${compact(stats.works)} books, ${compact(stats.editions)} editions, ${compact(stats.isbns)} ISBNs. Keyword, ISBN and vibe search. No API key.">
<meta property="og:title" content="TBDB: the open book API Goodreads never gave you">
<meta property="og:description" content="IMDb for books, but free and open. REST API + MCP server, no API key.">
<meta property="og:type" content="website">
<meta property="og:url" content="${base}/">
<meta name="twitter:card" content="summary">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>📚</text></svg>">
<style>
  :root {
    --bg: #faf7f2; --card: #ffffff; --ink: #1c1917; --muted: #6b6259; --line: #e7e0d6;
    --accent: #b45309; --accent-soft: #fdf1e3; --code: #f4efe7;
    --serif: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
    --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #16130f; --card: #1f1b16; --ink: #f2ece4; --muted: #a89d90; --line: #332c24;
            --accent: #f59e0b; --accent-soft: #2b2012; --code: #241f19; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.6 var(--sans); }
  main { max-width: 980px; margin: 0 auto; padding: 56px 20px 80px; }
  a { color: var(--accent); }
  h1 { font: 700 clamp(2.2rem, 6vw, 3.6rem)/1.05 var(--serif); margin: 0 0 14px; letter-spacing: -0.02em; }
  h2 { font: 700 1.6rem/1.2 var(--serif); margin: 64px 0 14px; }
  h3 { font: 600 1rem/1.3 var(--sans); margin: 22px 0 8px; }
  .kicker { font: 600 .8rem var(--sans); letter-spacing: .12em; text-transform: uppercase; color: var(--accent); margin-bottom: 12px; }
  .lede { font-size: 1.2rem; color: var(--muted); max-width: 680px; margin: 0; }
  .lede strong { color: var(--ink); }
  .stats { display: flex; flex-wrap: wrap; gap: 10px 28px; margin: 26px 0 0; color: var(--muted); font-size: .95rem; }
  .stats b { color: var(--ink); font: 700 1.15rem var(--serif); margin-right: 4px; }
  code, pre { font-family: var(--mono); font-size: .86em; }
  code { background: var(--code); padding: 1px 6px; border-radius: 5px; }
  pre { background: var(--code); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; overflow-x: auto; margin: 8px 0 0; line-height: 1.5; }
  pre code { background: none; padding: 0; }
  .search { margin-top: 36px; background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 18px; box-shadow: 0 1px 0 rgba(0,0,0,.02), 0 8px 30px rgba(60,40,10,.06); }
  .modes { display: inline-flex; border: 1px solid var(--line); border-radius: 999px; padding: 3px; margin-bottom: 12px; }
  .modes button { border: 0; background: none; color: var(--muted); font: 600 .9rem var(--sans); padding: 6px 14px; border-radius: 999px; cursor: pointer; }
  .modes button[aria-pressed="true"] { background: var(--accent); color: #fff; }
  form { display: flex; gap: 10px; }
  input[type=search] { flex: 1; min-width: 0; font: 1.05rem var(--sans); padding: 12px 14px; border-radius: 10px; border: 1px solid var(--line); background: var(--bg); color: var(--ink); }
  input[type=search]:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  form button { font: 600 1rem var(--sans); padding: 0 20px; border-radius: 10px; border: 0; background: var(--ink); color: var(--bg); cursor: pointer; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
  .chips button { border: 1px solid var(--line); background: var(--bg); color: var(--muted); border-radius: 999px; padding: 4px 12px; font: .85rem var(--sans); cursor: pointer; }
  .chips button:hover { color: var(--ink); border-color: var(--muted); }
  .status { color: var(--muted); font-size: .9rem; margin: 14px 2px 0; min-height: 1.4em; }
  .status a { font-family: var(--mono); font-size: .85em; }
  .results { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 18px; margin-top: 10px; }
  .book { display: block; text-decoration: none; color: inherit; }
  .cover { aspect-ratio: 2 / 3; border-radius: 6px; background: var(--accent-soft); border: 1px solid var(--line); overflow: hidden; display: flex; align-items: center; justify-content: center; text-align: center; padding: 10px; font: 600 .9rem/1.25 var(--serif); color: var(--muted); }
  .cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .cover:has(img) { padding: 0; }
  .book .t { font: 600 .92rem/1.3 var(--serif); margin-top: 8px; }
  .book .a, .book .m { font-size: .8rem; color: var(--muted); }
  .book .m .match { color: var(--accent); font-weight: 600; }
  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 18px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 18px 20px; }
  .card p { margin: 0 0 6px; color: var(--muted); }
  table { width: 100%; border-collapse: collapse; font-size: .92rem; }
  td { padding: 9px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
  td:first-child { white-space: nowrap; font-family: var(--mono); font-size: .82rem; }
  td:last-child { color: var(--muted); }
  .why { columns: 2 300px; column-gap: 36px; color: var(--muted); }
  .why p { margin: 0 0 14px; break-inside: avoid; }
  .why strong { color: var(--ink); }
  footer { margin-top: 72px; padding-top: 20px; border-top: 1px solid var(--line); color: var(--muted); font-size: .88rem; }
</style>
</head>
<body>
<main>
  <div class="kicker">TBDB · The Book Database</div>
  <h1>The open book API<br>Goodreads never gave you.</h1>
  <p class="lede"><strong>IMDb for books, but free and open.</strong> A clean book catalog with a REST API and an MCP server, so your app or your AI agent can look up any book. No API key, no sign-up.</p>
  <div class="stats">
    <span><b>${compact(stats.works)}</b>books</span>
    <span><b>${compact(stats.editions)}</b>editions</span>
    <span><b>${compact(stats.isbns)}</b>ISBNs</span>
    <span><b>${compact(stats.authors)}</b>authors</span>
  </div>

  <section class="search" aria-label="Try the API">
    <div class="modes" role="group" aria-label="Search mode">
      <button type="button" data-mode="keyword" aria-pressed="true">Title, author or ISBN</button>
      <button type="button" data-mode="vibe" aria-pressed="false">✨ Vibe</button>
    </div>
    <form id="f">
      <input id="q" type="search" autocomplete="off" placeholder="harry poter" aria-label="Search books">
      <button>Search</button>
    </form>
    <div class="chips" id="chips"></div>
    <div class="status" id="status"></div>
    <div class="results" id="results"></div>
  </section>

  <h2>Use it from an AI agent (MCP)</h2>
  <p>Ten seconds to give Claude, Cursor or any MCP client a book brain: search, ISBN lookup, editions, authors, similar books and vibe search. Endpoint: <code>${mcpUrl}</code></p>
  <div class="grid2">
    <div class="card">
      <h3>Claude Code</h3>
      <pre><code>claude mcp add --transport http tbdb ${mcpUrl}</code></pre>
      <h3>Claude.ai / Claude Desktop</h3>
      <p>Settings → Connectors → Add custom connector → paste <code>${mcpUrl}</code></p>
    </div>
    <div class="card">
      <h3>Cursor, Windsurf and others</h3>
      <pre><code>{
  "mcpServers": {
    "tbdb": { "url": "${mcpUrl}" }
  }
}</code></pre>
    </div>
  </div>

  <h2>REST API</h2>
  <p>JSON over HTTPS. Every <code>{id}</code> accepts a TBDB id (<code>893414</code>) or an Open Library key (<code>OL893414W</code>). IDs are stable.</p>
  <pre><code>curl '${base}/v1/search?q=project+hail+mary'
curl  ${base}/v1/isbn/9780441172719
curl '${base}/v1/search?mode=vibe&amp;q=cozy+fantasy+with+found+family'</code></pre>
  <table>
    <tr><td>GET /v1/search?q=</td><td>Typo-tolerant search over titles and authors. Filters: <code>subject</code>, <code>author</code>, <code>year_from</code>, <code>year_to</code>. No <code>q</code> = most popular.</td></tr>
    <tr><td>GET /v1/search?mode=vibe&amp;q=</td><td>Semantic search: describe the book you want, get books by meaning.</td></tr>
    <tr><td>GET /v1/isbn/{isbn}</td><td>ISBN-10 or ISBN-13 → the exact edition and its book.</td></tr>
    <tr><td>GET /v1/works/{id}</td><td>A book: description, authors, series, awards, subjects, characters, places, ratings.</td></tr>
    <tr><td>GET /v1/works/{id}/editions</td><td>Every printing, with ISBNs, publishers, formats and languages (<code>?language=eng</code>).</td></tr>
    <tr><td>GET /v1/works/{id}/similar</td><td>More like this.</td></tr>
    <tr><td>GET /v1/authors?q=</td><td>Author search; <code>/v1/authors/{id}</code> and <code>/v1/authors/{id}/works</code>.</td></tr>
    <tr><td>GET /v1/subjects?q=</td><td>Subjects and genres with book counts.</td></tr>
  </table>
  <p style="color:var(--muted);font-size:.9rem;margin-top:12px">Free with fair-use rate limits: 120 requests/min per IP (30/min for vibe search). Building something bigger? Get in touch.</p>

  <h2>Why this exists</h2>
  <div class="why">
    <p><strong>Goodreads closed its API in 2020.</strong> Amazon stopped issuing keys, and every hobby app, Discord bot and reading tracker built on it broke. Your reading data has been stuck in a walled garden since.</p>
    <p><strong>Movies have TMDB. Books had nothing like it.</strong> Open Library has the data but is hard to build on. Google Books is inconsistent. ISBNdb is paid. TBDB cleans up the open data and puts a fast, simple API in front of it.</p>
    <p><strong>Built for agents too.</strong> Agents can now read and recommend books, but only if they have somewhere to look. The MCP server gives them that.</p>
    <p><strong>Next:</strong> the full catalog (40M+ editions), your own shelves and ratings with one-click Goodreads import, and OAuth so any app can use them, with your permission.</p>
  </div>

  <footer>
    Book data from <a href="https://openlibrary.org">Open Library</a> (CC0), cleaned up and deduplicated by TBDB. Covers via the Open Library Covers API. Vibe search uses <a href="https://huggingface.co/BAAI/bge-small-en-v1.5">bge-small</a> embeddings, served by shoal, a turbopuffer-compatible search engine.
    ${repo ? `Open source: <a href="${repo}">${repo.replace(/^https?:\/\//, "")}</a>.` : ""}
  </footer>
</main>

<script>
const BASE = ${JSON.stringify(baseUrl)};
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const EXAMPLES = {
  keyword: ["harry poter", "project hail mary", "9780441172719", "ursula le guin", "the name of the wind"],
  vibe: ["cozy fantasy with found family", "hard sci-fi about first contact", "funny nonfiction about science", "a book about grief that will make me cry", "epic fantasy with a magic system based on metals"],
};
let mode = "keyword";

function setMode(m) {
  mode = m;
  document.querySelectorAll(".modes button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === m)));
  $("q").placeholder = EXAMPLES[m][0];
  $("chips").innerHTML = EXAMPLES[m].map((e) => '<button type="button">' + esc(e) + "</button>").join("");
}

const isIsbn = (s) => /^[0-9Xx\\-\\s]{10,17}$/.test(s) && s.replace(/[^0-9Xx]/g, "").length >= 10;

function card(w, extra) {
  const authors = (w.authors || []).map((a) => a.name).slice(0, 2).join(", ");
  const cover = w.cover ? '<img loading="lazy" alt="" src="' + esc(w.cover.medium) + '">' : esc(w.title);
  const bits = [w.first_publish_year, w.rating && w.rating.average ? "★ " + w.rating.average : null].filter(Boolean).join(" · ");
  return '<a class="book" target="_blank" rel="noopener" href="' + BASE + "/v1/works/" + w.id + '">' +
    '<div class="cover">' + cover + "</div>" +
    '<div class="t">' + esc(w.title) + "</div>" +
    '<div class="a">' + esc(authors) + "</div>" +
    '<div class="m">' + esc(bits) + (extra || "") + "</div></a>";
}

async function run(q) {
  q = q.trim();
  if (!q) return;
  $("q").value = q;
  let path;
  if (mode === "keyword" && isIsbn(q)) path = "/v1/isbn/" + encodeURIComponent(q.replace(/[^0-9Xx]/g, ""));
  else path = "/v1/search?" + new URLSearchParams(mode === "vibe" ? { mode: "vibe", q, limit: "12" } : { q, limit: "12" });
  history.replaceState(null, "", "?" + new URLSearchParams(mode === "vibe" ? { mode, q } : { q }));
  $("status").innerHTML = "Searching…";
  const t = performance.now();
  try {
    const res = await fetch(BASE + path);
    const ms = Math.round(performance.now() - t);
    const data = await res.json();
    const link = ' · <a target="_blank" rel="noopener" href="' + BASE + path + '">GET ' + esc(path) + "</a>";
    if (!res.ok) {
      $("status").innerHTML = esc(data.error ? data.error.message : "Error") + link;
      $("results").innerHTML = "";
      return;
    }
    const works = data.results ? data.results : data.work ? [data.work] : [];
    $("status").innerHTML = (works.length ? works.length + " results in " + ms + " ms" : "No results") + link;
    $("results").innerHTML = works.map((w) => card(w, w.match != null ? ' · <span class="match">' + Math.round(w.match * 100) + "% match</span>" : "")).join("");
  } catch (e) {
    $("status").textContent = "Network error: " + e.message;
  }
}

document.querySelectorAll(".modes button").forEach((b) => b.addEventListener("click", () => { setMode(b.dataset.mode); $("results").innerHTML = ""; $("status").textContent = ""; $("q").focus(); }));
$("chips").addEventListener("click", (e) => { if (e.target.tagName === "BUTTON") run(e.target.textContent); });
$("f").addEventListener("submit", (e) => { e.preventDefault(); run($("q").value || $("q").placeholder); });
const initial = new URLSearchParams(location.search);
setMode(initial.get("mode") === "vibe" ? "vibe" : "keyword");
if (initial.get("q")) run(initial.get("q"));
</script>
</body>
</html>`;
}
