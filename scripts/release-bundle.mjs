#!/usr/bin/env node
// Builds stratadb's release bundle: the Worker as Wrangler would upload
// it, with every account-specific name left as a "{{placeholder}}", so an
// installer that cannot run Wrangler (ore's install site, a Worker, and
// `ore-cli`'s API runner) can upload it through the Cloudflare API alone.
//
//   node scripts/release-bundle.mjs [--version <tag>] [--out <dir>]
//        [--archive <file.tar.gz>]
//
// `--version` defaults to the release tag on HEAD (a server tag, vX.Y.Z);
// `--out` to dist/bundles, which the "bundles" step of .ore/ci.json hands
// to the tag's release as stratadb-bundles-<tag>.tar.gz. `--archive` also
// writes a reproducible .tar.gz of the same files.
//
// The format is ore's "ore-bundles/1" (wonbyte/ore, cli/src/bundle.mjs),
// with one Worker, "stratadb":
//
//   manifest.json   { format, source: "stratadb", version, workers: {
//                     stratadb: { mainModule, modules: [{ name,
//                     contentType, file, sha256, size }], metadata,
//                     placeholders, secrets, features, crons,
//                     queueConsumers, workflows, containers } } }
//   stratadb/<module>   each module the upload carries
//   SHA256SUMS      the SHA-256 of every other file, for people
//
// `metadata` is Wrangler's upload metadata (bindings, compatibility date,
// the Durable Object classes in `exports`, observability), with each
// per-install value a placeholder ore's installer fills in
// (cli/src/api-install.mjs, installValues). `secrets` names the secrets
// the Worker cannot start without; their values are never in a bundle:
// the installer adds them to the upload as secret_text bindings.
//
// How: wrangler.jsonc is rendered by scripts/deploy-config.mjs for a
// made-up deployment whose every name is a sentinel ("tplx-..."), then
// `wrangler deploy --dry-run --outfile` writes exactly the upload it would
// send, without sending it (no account, no token). Each sentinel in the
// metadata becomes its placeholder, and a sentinel left anywhere else is
// an error. The output depends only on the sources: no times, files in a
// fixed order, fixed tar headers.
//
// This mirrors, rather than imports, ore's own builder
// (scripts/release-bundles.mjs, whose `--stratadb <checkout>` mode makes
// the same bundle from outside) and the tar writer of its
// cli/src/tar.mjs, both by the same author: a stratadb release must not
// need an ore checkout. The sentinels and the rate limits are ore's, so
// both builders give the same manifest; scripts/release-bundle.test.mjs
// pins the format against a fixture made by ore's builder.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, readBaseConfig, renderConfig } from "./deploy-config.mjs";

export const BUNDLE_FORMAT = "ore-bundles/1";
export const MANIFEST = "manifest.json";

/** The made-up deployment's name, for `--env`. */
const ENV = "bundle";

/**
 * Each placeholder and the sentinel that stands for it in the made-up
 * deployment: ore's names (installValues fills exactly these). A sentinel
 * passes the deploy settings' checks and occurs nowhere else.
 */
export const SENTINELS = Object.freeze({
  stratadbWorker: "tplx-stratadb",
  backupBucket: "tplx-backups",
  metricsDataset: "tplx_metrics",
  "rateLimit.RATE_LIMITER": "1999999011",
  "rateLimit.CALLER_RATE_LIMITER": "1999999012",
});

/**
 * The rate limits a bundle carries: those of deploy/example.json and of
 * production, and what ore-cli writes for an install (its STRATADB_LIMITS).
 * A limit is part of the code's upload, not a per-install name.
 */
export const LIMITS = Object.freeze({
  RATE_LIMITER: 600,
  CALLER_RATE_LIMITER: 6000,
});

/** A KV namespace's id is created at install; its placeholder is kv.<binding>. */
const kvPlaceholder = (/** @type {string} */ binding) => `kv.${binding}`;

/** A server release tag: v1.2.3, optionally with a pre-release (-rc.1). */
export const SERVER_TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** The deploy settings of the made-up deployment (no domain: an install routes it). */
export function templateSettings() {
  const s = SENTINELS;
  return {
    worker: s.stratadbWorker,
    backupBucket: s.backupBucket,
    metricsDataset: s.metricsDataset,
    rateLimits: Object.fromEntries(
      Object.entries(LIMITS).map(([name, limit]) => [
        name,
        {
          namespaceId: /** @type {Record<string, string>} */ (s)[
            `rateLimit.${name}`
          ],
          limit,
        },
      ]),
    ),
  };
}

/**
 * Reads the multipart body `wrangler deploy --outfile` writes. Source maps
 * stay out: they are for debugging, and the largest part.
 *
 * @param {Uint8Array} bytes
 * @returns {Promise<{ metadata: any, modules: { name: string, contentType: string, bytes: Uint8Array }[] }>}
 */
