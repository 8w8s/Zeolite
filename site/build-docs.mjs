import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { Marked } from "marked";
import hljs from "highlight.js";

// Inline SVG: icon fonts fail to literal words ("home", "me") when the font CDN is blocked.
const icon = (name, slot) =>
  fs
    .readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), `node_modules/@material-symbols/svg-400/rounded/${name}.svg`), "utf8")
    .replace("<svg", `<svg class="ic" aria-hidden="true" fill="currentColor"${slot ? ` slot="${slot}"` : ""}`);

const SITE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SITE_DIR, "..");
const DOCS_DIR = path.join(ROOT, "docs");
const DIST_DIR = path.join(SITE_DIR, "dist");
const CHECK_ONLY = process.argv.includes("--check-only");
const BASE = (process.env.BASE_PATH || "/").replace(/\/?$/, "/");

const nav = JSON.parse(fs.readFileSync(path.join(SITE_DIR, "nav.json"), "utf8"));
const flatDocs = nav.sections.flatMap((sec) =>
  sec.docs.map((d) => ({ ...d, sectionId: sec.id, sectionLabel: sec.label, sectionIcon: sec.icon }))
);
const slugSet = new Set(flatDocs.map((d) => d.slug));

const actualMd = fs
  .readdirSync(DOCS_DIR)
  .filter((f) => f.endsWith(".md"))
  .map((f) => f.slice(0, -3))
  .sort();

