// Builds the documentation site from the repository's Markdown: README.md
// as the home page, docs/*.md, the client's README and the project files.
// The output is plain static HTML (no client-side framework); diagrams are
// drawn in the browser by mermaid.
//
// Usage: node scripts/build-docs.mjs [out-dir]   (default: site)
//
// Beside the pages it publishes, for programs and AI agents, each page's
// Markdown as `<page>.md` (its links rewritten for the site),
// docs/openapi.json as `openapi.json`, an `llms.txt` index of all of them
// (https://llmstxt.org) and `llms-full.txt`, the agent guide and the API
// reference in one file. Their links are checked like the pages'.
//
// Links between the Markdown files are rewritten to the pages; links to
// anything else in the repository (source files, LICENSE) go to GitHub.
// A link to anything but http(s), mailto, an anchor or a relative path
// (`javascript:`, `data:`) is rendered as a dead "#" link, and raw HTML
// in the Markdown keeps only whole tags from a short list, with a few
// attributes (the README's logo and badges); anything else is text. A
// Content-Security-Policy on every page runs only the site's own inline
// scripts (by hash) and mermaid from jsDelivr, should markup get past
// that.

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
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

/** The pages' inline scripts: the menu button, and mermaid's loader. */
const MENU_SCRIPT = `
  const button = document.querySelector(".menu");
  button.addEventListener("click", () => {
    const open = document.body.classList.toggle("nav-open");
    button.setAttribute("aria-expanded", String(open));
  });
`;
const MERMAID_SCRIPT = `
  import mermaid from "${MERMAID}";
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  mermaid.initialize({ startOnLoad: true, theme: dark ? "dark" : "neutral", securityLevel: "strict" });
`;
const scriptHash = (text) =>
  `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

/**
 * Each page's Content-Security-Policy: scripts only from the site, from
 * jsDelivr (mermaid) and the inline scripts above by their hashes, so a
 * script that got into a page's markup does not run. Styles may be
 * inline: mermaid writes its diagrams' styles into the page. Images from
 * anywhere over https (the README's badges). A browser without import
 * map integrity loads mermaid's files unchecked, but still only from
 * jsDelivr.
 */
function csp(diagrams) {
  const scripts = [
    "'self'",
    scriptHash(MENU_SCRIPT),
    ...(diagrams
      ? [
          "https://cdn.jsdelivr.net",
          scriptHash(MERMAID_IMPORT_MAP),
          scriptHash(MERMAID_SCRIPT),
        ]
      : []),
  ];
  return [
    "default-src 'self'",
    `script-src ${scripts.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/**
 * Every page: its source, its file, its place in the navigation, and what
 * it is for (its note in llms.txt).
 */
const PAGES = [
  {
    source: "README.md",
    file: "index.html",
    title: "Overview",
    group: "Start",
    summary:
      "What stratadb is, what it gives AI agents, a tour of the HTTP API with curl, guarantees and where to go next",
  },
  {
    source: "docs/api.md",
    file: "api.html",
    title: "API reference",
    group: "Use",
    summary:
      "Every route, header, status code, limit and error code, with whether to retry; the MCP server",
  },
  {
    source: "docs/agents.md",
    file: "agents.html",
    title: "AI agents",
    group: "Use",
    summary:
      "A five-minute agent quickstart, then the whole walkthrough: connecting over MCP (a token, or OAuth) or HTTP, whoami, reads, dry runs, schemas, idempotent writes, leases and queues, change sets and approvals, budgets and minted tokens, the activity log and undo, and what the operator sees (suspend, activity, approvals)",
  },
  {
    source: "client/README.md",
    file: "client.html",
    title: "TypeScript client",
    group: "Use",
    summary:
      "The typed client: calls, retries with idempotency keys, errors and recipes",
  },
  {
    source: "docs/architecture.md",
    file: "architecture.html",
    title: "How it works",
    group: "Understand",
    summary:
      "Architecture, protocols, guarantees, design decisions and how they are verified",
  },
  {
    source: "docs/deploying.md",
    file: "deploying.html",
    title: "Deploying",
    group: "Run",
    summary: "Local development, CI, deploying by hand and token rotation",
  },
  {
    source: "docs/runbook.md",
    file: "runbook.html",
    title: "Runbook",
    group: "Run",
    summary:
      "Operating a deployment: monitoring, tokens, backups, restores and incidents",
  },
  {
    source: "CHANGELOG.md",
    file: "changelog.html",
    title: "Changelog",
    group: "Project",
    summary: "What changed in the server and the client",
  },
  {
    source: "SECURITY.md",
    file: "security.html",
    title: "Security",
    group: "Project",
    summary: "Reporting a vulnerability, and the security model",
  },
  {
    source: "CONTRIBUTING.md",
    file: "contributing.html",
    title: "Contributing",
    group: "Project",
    summary:
      "Working on stratadb: the checks, the tests and the security rules",
  },
];
const PAGE_OF_SOURCE = new Map(PAGES.map((page) => [page.source, page]));
const SITE_FILES = new Set([...PAGES.map((page) => page.file), "404.html"]);
/** Repository files published as they are, at these paths of the site. */
const PUBLISHED = new Map([["docs/openapi.json", "openapi.json"]]);
/** A page's Markdown, as published beside it. */
const markdownFile = (page) => page.file.replace(/\.html$/, ".md");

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
  if (PUBLISHED.has(target)) return PUBLISHED.get(target);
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

/** One whole tag at a position: name, attributes (quoted values may hold `>`), end. */
const TAG =
  /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/y;
const COMMENT = /<!--[\s\S]*?-->/y;

/** One allowed tag rebuilt from its parts, or null for any other. */
function allowedTag(close, name, rest, selfClosing, source) {
  const lower = name.toLowerCase();
  if (!HTML_TAGS.has(lower)) return null;
  if (close) return `</${lower}>`;
  const attributes = [];
  for (const [, attribute, a, b, c] of rest.matchAll(
    /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
  )) {
    const key = attribute.toLowerCase();
    if (!HTML_ATTRIBUTES.has(key)) continue;
    let value = a ?? b ?? c ?? "";
    if (key === "href" || key === "src") value = rewriteLink(value, source);
    if (key === "srcset") {
      if (/[a-z][a-z0-9+.-]*:/i.test(value) && !/^https?:/i.test(value))
        continue;
      // Each candidate is a URL and an optional width or density.
      value = value
        .split(",")
        .map((candidate) => {
          const [url, ...descriptor] = candidate.trim().split(/\s+/);
          return [rewriteLink(url, source), ...descriptor].join(" ");
        })
        .join(", ");
    }
    attributes.push(` ${key}="${escapeHtml(value)}"`);
  }
  return `<${lower}${attributes.join("")}${selfClosing ? " /" : ""}>`;
}

/**
 * Raw HTML with only allowed tags and attributes, read left to right: a
 * whole allowed tag is rebuilt from its parts (any other attribute, an
 * `on*` handler or `style`, dropped; a URL by `rewriteLink`'s rules), a
 * comment is dropped, and every other `<` is escaped, so that whatever
 * is not a whole allowed tag (another tag, an unterminated one such as
 * `<div` at the end of a block, which the browser would finish with the
 * next block's markup) reaches the page as text.
 */
function sanitizeHtml(html, source) {
  let out = "";
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open === -1) {
      out += html.slice(at);
      break;
    }
    out += html.slice(at, open);
    COMMENT.lastIndex = open;
    if (COMMENT.test(html)) {
      at = COMMENT.lastIndex;
      continue;
    }
    TAG.lastIndex = open;
    const tag = TAG.exec(html);
    const kept =
      tag === null
        ? null
        : allowedTag(tag[1], tag[2], tag[3], tag[4] === "/", source);
    if (kept === null) {
      out += "&lt;";
      at = open + 1;
    } else {
      out += kept;
      at = TAG.lastIndex;
    }
  }
  return out;
}

