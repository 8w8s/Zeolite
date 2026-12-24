import "@m3e/web/theme";
import "@m3e/web/button";
import "@m3e/web/icon-button";
import "@m3e/web/icon";
import "@m3e/web/card";
import "@m3e/web/dialog";
import "@m3e/web/divider";
import "@m3e/web/nav-rail";
import "@m3e/web/menu";
import "@m3e/web/chips";
import "@m3e/web/snackbar";
import "./styles.css";

const THEME_KEY = "zeolite-wiki-theme";
const BASE = document.documentElement.dataset.base || "/";

function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(THEME_KEY) || "{}");
  } catch {
    return {};
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(THEME_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage failures in private browsing
  }
}

function applyThemePrefs() {
  const theme = document.getElementById("wiki-theme");
  if (!theme) return;
  const prefs = loadPrefs();
  const scheme = prefs.scheme || "auto";
  const contrast = prefs.contrast || "standard";
  const density = prefs.density ?? "0";
  const color = prefs.color || "#1F6E72";

  theme.setAttribute("scheme", scheme);
  theme.setAttribute("contrast", contrast);
  theme.setAttribute("density", String(density));
  theme.setAttribute("color", color);

  document.querySelectorAll("[data-set-scheme]").forEach((el) => {
    el.toggleAttribute("checked", el.dataset.setScheme === scheme);
  });
  document.querySelectorAll("[data-set-contrast]").forEach((el) => {
    el.toggleAttribute("checked", el.dataset.setContrast === contrast);
  });
  document.querySelectorAll("[data-set-density]").forEach((el) => {
    el.toggleAttribute("checked", el.dataset.setDensity === String(density));
  });
  document.querySelectorAll("[data-set-color]").forEach((el) => {
    el.toggleAttribute("checked", el.dataset.setColor === color);
  });
}

function wireThemeControls() {
  applyThemePrefs();
  document.addEventListener("click", (e) => {
    const target = e.target.closest(
      "[data-set-scheme], [data-set-contrast], [data-set-density], [data-set-color]"
    );
    if (!target) return;
    const prefs = loadPrefs();
    if (target.dataset.setScheme) prefs.scheme = target.dataset.setScheme;
    if (target.dataset.setContrast) prefs.contrast = target.dataset.setContrast;
    if (target.dataset.setDensity !== undefined) prefs.density = target.dataset.setDensity;
    if (target.dataset.setColor) prefs.color = target.dataset.setColor;
    savePrefs(prefs);
    applyThemePrefs();
  });
}

function wireReadProgress() {
  const bar = document.getElementById("read-progress");
  if (!bar) return;
  const update = () => {
    const max = document.documentElement.scrollHeight - window.innerHeight;
    bar.style.width = max > 0 ? `${Math.min(100, (window.scrollY / max) * 100)}%` : "0%";
  };
  window.addEventListener("scroll", update, { passive: true });
  update();
}

function wireMobileNav() {
  const toggle = document.getElementById("mobile-nav-btn");
  const drawer = document.getElementById("mobile-drawer");
  const backdrop = document.getElementById("mobile-backdrop");
  if (!toggle || !drawer || !backdrop) return;

  const setOpen = (open) => {
    drawer.classList.toggle("open", open);
    backdrop.classList.toggle("open", open);
    toggle.setAttribute("aria-expanded", String(open));
  };

  toggle.addEventListener("click", () => setOpen(!drawer.classList.contains("open")));
  backdrop.addEventListener("click", () => setOpen(false));
  drawer.addEventListener("click", (e) => {
    if (e.target.closest("a")) setOpen(false);
  });
}

function wireCopyButtons() {
  document.addEventListener("click", async (e) => {
    const btn = e.target.closest(".code-copy-btn");
    if (!btn) return;
    const pre = btn.closest(".code-block")?.querySelector("pre");
    if (!pre) return;
    try {
      await navigator.clipboard.writeText(pre.innerText);
      if (globalThis.M3eSnackbar?.open) {
        globalThis.M3eSnackbar.open("Copied to clipboard", { duration: 2200 });
      }
    } catch {
      // ignore clipboard errors
    }
  });
}

let searchIndexPromise = null;
function getSearchIndex() {
  if (!searchIndexPromise) {
    searchIndexPromise = fetch(`${BASE}search-index.json`)
      .then((r) => r.json())
      .catch(() => []);
  }
  return searchIndexPromise;
}

function wireSearch() {
  const dialog = document.getElementById("search-dialog");
  const input = document.getElementById("search-input");
  const resultsEl = document.getElementById("search-results");
  if (!dialog || !input || !resultsEl) return;

  const renderResults = async (query) => {
    const docs = await getSearchIndex();
    const q = query.trim().toLowerCase();
    const matches = !q
      ? docs.slice(0, 8)
      : docs
          .map((doc) => {
            let score = 0;
            if (doc.title.toLowerCase().includes(q)) score += 10;
            if (doc.section.toLowerCase().includes(q)) score += 4;
            if (doc.summary.toLowerCase().includes(q)) score += 5;
            if (doc.headings.some((h) => h.toLowerCase().includes(q))) score += 4;
            if (doc.excerpt.toLowerCase().includes(q)) score += 2;
            return { doc, score };
          })
          .filter((item) => item.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 12)
          .map((item) => item.doc);

    if (!matches.length) {
      resultsEl.innerHTML = `<div class="search-empty">No matching documentation pages.</div>`;
      return;
    }

    resultsEl.innerHTML = matches
      .map(
        (d) => `
      <a class="search-result-item" href="${BASE}docs/${d.slug}/">
        <div class="search-result-head">
          <span class="search-result-title">${d.title}</span>
          <span class="search-result-section">${d.section}</span>
        </div>
        <div class="search-result-summary">${d.summary}</div>
      </a>`
      )
      .join("");
  };

  const openSearch = () => {
    dialog.show();
    renderResults(input.value);
    requestAnimationFrame(() => input.focus());
  };

  document.querySelectorAll("[data-open-search]").forEach((btn) => {
    btn.addEventListener("click", openSearch);
  });

  input.addEventListener("input", () => renderResults(input.value));

  document.addEventListener("keydown", (e) => {
    const tag = document.activeElement?.tagName;
    const typing = tag === "INPUT" || tag === "TEXTAREA";
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openSearch();
    } else if (!typing && e.key === "/") {
      e.preventDefault();
      openSearch();
    }
  });
}

function wireTocScrollSpy() {
  const links = [...document.querySelectorAll(".toc-link")];
  if (!links.length) return;
  const targets = links
    .map((a) => document.getElementById(a.getAttribute("href").slice(1)))
    .filter(Boolean);
  if (!targets.length) return;

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          links.forEach((l) => l.classList.toggle("active", l.getAttribute("href") === `#${entry.target.id}`));
        }
      }
    },
    { rootMargin: "-76px 0px -70% 0px", threshold: 0 }
  );

  targets.forEach((t) => observer.observe(t));
}

wireThemeControls();
wireReadProgress();
wireMobileNav();
wireCopyButtons();
wireSearch();
wireTocScrollSpy();