export async function parseUpload(bytes) {
  const first = new TextDecoder("latin1")
    .decode(bytes.subarray(0, 200))
    .split("\r\n")[0];
  if (!first?.startsWith("--")) throw new Error("not a multipart upload");
  const form = await new Response(bytes, {
    headers: {
      "content-type": `multipart/form-data; boundary=${first.slice(2)}`,
    },
  }).formData();
  let metadata;
  const modules = [];
  for (const [name, value] of form) {
    if (name === "metadata") {
      metadata = JSON.parse(
        typeof value === "string" ? value : await value.text(),
      );
    } else if (
      typeof value !== "string" &&
      value.type !== "application/source-map"
    ) {
      modules.push({
        name,
        contentType: value.type,
        bytes: new Uint8Array(await value.arrayBuffer()),
      });
    }
  }
  if (!metadata) throw new Error("the upload has no metadata");
  return { metadata, modules };
}

/**
 * `value` with every sentinel string replaced by its placeholder; throws
 * when a sentinel is left inside a longer string.
 */
export function templatize(value, sentinels = SENTINELS) {
  const byValue = new Map(
    Object.entries(sentinels).map(([name, sentinel]) => [
      sentinel,
      `{{${name}}}`,
    ]),
  );
  const walk = (v) => {
    if (typeof v === "string") {
      const replaced = byValue.get(v);
      if (replaced) return replaced;
      if (v.includes("tplx")) {
        throw new Error(`a sentinel is left in ${JSON.stringify(v)}`);
      }
      return v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, walk(x)]),
      );
    }
    return v;
  };
  return walk(value);
}

