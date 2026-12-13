// Builds the documentation site from the repository's Markdown: README.md
// as the home page, docs/*.md, the client's README and the project files.
// The output is plain static HTML (no client-side framework); diagrams are
// drawn in the browser by mermaid.
//
// Usage: node scripts/build-docs.mjs [out-dir]   (default: site)
//
// Links between the Markdown files are rewritten to the pages; links to
// anything else in the repository (source files, LICENSE) go to GitHub.
// A link to anything but http(s), mailto, an anchor or a relative path
// (`javascript:`, `data:`) is rendered as a dead "#" link, and raw HTML
// in the Markdown keeps only a few tags and attributes (the README's logo
// and badges), so a page cannot carry script.

import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Marked } from "marked";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, process.argv[2] ?? "site");
const REPO = "https://github.com/wonbyte/stratadb";
const MERMAID_VERSION = "12.3.0";
const MERMAID_BASE = `https://cdn.jsdelivr.net/npm/mermaid@${MERMAID_VERSION}/dist/`;
const MERMAID = `${MERMAID_BASE}mermaid.esm.min.mjs`;
// Subresource integrity for mermaid's ESM build and every chunk it can
// import, as an import map's "integrity": the SHA-384 of each file of the
// npm package (which jsDelivr's /npm/ serves unchanged). After changing
// the version, regenerate it from the package's dist/ directory:
//   npm pack mermaid@<version> && tar -xzf mermaid-<version>.tgz
//   then hash package/dist/mermaid.esm.min.mjs and
//   package/dist/chunks/mermaid.esm.min/*.mjs (sha384, base64).
const MERMAID_INTEGRITY = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "mermaid-integrity.json"),
    "utf8",
  ),
);
if (MERMAID_INTEGRITY.version !== MERMAID_VERSION) {
  throw new Error(
    `scripts/mermaid-integrity.json is for mermaid ${MERMAID_INTEGRITY.version}, not ${MERMAID_VERSION}`,
  );
}
const MERMAID_IMPORT_MAP = JSON.stringify({
  imports: {},
  integrity: Object.fromEntries(
    Object.entries(MERMAID_INTEGRITY.files).map(([file, hash]) => [
      MERMAID_BASE + file,
      hash,
    ]),
  ),
});

/** Every page: its source, its file, and its place in the navigation. */
const PAGES = [
  {
    source: "README.md",
    file: "index.html",
    title: "Overview",
    group: "Start",
  },
  {
    source: "docs/api.md",
    file: "api.html",
    title: "API reference",
    group: "Use",
  },
  {
    source: "client/README.md",
    file: "client.html",
    title: "TypeScript client",
    group: "Use",
  },
  {
    source: "docs/architecture.md",
    file: "architecture.html",
    title: "How it works",
    group: "Understand",
  },
  {
    source: "docs/deploying.md",
    file: "deploying.html",
    title: "Deploying",
    group: "Run",
  },
  {
    source: "docs/runbook.md",
    file: "runbook.html",
    title: "Runbook",
    group: "Run",
  },
  {
    source: "CHANGELOG.md",
    file: "changelog.html",
    title: "Changelog",
    group: "Project",
  },
  {
    source: "SECURITY.md",
    file: "security.html",
    title: "Security",
    group: "Project",
  },
  {
    source: "CONTRIBUTING.md",
    file: "contributing.html",
    title: "Contributing",
    group: "Project",
  },
];
const PAGE_OF_SOURCE = new Map(PAGES.map((page) => [page.source, page]));
const SITE_FILES = new Set([...PAGES.map((page) => page.file), "404.html"]);

/** GitHub's heading anchors, so links written for GitHub keep working. */
function slugger() {
  const seen = new Map();
  return (text) => {
    const base = text
      .toLowerCase()
      .trim()
      .replace(/<[^>]+>/g, "")
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };
}

