import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  bindingOf,
  carriedBinding,
  clientIdOf,
  newClientId,
  rowStandsFor,
  sameClient,
} from "../../src/core/client-id";
import {
  CHILD_RECORD_PREFIX,
  credentialLapse,
  parseRecordedCredential,
  type RecordedCredential,
} from "../../src/core/credentials";
import { clearChildCache } from "../../src/worker/delegation";
import {
  asRecordBeforeIds,
  createdAgainInSameMillisecond,
  createdAgainLater,
  OTHER_CLIENT_ID,
  storedRecord,
} from "../support/client-records";
import { call, callAnonymous, callJson, unique } from "../support/helpers";
import { runtimeNow } from "../support/clock";

/**
 * A client's identity (src/core/client-id.ts): a random id per client
 * record, what every binding to one version of a client is compared by.
 * Two versions created in the same millisecond are two clients; a record
 * and a binding from before ids still match each other by the id derived
 * from their creation time.
 */

async function newClient(policy?: unknown): Promise<{
  readonly name: string;
  readonly token: string;
}> {
  const name = unique("cid").toLowerCase().slice(0, 32);
  const response = await callJson("POST", "/admin/clients", { name, policy });
  expect(response.status, await response.clone().text()).toBe(201);
  return { name, token: (await response.json<{ token: string }>()).token };
}

async function whoami(token: string): Promise<number> {
  const response = await callAnonymous("/whoami", {
    headers: { authorization: `Bearer ${token}` },
  });
  await response.body?.cancel();
  return response.status;
}

async function mint(token: string): Promise<{ id: string; token: string }> {
  const response = await callAnonymous("/tokens", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ttlSeconds: 600 }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return response.json<{ id: string; token: string }>();
}

