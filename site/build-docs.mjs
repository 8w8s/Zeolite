import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { Marked } from "marked";
import hljs from "highlight.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCS_DIR = path.join(ROOT, "docs");
const SITE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(SITE_DIR, "dist");
const CHECK_ONLY = process.argv.includes("--check-only");
const BASE = (process.env.BASE_PATH || "/").replace(/\/?$/, "/");

const nav = JSON.parse(fs.readFileSync(path.join(SITE_DIR, "nav.json"), "utf8"));
const flatDocs = nav.sections.flatMap((sec) =>
  sec.docs.map((d) => ({ ...d, sectionId: sec.id, sectionLabel: sec.label, sectionIcon: sec.icon }))
);
const slugSet = new Set(flatDocs.map((d) => d.slug));

// Self-check: ensure every docs/*.md is mapped and clean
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
      return `<h${depth} id="${id}">${html}</h${depth}>\n`;
    },
    code({ text, lang }) {
      const language = lang && hljs.getLanguage(lang) ? lang : null;
      const highlighted = language
        ? hljs.highlight(text, { language }).value
        : escapeHtml(text);
      const label = escapeHtml(language || lang || "text");
      return `<div class="code-block">
        <div class="code-block-header">
          <span>${label}</span>
          <m3e-icon-button class="code-copy-btn" aria-label="Copy code">
            <m3e-icon name="content_copy"></m3e-icon>
          </m3e-icon-button>
        </div>
        <pre><code class="hljs">${highlighted}</code></pre>
      </div>\n`;
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      let url = href || "";
      const mdMatch = url.match(/^(?:\.\/|docs\/)?([a-z0-9-]+)\.md(#.*)?$/i);
      if (mdMatch && slugSet.has(mdMatch[1])) {
        url = `${BASE}docs/${mdMatch[1]}/${mdMatch[2] || ""}`;
      }
      const isExternal = /^https?:\/\//i.test(url);
      const attrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : "";
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${escapeHtml(url)}"${titleAttr}${attrs}>${text}</a>`;
    },
    table(token) {
      const header = token.header
        .map((cell) => `<th>${this.parser.parseInline(cell.tokens)}</th>`)
        .join("");
      const body = token.rows
        .map(
          (row) =>
            `<tr>${row.map((cell) => `<td>${this.parser.parseInline(cell.tokens)}</td>`).join("")}</tr>`
        )
        .join("");
      return `<div class="table-wrap"><table><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table></div>\n`;
    }
  };

  const marked = new Marked({ gfm: true, breaks: false });
  marked.use({ renderer });
  return { html: marked.parse(raw), headings };
}

function renderSidebar(activeSlug) {
  return nav.sections
    .map(
      (sec) => `
      <div class="sidebar-group">
        <div class="sidebar-group-title">${escapeHtml(sec.label)}</div>
        ${sec.docs
          .map(
            (d) =>
              `<a class="sidebar-link${d.slug === activeSlug ? " active" : ""}" href="${BASE}docs/${d.slug}/">${escapeHtml(d.title)}</a>`
          )
          .join("\n")}
      </div>`
    )
    .join("\n");
}

function renderRail(activeSectionId) {
  return `
    <m3e-nav-rail aria-label="Documentation sections" mode="compact">
      <m3e-nav-item href="${BASE}"${!activeSectionId ? " selected" : ""}>
        <m3e-icon slot="icon" name="home"></m3e-icon>
        Home
      </m3e-nav-item>
      ${nav.sections
        .map(
          (sec) => `
        <m3e-nav-item href="${BASE}docs/${sec.docs[0].slug}/"${sec.id === activeSectionId ? " selected" : ""}>
          <m3e-icon slot="icon" name="${sec.icon}"></m3e-icon>
          ${escapeHtml(sec.label.split(" ")[0])}
        </m3e-nav-item>`
        )
        .join("\n")}
    </m3e-nav-rail>`;
}

