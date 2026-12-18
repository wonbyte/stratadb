import { describe, expect, it } from "vitest";
import { MAX_KEY_BYTES, MAX_VALUE_BYTES } from "../../src/core/validation";
import { MAX_LARGE_VALUE_BYTES } from "../../src/kv/large-values";
import { SERVER_VERSION } from "../../src/core/version";
import { call, unique, type ErrorBody } from "../support/helpers";

/** Reads an error response, checking the standard shape on the way. */
async function errorOf(response: Response): Promise<ErrorBody> {
  const body = await response.json<ErrorBody>();
  expect(Object.keys(body).sort()).toEqual([
    "error",
    "hint",
    "reason",
    "requestId",
    "retryable",
  ]);
  expect(typeof body.retryable).toBe("boolean");
  expect(typeof body.hint).toBe("string");
  expect(body.requestId).toBe(response.headers.get("x-request-id"));
  return body;
}

function kvPath(key: string): string {
  return `/kv/${encodeURIComponent(key)}`;
}

describe("service routes", () => {
  it("GET / identifies the service", async () => {
    const response = await call("/");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ service: "stratadb" });
  });

  it("GET /health reports ok and the server's version, and nothing more", async () => {
    const response = await call("/health");
    expect(response.status).toBe(200);
    // Unauthenticated: the release version, never the feature list,
    // which only an authenticated /whoami answers (THREAT-MODEL.md, I70).
    const body = await response.json<Record<string, unknown>>();
    expect(body).toMatchObject({
      status: "ok",
      serverVersion: SERVER_VERSION,
      jurisdiction: null,
    });
    expect(new Set(Object.keys(body))).toEqual(
      new Set(["jurisdiction", "serverVersion", "status", "version"]),
    );
  });

  it("HEAD answers what GET would, without a body", async () => {
    const key = kvPath(unique("head"));
    const put = await call(key, { method: "PUT", body: "hello" });
    const etag = put.headers.get("etag");
    await put.body?.cancel();
    const head = await call(key, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("etag")).toBe(etag);
    expect(await head.text()).toBe("");
    const missing = await call(kvPath(unique("head-missing")), {
      method: "HEAD",
    });
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("");
  });

  it("answers 404 in the standard error shape for unknown paths", async () => {
    for (const path of ["/nope", "/batch/x", "/ledger", "/ledger/unknown/x"]) {
      const response = await call(path);
      expect(response.status).toBe(404);
      expect((await errorOf(response)).error).toBe("not_found");
    }
  });

  it("answers 405 with an Allow header for unsupported methods", async () => {
    const health = await call("/health", { method: "POST" });
    expect(health.status).toBe(405);
    expect(health.headers.get("allow")).toBe("GET, HEAD");
    expect((await errorOf(health)).error).toBe("method_not_allowed");

    const kv = await call(kvPath(unique("k")), { method: "PATCH" });
    expect(kv.status).toBe(405);
    expect(kv.headers.get("allow")).toBe("GET, PUT, DELETE, HEAD");
    await kv.body?.cancel();
  });
});

