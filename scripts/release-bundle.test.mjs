// Tests for scripts/release-bundle.mjs, run by `npm run check` (`npm run
// test:deploy`) with `node --test`.
//
// The format is ore's ("ore-bundles/1", read by wonbyte/ore's
// cli/src/bundle.mjs), so the first test pins it: from the input in
// scripts/fixtures/release-bundle-ore.json, this builder must write the
// very bytes ore's own builder wrote for it. openBundle below is a small
// copy of the checks ore's reader makes before it installs anything; set
// ORE_CHECKOUT to an ore checkout to also run ore's real reader.
//
// The rest build the real bundle once, through `wrangler deploy --dry-run`
// (no account, nothing sent), and check what an installer relies on.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { after, test } from "node:test";
import { ROOT, readBaseConfig, readSettings } from "./deploy-config.mjs";
import {
  BUNDLE_FORMAT,
  LIMITS,
  SENTINELS,
  SERVER_TAG,
  assembleWorker,
  build,
  bundleFiles,
  gzip,
  parseArgs,
  placeholdersIn,
  templatize,
  writeBundle,
  writeTar,
} from "./release-bundle.mjs";

const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "release-bundle-test-"));
  dirs.push(dir);
  return dir;
};
const text = (bytes) => new TextDecoder().decode(bytes);
const encode = (value) => new TextEncoder().encode(value);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The files of a tar archive (regular files only, GNU long names), by path. */
function readTar(bytes) {
  const files = new Map();
  let at = 0;
  let longName;
  while (at + 512 <= bytes.length) {
    const header = bytes.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const field = (start, length) =>
      text(header.subarray(start, start + length)).replace(/\0.*$/s, "");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
    if (parseInt(field(148, 8).trim(), 8) !== sum) {
      throw new Error("tar: bad header checksum");
    }
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1) || "0";
    const prefix = field(345, 155);
    const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    const body = bytes.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = text(body).replace(/\0.*$/s, "");
      continue;
    }
    const path = (longName ?? name).replace(/^\.\//, "").replace(/\/$/, "");
    longName = undefined;
    if (type === "0" || type === "7") files.set(path, body.slice());
  }
  return files;
}

/**
 * The checks ore's reader (openBundle, checkManifest) makes before an
 * install changes anything; throws naming the first problem.
 */
function openBundle(archive) {
  const files = readTar(gunzipSync(archive));
  const manifestPath = [...files.keys()]
    .filter((p) => p === "manifest.json" || p.endsWith("/manifest.json"))
    .sort((a, b) => a.length - b.length)[0];
  if (!manifestPath) throw new Error("the bundle has no manifest.json");
  const root = manifestPath.slice(0, -"manifest.json".length);
  const m = JSON.parse(text(files.get(manifestPath)));
  assert.equal(m.format, BUNDLE_FORMAT);
  assert.equal(m.source, "stratadb");
  assert.ok(typeof m.version === "string" && m.version !== "");
  for (const [id, w] of Object.entries(m.workers)) {
    assert.match(id, /^[a-z][a-z0-9-]*$/);
    assert.ok(w.modules.some((mod) => mod.name === w.mainModule));
    assert.equal(typeof w.metadata, "object");
    for (const key of [
      "placeholders",
      "secrets",
      "crons",
      "queueConsumers",
      "workflows",
      "containers",
    ]) {
      assert.ok(Array.isArray(w[key]), `${key} must be a list`);
    }
    assert.equal(typeof w.features, "object");
    for (const name of placeholdersIn(w)) {
      assert.ok(w.placeholders.includes(name), `{{${name}}} not declared`);
    }
    for (const e of w.modules) {
      assert.match(e.file, /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/);
      const bytes = files.get(root + e.file);
      if (!bytes) throw new Error(`${e.file} is missing from the bundle`);
      if (bytes.length !== e.size) throw new Error(`${e.file}: wrong size`);
      if (sha256(bytes) !== e.sha256) {
        throw new Error(`${e.file} does not match its checksum`);
      }
    }
  }
  return { manifest: m, files, root };
}

/** ore's real reader, when an ore checkout is at hand. */
async function oreOpenBundle(archive) {
  if (!process.env.ORE_CHECKOUT) return;
  const { openBundle: open } = await import(
    join(process.env.ORE_CHECKOUT, "cli/src/bundle.mjs")
  );
  await open(new Uint8Array(archive), { source: "stratadb" });
}

const fixture = JSON.parse(
  readFileSync(join(ROOT, "scripts/fixtures/release-bundle-ore.json"), "utf8"),
);
const fixtureFiles = () =>
  bundleFiles(
    fixture.input.version,
    assembleWorker({
      upload: {
        metadata: structuredClone(fixture.input.upload.metadata),
        modules: fixture.input.upload.modules.map((m) => ({
          name: m.name,
          contentType: m.contentType,
          bytes: encode(m.text),
        })),
      },
      env: fixture.input.env,
    }),
  );