// The sanitiser, checked on what it must stop before any page is built:
// in its output, every `<` starts a whole allowed tag with no handler, no
// style and no script URL.
function unsafeMarkup(clean) {
  for (
    let at = clean.indexOf("<");
    at !== -1;
    at = clean.indexOf("<", at + 1)
  ) {
    TAG.lastIndex = at;
    const tag = TAG.exec(clean);
    if (
      tag === null ||
      !HTML_TAGS.has(tag[2].toLowerCase()) ||
      /\bon[a-z]*\s*=|\bstyle\s*=|javascript:/i.test(tag[3])
    )
      return true;
  }
  return false;
}

/** Tags and attributes the Markdown renderers above write themselves. */
const RENDERED_TAGS = new Set([
  ...HTML_TAGS,
  "blockquote",
  "code",
  "del",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "input",
  "li",
  "ol",
  "pre",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "ul",
]);
const RENDERED_ATTRIBUTES = new Set([
  ...HTML_ATTRIBUTES,
  "aria-hidden",
  "checked",
  "class",
  "disabled",
  "rel",
  "start",
  "type",
]);

/**
 * The whole rendered body checked the same way, so that no step after
 * the sanitiser can let markup through: every `<` starts a whole known
 * tag whose attributes are all on the lists. The first offending tag, or
 * null.
 */