/** The placeholder names a value holds, sorted. */
export function placeholdersIn(value) {
  const names = new Set();
  for (const m of JSON.stringify(value).matchAll(
    /\{\{([A-Za-z][A-Za-z0-9_.]*)\}\}/g,
  )) {
    names.add(m[1]);
  }
  return [...names].sort();
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * The stratadb Worker's manifest entry and files, from what Wrangler would
 * upload and the rendered environment.
 *
 * @param {{ upload: { metadata: any, modules: { name: string, contentType: string, bytes: Uint8Array }[] }, env: any }} input
 * @returns {{ worker: Record<string, any>, files: [string, Uint8Array][] }}
 */
export function assembleWorker({ upload, env }) {
  const id = "stratadb";
  // stratadb uses none of these; ore's format has room for them, this
  // builder does not, so a change that adds one fails here, not at install.
  for (const key of ["queues", "workflows", "containers", "assets"]) {
    if (env[key] !== undefined) {
      throw new Error(`the bundle builder does not handle "${key}" yet`);
    }
  }
  const secrets = [...(env.secrets?.required ?? [])].sort();
  const kv = new Set((env.kv_namespaces ?? []).map((k) => k.binding));
  const {
    package_dependencies: _dependencies,
    assets: _assets,
    ...metadata
  } = upload.metadata;
  metadata.bindings = (metadata.bindings ?? []).flatMap((b) => {
    if (b.type !== "inherit") return [b];
    // A dry run shows required secrets as "inherit": the installer sets
    // them at upload. So does a KV namespace without an id: the installer
    // creates it and fills in its id.
    if (secrets.includes(b.name)) return [];
    if (kv.has(b.name)) {
      return [
        {
          name: b.name,
          type: "kv_namespace",
          namespace_id: `{{${kvPlaceholder(b.name)}}}`,
        },
      ];
    }
    throw new Error(`the binding ${b.name} has no value in the template`);
  });
  const template = templatize(metadata);
  const placeholders = placeholdersIn(template);
  const known = new Set([
    ...Object.keys(SENTINELS),
    ...[...kv].map(kvPlaceholder),
  ]);
  for (const name of placeholders) {
    if (!known.has(name)) throw new Error(`unknown placeholder {{${name}}}`);
  }

  const files = [];
  const modules = upload.modules.map((m) => {
    const file = `${id}/${m.name}`;
    files.push([file, m.bytes]);
    return {
      name: m.name,
      contentType: m.contentType,
      file,
      sha256: sha256(m.bytes),
      size: m.bytes.length,
    };
  });
  if (!modules.some((m) => m.name === metadata.main_module)) {
    throw new Error("the main module is not one of the upload's modules");
  }
  return {
    worker: {
      mainModule: metadata.main_module,
      modules,
      metadata: template,
      placeholders,
      secrets,
      features: {},
      crons: templatize([...(env.triggers?.crons ?? [])]),
      queueConsumers: [],
      workflows: [],
      containers: [],
    },
    files,
  };
}

/**
 * Every file of the bundle, in a fixed order: the Worker's files, then
 * manifest.json and SHA256SUMS.
 *
 * @param {string} version
 * @param {{ worker: Record<string, any>, files: [string, Uint8Array][] }} built
 * @returns {[string, Uint8Array][]}
 */
export function bundleFiles(version, built) {
  if (typeof version !== "string" || version === "") {
    throw new Error("the bundle needs a version");
  }
  const manifest = {
    format: BUNDLE_FORMAT,
    source: "stratadb",
    version,
    workers: { stratadb: built.worker },
  };
  const files = [...built.files].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  files.push([
    MANIFEST,
    new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`),
  ]);
  const sums = files.map(([path, bytes]) => `${sha256(bytes)}  ${path}\n`);
  files.push(["SHA256SUMS", new TextEncoder().encode(sums.join(""))]);
  return files;
}

const BLOCK = 512;

/**
 * A tar archive of `files`, in the order given, with fixed modes, owners
 * and times, so the same files give the same bytes (as ore's
 * cli/src/tar.mjs writes it; GNU long names for paths over 100 bytes).
 *
 * @param {[string, Uint8Array][]} files
 */
export function writeTar(files) {
  const parts = [];
  const encoder = new TextEncoder();
  const header = (name, size, type) => {
    const block = new Uint8Array(BLOCK);
    const put = (value, start, length) =>
      block.set(encoder.encode(value).subarray(0, length), start);
    const octal = (n, length) => n.toString(8).padStart(length - 1, "0");
    put(name, 0, 100);
    put(octal(0o644, 8), 100, 8);
    put(octal(0, 8), 108, 8);
    put(octal(0, 8), 116, 8);
    put(octal(size, 12), 124, 12);
    put(octal(0, 12), 136, 12);
    put("        ", 148, 8);
    put(type, 156, 1);
    put("ustar  ", 257, 8);
    let sum = 0;
    for (const b of block) sum += b;
    put(`${octal(sum, 7)}\0`, 148, 8);
    return block;
  };
  const pad = (body) => {
    parts.push(body);
    const rest = body.length % BLOCK;
    if (rest) parts.push(new Uint8Array(BLOCK - rest));
  };
  for (const [name, body] of files) {
    const encoded = encoder.encode(name);
    if (encoded.length > 100) {
      parts.push(header("././@LongLink", encoded.length + 1, "L"));
      pad(new Uint8Array([...encoded, 0]));
    }
    parts.push(header(name, body.length, "0"));
    pad(body);
  }
  parts.push(new Uint8Array(BLOCK * 2));
  return new Uint8Array(Buffer.concat(parts));
}

/** gzip through the Compression Streams API: no file name, no time. */
export async function gzip(bytes) {
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Writes the files under `out` (emptied first) and, when asked, a .tar.gz of them. */
export async function writeBundle(out, files, archive) {
  rmSync(out, { recursive: true, force: true });
  for (const [path, bytes] of files) {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    writeFileSync(join(out, path), bytes);
  }
  if (archive) {
    mkdirSync(dirname(archive), { recursive: true });
    writeFileSync(archive, await gzip(writeTar(files)));
  }
}

/** Runs `wrangler deploy --dry-run --outfile` and reads what it wrote. */
async function dryRun(config) {
  const dir = mkdtempSync(join(tmpdir(), "stratadb-bundle-"));
  const outfile = join(dir, "upload.multipart");
  try {
    execFileSync(
      "npx",
      [
        "--no",
        "wrangler",
        "deploy",
        "-c",
        config,
        "--env",
        ENV,
        "--dry-run",
        "--outfile",
        outfile,
      ],
      {
        cwd: ROOT,
        stdio: ["ignore", "ignore", "inherit"],
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      },
    );
    return await parseUpload(readFileSync(outfile));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Renders the made-up deployment and builds the Worker from Wrangler's dry run. */
export async function build() {
  const config = renderConfig(await readBaseConfig(), templateSettings(), ENV);
  // Its own file per process, ignored by git like every generated config.
  const path = join(ROOT, `.wrangler.${ENV}-${process.pid}.jsonc`);
  try {
    writeFileSync(path, JSON.stringify(config, null, 2));
    const upload = await dryRun(path);
    return assembleWorker({ upload, env: config.env[ENV] });
  } finally {
    rmSync(path, { force: true });
  }
}

/** The server release tag on HEAD, or "" without one. */
export function tagOnHead(cwd = ROOT) {
  let out = "";
  try {
    out = execFileSync("git", ["tag", "--points-at", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
  return (
    out
      .split("\n")
      .filter((tag) => SERVER_TAG.test(tag))
      .sort()
      .at(-1) ?? ""
  );
}

export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const match = argv[i].match(/^--(version|out|archive)$/);
    const value = argv[i + 1];
    if (!match || value === undefined || value.startsWith("--")) {
      throw new Error(`unknown or incomplete option ${argv[i]}`);
    }
    options[match[1]] = value;
  }
  return options;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const version = options.version ?? tagOnHead();
    if (!version) {
      throw new Error(
        "HEAD has no server release tag (vX.Y.Z): pass --version",
      );
    }
    if (!SERVER_TAG.test(version)) {
      throw new Error(
        `${version} is not a server release tag (vX.Y.Z or vX.Y.Z-pre)`,
      );
    }
    const out = options.out ?? join(ROOT, "dist", "bundles");
    await writeBundle(
      out,
      bundleFiles(version, await build()),
      options.archive,
    );
    console.log(out);
    if (options.archive) console.log(options.archive);
  } catch (error) {
    console.error(`release-bundle: ${error.message}`);
    process.exit(2);
  }
}