function escapeHtml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** A link from `source` (a repository path) rewritten for the site. */
function rewriteLink(href, source) {
  // Any other scheme (`javascript:`, `data:`, `vbscript:`) goes nowhere.
  if (/^(https?:|mailto:|#)/i.test(href)) return href;
  if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return "#";
  const [path, hash = ""] = href.split("#");
  // Already a link within the site (rewritten by the Markdown renderer).
  if (SITE_FILES.has(path) || path.startsWith("assets/")) return href;
  const target = normalize(join(dirname(source), path)).replaceAll("\\", "/");
  const page = PAGE_OF_SOURCE.get(target);
  if (page !== undefined) return page.file + (hash ? `#${hash}` : "");
  if (target.startsWith("docs/assets/")) return target.slice("docs/".length);
  let kind = "blob";
  try {
    if (statSync(join(ROOT, target)).isDirectory()) kind = "tree";
  } catch {
    // Not in the repository: GitHub answers 404, as it would there.
  }
  return `${REPO}/${kind}/main/${target}${hash ? `#${hash}` : ""}`;
}

/** Tags and attributes raw HTML in the Markdown may keep. */
const HTML_TAGS = new Set([
  "a",
  "b",
  "br",
  "code",
  "details",
  "div",
  "em",
  "i",
  "img",
  "kbd",
  "p",
  "picture",
  "source",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
]);
const HTML_ATTRIBUTES = new Set([
  "align",
  "alt",
  "height",
  "href",
  "id",
  "media",
  "src",
  "srcset",
  "title",
  "width",
]);

/**
 * Raw HTML with only allowed tags and attributes: any other tag is shown
 * as text, any other attribute (an `on*` handler, `style`) dropped, and a
 * URL by `rewriteLink`'s rules. Comments are dropped.
 */
function sanitizeHtml(html, source) {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g,
      (tag, close, name, rest) => {
        const lower = name.toLowerCase();
        if (!HTML_TAGS.has(lower)) return escapeHtml(tag);
        if (close) return `</${lower}>`;
        const attributes = [];
        for (const [, attribute, a, b, c] of rest.matchAll(
          /([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
        )) {
          const key = attribute.toLowerCase();
          if (!HTML_ATTRIBUTES.has(key)) continue;
          let value = a ?? b ?? c ?? "";
          if (key === "href" || key === "src")
            value = rewriteLink(value, source);
          if (
            key === "srcset" &&
            /[a-z][a-z0-9+.-]*:/i.test(value) &&
            !/^https?:/i.test(value)
          )
            continue;
          attributes.push(` ${key}="${escapeHtml(value)}"`);
        }
        const selfClosing = /\/\s*$/.test(rest) ? " /" : "";
        return `<${lower}${attributes.join("")}${selfClosing}>`;
      },
    )
    .replace(/<(?![a-zA-Z/])/g, "&lt;");
}

function render(page) {
  const markdown = readFileSync(join(ROOT, page.source), "utf8");
  const slug = slugger();
  const toc = [];
  let title = page.title;
  const marked = new Marked({
    gfm: true,
    renderer: {
      heading({ tokens, depth, text }) {
        const html = this.parser.parseInline(tokens);
        const id = slug(text);
        if (depth === 1 && page.source !== "README.md") title = text;
        if (depth === 2) toc.push({ id, html });
        return `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true">#</a>${html}</h${depth}>\n`;
      },
      code({ text, lang }) {
        if (lang === "mermaid")
          return `<pre class="mermaid">${escapeHtml(text)}</pre>\n`;
        const language = lang ? ` class="language-${escapeHtml(lang)}"` : "";
        return `<pre><code${language}>${escapeHtml(text)}</code></pre>\n`;
      },
      link({ href, title: linkTitle, tokens }) {
        const text = this.parser.parseInline(tokens);
        const external = /^https?:/.test(href);
        return `<a href="${escapeHtml(rewriteLink(href, page.source))}"${
          linkTitle ? ` title="${escapeHtml(linkTitle)}"` : ""
        }${external ? ' rel="noopener"' : ""}>${text}</a>`;
      },
      html({ text }) {
        return sanitizeHtml(text, page.source);
      },
      image({ href, title: imageTitle, text }) {
        return `<img src="${escapeHtml(rewriteLink(href, page.source))}" alt="${escapeHtml(text)}"${
          imageTitle ? ` title="${escapeHtml(imageTitle)}"` : ""
        }>`;
      },
    },
  });
  let body = marked.parse(markdown);
  // Raw HTML in the README (the logo and badges) uses repository paths.
  body = body.replace(
    /(src|srcset|href)="(?!https?:|#|mailto:)([^"]+)"/g,
    (_match, attribute, href) =>
      `${attribute}="${escapeHtml(rewriteLink(href, page.source))}"`,
  );
  return { body, toc, title };
}

function navigation(current) {
  const groups = [...new Set(PAGES.map((page) => page.group))];
  return groups
    .map(
      (group) =>
        `<p class="nav-group">${group}</p><ul>${PAGES.filter(
          (page) => page.group === group,
        )
          .map(
            (page) =>
              `<li><a href="${page.file}"${page === current ? ' aria-current="page"' : ""}>${page.title}</a></li>`,
          )
          .join("")}</ul>`,
    )
    .join("");
}

function layout(page, { body, toc, title }) {
  const contents =
    toc.length > 1
      ? `<nav class="toc" aria-label="On this page"><p>On this page</p><ul>${toc
          .map((entry) => `<li><a href="#${entry.id}">${entry.html}</a></li>`)
          .join("")}</ul></nav>`
      : "";
  const source = `${REPO}/blob/main/${page.source}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(page.source === "README.md" ? "stratadb" : `${title} · stratadb`)}</title>
<meta name="description" content="stratadb: key-value storage, ACID transactions and a money-safe ledger on Cloudflare.">
<link rel="icon" href="assets/logo.svg" type="image/svg+xml">
<link rel="stylesheet" href="style.css">
</head>
<body>
<header class="top">
  <a class="brand" href="index.html"><img src="assets/logo.svg" alt="" width="22" height="22"> stratadb</a>
  <button class="menu" aria-expanded="false" aria-controls="sidebar">Menu</button>
  <a class="repo" href="${REPO}" rel="noopener">GitHub</a>
</header>
<div class="frame">
<aside id="sidebar" class="sidebar">${navigation(page)}</aside>
<main>
<article class="doc">
${body}
<p class="edit"><a href="${source}" rel="noopener">View this page's source on GitHub</a></p>
</article>
${contents}
</main>
</div>
<script>
  const button = document.querySelector(".menu");
  button.addEventListener("click", () => {
    const open = document.body.classList.toggle("nav-open");
    button.setAttribute("aria-expanded", String(open));
  });
</script>
${
  body.includes('class="mermaid"')
    ? `<script type="importmap">${MERMAID_IMPORT_MAP}</script>
<script type="module">
  import mermaid from "${MERMAID}";
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  mermaid.initialize({ startOnLoad: true, theme: dark ? "dark" : "neutral", securityLevel: "strict" });
</script>`
    : ""
}
</body>
</html>
`;
}

const STYLE = `
:root {
  --bg: #ffffff; --bg-soft: #f6f7f9; --text: #1d2129; --muted: #5b6472;
  --border: #e3e6eb; --accent: #f6821f; --link: #0b63c4; --code-bg: #f3f4f6;
  --sidebar: 15rem; --toc: 14rem;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f1115; --bg-soft: #161a20; --text: #e6e8eb; --muted: #9aa3ae;
    --border: #262b33; --accent: #f6821f; --link: #6cb4ff; --code-bg: #1b2028;
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html { scroll-padding-top: 4.5rem; }
body { margin: 0; background: var(--bg); color: var(--text);
  font: 16px/1.65 system-ui, -apple-system, "Segoe UI", sans-serif; }
a { color: var(--link); text-decoration: none; }
a:hover { text-decoration: underline; }
.top { position: sticky; top: 0; z-index: 10; display: flex; align-items: center; gap: 1rem;
  height: 3.5rem; padding: 0 1rem; background: var(--bg); border-bottom: 1px solid var(--border); }
.brand { display: flex; align-items: center; gap: .5rem; font-weight: 650; color: var(--text); }
.repo { margin-left: auto; color: var(--muted); }
.menu { display: none; margin-left: auto; font: inherit; background: none; color: var(--text);
  border: 1px solid var(--border); border-radius: 6px; padding: .2rem .7rem; }
.menu + .repo { margin-left: 0; }
.frame { display: flex; }
.sidebar { position: sticky; top: 3.5rem; align-self: flex-start; width: var(--sidebar); flex: none;
  height: calc(100vh - 3.5rem); overflow-y: auto; padding: 1.25rem 1rem; border-right: 1px solid var(--border); }
.sidebar ul { list-style: none; margin: 0 0 1rem; padding: 0; }
.sidebar li a { display: block; padding: .25rem .6rem; border-radius: 6px; color: var(--text); }
.sidebar li a:hover { background: var(--bg-soft); text-decoration: none; }
.sidebar a[aria-current="page"] { background: var(--bg-soft); font-weight: 600;
  box-shadow: inset 3px 0 0 var(--accent); }
.nav-group { margin: 0 0 .3rem .6rem; font-size: .75rem; font-weight: 650; letter-spacing: .06em;
  text-transform: uppercase; color: var(--muted); }
main { display: flex; flex: 1; min-width: 0; gap: 2rem; padding: 2rem 2.5rem 4rem; }
.doc { flex: 1; min-width: 0; max-width: 52rem; }
.toc { position: sticky; top: 5.5rem; align-self: flex-start; width: var(--toc); flex: none;
  font-size: .875rem; max-height: calc(100vh - 7rem); overflow-y: auto; }
.toc p { margin: 0 0 .5rem; font-weight: 650; color: var(--muted); }
.toc ul { list-style: none; margin: 0; padding: 0 0 0 .75rem; border-left: 1px solid var(--border); }
.toc li { margin: .3rem 0; }
.toc a { color: var(--muted); }
.doc h1, .doc h2, .doc h3, .doc h4 { position: relative; line-height: 1.3; }
.doc h1 { font-size: 2rem; margin: 0 0 1rem; }
.doc h2 { font-size: 1.45rem; margin: 2.5rem 0 1rem; padding-bottom: .35rem; border-bottom: 1px solid var(--border); }
.doc h3 { font-size: 1.15rem; margin: 2rem 0 .75rem; }
.anchor { position: absolute; left: -1.1rem; opacity: 0; color: var(--muted); font-weight: 400; }
h1:hover .anchor, h2:hover .anchor, h3:hover .anchor, h4:hover .anchor { opacity: 1; }
.doc code { font: .875em/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  background: var(--code-bg); padding: .1em .35em; border-radius: 4px; }
.doc pre { background: var(--code-bg); padding: 1rem; border-radius: 8px; overflow-x: auto; }
.doc pre code { background: none; padding: 0; }
.doc pre.mermaid { background: var(--bg-soft); text-align: center; }
.doc table { display: block; overflow-x: auto; border-collapse: collapse; margin: 1rem 0; font-size: .925rem; }
.doc th, .doc td { border: 1px solid var(--border); padding: .45rem .7rem; text-align: left; vertical-align: top; }
.doc th { background: var(--bg-soft); }
.doc blockquote { margin: 1rem 0; padding: .5rem 1rem; border-left: 4px solid var(--accent);
  background: var(--bg-soft); border-radius: 0 6px 6px 0; }
.doc img { max-width: 100%; }
.doc hr { border: 0; border-top: 1px solid var(--border); margin: 2rem 0; }
.edit { margin-top: 3rem; font-size: .875rem; }
@media (max-width: 1100px) { .toc { display: none; } }
@media (max-width: 760px) {
  .menu { display: block; }
  .sidebar { display: none; position: fixed; top: 3.5rem; left: 0; right: 0; width: auto; z-index: 9;
    background: var(--bg); border-right: 0; border-bottom: 1px solid var(--border); height: auto;
    max-height: calc(100vh - 3.5rem); }
  .nav-open .sidebar { display: block; }
  main { padding: 1.25rem 16px 3rem; }
  .anchor { display: none; }
}
`;

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
cpSync(join(ROOT, "docs/assets"), join(OUT, "assets"), { recursive: true });
writeFileSync(join(OUT, "style.css"), STYLE.trimStart());
for (const page of PAGES) {
  writeFileSync(join(OUT, page.file), layout(page, render(page)));
}
writeFileSync(
  join(OUT, "404.html"),
  layout(
    { source: "README.md", file: "404.html", title: "Not found", group: "" },
    {
      body: '<h1>Not found</h1><p>No such page. <a href="index.html">Back to the overview</a>.</p>',
      toc: [],
      title: "Not found",
    },
  ),
);
// Every link within the site must reach a page, and an anchor a heading.
const ids = new Map();
const htmls = new Map();
for (const file of SITE_FILES) {
  const html = readFileSync(join(OUT, file), "utf8");
  htmls.set(file, html);
  ids.set(file, new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1])));
}
const broken = [];
for (const [file, html] of htmls) {
  for (const [, href] of html.matchAll(/ href="([^"]+)"/g)) {
    if (
      /^(https?:|mailto:)/.test(href) ||
      href.endsWith(".css") ||
      href.startsWith("assets/")
    )
      continue;
    const [path, hash] = href.split("#");
    const target = path === "" ? file : path;
    if (!ids.has(target) || (hash && !ids.get(target).has(hash))) {
      broken.push(`${file}: ${href}`);
    }
  }
}
if (broken.length > 0) {
  console.error(
    `docs: ${broken.length} broken links:\n  ${broken.join("\n  ")}`,
  );
  process.exit(1);
}
console.log(
  `docs: ${PAGES.length} pages in ${relative(ROOT, OUT) || "."}, every link checked`,
);