function unsafeBody(body) {
  for (let at = body.indexOf("<"); at !== -1; at = body.indexOf("<", at + 1)) {
    TAG.lastIndex = at;
    const tag = TAG.exec(body);
    if (tag === null) return body.slice(at, at + 40);
    if (!RENDERED_TAGS.has(tag[2].toLowerCase())) return tag[0];
    for (const [, attribute, a, b, c] of tag[3].matchAll(
      /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
    )) {
      if (!RENDERED_ATTRIBUTES.has(attribute.toLowerCase())) return tag[0];
      if (/^\s*javascript:/i.test(a ?? b ?? c ?? "")) return tag[0];
    }
  }
  return null;
}

for (const html of [
  '<div\nonmouseover="alert(1)"\n\n',
  "<script>alert(1)</script>",
  '<img src=x onerror="alert(1)">',
  '<a href="javascript:alert(1)">x</a>',
  '<img src="x" alt="a>b" onerror=alert(1)>',
  "<div <script>alert(1)</script>",
  "<!-- <script>alert(1)</script>",
  '<p title="x"onclick="alert(1)">',
  '<svg onload="alert(1)">',
  '<p style="background:url(x)">',
  "<div\n",
]) {
  const clean = sanitizeHtml(html, "README.md");
  if (unsafeMarkup(clean)) {
    throw new Error(
      `docs: the sanitiser let through ${JSON.stringify(html)}: ${JSON.stringify(clean)}`,
    );
  }
}
for (const [html, kept] of [
  [
    '<p align="center"><img src="https://x.example/l.svg" alt="l" width="9"></p>',
    '<p align="center"><img src="https://x.example/l.svg" alt="l" width="9"></p>',
  ],
  ["<br/>", "<br />"],
  [
    "<details><summary>a</summary>b</details>",
    "<details><summary>a</summary>b</details>",
  ],
]) {
  const clean = sanitizeHtml(html, "README.md");
  if (clean !== kept) {
    throw new Error(
      `docs: the sanitiser changed ${JSON.stringify(html)} to ${JSON.stringify(clean)}`,
    );
  }
}

function render(
  page,
  markdown = readFileSync(join(ROOT, page.source), "utf8"),
) {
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
      // After an inline <kbd>, <code>, <pre> or <script>, marked passes
      // the rest of the paragraph's text through raw (`escaped` set), as
      // if it were the inside of that element; text that is markup, such
      // as `<script/src=...>`, would never reach sanitizeHtml.
      text(token) {
        if (!token.tokens && token.escaped) return escapeHtml(token.text);
        return false;
      },
      image({ href, title: imageTitle, text }) {
        return `<img src="${escapeHtml(rewriteLink(href, page.source))}" alt="${escapeHtml(text)}"${
          imageTitle ? ` title="${escapeHtml(imageTitle)}"` : ""
        }>`;
      },
    },
  });
  // Raw HTML (the README's logo and badges) has its repository paths
  // rewritten by allowedTag, tag by tag; nothing rewrites the body after
  // it is rendered, which could match inside an attribute's value.
  const body = marked.parse(markdown);
  const unsafe = unsafeBody(body);
  if (unsafe !== null) {
    throw new Error(`docs: ${page.source} renders unsafe markup: ${unsafe}`);
  }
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
  const diagrams = body.includes('class="mermaid"');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp(diagrams)}">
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
<script>${MENU_SCRIPT}</script>
${
  diagrams
    ? `<script type="importmap">${MERMAID_IMPORT_MAP}</script>
<script type="module">${MERMAID_SCRIPT}</script>`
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

// The directory is replaced whole: only one an earlier build wrote (or an
// empty or new one), never `docs` or the repository by a mistyped argument.
if (
  existsSync(OUT) &&
  readdirSync(OUT).length > 0 &&
  !["style.css", "llms.txt", "index.html"].every((file) =>
    existsSync(join(OUT, file)),
  )
) {
  console.error(
    `docs: ${OUT} is not a site this script built; it would be deleted. Name another directory, or empty it first.`,
  );
  process.exit(1);
}
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
cpSync(join(ROOT, "docs/assets"), join(OUT, "assets"), { recursive: true });
// The whole pipeline, checked on text whose alt or title value ends in
// an attribute name: nothing may pull the text after the tag into it.
for (const markdown of [
  '![xsrc=](x.png) style=position:fixed;inset:0 <a href="b">c</a>',
  '[a](b "xhref=") style=position:fixed <img src="c.png">',
  '<img alt="xsrcset=" src="a.png"> style=x <img src="b.png">',
  'Press <kbd>x <script/src="x.js"></script>',
  '<kbd>x <meta/http-equiv="refresh"/content="0;url=x">',
]) {
  const { body } = render({ source: "README.md", title: "test" }, markdown);
  if (/<[^>]*\bstyle=|<script|<meta/i.test(body)) {
    throw new Error(
      `docs: ${JSON.stringify(markdown)} put an attribute in a tag: ${body}`,
    );
  }
}
for (const html of [
  '<img src="x" alt="xsrc=" style=position:fixed>',
  '<a href="x" onclick="y">',
  "<script>",
  '<a href="javascript:x">',
]) {
  if (unsafeBody(html) === null) {
    throw new Error(`docs: the body check let through ${JSON.stringify(html)}`);
  }
}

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

/**
 * A link of a page's Markdown, for its copy on the site: as on the page,
 * except that another page is its Markdown copy (`api.md`, not `api.html`).
 */
function markdownLink(href, source) {
  const link = rewriteLink(href, source);
  const [path, hash] = link.split("#");
  return SITE_FILES.has(path) && path !== "404.html"
    ? markdownFile({ file: path }) + (hash === undefined ? "" : `#${hash}`)
    : link;
}

/**
 * A page's Markdown with its links rewritten for the site: inline links
 * and images (`](...)`), and the `src`, `srcset` and `href` of its raw
 * HTML lines (the README's logo).
 */
function markdownForSite(page) {
  return readFileSync(join(ROOT, page.source), "utf8")
    .replace(
      /\]\(([^)\s]+)/g,
      (_, href) => `](${markdownLink(href, page.source)}`,
    )
    .replace(/^\s*<.*$/gm, (line) =>
      line.replace(
        /\b(src|srcset|href)="([^"\s,]+)"/g,
        (_, attribute, href) =>
          `${attribute}="${markdownLink(href, page.source)}"`,
      ),
    );
}