test("the same bytes as ore's builder, for the fixture's upload", () => {
  const files = fixtureFiles();
  const byName = new Map(files);
  assert.deepEqual(
    files.map(([path]) => path),
    fixture.files,
  );
  assert.equal(text(byName.get("manifest.json")), fixture.manifest);
  assert.equal(text(byName.get("SHA256SUMS")), fixture.sha256sums);
});

test("ore's reader accepts the archive, and refuses a tampered one", async () => {
  const files = fixtureFiles();
  const archive = await gzip(writeTar(files));
  const { manifest } = openBundle(archive);
  assert.equal(manifest.version, "v1.2.3");
  await oreOpenBundle(archive);

  // One byte of a module changed, the manifest left alone.
  const tampered = files.map(([path, bytes]) => {
    if (path !== "stratadb/index.js") return [path, bytes];
    const copy = bytes.slice();
    copy[0] ^= 1;
    return [path, copy];
  });
  const bad = await gzip(writeTar(tampered));
  assert.throws(() => openBundle(bad), /does not match its checksum/);
  if (process.env.ORE_CHECKOUT) {
    await assert.rejects(oreOpenBundle(bad), /does not match its checksum/);
  }
  // A module dropped.
  const short = await gzip(
    writeTar(files.filter(([path]) => path !== "stratadb/chunk.wasm")),
  );
  assert.throws(() => openBundle(short), /missing from the bundle/);
});

test("SHA256SUMS lists every other file", () => {
  const files = fixtureFiles();
  const sums = text(files.at(-1)[1]);
  assert.equal(files.at(-1)[0], "SHA256SUMS");
  assert.equal(
    sums,
    files
      .slice(0, -1)
      .map(([path, bytes]) => `${sha256(bytes)}  ${path}\n`)
      .join(""),
  );
});

test("a CI-style archive under dist/bundles opens too", async () => {
  // ore's CI packs a release step's outputs with their directory.
  const files = fixtureFiles().map(([p, b]) => [`dist/bundles/${p}`, b]);
  const { root } = openBundle(await gzip(writeTar(files)));
  assert.equal(root, "dist/bundles/");
});

test("mistakes in the template are refused", () => {
  assert.throws(
    () => templatize({ a: `${SENTINELS.backupBucket}-old` }),
    /a sentinel is left/,
  );
  const input = fixture.input;
  const upload = (bindings) => ({
    metadata: { ...input.upload.metadata, bindings },
    modules: [{ name: "index.js", contentType: "x", bytes: encode("") }],
  });
  assert.throws(
    () =>
      assembleWorker({
        upload: upload([{ name: "OTHER", type: "inherit" }]),
        env: input.env,
      }),
    /OTHER has no value/,
  );
  assert.throws(
    () =>
      assembleWorker({
        upload: upload([]),
        env: { ...input.env, queues: { producers: [] } },
      }),
    /"queues"/,
  );
  assert.throws(() => bundleFiles("", { worker: {}, files: [] }), /version/);
});

test("server tags only", () => {
  for (const tag of ["v0.1.0", "v1.20.3", "v2.0.0-rc.1"]) {
    assert.match(tag, SERVER_TAG);
  }
  for (const tag of ["client/v0.3.5", "client-v0.3.5", "0.1.0", "main", "v1"]) {
    assert.doesNotMatch(tag, SERVER_TAG);
  }
  assert.deepEqual(parseArgs(["--version", "v1.0.0", "--out", "x"]), {
    version: "v1.0.0",
    out: "x",
  });
  assert.throws(() => parseArgs(["--deploy", "x"]), /unknown/);
  assert.throws(() => parseArgs(["--version"]), /incomplete/);
});

// The real bundle, built twice from the sources.
const real = (async () => {
  const one = bundleFiles("v0.0.0-test", await build());
  const two = bundleFiles("v0.0.0-test", await build());
  return { one, two };
})();
real.catch(() => {}); // each test that awaits it reports the failure

test("building twice gives the same files and the same archive", async () => {
  const { one, two } = await real;
  assert.deepEqual(
    one.map(([p]) => p),
    two.map(([p]) => p),
  );
  for (let i = 0; i < one.length; i++) {
    assert.equal(sha256(one[i][1]), sha256(two[i][1]), one[i][0]);
  }
  const dir = temp();
  await writeBundle(join(dir, "a"), one, join(dir, "a.tar.gz"));
  await writeBundle(join(dir, "b"), two, join(dir, "b.tar.gz"));
  const a = readFileSync(join(dir, "a.tar.gz"));
  assert.equal(sha256(a), sha256(readFileSync(join(dir, "b.tar.gz"))));
  assert.equal(
    readFileSync(join(dir, "a", "manifest.json"), "utf8"),
    text(new Map(one).get("manifest.json")),
  );
  openBundle(a);
  await oreOpenBundle(a);
});