async function listed(token: string): Promise<string[]> {
  const response = await callAnonymous("/tokens", {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  const { tokens } = await response.json<{ tokens: { id: string }[] }>();
  return tokens.map((one) => one.id);
}

/** A minted token's record as the release before ids wrote it. */
async function asMintedBeforeIds(client: string, id: string): Promise<void> {
  const key = `${CHILD_RECORD_PREFIX}${client}:${id}`;
  const { value, metadata } = await env.CONFIG.getWithMetadata<
    Record<string, unknown>,
    Record<string, unknown>
  >(key, { type: "json" });
  expect(value?.["parentClientId"]).toBeTypeOf("string");
  const { parentClientId: _record, ...record } = value ?? {};
  const { parentClientId: _listed, ...listing } = metadata ?? {};
  await env.CONFIG.put(key, JSON.stringify(record), { metadata: listing });
  clearChildCache();
}

const noGrants = (): Promise<readonly string[]> => Promise.resolve([]);

function lapse(
  client: string,
  credential: RecordedCredential,
): ReturnType<typeof credentialLapse> {
  return credentialLapse(
    env,
    client,
    credential,
    runtimeNow(),
    false,
    noGrants,
  );
}

describe("a client's id", () => {
  it("is c and 32 hex digits, new for each client", () => {
    const ids = new Set(Array.from({ length: 100 }, newClientId));
    expect(ids.size).toBe(100);
    for (const id of ids) {
      expect(id).toMatch(/^c[0-9a-f]{32}$/);
    }
  });

  it("is derived from the creation time for a record or binding without one", () => {
    expect(clientIdOf({ createdAt: 1_797_818_520_000 })).toBe("t1797818520000");
    expect(clientIdOf({ id: OTHER_CLIENT_ID, createdAt: 5 })).toBe(
      OTHER_CLIENT_ID,
    );
    // Not one either form makes: as if there were none.
    expect(clientIdOf({ id: "c123", createdAt: 5 })).toBe("t5");
    expect(bindingOf(OTHER_CLIENT_ID, 5)).toEqual({
      id: OTHER_CLIENT_ID,
      createdAt: 5,
    });
    expect(bindingOf("t5", 6)).toEqual({ id: "t5", createdAt: 6 });
    expect(bindingOf("c123", "5")).toEqual({ id: null, createdAt: null });
  });

  it("matches by id when the binding recorded one, else by creation time", () => {
    const record = { id: OTHER_CLIENT_ID, createdAt: 5 };
    // By id: the creation time does not matter.
    expect(sameClient({ id: OTHER_CLIENT_ID, createdAt: 9 }, record)).toBe(
      true,
    );
    expect(sameClient({ id: newClientId(), createdAt: 5 }, record)).toBe(false);
    expect(sameClient({ id: "t5", createdAt: 5 }, record)).toBe(false);
    expect(sameClient({ id: "t5", createdAt: 5 }, { createdAt: 5 })).toBe(true);
    // No id recorded (before ids, or the release before during a
    // rollback): by creation time, whether or not the record has an id.
    expect(sameClient({ id: null, createdAt: 5 }, record)).toBe(true);
    expect(sameClient({ id: null, createdAt: 5 }, { createdAt: 5 })).toBe(true);
    expect(sameClient({ id: null, createdAt: 6 }, record)).toBe(false);
    // Neither: no client.
    expect(sameClient({ id: null, createdAt: null }, record)).toBe(false);
    expect(sameClient({ id: null, createdAt: null }, { createdAt: null })).toBe(
      false,
    );
  });

  it("decides a row against a caller as the shard's SQL does", () => {
    const row = { id: OTHER_CLIENT_ID, createdAt: 5 };
    const none = { id: null, createdAt: null };
    expect(rowStandsFor(none, { id: newClientId(), createdAt: 5 })).toBe(true);
    expect(rowStandsFor(row, none)).toBe(true);
    expect(rowStandsFor(row, { id: OTHER_CLIENT_ID, createdAt: 5 })).toBe(true);
    expect(rowStandsFor(row, { id: newClientId(), createdAt: 5 })).toBe(false);
    // A Worker from before ids sends a creation time alone.
    expect(rowStandsFor(row, { id: null, createdAt: 5 })).toBe(true);
    expect(rowStandsFor(row, { id: null, createdAt: 6 })).toBe(false);
    // A row from before ids, or the release before.
    expect(
      rowStandsFor(
        { id: null, createdAt: 5 },
        { id: newClientId(), createdAt: 5 },
      ),
    ).toBe(true);
    expect(
      rowStandsFor(
        { id: null, createdAt: 5 },
        { id: newClientId(), createdAt: 6 },
      ),
    ).toBe(false);
  });

  it("takes a carried-back OIDC binding's id only from the binding GET showed", () => {
    const stored = { id: OTHER_CLIENT_ID, createdAt: 5 };
    expect(carriedBinding(5, stored)).toEqual(stored);
    expect(carriedBinding(6, stored)).toEqual({ id: null, createdAt: 6 });
    expect(carriedBinding(5, null)).toEqual({ id: null, createdAt: 5 });
  });

  it("is kept on the record, and shown by no answer", async () => {
    const client = await newClient();
    const record = await storedRecord(client.name);
    expect(record.id).toMatch(/^c[0-9a-f]{32}$/);
    expect(typeof record.createdAt).toBe("number");
    const shown = await call(`/admin/clients/${client.name}`);
    expect(shown.status).toBe(200);
    const text = await shown.text();
    expect(text).toContain(`"createdAt":${record.createdAt}`);
    expect(text).not.toContain(record.id ?? "");
    const me = await callAnonymous("/whoami", {
      headers: { authorization: `Bearer ${client.token}` },
    });
    expect(await me.text()).not.toContain(record.id ?? "");
  });
});

describe("a client created again in the same millisecond", () => {
  it("is not the client its minted tokens were minted under", async () => {
    const client = await newClient({ delegation: true });
    const minted = await mint(client.token);
    expect(await whoami(minted.token)).toBe(200);
    const again = await createdAgainInSameMillisecond(client.name);
    clearChildCache();
    expect(await whoami(again)).toBe(200);
    expect(await whoami(minted.token)).toBe(401);
    // Neither listed nor counted for the new client.
    expect(await listed(again)).not.toContain(minted.id);
  });

  it("is not the client a saga's or a change set's credential names", async () => {
    const client = await newClient();
    const record = await storedRecord(client.name);
    const credential = parseRecordedCredential(
      JSON.stringify({
        clientId: record.id,
        clientCreatedAt: record.createdAt,
        tokenId: null,
        grantId: null,
      }),
    );
    expect(await lapse(client.name, credential)).toBeNull();
    await createdAgainInSameMillisecond(client.name);
    expect(await lapse(client.name, credential)).toBe("client_deleted");
  });

  it("is not the client a minted token's credential names", async () => {
    const client = await newClient({ delegation: true });
    const record = await storedRecord(client.name);
    const minted = await mint(client.token);
    const credential: RecordedCredential = {
      clientId: OTHER_CLIENT_ID,
      clientCreatedAt: record.createdAt,
      tokenId: minted.id,
      grantId: null,
    };
    // Another client of the same creation time: neither the client nor
    // its token stands.
    expect(await lapse(client.name, credential)).toBe("client_deleted");
    expect(
      await credentialLapse(
        env,
        client.name,
        { ...credential, clientId: record.id ?? null },
        runtimeNow(),
        false,
        noGrants,
      ),
    ).toBeNull();
  });
});

describe("a client record from before ids", () => {
  it("authenticates, and mints tokens that stand for it", async () => {
    const client = await newClient({ delegation: true });
    await asRecordBeforeIds(client.name);
    expect(await whoami(client.token)).toBe(200);
    const minted = await mint(client.token);
    clearChildCache();
    expect(await whoami(minted.token)).toBe(200);
    expect(await listed(client.token)).toContain(minted.id);
  });

  it("keeps the tokens minted before ids, until it is created again", async () => {
    const client = await newClient({ delegation: true });
    await asRecordBeforeIds(client.name);
    const minted = await mint(client.token);
    await asMintedBeforeIds(client.name, minted.id);
    expect(await whoami(minted.token)).toBe(200);
    expect(await listed(client.token)).toContain(minted.id);
    const again = await createdAgainLater(client.name);
    clearChildCache();
    expect(await whoami(minted.token)).toBe(401);
    expect(await listed(again)).not.toContain(minted.id);
  });

  it("keeps a credential recorded before ids, until it is created again", async () => {
    const client = await newClient();
    const createdAt = await asRecordBeforeIds(client.name);
    // As a saga or change set recorded it before ids: no clientId.
    const credential = parseRecordedCredential(
      JSON.stringify({ clientCreatedAt: createdAt, tokenId: null }),
    );
    expect(credential.clientId).toBeNull();
    expect(await lapse(client.name, credential)).toBeNull();
    await createdAgainLater(client.name);
    expect(await lapse(client.name, credential)).toBe("client_deleted");
  });
});

describe("a binding the release before made during a rollback", () => {
  // The client was created by this release (a random id); the release
  // before, running for a while, bound to it by its creation time alone.
  it("keeps a token it minted for a client with an id", async () => {
    const client = await newClient({ delegation: true });
    const record = await storedRecord(client.name);
    expect(record.id).toMatch(/^c[0-9a-f]{32}$/);
    const minted = await mint(client.token);
    await asMintedBeforeIds(client.name, minted.id);
    expect(await whoami(minted.token)).toBe(200);
    expect(await listed(client.token)).toContain(minted.id);
    const shown = await call(`/admin/clients/${client.name}`);
    expect(await shown.text()).toContain(minted.id);
    // Created again at another time, the token stops, as it always did.
    await createdAgainLater(client.name);
    clearChildCache();
    expect(await whoami(minted.token)).toBe(401);
  });

  it("keeps a saga's or change set's credential it recorded", async () => {
    const client = await newClient({ delegation: true });
    const record = await storedRecord(client.name);
    const minted = await mint(client.token);
    await asMintedBeforeIds(client.name, minted.id);
    const credential = parseRecordedCredential(
      JSON.stringify({
        clientCreatedAt: record.createdAt,
        tokenId: minted.id,
        grantId: null,
      }),
    );
    expect(await lapse(client.name, credential)).toBeNull();
    await createdAgainLater(client.name);
    expect(await lapse(client.name, credential)).toBe("client_deleted");
  });
});
