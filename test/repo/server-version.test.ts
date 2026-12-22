/**
 * The server's version (src/core/version.ts) and the CHANGELOG's
 * "Server" headings, held together: the version is bumped by hand, and
 * this is what keeps it honest. Also the client's compatibility table
 * (client/README.md, "Server compatibility") against the client's
 * releases and the oldest server the compatibility check runs against
 * (scripts/compat-check.mjs).
 */
import { describe, expect, it } from "vitest";
import changelog from "../../CHANGELOG.md?raw";
import packageText from "../../package.json?raw";
import lockText from "../../package-lock.json?raw";
import clientPackageText from "../../client/package.json?raw";
import clientReadme from "../../client/README.md?raw";
import compatScript from "../../scripts/compat-check.mjs?raw";
import apiDoc from "../../docs/api.md?raw";
import { SERVER_FEATURES, SERVER_VERSION } from "../../src/core/version";
import { MCP_SERVER_VERSION } from "../../src/routes/mcp";
import { TOOLS_BY_NAME } from "../../src/routes/mcp-tools";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** -1, 0 or 1 as `a` is below, equal to or above `b` (both SEMVER). */
function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) {
      return Math.sign(difference);
    }
  }
  return 0;
}

/** The `### ` headings of one `## ` section of the CHANGELOG. */
function headingsOf(section: string): string[] {
  const start = changelog.indexOf(`\n## ${section}\n`);
  expect(start, section).toBeGreaterThanOrEqual(0);
  const end = changelog.indexOf("\n## ", start + 1);
  return changelog
    .slice(start, end < 0 ? undefined : end)
    .split("\n")
    .filter((line) => line.startsWith("### "))
    .map((line) => line.slice("### ".length).trim());
}

describe("the server's version", () => {
  it("is Semantic Versioning, and the one package.json and MCP report", () => {
    expect(SERVER_VERSION).toMatch(SEMVER);
    expect((JSON.parse(packageText) as { version: string }).version).toBe(
      SERVER_VERSION,
    );
    expect(MCP_SERVER_VERSION).toBe(SERVER_VERSION);
    // And the lock file's root package: npm ci refuses neither, but a
    // stale one would make the two disagree on what this release is.
    const lock = JSON.parse(lockText) as {
      version: string;
      packages: Record<string, { version?: string }>;
    };
    expect(lock.version).toBe(SERVER_VERSION);
    expect(lock.packages[""]?.version).toBe(SERVER_VERSION);
  });

  it("matches the CHANGELOG's Server headings", () => {
    const headings = headingsOf("Server");
    const numbered = headings
      .map((heading) => /^(\S+) \((\d{4}-\d{2}-\d{2})\)$/.exec(heading))
      .filter((match) => match !== null && SEMVER.test(match[1] ?? ""))
      .map((match) => match?.[1] ?? "");
    const first = headings[0] ?? "";
    if (first === "Unreleased") {
      // The changes under it will be released as SERVER_VERSION: above
      // every release already made.
      for (const version of numbered) {
        expect(compareVersions(SERVER_VERSION, version), version).toBe(1);
      }
    } else {
      // Just released: the newest heading is this version, dated.
      expect(first).toMatch(
        new RegExp(
          `^${SERVER_VERSION.replaceAll(".", "\\.")} \\(\\d{4}-\\d{2}-\\d{2}\\)$`,
        ),
      );
    }
    // Releases are listed newest first, each once.
    for (let i = 1; i < numbered.length; i++) {
      expect(
        compareVersions(numbered[i - 1] ?? "", numbered[i] ?? ""),
        `${numbered[i - 1]} above ${numbered[i]}`,
      ).toBe(1);
    }
    // Every heading is Unreleased (first only), a release, or one of the
    // dated or "Earlier" headings from before server versions (last).
    let legacy = false;
    headings.forEach((heading, index) => {
      if (heading === "Unreleased") {
        expect(index).toBe(0);
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(heading) || heading === "Earlier") {
        legacy = true;
      } else {
        expect(heading).toMatch(/^\S+ \(\d{4}-\d{2}-\d{2}\)$/);
        expect(legacy, `${heading} after the dated headings`).toBe(false);
      }
    });
  });

  it("lists sorted, distinct features, each documented", () => {
    expect([...SERVER_FEATURES]).toEqual(
      [...new Set(SERVER_FEATURES)].sort((a, b) => (a < b ? -1 : 1)),
    );
    const whoami = apiDoc.slice(
      apiDoc.indexOf("### Who am I"),
      apiDoc.indexOf("\n### ", apiDoc.indexOf("### Who am I") + 1),
    );
    for (const feature of SERVER_FEATURES) {
      expect(whoami, feature).toContain(`\`${feature}\``);
    }
  });
});

describe("the API reference's table of MCP tools", () => {
  it("has a row for every tool, and none for another", () => {
    // Review: `search` was served and had no row.
    const rows = [...apiDoc.matchAll(/^\| `([a-z_]+)` +\| `[A-Z]+ \//gm)].map(
      (match) => match[1],
    );
    expect(rows.toSorted((a, b) => ((a ?? "") < (b ?? "") ? -1 : 1))).toEqual(
      [...TOOLS_BY_NAME.keys()].toSorted((a, b) => (a < b ? -1 : 1)),
    );
  });
});

describe("the client's compatibility table", () => {
  const section = clientReadme.slice(
    clientReadme.indexOf("## Server compatibility"),
  );

  it("has a row for every client release from 0.5.0 on, and the next", () => {
    expect(section.length).toBeGreaterThan(0);
    const releases = headingsOf("Client").filter(
      (heading) =>
        heading === "Unreleased" ||
        (SEMVER.test(heading) && compareVersions(heading, "0.5.0") >= 0),
    );
    const current = (JSON.parse(clientPackageText) as { version: string })
      .version;
    expect(releases).toContain(current);
    for (const release of releases) {
      expect(section, release).toMatch(
        new RegExp(`^\\| ${release.replaceAll(".", "\\.")} +\\|`, "m"),
      );
    }
  });

  it("names the oldest server the compatibility check runs against", () => {
    const oldest = /^const OLDEST_SERVER = "([0-9a-f]{40})";$/m.exec(
      compatScript,
    )?.[1];
    expect(oldest).toBeDefined();
    expect(section).toContain(`\`${oldest?.slice(0, 7)}\``);
  });
});