test("the manifest has stratadb's Worker as ore's installer expects it", async () => {
  const { one } = await real;
  const base = await readBaseConfig();
  const { manifest } = openBundle(await gzip(writeTar(one)));
  assert.deepEqual(Object.keys(manifest.workers), ["stratadb"]);
  const w = manifest.workers.stratadb;
  assert.equal(w.mainModule, w.metadata.main_module);
  assert.deepEqual(
    w.modules.map((m) => m.file),
    w.modules.map((m) => `stratadb/${m.name}`),
  );
  assert.ok(w.modules.every((m) => m.contentType !== "application/source-map"));
  // The placeholders ore's installValues fills, and no others.
  assert.deepEqual(w.placeholders, [
    "backupBucket",
    "kv.CONFIG",
    "kv.SHARD_MAP",
    "metricsDataset",
    "rateLimit.CALLER_RATE_LIMITER",
    "rateLimit.RATE_LIMITER",
    "stratadbWorker",
  ]);
  assert.deepEqual(w.crons, base.triggers.crons);
  assert.deepEqual(w.features, {});
  assert.equal(w.metadata.compatibility_date, base.compatibility_date);
  assert.deepEqual(w.metadata.exports, base.exports);
  const bindings = new Map(w.metadata.bindings.map((b) => [b.name, b]));
  for (const { name, class_name } of base.durable_objects.bindings) {
    assert.deepEqual(bindings.get(name), {
      name,
      type: "durable_object_namespace",
      class_name,
    });
  }
  assert.equal(bindings.get("DEPLOYMENT").text, "{{stratadbWorker}}");
  assert.equal(bindings.get("BACKUPS").bucket_name, "{{backupBucket}}");
  assert.equal(bindings.get("METRICS").dataset, "{{metricsDataset}}");
  for (const { binding } of base.kv_namespaces) {
    assert.equal(bindings.get(binding).namespace_id, `{{kv.${binding}}}`);
  }
  for (const { name } of base.ratelimits) {
    const limit = bindings.get(name);
    assert.equal(limit.namespace_id, `{{rateLimit.${name}}}`);
    assert.equal(limit.simple.limit, LIMITS[name]);
  }
  // Deployment-wide settings an install never changes are not left out.
  assert.equal(bindings.get("CF_VERSION_METADATA").type, "version_metadata");
  assert.deepEqual(w.metadata.observability, base.observability);
});

test("no account's names or ids are in the bundle", async () => {
  const { one } = await real;
  const all = one.map(([, bytes]) => text(bytes)).join("\n");
  const manifest = text(new Map(one).get("manifest.json"));
  assert.ok(!all.includes("tplx"), "a sentinel is left");
  assert.ok(!manifest.includes("wonbyte"));
  for (const name of ["production", "loadtest", "example"]) {
    const s = readSettings(name);
    for (const value of [
      s.worker,
      s.domain,
      s.backupBucket,
      s.metricsDataset,
      ...Object.values(s.kvNamespaceIds ?? {}),
    ]) {
      if (value !== undefined) assert.ok(!all.includes(value), value);
    }
  }
  // Every value an account owns is a placeholder: walk the metadata.
  const w = JSON.parse(manifest).workers.stratadb;
  for (const b of w.metadata.bindings) {
    for (const key of ["namespace_id", "bucket_name", "dataset", "id"]) {
      if (key in b) assert.match(b[key], /^\{\{[^}]+\}\}$/, `${b.name}.${key}`);
    }
  }
  assert.equal(w.metadata.routes, undefined);
  assert.equal(w.metadata.account_id, undefined);
});

test("secrets are named, never valued", async () => {
  const { one } = await real;
  const base = await readBaseConfig();
  const w = JSON.parse(text(new Map(one).get("manifest.json"))).workers
    .stratadb;
  assert.deepEqual(w.secrets, [...base.secrets.required].sort());
  for (const b of w.metadata.bindings) {
    assert.ok(!w.secrets.includes(b.name), `${b.name} has a binding`);
    assert.ok(!["secret_text", "secret_key", "inherit"].includes(b.type));
  }
  // An installer fills every placeholder and adds the secrets itself.
  const values = Object.fromEntries(
    w.placeholders.map((name) => [name, `value-of-${name}`]),
  );
  const filled = JSON.stringify(w.metadata).replace(
    /\{\{([^}]+)\}\}/g,
    (_, name) => values[name],
  );
  assert.ok(!filled.includes("{{"));
});

test("the release step builds the bundle on tags, with no secrets", () => {
  const ci = JSON.parse(readFileSync(join(ROOT, ".ore/ci.json"), "utf8"));
  assert.deepEqual(ci.on.tags, ["*"]);
  const step = ci.steps.find((s) => s.name === "bundles");
  assert.ok(step, "a bundles step");
  assert.equal(step.release, true);
  assert.deepEqual(step.on, { tags: ["*"] });
  assert.deepEqual(step.outputs, ["dist/bundles"]);
  assert.equal(step.secrets, undefined);
  assert.equal(step.environment, undefined);
  assert.match(
    step.run,
    /node scripts\/release-bundle\.mjs --out dist\/bundles/,
  );
  assert.doesNotMatch(step.run, /deploy\.sh|wrangler/);
  // A tag runs install, check and oldest-node, then the bundle; nothing
  // that holds a secret or deploys runs for a tag.
  for (const s of ci.steps) {
    if (s.secrets || /deploy/.test(s.run)) {
      assert.ok(
        s.on && !s.on.tags,
        `${s.name} must not run for a tag (it has secrets or deploys)`,
      );
    }
  }
});