const markdowns = new Map(
  PAGES.map((page) => [markdownFile(page), markdownForSite(page)]),
);
for (const [file, markdown] of markdowns) {
  writeFileSync(join(OUT, file), markdown);
}

// The OpenAPI document, as it is in the repository; it must at least parse
// and say what it is (test/repo/openapi.test.ts checks it against the code).
for (const [source, file] of PUBLISHED) {
  const text = readFileSync(join(ROOT, source), "utf8");
  if (source.endsWith(".json")) {
    const parsed = JSON.parse(text);
    if (!/^3\.1\.\d+$/.test(parsed.openapi ?? "")) {
      throw new Error(`docs: ${source} is not an OpenAPI 3.1 document`);
    }
  }
  writeFileSync(join(OUT, file), text);
}

// llms.txt (https://llmstxt.org): a title, a summary, then a list of links
// per section, for an AI agent to find what to read. Made from PAGES, so a
// new page is in it, as Markdown and as HTML.
const GROUP_SECTIONS = new Map([["Project", "Optional"]]);
const llmsEntry = (page) =>
  `- [${page.title}](${markdownFile(page)}): ${page.summary}. As a web page: [${page.file}](${page.file})`;
const llms = [
  "# stratadb",
  "",
  "> Key-value storage, ACID transactions and a money-safe double-entry ledger on Cloudflare: one Worker in front of SQLite Durable Objects, used over HTTP, with a TypeScript client, or by an AI agent over MCP.",
  "",
  "An agent connects to a deployment's `POST /mcp` (Model Context Protocol, Streamable HTTP; OAuth for a hosted agent) or calls the HTTP API, with a bearer token the operator gives it; its first call should be `GET /whoami` (the MCP tool `whoami`), which says what the token may do, its budgets and the request limits. Every error body has `error`, `retryable` and `hint`; a write is retried only with the same `Idempotency-Key`. Before writing, an agent can dry-run (`X-Stratadb-Dry-Run: true`) and read the key's JSON Schema; agents that share work use leases with fencing tokens and work queues; `POST /search` finds keys under the prefixes an operator indexed; writes a person must see first go through change sets, large transfers wait for approval; its writes are in its activity log (`GET /me/activity`) and can be undone within five minutes (`POST /kv-undo`); an operator can suspend it. Start with the agent guide. Each page is linked as its Markdown source and as HTML; [llms-full.txt](llms-full.txt) holds the agent guide and the API reference in one file.",
  "",
  "## Agents",
  "",
  llmsEntry(PAGE_OF_SOURCE.get("docs/agents.md")),
  "- [MCP server](api.html#mcp): `POST /mcp`, how to connect, and every tool with the route it calls; [OAuth for MCP](api.html#oauth-for-mcp) for hosted agents",
  "- [OpenAPI 3.1 document](openapi.json): every data route, its parameters, bodies, answers and the shared `Error` schema (the `/admin` operator routes are left out)",
  "- [Errors](api.html#errors): every error code, its status, whether to retry and what to do next",
  "- [Dry runs](api.html#dry-runs): what a write would do, with nothing written",
  "- [Guard rails for agents](api.html#guard-rails-for-agents): transfer approvals, budgets and tokens minted for sub-agents",
  "- [Change sets](api.html#change-sets) and [key schemas](api.html#key-schemas): writes a person reviews first, and the shape values must have",
  "- [Leases](api.html#leases) and [work queues](api.html#work-queues): coordinating several agents, with fencing tokens",
  "- [Activity log](api.html#activity-log) and [suspending a client](api.html#suspending-a-client): what an agent did, and the operator's kill switch",
  "- [Search](api.html#search): `POST /search` (MCP `search`), finding keys by their words or meaning under the prefixes an operator indexed; 409 `search_unavailable` elsewhere",
  "- [Change push](api.html#change-push): changes under a prefix sent to a Cloudflare Queue, and how a consumer applies them exactly once in effect",
];
for (const group of new Set(PAGES.map((page) => page.group))) {
  const pages = PAGES.filter(
    (page) => page.group === group && page.source !== "docs/agents.md",
  );
  llms.push("", `## ${GROUP_SECTIONS.get(group) ?? group}`, "");
  llms.push(...pages.map(llmsEntry));
}
const llmsText = `${llms.join("\n")}\n`;
for (const page of PAGES) {
  if (
    !llmsText.includes(`](${page.file})`) ||
    !llmsText.includes(`](${markdownFile(page)})`)
  ) {
    throw new Error(`docs: llms.txt does not list ${page.source}`);
  }
}
writeFileSync(join(OUT, "llms.txt"), llmsText);
const FULL_SOURCES = ["docs/agents.md", "docs/api.md"];
writeFileSync(
  join(OUT, "llms-full.txt"),
  `# stratadb: the agent guide and the API reference\n\n> The full text of ${FULL_SOURCES.map((source) => markdownFile(PAGE_OF_SOURCE.get(source))).join(" and ")}, for an AI agent to read at once. The OpenAPI document is openapi.json.\n\n${FULL_SOURCES.map(
    (source) => markdowns.get(markdownFile(PAGE_OF_SOURCE.get(source))),
  ).join("\n---\n\n")}`,
);