describe("request ids", () => {
  it("generates a request id when none is supplied", async () => {
    const response = await call("/health");
    await response.body?.cancel();
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("never adopts a client request id (it is only logged alongside)", async () => {
    const response = await call("/health", {
      headers: { "x-request-id": "client-id_123" },
    });
    await response.body?.cancel();
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("replaces a malformed client request id", async () => {
    const response = await call("/health", {
      headers: { "x-request-id": "bad id with spaces" },
    });
    await response.body?.cancel();
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("/kv/<key>", () => {
  it("creates, reads, updates and deletes a value", async () => {
    const key = unique("crud");

    const created = await call(kvPath(key), { method: "PUT", body: "one" });
    expect(created.status).toBe(201);
    const createdBody = await created.json<{ version: number }>();
    expect(createdBody).toMatchObject({ key, outcome: "created" });
    expect(created.headers.get("etag")).toBe(`"${createdBody.version}"`);

    const read = await call(kvPath(key));
    expect(read.status).toBe(200);
    expect(read.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(read.headers.get("etag")).toBe(`"${createdBody.version}"`);
    expect(await read.text()).toBe("one");

    const updated = await call(kvPath(key), { method: "PUT", body: "two" });
    expect(updated.status).toBe(200);
    const updatedBody = await updated.json<{ version: number }>();
    expect(updatedBody).toMatchObject({ key, outcome: "updated" });
    expect(updatedBody.version).toBeGreaterThan(createdBody.version);
    expect(await (await call(kvPath(key))).text()).toBe("two");

    const deleted = await call(kvPath(key), { method: "DELETE" });
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe("");

    const gone = await call(kvPath(key));
    expect(gone.status).toBe(404);
    expect((await errorOf(gone)).error).toBe("not_found");
  });

  it("answers 204 for a repeated delete (idempotent retry)", async () => {
    const key = unique("delete-twice");
    await (
      await call(kvPath(key), { method: "PUT", body: "v" })
    ).body?.cancel();
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await call(kvPath(key), { method: "DELETE" });
      expect(response.status).toBe(204);
    }
  });

  it("stores an empty body as an empty value", async () => {
    const key = unique("empty");
    const put = await call(kvPath(key), { method: "PUT" });
    expect(put.status).toBe(201);
    await put.body?.cancel();
    const read = await call(kvPath(key));
    expect(read.status).toBe(200);
    expect(await read.text()).toBe("");
  });

  it("supports keys with slashes, spaces and multi-byte characters", async () => {
    const key = `${unique("dir")}/sub dir/\u{1f511}`;
    const put = await call(kvPath(key), { method: "PUT", body: "nested" });
    expect(put.status).toBe(201);
    expect(await put.json()).toMatchObject({ key });
    // An unencoded slash in the path addresses the same key.
    const read = await call(
      `/kv/${key.split("/").map(encodeURIComponent).join("/")}`,
    );
    expect(await read.text()).toBe("nested");
  });

  it("rejects an empty key with 400", async () => {
    const response = await call("/kv/");
    expect(response.status).toBe(400);
    expect((await errorOf(response)).error).toBe("invalid_request");
  });

  it("rejects a key over the byte limit with 400", async () => {
    const response = await call(kvPath("k".repeat(MAX_KEY_BYTES + 1)));
    expect(response.status).toBe(400);
    expect((await errorOf(response)).reason).toContain(String(MAX_KEY_BYTES));
  });

  it("rejects malformed percent-encoding with 400", async () => {
    const response = await call("/kv/%E0%A4%A");
    expect(response.status).toBe(400);
    expect((await errorOf(response)).error).toBe("invalid_request");
  });

  it("accepts a value of exactly the maximum size", async () => {
    const key = unique("max");
    const value = "v".repeat(MAX_VALUE_BYTES);
    const put = await call(kvPath(key), { method: "PUT", body: value });
    expect(put.status).toBe(201);
    await put.body?.cancel();
    expect(await (await call(kvPath(key))).text()).toBe(value);
  });

  it("rejects a value over the limit with 413 and stores nothing", async () => {
    const key = unique("too-big");
    const response = await call(kvPath(key), {
      method: "PUT",
      body: "v".repeat(MAX_LARGE_VALUE_BYTES + 1),
    });
    expect(response.status).toBe(413);
    expect((await errorOf(response)).error).toBe("payload_too_large");
    const read = await call(kvPath(key));
    expect(read.status).toBe(404);
    await read.body?.cancel();
  });

  it("enforces the size limit on a streamed body with no Content-Length", async () => {
    const chunk = new TextEncoder().encode("v".repeat(1024 * 1024));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        // 26 chunks of 1 MiB: one more than the limit allows.
        if (sent === 26) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    const response = await call(kvPath(unique("stream")), {
      method: "PUT",
      body,
      // Required by the Fetch standard for stream bodies; missing from the
      // Workers RequestInit type.
      duplex: "half",
    } as RequestInit);
    expect(response.status).toBe(413);
    await response.body?.cancel();
  });

  it("keeps a body that is not valid UTF-8 as bytes", async () => {
    const key = kvPath(unique("binary"));
    const response = await call(key, {
      method: "PUT",
      body: new Uint8Array([0xff, 0xfe, 0xfd]),
    });
    expect(response.status).toBe(201);
    await response.body?.cancel();
    const read = await call(key);
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(
      new Uint8Array([0xff, 0xfe, 0xfd]),
    );
  });

  it("applies concurrent writes to different keys independently", async () => {
    const keys = Array.from({ length: 20 }, () => unique("parallel"));
    const puts = await Promise.all(
      keys.map((key) => call(kvPath(key), { method: "PUT", body: key })),
    );
    for (const put of puts) {
      expect(put.status).toBe(201);
      await put.body?.cancel();
    }
    const reads = await Promise.all(keys.map((key) => call(kvPath(key))));
    expect(await Promise.all(reads.map((read) => read.text()))).toEqual(keys);
  });
});

describe("review fixes for /kv", () => {
  it("keeps a leading byte-order mark, also when read from the cache", async () => {
    const key = unique("bom");
    const body = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]); // BOM + "hi"
    const put = await call(kvPath(key), { method: "PUT", body });
    expect(put.status).toBe(201);
    await put.body?.cancel();
    for (let read = 0; read < 2; read++) {
      const response = await call(kvPath(key));
      expect(response.status).toBe(200);
      expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([
        ...body,
      ]);
    }
  });

  it("refuses a client Idempotency-Key with the reserved auto: prefix", async () => {
    const response = await call(kvPath(unique("auto")), {
      method: "PUT",
      body: "v",
      headers: { "idempotency-key": "auto:mine" },
    });
    expect(response.status).toBe(400);
    expect((await errorOf(response)).error).toBe("invalid_request");
  });

  it("refuses a client Idempotency-Key with the reserved @ prefix", async () => {
    // "@shop:order-1" is how scoped client shop's key "order-1" is stored:
    // a token whose keys are stored as sent must not be able to name it.
    for (const supplied of ["@shop:order-1", "@shop.abc", "@"]) {
      const put = await call(kvPath(unique("at")), {
        method: "PUT",
        body: "v",
        headers: { "idempotency-key": supplied },
      });
      expect(put.status, supplied).toBe(400);
      expect((await errorOf(put)).error).toBe("invalid_request");
      const del = await call(kvPath(unique("at")), {
        method: "DELETE",
        headers: { "idempotency-key": supplied },
      });
      expect(del.status, supplied).toBe(400);
      await del.body?.cancel();
      const commit = await call("/transactions/commit", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": supplied,
        },
        body: JSON.stringify({ writes: [{ key: unique("at"), value: "x" }] }),
      });
      expect(commit.status, supplied).toBe(400);
      expect((await errorOf(commit)).error).toBe("invalid_request");
    }
    // Elsewhere in a key, @ is still allowed.
    const ok = await call(kvPath(unique("at")), {
      method: "PUT",
      body: "v",
      headers: { "idempotency-key": unique("order@shop") },
    });
    expect(ok.status).toBe(201);
    await ok.body?.cancel();
  });

  it('refuses keys with a "." or ".." segment in a transaction', async () => {
    for (const key of ["..", ".", "users/../admin", "tmp/./x", "a/.."]) {
      const response = await call("/transactions/commit", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": unique("dots"),
        },
        body: JSON.stringify({ writes: [{ key, value: "x" }] }),
      });
      expect(response.status, key).toBe(400);
      expect((await errorOf(response)).error).toBe("invalid_request");
    }
    // Dots inside a segment are fine.
    const response = await call("/transactions/commit", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": unique("dots"),
      },
      body: JSON.stringify({
        writes: [{ key: `a/..b/${unique("c")}.`, value: "x" }],
      }),
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
  });
});
