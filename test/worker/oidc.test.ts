import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  claimsHold,
  clientOfOidcToken,
  CLOCK_SKEW_SECONDS,
  deleteOidcSettings,
  loadOidcSettings,
  MAX_LIFETIME_SECONDS,
  MAX_PINNED_KEYS,
  saveOidcSettings,
  UNPINNED_WARNING_INTERVAL_MS,
  validateOidcSettings,
  warnOfUnpinnedKey,
  type OidcSettings,
} from "../../src/worker/oidc";
import { DomainError } from "../../src/core/errors";
import {
  call,
  callAnonymous,
  callJson,
  clockPast,
  envWith,
  unique,
  type ErrorBody,
} from "../support/helpers";
import { runtimeNow } from "../support/clock";
import {
  asRecordBeforeIds,
  createdAgainInSameMillisecond,
  createdAgainLater,
} from "../support/client-records";

/** An account id: 32 hex digits. */
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ISSUER = `https://oidc.cloudflare.com/accounts/${ACCOUNT}`;
const AUDIENCE = "stratadb-test";

interface SigningKey {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly jwk: { kty: string; crv: string; kid: string; x: string; y: string };
}

async function signingKey(kid: string): Promise<SigningKey> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in pair)) {
    throw new Error("ECDSA generated no key pair");
  }
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  if (exported instanceof ArrayBuffer) {
    throw new Error("a JWK export gave bytes");
  }
  return {
    kid,
    privateKey: pair.privateKey,
    jwk: {
      kty: "EC",
      crv: "P-256",
      kid,
      x: String(exported.x),
      y: String(exported.y),
    },
  };
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function encodeJson(value: object): string {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

/** A compact ES256 JWT, as `getToken()` would return one. */
async function sign(
  key: SigningKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "ES256", typ: "JWT", kid: key.kid },
): Promise<string> {
  const input = `${encodeJson(header)}.${encodeJson(claims)}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key.privateKey,
    new TextEncoder().encode(input),
  );
  return `${input}.${base64url(new Uint8Array(signature))}`;
}

function now(): number {
  return Math.floor(runtimeNow() / 1000);
}

function claimsFor(
  subject: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: subject,
    iat: now(),
    exp: now() + 300,
    jti: crypto.randomUUID(),
    ...extra,
  };
}

function withBearer(path: string, token: string): Promise<Response> {
  return callAnonymous(path, { headers: { authorization: `Bearer ${token}` } });
}

async function status(response: Response): Promise<number> {
  await response.body?.cancel();
  return response.status;
}

function clientName(prefix: string): string {
  return unique(prefix).toLowerCase().slice(0, 32);
}

describe("Workers OIDC tokens", () => {
  let pinned: SigningKey;
  let unpinned: SigningKey;
  /** Pinned, and used by one test only, so that it is not yet imported. */
  let fresh: SigningKey;
  /** Bound to an unscoped client. */
  const worker = "worker:aaaa1111";
  /** Bound to a client scoped to keys under "scoped/". */
  const scopedWorker = "worker:bbbb2222";
  /** Bound to a client that does not exist (deleted). */
  const orphanWorker = "worker:cccc3333";
  /** Bound to a read-only client. */
  const readerWorker = "worker:eeee5555";
  /** Bound to a client whose policy allows minting tokens. */
  const delegatingWorker = "worker:ffff6666";
  let delegatingClient: string;
  let readerClient: string;
  let client: string;
  let scopedClient: string;
  let goneClient: string;
  /** A time at or after goneClient's creation. */
  let goneCreatedBy: number;

  beforeAll(async () => {
    pinned = await signingKey("key-1");
    unpinned = await signingKey("key-2");
    fresh = await signingKey("key-3");
    client = clientName("oidc");
    scopedClient = clientName("oidcscoped");
    goneClient = clientName("gone");
    readerClient = clientName("oidcreader");
    delegatingClient = clientName("oidcdeleg");
    const delegated = await callJson("POST", "/admin/clients", {
      name: delegatingClient,
      policy: { delegation: true },
    });
    expect(await status(delegated)).toBe(201);
    for (const [name, scope] of [
      [client, undefined],
      [scopedClient, { keys: ["scoped/"] }],
      [goneClient, undefined],
      [readerClient, { keys: null, ledger: "read", readOnly: true }],
    ] as const) {
      const created = await callJson("POST", "/admin/clients", { name, scope });
      expect(await status(created)).toBe(201);
    }
    goneCreatedBy = runtimeNow();
    const put = await callJson("PUT", "/admin/oidc", {
      issuer: ISSUER,
      audience: AUDIENCE,
      keys: [
        { ...pinned.jwk, alg: "ES256", use: "sig" },
        { ...fresh.jwk, alg: "ES256", use: "sig" },
      ],
      subjects: [
        { subject: worker, client },
        { subject: scopedWorker, client: scopedClient },
        { subject: orphanWorker, client: goneClient },
        { subject: readerWorker, client: readerClient },
        { subject: delegatingWorker, client: delegatingClient },
      ],
    });
    expect(await status(put)).toBe(200);
    const deleted = await call(`/admin/clients/${goneClient}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBeLessThan(300);
    await deleted.body?.cancel();
  });

  it("opens the data routes as the bound client", async () => {
    const token = await sign(pinned, claimsFor(worker));
    expect(await status(await withBearer("/", token))).toBe(200);
  });

  it("gives the bound client's scope", async () => {
    const token = await sign(pinned, claimsFor(scopedWorker));
    const inside = await callAnonymous(
      `/kv/${encodeURIComponent("scoped/a")}`,
      {
        method: "PUT",
        body: "v",
        headers: { authorization: `Bearer ${token}` },
      },
    );
    expect(await status(inside)).toBe(201);
    const outside = await callAnonymous(
      `/kv/${encodeURIComponent("other/a")}`,
      {
        method: "PUT",
        body: "v",
        headers: { authorization: `Bearer ${token}` },
      },
    );
    expect(await status(outside)).toBe(403);
  });

  it("answers /whoami as the bound client, by OIDC", async () => {
    const token = await sign(pinned, claimsFor(scopedWorker));
    const response = await withBearer("/whoami", token);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      client: scopedClient,
      auth: "oidc",
      scope: { keys: ["scoped/"], ledger: "none", readOnly: false },
    });
  });

  it("lists its client's minted tokens but mints none", async () => {
    const token = await sign(pinned, claimsFor(delegatingWorker));
    const listed = await withBearer("/tokens", token);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ tokens: [] });
    const minted = await callAnonymous("/tokens", {
      method: "POST",
      body: JSON.stringify({ ttlSeconds: 600 }),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
    });
    expect(minted.status).toBe(403);
    expect(await minted.json()).toMatchObject({ error: "forbidden" });
  });

  it("does not hold a request on another's import of the key that never finished", async () => {
    const token = await sign(fresh, claimsFor(worker));
    const real = crypto.subtle.importKey.bind(crypto.subtle);
    const spy = vi
      .spyOn(crypto.subtle, "importKey")
      // The first request's import never settles, as one a request that
      // has ended left behind.
      .mockImplementationOnce(() => new Promise<CryptoKey>(() => {}));
    try {
      void clientOfOidcToken(env, token, unique("stalled"));
      spy.mockImplementation(real);
      expect(await clientOfOidcToken(env, token, unique("next"))).toMatchObject(
        { name: client },
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps a read-only client's Worker to reads", async () => {
    const token = await sign(pinned, claimsFor(readerWorker));
    const who = await withBearer("/whoami", token);
    expect(await who.json()).toMatchObject({
      client: readerClient,
      auth: "oidc",
      scope: { readOnly: true },
    });
    const key = encodeURIComponent(unique("oidc-ro"));
    expect(await status(await withBearer(`/kv/${key}`, token))).toBe(404);
    const write = await callAnonymous(`/kv/${key}`, {
      method: "PUT",
      body: "v",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(write.status).toBe(403);
    expect((await write.json<ErrorBody>()).error).toBe("forbidden");
  });

  it("never opens the operator routes", async () => {
    const token = await sign(pinned, claimsFor(worker));
    expect(await status(await withBearer("/admin/clients", token))).toBe(401);
  });

  it.each([
    ["a Preview's subject", { sub: `${worker}:preview:p1` }],
    ["local development's subject", { sub: `${worker}:dev` }],
    ["an unbound subject", { sub: "worker:dddd4444" }],
    ["another issuer", { iss: `${ISSUER}/federated` }],
    ["another account", { iss: ISSUER.replace("0123", "fedc") }],
    ["another audience", { aud: "someone-else" }],
    ["an expired token", { iat: now() - 900, exp: now() - 600 }],
    ["a token from the future", { iat: now() + 600, exp: now() + 900 }],
    ["a token living too long", { exp: now() + MAX_LIFETIME_SECONDS + 60 }],
    ["a token without exp", { exp: undefined }],
    ["a token not yet valid", { nbf: now() + 600 }],
  ])("refuses %s", async (_, change) => {
    const token = await sign(pinned, claimsFor(worker, change));
    expect(await status(await withBearer("/", token))).toBe(401);
  });

  it("refuses a client that was deleted", async () => {
    const token = await sign(pinned, claimsFor(orphanWorker));
    expect(await status(await withBearer("/", token))).toBe(401);
  });

  it("refuses a key that is not pinned", async () => {
    const token = await sign(unpinned, claimsFor(worker), {
      alg: "ES256",
      kid: unpinned.kid,
    });
    expect(await status(await withBearer("/", token))).toBe(401);
  });

  it("refuses a pinned key id on another key's signature", async () => {
    const token = await sign(unpinned, claimsFor(worker), {
      alg: "ES256",
      kid: pinned.kid,
    });
    expect(await status(await withBearer("/", token))).toBe(401);
  });

  it.each([
    ["alg none", { alg: "none" }],
    ["HS256", { alg: "HS256" }],
    ["a crit header", { alg: "ES256", crit: ["exp"] }],
  ])("refuses a header with %s", async (_, header) => {
    const token = await sign(pinned, claimsFor(worker), {
      kid: pinned.kid,
      ...header,
    });
    expect(await status(await withBearer("/", token))).toBe(401);
  });

  it("refuses a payload changed after signing", async () => {
    const token = await sign(pinned, claimsFor(scopedWorker));
    const [header, , signature] = token.split(".");
    const forged = `${header}.${encodeJson(claimsFor(worker))}.${signature}`;
    expect(await status(await withBearer("/", forged))).toBe(401);
  });

  it("does not let a client created again under the name take a binding", async () => {
    // The name is free again; whoever creates it now is another client,
    // one created at a later time.
    await clockPast(goneCreatedBy);
    const again = await callJson("POST", "/admin/clients", {
      name: goneClient,
    });
    expect(await status(again)).toBe(201);
    const token = await sign(pinned, claimsFor(orphanWorker));
    expect(await status(await withBearer("/", token))).toBe(401);
    // Saving the stored settings back (a key rotation) keeps it so.
    const current = await (
      await call("/admin/oidc")
    ).json<{
      oidc: Record<string, unknown>;
    }>();
    // As scripts/oidc-keys.mjs builds it: fresh keys, the stored subjects.
    const resaved = await callJson("PUT", "/admin/oidc", {
      ...current.oidc,
      keys: [{ ...pinned.jwk, alg: "ES256", use: "sig" }],
    });
    expect(resaved.status).toBe(400);
    expect((await resaved.json<ErrorBody>()).reason).toMatch(/created again/);
    expect(await status(await withBearer("/", token))).toBe(401);
  });

  it("keeps the other bindings when the stored settings are saved back", async () => {
    const current = await (
      await call("/admin/oidc")
    ).json<{
      oidc: { subjects: { subject: string }[] } & Record<string, unknown>;
    }>();
    const kept = {
      ...current.oidc,
      keys: [{ ...pinned.jwk, alg: "ES256", use: "sig" }],
      subjects: current.oidc.subjects.filter(
        (one) => one.subject !== orphanWorker,
      ),
    };
    const saved = await callJson("PUT", "/admin/oidc", kept);
    expect(saved.status, await saved.clone().text()).toBe(200);
    await saved.body?.cancel();
    const token = await sign(pinned, claimsFor(worker));
    expect(await status(await withBearer("/", token))).toBe(200);
  });

  it("refuses a binding to a client that does not exist", async () => {
    const put = await callJson("PUT", "/admin/oidc", {
      issuer: ISSUER,
      audience: AUDIENCE,
      keys: [{ ...pinned.jwk, alg: "ES256", use: "sig" }],
      subjects: [{ subject: worker, client: clientName("nobody") }],
    });
    expect(put.status).toBe(400);
    expect((await put.json<ErrorBody>()).error).toBe("invalid_request");
    // The settings stored before still hold.
    const token = await sign(pinned, claimsFor(worker));
    expect(await status(await withBearer("/", token))).toBe(200);
  });

  it("answers the settings to the admin token, and refuses bad ones", async () => {
    const got = await call("/admin/oidc");
    expect(got.status).toBe(200);
    const body = await got.json<{ oidc: { issuer: string } }>();
    expect(body.oidc.issuer).toBe(ISSUER);
    const bad = await callJson("PUT", "/admin/oidc", {
      issuer: `${ISSUER}/federated`,
      audience: AUDIENCE,
      keys: [pinned.jwk],
      subjects: [],
    });
    expect(bad.status).toBe(400);
    expect((await bad.json<ErrorBody>()).error).toBe("invalid_request");
  });
});

describe("OIDC settings validation", () => {
  let jwk: SigningKey["jwk"];
  beforeAll(async () => {
    jwk = (await signingKey("k")).jwk;
  });
  const base = () => ({
    issuer: ISSUER,
    audience: AUDIENCE,
    keys: [jwk],
    subjects: [{ subject: "worker:abc", client: "app" }],
  });

  it("accepts well-formed settings", async () => {
    const settings = await validateOidcSettings(base());
    expect(settings.keys).toEqual([{ kid: "k", x: jwk.x, y: jwk.y }]);
  });

  it.each([
    ["the federated issuer", { issuer: `${ISSUER}/federated` }],
    ["another host", { issuer: `https://example.com/accounts/${ACCOUNT}` }],
    ["no keys", { keys: [] }],
    ["a private key", { keys: [{ ...base().keys[0], d: "x".repeat(43) }] }],
    ["an RSA key", { keys: [{ ...base().keys[0], kty: "RSA" }] }],
    [
      "a point off the curve",
      { keys: [{ ...base().keys[0], y: "A".repeat(43) }] },
    ],
    [
      "too many keys",
      {
        keys: Array.from({ length: MAX_PINNED_KEYS + 1 }, (_, i) => ({
          ...base().keys[0],
          kid: `k${i}`,
        })),
      },
    ],
    ["the same kid twice", { keys: [base().keys[0], base().keys[0]] }],
    [
      "a Preview subject",
      { subjects: [{ subject: "worker:abc:preview:p", client: "app" }] },
    ],
    [
      "a reserved client",
      { subjects: [{ subject: "worker:abc", client: "admin" }] },
    ],
    [
      "a subject bound twice",
      {
        subjects: [
          { subject: "worker:abc", client: "app" },
          { subject: "worker:abc", client: "other" },
        ],
      },
    ],
    ["an unknown field", { extra: true }],
  ])("refuses %s", async (_, change) => {
    await expect(
      validateOidcSettings({ ...base(), ...change }),
    ).rejects.toThrow(DomainError);
  });
});

describe("OIDC claims", () => {
  const settings = { issuer: ISSUER, audience: AUDIENCE };
  const at = 1_800_000_000;
  const claims = (extra: Record<string, unknown> = {}) => ({
    iss: ISSUER,
    aud: AUDIENCE,
    iat: at,
    exp: at + 300,
    ...extra,
  });

  it("holds within the clock skew either side", () => {
    expect(claimsHold(claims(), settings, at - CLOCK_SKEW_SECONDS)).toBe(true);
    expect(
      claimsHold(claims(), settings, at + 300 + CLOCK_SKEW_SECONDS - 1),
    ).toBe(true);
    expect(claimsHold(claims(), settings, at + 300 + CLOCK_SKEW_SECONDS)).toBe(
      false,
    );
    expect(claimsHold(claims(), settings, at - CLOCK_SKEW_SECONDS - 1)).toBe(
      false,
    );
  });

  it("takes an audience list that includes ours", () => {
    expect(claimsHold(claims({ aud: ["x", AUDIENCE] }), settings, at)).toBe(
      true,
    );
    expect(claimsHold(claims({ aud: ["x"] }), settings, at)).toBe(false);
  });

  it("needs whole-second times", () => {
    expect(claimsHold(claims({ exp: "9999999999" }), settings, at)).toBe(false);
    expect(claimsHold(claims({ iat: at + 0.5 }), settings, at)).toBe(false);
  });
});

describe("OIDC settings storage", () => {
  it("is in the CONFIG namespace under oidc", async () => {
    expect(await env.CONFIG.get("oidc")).not.toBeNull();
  });
});

describe("OIDC warnings", () => {
  it("warns of a key that is not pinned at most once a minute", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      // Far ahead of the real clock, so no earlier warning counts.
      const t0 = runtimeNow() + 365 * 24 * 3600 * 1000;
      expect(warnOfUnpinnedKey("r1", t0)).toBe(true);
      expect(warnOfUnpinnedKey("r2", t0 + 1)).toBe(false);
      expect(
        warnOfUnpinnedKey("r3", t0 + UNPINNED_WARNING_INTERVAL_MS - 1),
      ).toBe(false);
      expect(warnOfUnpinnedKey("r4", t0 + UNPINNED_WARNING_INTERVAL_MS)).toBe(
        true,
      );
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("OIDC settings cache", () => {
  it("does not keep settings read before a change", async () => {
    const before: OidcSettings = {
      issuer: "before",
      audience: AUDIENCE,
      keys: [],
      subjects: [],
    };
    const after: OidcSettings = { ...before, issuer: "after" };
    let stored: unknown = before;
    let release: (() => void) | undefined;
    let reads = 0;
    // A CONFIG namespace whose first read answers only when released, with
    // what was stored when it started.
    const fake = envWith({
      CONFIG: {
        get: async () => {
          reads += 1;
          const seen = stored;
          if (reads === 1) {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return seen;
        },
        put: async (_key: string, value: string) => {
          stored = JSON.parse(value);
        },
        delete: async () => {
          stored = null;
        },
      },
    });
    try {
      await deleteOidcSettings(fake);
      stored = before;
      const slow = loadOidcSettings(fake);
      await saveOidcSettings(fake, after);
      release?.();
      expect(await slow).toEqual(before);
      // The slow read's answer was not cached: this one reads anew.
      expect(await loadOidcSettings(fake)).toEqual(after);
      expect(reads).toBe(2);
    } finally {
      // Leaves no fake settings cached for the other tests.
      await deleteOidcSettings(fake);
    }
  });
});

describe("a Workers OIDC binding and its client's id", () => {
  let key: SigningKey;

  beforeAll(async () => {
    key = await signingKey("key-ids");
  });

  function settingsWith(subjects: readonly object[]): object {
    return {
      issuer: ISSUER,
      audience: AUDIENCE,
      keys: [{ ...key.jwk, alg: "ES256", use: "sig" }],
      subjects,
    };
  }

  async function stored(): Promise<Record<string, unknown>> {
    const got = await call("/admin/oidc");
    expect(got.status).toBe(200);
    return (await got.json<{ oidc: Record<string, unknown> }>()).oidc;
  }

  it("does not stand for a client made again in the same millisecond", async () => {
    const subject = "worker:dddd4444";
    const name = clientName("oidcsame");
    expect(
      await status(await callJson("POST", "/admin/clients", { name })),
    ).toBe(201);
    const put = await callJson(
      "PUT",
      "/admin/oidc",
      settingsWith([{ subject, client: name }]),
    );
    expect(put.status).toBe(200);
    // The id is internal: the operator is shown the creation time only.
    expect(await put.text()).not.toContain("clientId");
    const current = await stored();
    expect(JSON.stringify(current)).not.toContain("clientId");
    const token = await sign(key, claimsFor(subject));
    expect(await status(await withBearer("/", token))).toBe(200);
    await createdAgainInSameMillisecond(name);
    expect(await status(await withBearer("/", token))).toBe(401);
    // The settings saved back as shown (the same createdAt) still name
    // the old client: refused, as for one created at another time.
    const resaved = await callJson("PUT", "/admin/oidc", {
      ...current,
      keys: [{ ...key.jwk, alg: "ES256", use: "sig" }],
    });
    expect(resaved.status).toBe(400);
    expect((await resaved.json<ErrorBody>()).reason).toMatch(/created again/);
    // Leaving createdAt out binds the new client.
    const rebound = await callJson(
      "PUT",
      "/admin/oidc",
      settingsWith([{ subject, client: name }]),
    );
    expect(await status(rebound)).toBe(200);
    expect(
      await status(await withBearer("/", await sign(key, claimsFor(subject)))),
    ).toBe(200);
  });

  it("keeps a binding saved before ids for its client, until it is made again", async () => {
    const subject = "worker:abcd7777";
    const name = clientName("oidcpre");
    expect(
      await status(await callJson("POST", "/admin/clients", { name })),
    ).toBe(201);
    const createdAt = await asRecordBeforeIds(name);
    // As the release before ids stored them: a creation time, no id.
    await deleteOidcSettings(env);
    await env.CONFIG.put(
      "oidc",
      JSON.stringify(settingsWith([{ subject, client: name, createdAt }])),
    );
    const token = await sign(key, claimsFor(subject));
    expect(await status(await withBearer("/", token))).toBe(200);
    // Saved back as shown, it still names this client.
    const resaved = await callJson("PUT", "/admin/oidc", {
      ...(await stored()),
      keys: [{ ...key.jwk, alg: "ES256", use: "sig" }],
    });
    expect(await status(resaved)).toBe(200);
    expect(await status(await withBearer("/", token))).toBe(200);
    await createdAgainLater(name);
    expect(
      await status(await withBearer("/", await sign(key, claimsFor(subject)))),
    ).toBe(401);
  });
});