// Every link within the site must reach a page, and an anchor a heading;
// in the Markdown copies and llms.txt too.
const ids = new Map();
const htmls = new Map();
for (const file of SITE_FILES) {
  const html = readFileSync(join(OUT, file), "utf8");
  htmls.set(file, html);
  ids.set(file, new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1])));
}
const broken = [];
/** Checks one link of `file`; `page` is the HTML whose anchors `#x` means. */
function checkLink(file, href, page) {
  if (
    /^(https?:|mailto:)/.test(href) ||
    href.endsWith(".css") ||
    href.startsWith("assets/")
  )
    return;
  const [path, hash] = href.split("#");
  const target = path === "" ? page : path;
  // A Markdown copy's anchors are its page's headings.
  const html = target.endsWith(".md")
    ? target.replace(/\.md$/, ".html")
    : target;
  const known = ids.has(html) && existsSync(join(OUT, target));
  const other = !ids.has(html) && existsSync(join(OUT, target)) && !hash;
  if (!(known && (!hash || ids.get(html).has(hash))) && !other) {
    broken.push(`${file}: ${href}`);
  }
}
for (const [file, html] of htmls) {
  for (const [, href] of html.matchAll(/ href="([^"]+)"/g)) {
    checkLink(file, href, file);
  }
}
const texts = new Map([...markdowns, ["llms.txt", llmsText]]);
for (const [file, text] of texts) {
  const page = file.replace(/\.md$/, ".html");
  for (const [, href] of text.matchAll(/\]\(([^)\s]+)/g)) {
    checkLink(file, href, page);
  }
}
if (broken.length > 0) {
  console.error(
    `docs: ${broken.length} broken links:\n  ${broken.join("\n  ")}`,
  );
  process.exit(1);
}
console.log(
  `docs: ${PAGES.length} pages in ${relative(ROOT, OUT) || "."} (and their Markdown, openapi.json, llms.txt), every link checked`,
);
