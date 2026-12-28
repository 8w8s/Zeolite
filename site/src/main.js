import "@m3e/web/theme";
import "@m3e/web/button";
import "@m3e/web/icon-button";
import "@m3e/web/callout";
import "@m3e/web/drawer-container";
import "@m3e/web/nav-menu";
import "@m3e/web/search";
import "@m3e/web/list";
import "@m3e/web/shape";
import "@m3e/web/toc";
import { M3eSnackbar } from "@m3e/web/snackbar";
import "@fontsource-variable/roboto-flex/wdth.css";
import "@fontsource-variable/jetbrains-mono";
import "./styles.css";

const $ = (s) => document.querySelector(s);
const BASE = document.documentElement.dataset.base || "/";

// Theme: auto -> light -> dark
const SCHEMES = ["auto", "light", "dark"];
const theme = $("#theme");
let scheme = "auto";
try { scheme = localStorage.getItem("zl-docs-scheme") || "auto"; } catch {}
function setScheme(s) {
  scheme = SCHEMES.includes(s) ? s : "auto";
  theme.setAttribute("scheme", scheme);
  document.documentElement.dataset.scheme = scheme;
  $("#scheme").setAttribute("aria-label", `Color theme: ${scheme}`);
}
setScheme(scheme);
$("#scheme").addEventListener("click", () => {
  setScheme(SCHEMES[(SCHEMES.indexOf(scheme) + 1) % SCHEMES.length]);
  try { localStorage.setItem("zl-docs-scheme", scheme); } catch {}
});

// Navigation drawer: docked when wide, modal when narrow
const drawer = $("#drawer");
const toggle = $("#nav-toggle");
const wide = matchMedia("(min-width: 1000px)");
function setNav(open) {
  drawer.toggleAttribute("start", open);
  toggle.setAttribute("aria-expanded", String(open));
  $(".side").inert = !open;
}
function layout() {
  drawer.setAttribute("start-mode", wide.matches ? "side" : "over");
  setNav(wide.matches);
}
wide.addEventListener("change", layout);
layout();
toggle.addEventListener("click", () => setNav(!drawer.hasAttribute("start")));
drawer.addEventListener("change", () => setNav(drawer.hasAttribute("start")));
addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || wide.matches || !drawer.hasAttribute("start")) return;
  setNav(false);
  toggle.focus();
});
$(".side [selected]")?.scrollIntoView({ block: "center" });

// Code copy
document.addEventListener("click", async (e) => {
  const code = e.target.closest(".code-copy-btn")?.closest(".code-block").querySelector("pre");
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code.innerText);
    M3eSnackbar.open("Copied");
  } catch {
    M3eSnackbar.open("Copy failed, select the text instead");
  }
});

// Search
const view = $("#search");
const input = $("#q");
const results = $("#results");
const esc = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
let index;
const load = () =>
  (index ??= fetch(`${BASE}search-index.json`)
    .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
    .catch(() => ((index = undefined), null)));

async function search() {
  const docs = await load();
  if (!docs) return (results.innerHTML = `<p class="empty" role="status">Search index failed to load.</p>`);
  const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = docs
    .map((d) => {
      let score = words.length ? 0 : 1;
      for (const w of words) {
        const s =
          (d.title.toLowerCase().includes(w) ? 20 : 0) +
          (d.summary.toLowerCase().includes(w) ? 8 : 0) +
          (d.headings.toLowerCase().includes(w) ? 5 : 0) +
          (d.text.toLowerCase().includes(w) ? 1 : 0);
        if (!s) return null;
        score += s;
      }
      return { d, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
    .slice(0, words.length ? 12 : 8);
  results.innerHTML = hits.length
    ? `<m3e-action-list>${hits
        .map(({ d }) => {
          const at = words.length ? d.text.toLowerCase().indexOf(words[0]) : -1;
          const snippet = at < 0 ? d.summary : "…" + d.text.slice(Math.max(0, at - 30), at + 70) + "…";
          return `<m3e-list-action href="${BASE}docs/${d.slug}/">${esc(d.title)}<span slot="supporting-text">${esc(snippet)}</span></m3e-list-action>`;
        })
        .join("")}</m3e-action-list>`
    : `<p class="empty" role="status">Nothing matches "${esc(input.value)}".</p>`;
}
input.addEventListener("input", search);
input.addEventListener("focus", search);
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter") results.querySelector("m3e-list-action")?.click();
});
function openSearch() {
  view.classList.add("shown");
  input.focus();
}
$("#search-open").addEventListener("click", openSearch);
view.addEventListener("toggle", (e) => {
  if (e.newState === "closed") view.classList.remove("shown");
});
document.addEventListener("keydown", (e) => {
  const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName);
  if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") || (e.key === "/" && !typing)) {
    e.preventDefault();
    openSearch();
  }
});