function renderShell({ title, description, body, activeSlug = null, activeSectionId = null }) {
  const sidebarHtml = renderSidebar(activeSlug);
  return `<!doctype html>
<html lang="en" data-base="${escapeHtml(BASE)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} | ${escapeHtml(nav.site.title)}</title>
  <meta name="description" content="${escapeHtml(description)}" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet" />
  <link href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@20..48,400,0..1,0" rel="stylesheet" />
  <link rel="stylesheet" href="${BASE}assets/wiki.css" />
  <script type="module" src="${BASE}assets/wiki.js"></script>
</head>
<body>
  <m3e-theme id="wiki-theme" color="${nav.site.seedColor}" scheme="auto" contrast="standard" density="0" motion="expressive">
    <header class="topbar">
      <div class="topbar-left">
        <m3e-icon-button id="mobile-nav-btn" class="mobile-only" aria-label="Toggle navigation menu" aria-expanded="false">
          <m3e-icon name="menu"></m3e-icon>
        </m3e-icon-button>
        <a class="brand" href="${BASE}">
          <span class="brand-mark">Z</span>
          <span>Zeolite Wiki</span>
        </a>
      </div>
      <div class="topbar-right">
        <button class="search-trigger-btn" type="button" data-open-search aria-label="Search documentation">
          <m3e-icon name="search"></m3e-icon>
          <span>Search docs</span>
          <span class="search-kbd">/</span>
        </button>
        <m3e-icon-button aria-label="Appearance settings">
          <m3e-icon name="palette"></m3e-icon>
          <m3e-menu-trigger for="theme-menu"></m3e-menu-trigger>
        </m3e-icon-button>
        <m3e-menu id="theme-menu">
          <m3e-menu-item-group>
            <m3e-menu-item-radio data-set-scheme="auto">System theme</m3e-menu-item-radio>
            <m3e-menu-item-radio data-set-scheme="light">Light theme</m3e-menu-item-radio>
            <m3e-menu-item-radio data-set-scheme="dark">Dark theme</m3e-menu-item-radio>
          </m3e-menu-item-group>
          <m3e-divider></m3e-divider>
          <m3e-menu-item-group>
            <m3e-menu-item-radio data-set-contrast="standard">Standard contrast</m3e-menu-item-radio>
            <m3e-menu-item-radio data-set-contrast="medium">Medium contrast</m3e-menu-item-radio>
            <m3e-menu-item-radio data-set-contrast="high">High contrast</m3e-menu-item-radio>
          </m3e-menu-item-group>
          <m3e-divider></m3e-divider>
          <m3e-menu-item-group>
            <m3e-menu-item-radio data-set-density="0">Default density</m3e-menu-item-radio>
            <m3e-menu-item-radio data-set-density="-2">Compact density</m3e-menu-item-radio>
          </m3e-menu-item-group>
        </m3e-menu>
        <m3e-button variant="tonal" href="${nav.site.repoUrl}" target="_blank" rel="noopener noreferrer">
          GitHub
        </m3e-button>
      </div>
    </header>

    <div id="mobile-backdrop" class="mobile-backdrop"></div>
    <nav id="mobile-drawer" class="mobile-drawer" aria-label="Mobile documentation navigation">
      ${sidebarHtml}
    </nav>

    <div class="shell">
      <div class="rail-wrap">${renderRail(activeSectionId)}</div>
      ${body}
    </div>

    <m3e-dialog id="search-dialog" dismissible close-label="Close search">
      <span slot="header">Search Zeolite Wiki</span>
      <div class="search-input-wrap">
        <m3e-icon name="search"></m3e-icon>
        <input id="search-input" class="search-input" type="search" placeholder="Filter pages, APIs, flags, or concepts..." autocomplete="off" />
      </div>
      <div id="search-results" class="search-results"></div>
    </m3e-dialog>
  </m3e-theme>
</body>
</html>`;
}

// Render landing page
const tracksHtml = nav.sections
  .map(
    (sec) => `
    <m3e-card variant="outlined">
      <div class="track-card-body">
        <div class="track-header">
          <div class="track-icon"><m3e-icon name="${sec.icon}"></m3e-icon></div>
          <h2 class="track-title">${escapeHtml(sec.label)}</h2>
        </div>
        <p class="track-desc">${escapeHtml(sec.description)}</p>
        <div class="track-links">
          ${sec.docs
            .map(
              (d) =>
                `<a class="track-doc-link" href="${BASE}docs/${d.slug}/"><span>${escapeHtml(d.title)}</span><m3e-icon name="arrow_forward"></m3e-icon></a>`
            )
            .join("\n")}
        </div>
      </div>
    </m3e-card>`
  )
  .join("\n");

