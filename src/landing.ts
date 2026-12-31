/**
 * The page served at / for browsers. Self-contained apart from the Inter webfont and
 * Open Library covers. The search box calls the public API directly.
 */

type Stats = { works: number; editions: number; authors: number; isbns: number; subjects: number };

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

const fmt = (n: number) => n.toLocaleString("en-US");
const approx = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2).replace(/0$/, "")} million` : `${Math.floor(n / 1000)},000`;

export function landingPage({ baseUrl, stats, repoUrl }: { baseUrl: string; stats: Stats; repoUrl: string | null }) {
  const base = esc(baseUrl);
  const mcpUrl = `${base}/mcp`;
  const repo = repoUrl ? esc(repoUrl) : null;
  const description = `Search ${approx(stats.works)} books and ${approx(stats.editions)} editions by title, author, ISBN or description. Free REST API and MCP server.`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TBDB · The open book API</title>
<meta name="description" content="${esc(description)}">
<meta property="og:title" content="TBDB: the open book API Goodreads never gave you">
<meta property="og:description" content="${esc(description)}">
<meta property="og:type" content="website">
<meta property="og:url" content="${base}/">
<meta name="twitter:card" content="summary">
<meta name="color-scheme" content="light dark">
<link rel="preconnect" href="https://rsms.me">
<link rel="stylesheet" href="https://rsms.me/inter/inter.css">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='7' fill='%23111'/><path d='M9 9h14v3h-5.5v12h-3V12H9z' fill='%23fff'/></svg>">
<style>
  :root {
    --bg: #ffffff; --bg-subtle: #fafafa; --fg: #0a0a0a; --fg-2: #525252; --fg-3: #8a8a8a;
    --line: #ebebeb; --line-2: #dedede; --code-bg: #f6f6f6; --focus: #0a0a0a;
    --sans: "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  }
  @supports (font-variation-settings: normal) { :root { --sans: "InterVariable", "Inter", ui-sans-serif, system-ui, sans-serif; } }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0a0a0a; --bg-subtle: #111111; --fg: #ededed; --fg-2: #a1a1a1; --fg-3: #6e6e6e;
            --line: #1f1f1f; --line-2: #2e2e2e; --code-bg: #141414; --focus: #ededed; }
  }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.6 var(--sans);
         font-feature-settings: "cv11", "ss01", "ss03"; -webkit-font-smoothing: antialiased; }
  a { color: inherit; text-decoration: underline; text-decoration-color: var(--line-2); text-underline-offset: 3px; }
  a:hover { text-decoration-color: var(--fg-3); }
  code, pre { font-family: var(--mono); font-size: 13px; }
  :not(pre) > code { background: var(--code-bg); border: 1px solid var(--line); padding: 1px 5px; border-radius: 4px; }

  .wrap { max-width: 1040px; margin: 0 auto; padding: 0 24px; }
  header.top { border-bottom: 1px solid var(--line); }
  header.top .wrap { display: flex; align-items: center; justify-content: space-between; height: 56px; }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 600; letter-spacing: -0.01em; text-decoration: none; }
  .brand i { width: 22px; height: 22px; border-radius: 5px; background: var(--fg); display: inline-grid; place-items: center; }
  .brand i::after { content: "T"; color: var(--bg); font: 700 13px var(--sans); font-style: normal; }
  nav { display: flex; gap: 22px; font-size: 14px; color: var(--fg-2); }
  nav a { text-decoration: none; }
  nav a:hover { color: var(--fg); }

  .hero { padding: 72px 0 40px; }
  h1 { font-size: clamp(34px, 5.2vw, 52px); line-height: 1.05; letter-spacing: -0.028em; font-weight: 650; margin: 0; max-width: 760px; }
  .sub { font-size: 17px; color: var(--fg-2); max-width: 600px; margin: 20px 0 0; letter-spacing: -0.005em; }
  .facts { display: flex; flex-wrap: wrap; gap: 8px 28px; margin-top: 28px; font-size: 13px; color: var(--fg-3); }
  .facts b { color: var(--fg); font-weight: 550; font-variant-numeric: tabular-nums; margin-right: 5px; }

  .panel { border: 1px solid var(--line); border-radius: 12px; background: var(--bg); }
  .search { padding: 16px; }
  .tabs { display: flex; gap: 4px; margin-bottom: 12px; }
  .tabs button { font: 500 13px var(--sans); color: var(--fg-2); background: none; border: 1px solid transparent; border-radius: 6px; padding: 5px 10px; cursor: pointer; }
  .tabs button:hover { color: var(--fg); }
  .tabs button[aria-pressed="true"] { color: var(--fg); background: var(--bg-subtle); border-color: var(--line); }
  form { display: flex; gap: 8px; }
  input[type=search] { flex: 1; min-width: 0; font: 15px var(--sans); color: var(--fg); background: var(--bg); padding: 10px 12px; border: 1px solid var(--line-2); border-radius: 8px; }
  input[type=search]::placeholder { color: var(--fg-3); }
  input[type=search]:focus { outline: none; border-color: var(--focus); box-shadow: 0 0 0 3px color-mix(in srgb, var(--focus) 12%, transparent); }
  form button { font: 500 14px var(--sans); color: var(--bg); background: var(--fg); border: 0; border-radius: 8px; padding: 0 16px; cursor: pointer; }
  form button:hover { opacity: .88; }
  .examples { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 12px; font-size: 13px; color: var(--fg-3); }
  .examples button { font: 13px var(--sans); color: var(--fg-2); background: var(--bg-subtle); border: 1px solid var(--line); border-radius: 6px; padding: 3px 8px; cursor: pointer; }
  .examples button:hover { color: var(--fg); border-color: var(--line-2); }
  .status { display: flex; justify-content: space-between; gap: 16px; font-size: 12px; color: var(--fg-3); margin-top: 16px; min-height: 18px; }
  .status span { flex-shrink: 0; }
  .status a { min-width: 0; font-family: var(--mono); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .results { display: grid; grid-template-columns: repeat(auto-fill, minmax(132px, 1fr)); gap: 20px 16px; margin-top: 12px; }
  .results:empty { display: none; }
  .book { text-decoration: none; display: block; min-width: 0; }
  .cover { aspect-ratio: 2 / 3; border-radius: 4px; overflow: hidden; background: var(--bg-subtle); border: 1px solid var(--line); display: grid; place-items: center; padding: 10px; text-align: center; font-size: 12px; color: var(--fg-3); }
  .cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .cover.has-img { padding: 0; }
  .book:hover .cover { border-color: var(--line-2); }
  .book .t { font-size: 13px; font-weight: 550; line-height: 1.35; margin-top: 8px; letter-spacing: -0.005em; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .book .a { font-size: 12px; color: var(--fg-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .book .m { font-size: 12px; color: var(--fg-3); font-variant-numeric: tabular-nums; }

  section.block { padding: 72px 0 0; }
  .label { font-size: 12px; font-weight: 500; color: var(--fg-3); text-transform: uppercase; letter-spacing: .06em; margin: 0 0 10px; }
  h2 { font-size: 26px; line-height: 1.2; letter-spacing: -0.025em; font-weight: 600; margin: 0 0 10px; }
  .lead { color: var(--fg-2); max-width: 640px; margin: 0 0 24px; }
  .cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; }
  .snippet { padding: 16px 18px; }
  .snippet h3 { font-size: 14px; font-weight: 550; margin: 0 0 4px; }
  .snippet p { font-size: 13px; color: var(--fg-2); margin: 0 0 12px; }
  pre { margin: 0; background: var(--code-bg); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; overflow-x: auto; line-height: 1.6; color: var(--fg); }
  .copy-row { position: relative; }
  .copy-row pre { padding-right: 68px; }
  .copy-row pre.wrap-code { white-space: pre-wrap; overflow-wrap: anywhere; }
  .snippet h3 + p + .copy-row + h3 { margin-top: 18px; }
  .copy { position: absolute; top: 7px; right: 7px; font: 500 11px var(--sans); color: var(--fg-2); background: var(--bg); border: 1px solid var(--line-2); border-radius: 5px; padding: 3px 7px; cursor: pointer; }
  .copy:hover { color: var(--fg); }

  table { width: 100%; border-collapse: collapse; font-size: 14px; margin-top: 20px; }
  th { text-align: left; font-size: 12px; font-weight: 500; color: var(--fg-3); padding: 0 12px 8px 0; border-bottom: 1px solid var(--line); }
  td { padding: 11px 12px 11px 0; border-bottom: 1px solid var(--line); vertical-align: top; color: var(--fg-2); }
  td:first-child { width: 38%; white-space: nowrap; font-family: var(--mono); font-size: 12.5px; color: var(--fg); }
  td:first-child span { color: var(--fg-3); margin-right: 8px; }
  .note { font-size: 13px; color: var(--fg-3); margin-top: 14px; }

  .about { display: grid; grid-template-columns: 1fr 1fr; gap: 40px; }
  .about p { color: var(--fg-2); margin: 0 0 14px; }
  .about p b { color: var(--fg); font-weight: 550; }
  .about ul { margin: 0; padding: 0; list-style: none; }
  .about li { padding: 10px 0; border-bottom: 1px solid var(--line); color: var(--fg-2); font-size: 14px; }
  .about li:first-child { border-top: 1px solid var(--line); }
  .about li b { color: var(--fg); font-weight: 550; }
  main, .panel, .search, form, .cols > * { min-width: 0; }
  @media (max-width: 760px) { .hero { padding-top: 48px; } .facts { gap: 6px 18px; } .about { grid-template-columns: 1fr; gap: 8px; } td:first-child { white-space: normal; } nav a:not(:last-child) { display: none; } }

  footer { margin-top: 88px; border-top: 1px solid var(--line); }
  footer .wrap { padding-top: 24px; padding-bottom: 40px; font-size: 13px; color: var(--fg-3); display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px; }
</style>
</head>
<body>
<header class="top">
  <div class="wrap">
    <a class="brand" href="/"><i></i>TBDB</a>
    <nav>
      <a href="#mcp">MCP</a>
      <a href="#api">API</a>
      <a href="#about">About</a>
      ${repo ? `<a href="${repo}">GitHub</a>` : ""}
    </nav>
  </div>
</header>

<main class="wrap">
  <section class="hero">
    <h1>The open book API Goodreads never gave you.</h1>
    <p class="sub">IMDb for books, free and open source. Look up any book by title, author, ISBN or a plain description, over a REST API or from any MCP client.</p>
    <div class="facts">
      <span><b>${fmt(stats.works)}</b>books</span>
      <span><b>${fmt(stats.editions)}</b>editions</span>
      <span><b>${fmt(stats.isbns)}</b>ISBNs</span>
      <span><b>${fmt(stats.authors)}</b>authors</span>
    </div>
  </section>

  <section class="panel search" aria-label="Search">
    <div class="tabs" role="group" aria-label="Search mode">
      <button type="button" data-mode="keyword" aria-pressed="true">Title, author or ISBN</button>
      <button type="button" data-mode="semantic" aria-pressed="false">Semantic search</button>
    </div>
    <form id="f">
      <input id="q" type="search" autocomplete="off" spellcheck="false" aria-label="Search books">
      <button>Search</button>
    </form>
    <div class="examples" id="examples"></div>
    <div class="status"><span id="count"></span><a id="req" target="_blank" rel="noopener"></a></div>
    <div class="results" id="results"></div>
  </section>

  <section class="block" id="mcp">
    <p class="label">MCP</p>
    <h2>Connect an AI agent</h2>
    <p class="lead">The MCP server exposes search, ISBN lookup, editions, authors, similar books and semantic search as tools. Endpoint: <code>${mcpUrl}</code></p>
    <div class="cols">
      <div class="panel snippet">
        <h3>Claude Code</h3>
        <p>Run once in a terminal.</p>
        <div class="copy-row"><pre class="wrap-code"><code>claude mcp add --transport http tbdb ${mcpUrl}</code></pre><button class="copy" type="button">Copy</button></div>
        <h3>Claude.ai and Claude Desktop</h3>
        <p>Settings → Connectors → Add custom connector, then paste the endpoint.</p>
        <div class="copy-row"><pre><code>${mcpUrl}</code></pre><button class="copy" type="button">Copy</button></div>
      </div>
      <div class="panel snippet">
        <h3>Cursor, Windsurf and other clients</h3>
        <p>Add this to your MCP config.</p>
        <div class="copy-row"><pre><code>{
  "mcpServers": {
    "tbdb": { "url": "${mcpUrl}" }
  }
}</code></pre><button class="copy" type="button">Copy</button></div>
      </div>
    </div>
  </section>

  <section class="block" id="api">
    <p class="label">REST API</p>
    <h2>Plain JSON over HTTPS</h2>
    <p class="lead">No key required. Every <code>{id}</code> accepts a TBDB id such as <code>893414</code> or an Open Library key such as <code>OL893414W</code>. IDs don't change between data updates.</p>
    <div class="copy-row"><pre><code>curl '${base}/v1/search?q=project+hail+mary'
curl '${base}/v1/isbn/9780441172719'
curl '${base}/v1/search?mode=semantic&amp;q=cozy+fantasy+with+found+family'</code></pre><button class="copy" type="button">Copy</button></div>
    <table>
      <thead><tr><th>Endpoint</th><th>Returns</th></tr></thead>
      <tbody>
        <tr><td><span>GET</span>/v1/search?q=</td><td>Books matching a title or author, typos included. Filter with <code>subject</code>, <code>author</code>, <code>year_from</code>, <code>year_to</code>.</td></tr>
        <tr><td><span>GET</span>/v1/search?mode=semantic&amp;q=</td><td>Books matching a description, ranked by meaning.</td></tr>
        <tr><td><span>GET</span>/v1/isbn/{isbn}</td><td>The edition for an ISBN-10 or ISBN-13, and its book.</td></tr>
        <tr><td><span>GET</span>/v1/works/{id}</td><td>Description, authors, series, awards, subjects, characters, places and ratings.</td></tr>
        <tr><td><span>GET</span>/v1/works/{id}/editions</td><td>Editions with ISBNs, publishers, formats and languages.</td></tr>
        <tr><td><span>GET</span>/v1/works/{id}/similar</td><td>Books similar to this one.</td></tr>
        <tr><td><span>GET</span>/v1/authors?q=</td><td>Authors by name. Also <code>/v1/authors/{id}</code> and <code>/v1/authors/{id}/works</code>.</td></tr>
        <tr><td><span>GET</span>/v1/subjects?q=</td><td>Subjects and genres with book counts.</td></tr>
      </tbody>
    </table>
    <p class="note">Rate limits: 1,200 requests per minute per IP (20 a second), 60 per minute for semantic search. Building something bigger? <a href="https://x.com/awesamarth_">Get in touch</a>.</p>
  </section>

  <section class="block" id="about">
    <p class="label">About</p>
    <div class="about">
      <div>
        <h2>Open book data</h2>
        <p>Goodreads stopped issuing API keys in December 2020. Every hobby app, Discord bot and reading tracker built on it broke, and your reading data has been stuck in a walled garden since. TBDB is the open alternative: the Open Library catalog, cleaned up and deduplicated, behind a REST API and an MCP server.</p>
        <p><b>Built for agents too.</b> Agents can read and recommend books, but only if they have somewhere to look. The MCP server gives them that.</p>
        <p>The data is CC0. The code is MIT${repo ? ` and on <a href="${repo}">GitHub</a>` : ""}.</p>
      </div>
      <ul>
        <li><b>Now:</b> the ${approx(stats.works)} most-read books on Open Library, with all their editions.</li>
        <li><b>Next:</b> the full catalog of more than 40 million editions.</li>
        <li><b>Then:</b> shelves and ratings with Goodreads import, and OAuth so other apps can read them with your permission.</li>
      </ul>
    </div>
  </section>
</main>

<footer>
  <div class="wrap">
    <span>Data from <a href="https://openlibrary.org">Open Library</a> (CC0) and the <a href="https://www.loc.gov">Library of Congress</a>. Covers from the Open Library Covers API.</span>
    <span>Semantic search runs on <a href="https://huggingface.co/BAAI/bge-small-en-v1.5">bge-small</a> embeddings.</span>
    <span>For agents: <a href="/llms.txt">llms.txt</a> · <a href="/openapi.json">OpenAPI</a> · <a href="/mcp/server-card">MCP server card</a></span>
  </div>
</footer>

<script>
const BASE = ${JSON.stringify(baseUrl)};
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const MODES = {
  keyword: { placeholder: "Search by title, author or ISBN", examples: ["harry poter", "project hail mary", "9780441172719", "ursula le guin"] },
  semantic: { placeholder: "Describe the book you want to read", examples: ["cozy fantasy with found family", "hard sci-fi about first contact", "funny nonfiction about science", "a heist crew in a fantasy city"] },
};
let mode = "keyword";

function setMode(m) {
  mode = m;
  document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === m)));
  $("q").placeholder = MODES[m].placeholder;
  $("examples").innerHTML = "Try " + MODES[m].examples.map((e) => '<button type="button">' + esc(e) + "</button>").join("");
}

const isIsbn = (s) => /^[0-9Xx\\-\\s]{10,17}$/.test(s) && s.replace(/[^0-9Xx]/g, "").length >= 10;

function card(w) {
  const authors = (w.authors || []).map((a) => a.name).slice(0, 2).join(", ");
  const cover = w.cover
    ? '<div class="cover has-img"><img loading="lazy" alt="" src="' + esc(w.cover.medium) + '"></div>'
    : '<div class="cover">' + esc(w.title) + "</div>";
  const meta = [w.first_publish_year, w.rating && w.rating.average ? w.rating.average.toFixed(1) + " avg" : null].filter(Boolean).join(" · ");
  return '<a class="book" target="_blank" rel="noopener" href="' + BASE + "/v1/works/" + w.id + '">' + cover +
    '<div class="t">' + esc(w.title) + '</div><div class="a">' + esc(authors) + '</div><div class="m">' + esc(meta) + "</div></a>";
}

async function run(q) {
  q = q.trim();
  if (!q) return;
  $("q").value = q;
  const path = mode === "keyword" && isIsbn(q)
    ? "/v1/isbn/" + encodeURIComponent(q.replace(/[^0-9Xx]/g, ""))
    : "/v1/search?" + new URLSearchParams(mode === "semantic" ? { mode: "semantic", q, limit: "12" } : { q, limit: "12" });
  history.replaceState(null, "", "?" + new URLSearchParams(mode === "semantic" ? { mode, q } : { q }));
  $("count").textContent = "Searching";
  $("req").textContent = "GET " + decodeURIComponent(path);
  $("req").href = BASE + path;
  const t = performance.now();
  try {
    const res = await fetch(BASE + path);
    const data = await res.json();
    const ms = Math.round(performance.now() - t);
    if (!res.ok) { $("count").textContent = data.error ? data.error.message : "Request failed"; $("results").innerHTML = ""; return; }
    const works = data.results ? data.results : data.work ? [data.work] : [];
    $("count").textContent = works.length ? works.length + (works.length === 1 ? " result" : " results") + " in " + ms + " ms" : "No results";
    $("results").innerHTML = works.map(card).join("");
  } catch (e) {
    $("count").textContent = "Network error";
  }
}

document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => { setMode(b.dataset.mode); $("results").innerHTML = ""; $("count").textContent = ""; $("req").textContent = ""; $("q").focus(); }));
$("examples").addEventListener("click", (e) => { if (e.target.tagName === "BUTTON") run(e.target.textContent); });
$("f").addEventListener("submit", (e) => { e.preventDefault(); run($("q").value); });
document.querySelectorAll(".copy").forEach((b) => b.addEventListener("click", async () => {
  await navigator.clipboard.writeText(b.previousElementSibling.textContent);
  b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1200);
}));
const initial = new URLSearchParams(location.search);
setMode(["semantic", "vibe"].includes(initial.get("mode") ?? "") ? "semantic" : "keyword"); // ?mode=vibe: old links
if (initial.get("q")) run(initial.get("q"));
</script>
</body>
</html>`;
}