const errors = [];
for (const slug of actualMd) {
  if (!slugSet.has(slug)) errors.push(`Unmapped doc in docs/: ${slug}.md`);
}
for (const d of flatDocs) {
  const fullPath = path.join(DOCS_DIR, `${d.slug}.md`);
  if (!fs.existsSync(fullPath)) {
    errors.push(`Missing doc referenced in nav.json: docs/${d.slug}.md`);
    continue;
  }
  const raw = fs.readFileSync(fullPath, "utf8");
  if (raw.includes("\u2014")) errors.push(`Em dash found in docs/${d.slug}.md`);
  for (const m of raw.matchAll(/\]\(([^)]+\.md)(#[^)]+)?\)/g)) {
    const target = path.basename(m[1], ".md");
    if (!slugSet.has(target) && m[1] !== "LICENSE") {
      errors.push(`Broken markdown link in docs/${d.slug}.md -> ${m[1]}`);
    }
  }
}

if (errors.length) {
  console.error("Wiki doc check failed:\n" + errors.map((e) => "  - " + e).join("\n"));
  process.exit(1);
}
console.log(`Checked ${flatDocs.length} docs: all mapped, zero em dashes, zero broken links.`);
if (CHECK_ONLY) process.exit(0);

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function slugify(text) {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function renderCodeBlock(text, lang) {
  const language = lang && hljs.getLanguage(lang) ? lang : null;
  const highlighted = language
    ? hljs.highlight(text, { language }).value
    : escapeHtml(text);
  const label = escapeHtml(language || lang || "text");
  return `<div class="code-block">
    <div class="code-block-header">
      <span>${label}</span>
      <m3e-icon-button class="code-copy-btn" aria-label="Copy code">
        ${icon("content_copy")}
      </m3e-icon-button>
    </div>
    <pre tabindex="0"><code class="hljs">${highlighted}</code></pre>
  </div>\n`;
}

function renderMarkdown(raw) {
  const headings = [];
  const usedIds = new Map();
  const renderer = {
    heading({ tokens, depth }) {
      const html = this.parser.parseInline(tokens);
      const plain = html.replace(/<[^>]+>/g, "");
      let id = slugify(plain) || "section";
      const count = usedIds.get(id) || 0;
      usedIds.set(id, count + 1);
      if (count > 0) id = `${id}-${count}`;
      if (depth === 2 || depth === 3) headings.push({ depth, id, text: plain });
      return `<h${depth} id="${id}"${depth === 1 ? " m3e-toc-ignore" : ""}>${html}</h${depth}>\n`;
    },
    code({ text, lang }) {
      return renderCodeBlock(text, lang);
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      let url = href || "";
      const mdMatch = url.match(/^(?:\.\/|docs\/)?([a-z0-9-]+)\.md(#.*)?$/i);
      if (mdMatch && slugSet.has(mdMatch[1])) {
        url = `${BASE}docs/${mdMatch[1]}/${mdMatch[2] || ""}`;
      }
      if (url.startsWith("../")) url = `${nav.site.repoUrl}/blob/a9795168de581ceeb639d4d4f8ef241f83f82d0f/${url.slice(3)}`;
      const isExternal = /^https?:\/\//i.test(url);
      const attrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : "";
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${escapeHtml(url)}"${titleAttr}${attrs}>${text}</a>`;
    },
    table(token) {
      const cells = (row) => row.map((c) => this.parser.parseInline(c.tokens));
      const header = cells(token.header);
      const labels = header.map((h) => escapeHtml(h.replace(/<[^>]+>/g, "")));
      const body = token.rows
        .map((row) => {
          const tds = cells(row).map((h, i) => {
            const status = /^(supported|partial|not supported)$/i.test(h) ? h.toLowerCase().replace(" ", "-") : "";
            return `<td data-label="${labels[i]}">${status ? `<span class="status ${status}">${h}</span>` : h}</td>`;
          });
          return `<tr>${tds.join("")}</tr>`;
        })
        .join("");
      return `<div class="table-wrap" tabindex="0" role="region" aria-label="Table: ${labels.join(", ")}"><table><thead><tr>${header.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>\n`;
    }
  };

  const marked = new Marked({ gfm: true, breaks: false });
  marked.use({ renderer });
  return { html: marked.parse(raw), headings };
}

const site = nav.site;
const href = (slug) => `${BASE}docs/${slug}/`;
const first = (id) => nav.sections.find((s) => s.id === id).docs[0].slug;

const renderNav = (active) =>
  `<m3e-nav-menu>${nav.sections
    .map(
      (sec) => `<m3e-nav-menu-item-group><span slot="label">${escapeHtml(sec.label)}</span>${sec.docs
        .map(
          (d) =>
            `<m3e-nav-menu-item href="${href(d.slug)}"${d.slug === active ? " selected" : ""}><span slot="label">${escapeHtml(d.title)}</span></m3e-nav-menu-item>`
        )
        .join("")}</m3e-nav-menu-item-group>`
    )
    .join("")}</m3e-nav-menu>`;

function renderShell({ title, description, body, active = null }) {
  return `<!doctype html>
<html lang="en" data-base="${escapeHtml(BASE)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${escapeHtml(title)} | ${site.title} docs</title>
  <meta name="description" content="${escapeHtml(description)}">
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Cpath fill='%238A5300' d='M16 1 29 8.5v15L16 31 3 23.500v-15z'/%3E%3Ccircle cx='16' cy='16' r='6' fill='%23fff'/%3E%3C/svg%3E">
  <link rel="stylesheet" href="${BASE}assets/wiki.css">
  <script type="module" src="${BASE}assets/wiki.js"></script>
</head>
<body>
<m3e-theme id="theme" color="${site.seedColor}" scheme="auto" motion="expressive">
  <header class="top">
    <a class="skip" href="#content">Skip to content</a>
    <m3e-icon-button id="nav-toggle" aria-label="Navigation" aria-expanded="false">${icon("menu")}</m3e-icon-button>
    <a class="brand" href="${BASE}"><m3e-shape name="hexagon" aria-hidden="true"></m3e-shape><span>Zeolite</span><small>${site.version}</small></a>
    <m3e-search-view id="search" mode="auto">
      <input slot="input" id="q" type="search" placeholder="Search the docs" aria-label="Search the docs" autocomplete="off">
      <div id="results"></div>
    </m3e-search-view>
    <m3e-icon-button id="search-open" aria-label="Search">${icon("search")}</m3e-icon-button>
    <m3e-icon-button id="scheme" aria-label="Color theme"><span data-when="auto">${icon("contrast")}</span><span data-when="light">${icon("light_mode")}</span><span data-when="dark">${icon("dark_mode")}</span></m3e-icon-button>
    <m3e-button class="gh" variant="tonal" href="${site.repoUrl}">GitHub</m3e-button>
  </header>
  <m3e-drawer-container id="drawer">
    <nav slot="start" class="side" aria-label="Documentation">${renderNav(active)}</nav>
    <div class="frame"><div class="scroll" id="scroll">${body}</div></div>
  </m3e-drawer-container>
</m3e-theme>
</body>
</html>`;
}

const stale = `<m3e-callout variant="outlined" class="stale" aria-label="Outdated page warning">
  <span slot="label">Outdated transport details</span>
  Written ${site.snapshot}.
  Zeolite has since become Menura-only and dropped libcurl and WISP mode. Where this page mentions Wisp or libcurl, trust <a href="${site.repoUrl}">the source</a>.
</m3e-callout>`;

// Home. Facts in this block were checked against main; the per-page docs carry the snapshot warning.
const steps = [
  ["circle", "Your host asks for a URL", "The embedding app creates a route and configures the engine over a host-owned control channel."],
  ["4-sided-cookie", "The service worker catches it", "It resolves the real origin from an opaque route token and applies interception and compatibility rules."],
  ["pentagon", "It leaves through Menura", "A relay connection carries the request. The reference server blocks private and loopback destinations."],
  ["7-sided-cookie", "State stays per site", "Cookies, storage and postMessage origins are kept apart for each proxied site, in software."],
  ["12-sided-cookie", "Only what must change is rewritten", "HTML, CSS and JavaScript go through Rust/WASM rewriters where native behaviour falls short. Media streams through untouched."]
];

const matrix = fs.readFileSync(path.join(DOCS_DIR, "matrix.md"), "utf8");
const counts = ["supported", "partial", "not supported"].map((s) => [s, (matrix.match(new RegExp(`\\| ${s} \\|`, "gi")) || []).length]);
const total = counts.reduce((n, [, c]) => n + c, 0);
if (!total) throw new Error("matrix.md: no status rows found");

const quickStart = `cd app && npm install && npm run build
cd .. && cargo run -p zeolite-server -- \\
  --port 6002 --static app/dist`;

const landing = `<main id="content" class="home">
  <section class="intro">
    <h1>A proxy engine that<br>leaves the web <em>alone.</em></h1>
    <p>Zeolite runs inside your browser app. It intercepts, isolates and routes each site, and rewrites code only where the browser would otherwise give the proxy away.</p>
    <div class="actions">
      <m3e-button variant="filled" size="medium" href="${href("integration-guide")}">Embed it</m3e-button>
      <m3e-button variant="outlined" size="medium" href="${href("limitations")}">What doesn't work</m3e-button>
    </div>
    <p class="caveat">Experimental software. APIs and wire formats change without notice.</p>
  </section>

  <section class="path" aria-labelledby="path-h">
    <h2 id="path-h">One request, start to finish</h2>
    <ol>${steps
      .map(([shape, t, d], i) => `<li><m3e-shape name="${shape}" aria-hidden="true"><b>${i + 1}</b></m3e-shape><div><h3>${t}</h3><p>${d}</p></div></li>`)
      .join("")}</ol>
  </section>

  <section class="tally" aria-labelledby="tally-h">
    <h2 id="tally-h">${total} features, graded honestly</h2>
    <div class="bar" aria-hidden="true">${counts.map(([s, c]) => `<i class="${s.replace(" ", "-")}" style="flex:${c}"></i>`).join("")}</div>
    <ul>${counts.map(([s, c]) => `<li class="${s.replace(" ", "-")}"><b>${c}</b> ${s}</li>`).join("")}</ul>
    <p>Counted from the <a href="${href("matrix")}">support matrix</a> as of ${site.snapshot}.</p>
  </section>

  <section class="run" aria-labelledby="run-h">
    <h2 id="run-h">Run it locally</h2>
    ${renderCodeBlock(quickStart, "bash")}
  </section>

  <section class="index" aria-labelledby="index-h">
    <h2 id="index-h">All ${flatDocs.length} pages</h2>
    ${nav.sections
      .map(
        (sec) => `<div class="group"><div><h3>${escapeHtml(sec.label)}</h3><p>${escapeHtml(sec.description)}</p></div>
      <ul>${sec.docs.map((d) => `<li><a href="${href(d.slug)}"><span>${escapeHtml(d.title)}</span><small>${escapeHtml(d.summary)}</small></a></li>`).join("")}</ul></div>`
      )
      .join("")}
  </section>
  <footer><a href="${site.repoUrl}">github.com/8w8s/Zeolite</a><span>AGPL-3.0-only</span></footer>
</main>`;

fs.mkdirSync(DIST_DIR, { recursive: true });
fs.writeFileSync(path.join(DIST_DIR, "index.html"), renderShell({ title: "Home", description: site.tagline, body: landing }));

const searchIndex = [];
flatDocs.forEach((doc, i) => {
  const prev = flatDocs[i - 1];
  const next = flatDocs[i + 1];
  const raw = fs.readFileSync(path.join(DOCS_DIR, `${doc.slug}.md`), "utf8");
  const { html, headings } = renderMarkdown(raw);
  searchIndex.push({
    slug: doc.slug,
    title: doc.title,
    section: doc.sectionLabel,
    summary: doc.summary,
    headings: headings.map((h) => h.text).join(" "),
    text: raw.replace(/[#>*`|[\]()]/g, " ").replace(/\s+/g, " ")
  });
  const page = (d, dir) =>
    d ? `<a class="${dir}" href="${href(d.slug)}"><small>${dir === "prev" ? "Previous" : "Next"}</small>${escapeHtml(d.title)}</a>` : "<span></span>";
  const body = `<div class="doc">
    <main id="content">
      <p class="crumb">${escapeHtml(doc.sectionLabel)}</p>
      ${stale}
      <article id="article" class="prose">${html}</article>
      <nav class="pager" aria-label="Pagination">${page(prev, "prev")}${page(next, "next")}</nav>
    </main>
    ${headings.length > 1 ? `<aside aria-label="Table of contents"><m3e-toc for="article" max-depth="3"><span slot="title">On this page</span></m3e-toc></aside>` : ""}
  </div>`;
  const out = path.join(DIST_DIR, "docs", doc.slug);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "index.html"), renderShell({ title: doc.title, description: doc.summary, body, active: doc.slug }));
});

fs.writeFileSync(path.join(DIST_DIR, "search-index.json"), JSON.stringify(searchIndex));
fs.writeFileSync(path.join(DIST_DIR, ".nojekyll"), "");

// Self-check: every internal link and #anchor in the output must resolve.
const pages = ["index.html", ...flatDocs.map((d) => `docs/${d.slug}/index.html`)];
const ids = new Map(pages.map((p) => [p, new Set([...fs.readFileSync(path.join(DIST_DIR, p), "utf8").matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]))]));
const broken = [];
for (const p of pages) {
  for (const [, url] of fs.readFileSync(path.join(DIST_DIR, p), "utf8").matchAll(/<(?:a|m3e-button|m3e-nav-menu-item)\b[^>]*?\shref="([^"]*)"/g)) {
    if (/^(https?:|mailto:)/.test(url)) continue;
    const [file, hash] = url.split("#");
    const target = !file ? p : file.startsWith(BASE) ? path.posix.join(file.slice(BASE.length), "index.html") : null;
    if (!target || !ids.has(target) || (hash && !ids.get(target).has(hash))) broken.push(`${p} -> ${url}`);
  }
}
if (broken.length) {
  console.error("Broken links:\n  " + broken.join("\n  "));
  process.exit(1);
}
console.log(`Built ${pages.length} pages, links OK (BASE=${BASE}).`);