const landingBody = `
  <main class="landing-wrap">
    <section class="hero-card">
      <div class="hero-kicker">
        <m3e-icon name="diamond"></m3e-icon>
        <span>Zeolite Documentation</span>
      </div>
      <h1 class="hero-title">Standalone interception and proxy engine for browser hosts.</h1>
      <p class="hero-lead">
        Zeolite routes traffic over Wisp v2.1, isolates site cookies, storage, and workers, and rewrites content in Rust and WebAssembly only where native browser behavior falls short.
      </p>
      <div class="hero-actions">
        <m3e-button variant="filled" size="large" href="${BASE}docs/overview/">
          Read the Overview
        </m3e-button>
        <m3e-button variant="tonal" size="large" href="${BASE}docs/integration-guide/">
          Integration Guide
        </m3e-button>
        <m3e-button variant="outlined" size="large" href="${BASE}docs/matrix/">
          Support Matrix
        </m3e-button>
      </div>
    </section>

    <h2 class="section-heading">Explore the Wiki</h2>
    <div class="tracks-grid">${tracksHtml}</div>
  </main>`;

fs.writeFileSync(
  path.join(DIST_DIR, "index.html"),
  renderShell({
    title: "Home",
    description: nav.site.tagline,
    body: landingBody
  })
);

// Render every doc page and build search index
const searchIndex = [];
for (let i = 0; i < flatDocs.length; i++) {
  const doc = flatDocs[i];
  const prev = i > 0 ? flatDocs[i - 1] : null;
  const next = i < flatDocs.length - 1 ? flatDocs[i + 1] : null;
  const raw = fs.readFileSync(path.join(DOCS_DIR, `${doc.slug}.md`), "utf8");
  const { html, headings } = renderMarkdown(raw);

  const plainExcerpt = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*`[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);

  searchIndex.push({
    slug: doc.slug,
    title: doc.title,
    section: doc.sectionLabel,
    summary: doc.summary,
    headings: headings.map((h) => h.text),
    excerpt: plainExcerpt
  });

  const tocHtml = headings.length
    ? `<aside class="toc-col" aria-label="On this page">
        <div class="toc-title">On this page</div>
        ${headings
          .map((h) => `<a class="toc-link depth-${h.depth}" href="#${h.id}">${escapeHtml(h.text)}</a>`)
          .join("\n")}
      </aside>`
    : "";

  const pagerHtml = `<nav class="doc-pager" aria-label="Pagination">
    ${
      prev
        ? `<a class="pager-card pager-prev" href="${BASE}docs/${prev.slug}/"><m3e-card variant="outlined"><div class="pager-inner"><span class="pager-dir">Previous</span><span class="pager-title">${escapeHtml(prev.title)}</span></div></m3e-card></a>`
        : `<div></div>`
    }
    ${
      next
        ? `<a class="pager-card pager-next" href="${BASE}docs/${next.slug}/"><m3e-card variant="outlined"><div class="pager-inner"><span class="pager-dir">Next</span><span class="pager-title">${escapeHtml(next.title)}</span></div></m3e-card></a>`
        : `<div></div>`
    }
  </nav>`;

  const docBody = `
    <aside class="sidebar" aria-label="Documentation navigation">
      ${renderSidebar(doc.slug)}
    </aside>
    <main class="main-area">
      <article class="article-col">
        <div class="doc-eyebrow">
          <m3e-icon name="${doc.sectionIcon}"></m3e-icon>
          <span>${escapeHtml(doc.sectionLabel)}</span>
        </div>
        <div class="prose">${html}</div>
        ${pagerHtml}
      </article>
      ${tocHtml}
    </main>`;

  const outDir = path.join(DIST_DIR, "docs", doc.slug);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "index.html"),
    renderShell({
      title: doc.title,
      description: doc.summary,
      body: docBody,
      activeSlug: doc.slug,
      activeSectionId: doc.sectionId
    })
  );
}

fs.writeFileSync(path.join(DIST_DIR, "search-index.json"), JSON.stringify(searchIndex));
fs.writeFileSync(path.join(DIST_DIR, ".nojekyll"), "");
console.log(`Built ${flatDocs.length} static doc pages + landing page into site/dist/ (BASE=${BASE}).`);
