#!/usr/bin/env node
// The operator console in a real browser (Chromium, through playwright-core):
// the page as scripts/build-console.mjs builds it, served with the headers
// src/routes/console.ts gives it, in front of a fake /admin API on
// 127.0.0.1 whose every value is attacker-shaped (HTML, script, event
// handlers). Checks that:
//
// - every such value renders as inert text: no script runs, no element is
//   made from it, no CSP or Trusted Types violation is reported;
// - the admin token stays in the script's memory: not in storage, cookies,
//   the URL or the DOM, and a reload forgets it;
// - every request carries the token, goes to /admin (or /health, without
//   it), and each action, once confirmed, sends exactly the request
//   docs/api.md documents, and nothing before it is confirmed.
//
// Not part of `npm run check` (it needs a browser): CI runs it as its own
// step (`npm run test:console`). Set CONSOLE_SCREENSHOTS=<dir> to also
// save screenshots. It never reaches a deployment: the API is this file's.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";
import { buildConsole } from "../../scripts/build-console.mjs";

const TOKEN = "console-test-admin-token-0123456789abcdef";
const XSS = [
  `<img src=x onerror="window.__xss=1">`,
  `<script>window.__xss=2</script>`,
  `"><svg onload="window.__xss=3">`,
  `javascript:window.__xss=4`,
  `<iframe srcdoc="<script>parent.__xss=5</script>">`,
];
const evil = (index) => `x${XSS[index % XSS.length]}`;

// A fixed time (2026-12-18 09:00 UTC): the page shows ages against the
// browser's own clock, which nothing here asserts.
const NOW = 1_797_584_400_000;
const SLOTS = Array.from({ length: 256 }, (_, slot) => `shard-${slot % 4}`);

/** The fake API's answers, by method and path. */
function answer(method, path) {
  const get = method === "GET";
  if (get && path === "/health") {
    return [
      200,
      {
        status: "ok",
        version: evil(0),
        serverVersion: "0.9.0",
        jurisdiction: null,
      },
    ];
  }
  if (get && path === "/admin/shard-map") {
    return [
      200,
      {
        map: { version: 42, slots: SLOTS },
        publishedVersion: 41,
        moves: [
          {
            slot: 7,
            id: "m1",
            from: "shard-0",
            to: evil(1),
            state: "copying",
            cursor: null,
            commitVersion: null,
            fence: 3,
            abortFailures: 0,
          },
        ],
        promotion: {
          id: "p1",
          copy: evil(2),
          source: "shard-2",
          slots: [1, 2],
          copies: [],
          sources: [],
          version: 40,
          state: "fencing",
          sequences: null,
          abandoning: false,
        },
      },
    ];
  }
  if (get && path === "/admin/placements") {
    return [
      200,
      {
        placements: [
          {
            id: 3,
            prefix: `{tenant:${evil(3)}}`,
            shardCount: 1,
            shards: ["placement-3-shard-0"],
            slotsPlaced: 12,
            state: "migrating",
            moves: { copying: 1 },
            version: 42,
          },
        ],
      },
    ];
  }
  if (get && path === "/admin/search") {
    return [
      200,
      {
        version: 2,
        prefixes: [{ prefix: evil(4), text: true, embed: false }],
        vectors: false,
        shards: [{ shard: "shard-0", error: evil(0) }],
      },
    ];
  }
  if (get && path === "/admin/push") {
    return [200, { version: 2, prefixes: [], queue: true, shards: [] }];
  }
  if (get && path === "/admin/config") {
    return [
      200,
      {
        cacheEnabled: true,
        maxStaleSeconds: 30,
        readOnly: false,
        rateLimitEnabled: true,
        orphanSweepEnabled: true,
        oauthEnabled: false,
      },
    ];
  }
  const backup = /^\/admin\/shards\/([^/]+)\/backup$/.exec(path);
  if (get && backup !== null) {
    const shard = decodeURIComponent(backup[1]);
    return [
      200,
      {
        status: {
          shard,
          currentLsn: 1200,
          shippedLsn: 1190,
          snapshotLsn: 1000,
          snapshotAt: NOW - 3_600_000,
          pendingRecords: shard === "shard-1" ? 5000 : 10,
          restoredFrom: shard === "shard-3" ? evil(1) : null,
          restoredLsn: null,
          restoreChanged: false,
          restoredReplacedAt: null,
          exportActive: false,
          exportedLsn: 0,
          exportPendingRecords: 0,
        },
        digest: null,
      },
    ];
  }
  if (get && path === "/admin/clients") {
    return [
      200,
      {
        clients: [
          {
            name: "billing-agent",
            createdAt: NOW,
            scope: {
              keys: ["{cust:"],
              ledger: "write",
              accounts: null,
              readOnly: false,
            },
            policy: {
              approval: null,
              budget: { writesPerHour: 100, transferMinorPerDay: null },
              delegation: true,
            },
          },
          {
            name: evil(1),
            createdAt: NOW,
            scope: {
              keys: null,
              ledger: "none",
              accounts: null,
              readOnly: true,
            },
            policy: { approval: null, budget: null, delegation: false },
          },
        ],
      },
    ];
  }
  const client = /^\/admin\/clients\/([^/?]+)$/.exec(path);
  if (get && client !== null) {
    const name = decodeURIComponent(client[1]);
    return [
      200,
      {
        client: { name },
        suspension:
          name === "billing-agent"
            ? { since: NOW, until: null, scope: "writes", reason: evil(2) }
            : null,
        budget:
          name === "billing-agent"
            ? {
                write: {
                  limit: 100,
                  used: 97,
                  remaining: 3,
                  resetAt: NOW + 600_000,
                },
              }
            : null,
        tokens: [
          {
            id: "0123456789abcdef",
            label: evil(3),
            createdAt: NOW,
            expiresAt: NOW + 3_600_000,
            scope: {},
            budget: null,
            usage: null,
          },
        ],
      },
    ];
  }
  if (get && /^\/admin\/clients\/[^/]+\/activity\?limit=20$/.test(path)) {
    return [
      200,
      {
        client: "billing-agent",
        entries: [
          {
            seq: 1,
            at: NOW,
            route: evil(4),
            method: "PUT",
            status: 201,
            error: evil(0),
            outcome: "done",
            auth: "client-token",
            tokenId: null,
            count: 3,
          },
          {
            seq: 2,
            at: NOW,
            route: "/kv",
            method: "PUT",
            status: null,
            error: null,
            outcome: "unknown",
            auth: "client-token",
            tokenId: "0123456789abcdef",
            count: 1,
          },
        ],
        cursor: null,
        suspension: null,
      },
    ];
  }
  if (get && path === "/admin/changesets") {
    return [200, { changesets: [changeset()] }];
  }
  if (get && path === "/admin/changesets/cs_3_abc") {
    return [200, { changeset: { ...changeset(), writes: [] } }];
  }
  if (get && path === "/admin/approvals") {
    return [
      200,
      {
        approvals: [
          {
            transferId: evil(0),
            fromAccount: evil(1),
            toAccount: "acct:2",
            amount: 5000,
            status: "pending_approval",
            approvalId: "ap_1_xyz",
            client: "billing-agent",
            requestedAt: NOW,
            expiresAt: NOW + 86_400_000,
            failure: null,
          },
        ],
      },
    ];
  }
  if (get && path === "/admin/sagas?status=stuck") {
    return [
      200,
      {
        sagas: [
          stuckSaga("sg_2_failing", "failing"),
          stuckSaga("sg_5_doubt", "in_doubt"),
          // Compensating, past its first step: position -1, no step.
          { ...stuckSaga("sg_6_before", "failing"), position: -1 },
        ],
      },
    ];
  }
  if (!get && path.startsWith("/admin/")) {
    return [200, { ok: true, echo: evil(2) }];
  }
  return [404, { error: "not_found", reason: "no such route" }];
}

/** A stuck saga, its every free-text value attacker-shaped. */
function stuckSaga(id, stuckReason) {
  return {
    id,
    client: evil(3),
    state: "stuck",
    position: 0,
    createdAt: NOW,
    updatedAt: NOW,
    expiresAt: NOW + 3_600_000,
    finishedAt: null,
    waiting: null,
    cancel: null,
    failure: { step: 1, code: "transaction_conflict", reason: evil(4) },
    attempts: 8,
    stuckReason,
    note: null,
    steps: [
      {
        index: 0,
        kind: "kv",
        state: stuckReason === "in_doubt" ? "running" : "compensating",
        keys: [evil(0)],
        compensation: "restore",
        ...(stuckReason === "in_doubt"
          ? { error: { code: "unavailable", reason: evil(1) } }
          : {
              compensationError: {
                code: "precondition_failed",
                reason: evil(2),
              },
            }),
      },
    ],
  };
}

function changeset() {
  return {
    id: "cs_3_abc",
    client: evil(4),
    status: "pending",
    state: "pending",
    createdAt: NOW,
    expiresAt: NOW + 86_400_000,
    decidedAt: null,
    note: null,
    diff: [
      {
        key: `{cust:${evil(0)}}:profile`,
        op: "put",
        change: "updated",
        version: 17,
        current: { size: 40, preview: evil(1), truncated: false },
        proposed: { size: 40, preview: evil(2), truncated: true },
        fields: {
          changes: [{ path: `/${evil(3)}`, op: "changed" }],
          truncated: false,
        },
      },
      {
        key: evil(4),
        op: "delete",
        change: "deleted",
        version: 3,
        current: { size: 1, preview: "1", truncated: false },
        proposed: null,
      },
    ],
  };
}

// The page and the very headers src/routes/console.ts serves it with
// (both generated by the build): a CSP that breaks the page fails here.
const { html, headers } = await buildConsole();
/** Every request the page made: method, path, authorization, body. */
const seen = [];
/** While set, an answer to a write waits for it. @type {Promise<void> | null} */
let writesHeld = null;
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", async () => {
    const path = request.url ?? "";
    if (path === "/admin/console") {
      response.writeHead(200, headers);
      response.end(html);
      return;
    }
    seen.push({
      method: request.method,
      path,
      authorization: request.headers.authorization ?? null,
      body: body === "" ? undefined : JSON.parse(body),
    });
    const [status, json] =
      path === "/health" || request.headers.authorization === `Bearer ${TOKEN}`
        ? answer(request.method, path)
        : [401, { error: "unauthorized", reason: "no token" }];
    if (request.method !== "GET") {
      await writesHeld;
    }
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(json));
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
const failures = [];
let checks = 0;
async function check(name, run) {
  try {
    await run();
    checks += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${name}\n${error?.stack ?? error}`);
  }
}

try {
  const context = await browser.newContext({
    deviceScaleFactor: 2,
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  const problems = [];
  page.on("dialog", (dialog) => {
    problems.push(`a JavaScript dialog: ${dialog.message()}`);
    void dialog.dismiss();
  });
  page.on("console", (message) => {
    if (
      message.type() === "error" ||
      /Content Security Policy|Trusted Type/i.test(message.text())
    ) {
      problems.push(`console: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) =>
    problems.push(`page error: ${error.message}`),
  );
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== origin) {
      problems.push(`a request elsewhere: ${url.origin}`);
    }
  });

  await page.goto(`${origin}/admin/console`);
  const shots = process.env.CONSOLE_SCREENSHOTS;
  if (shots) {
    await mkdir(shots, { recursive: true });
  }

  await check(
    "connects with the token, which then lives only in memory",
    async () => {
      await page.fill("#token-input", TOKEN);
      await page.click("#connect");
      await page.waitForSelector("#view-overview table");
      await page.waitForFunction(() =>
        document.querySelector("#status")?.textContent?.startsWith("Loaded"),
      );
      const state = await page.evaluate(() => ({
        local: localStorage.length,
        session: sessionStorage.length,
        cookie: document.cookie,
        url: location.href,
        input: document.querySelector("#token-input").value,
        type: document.querySelector("#token-input").type,
        inForm: document.querySelector("#token-input").closest("form") !== null,
        passwords: document.querySelectorAll("input[type=password]").length,
        dom: document.documentElement.outerHTML,
      }));
      assert.equal(state.local, 0);
      assert.equal(state.session, 0);
      assert.equal(state.cookie, "");
      assert.equal(state.url, `${origin}/admin/console`);
      assert.equal(state.input, "");
      // No password field, in no form: nothing for a password manager.
      assert.equal(state.type, "text");
      assert.equal(state.inForm, false);
      assert.equal(state.passwords, 0);
      assert.ok(!state.dom.includes(TOKEN), "the token is in the DOM");
      assert.ok(!state.url.includes(TOKEN));
      const indexed = await page.evaluate(
        async () => (await indexedDB.databases()).length,
      );
      assert.equal(indexed, 0);
    },
  );

  await check(
    "the overview shows the cluster, its values as text",
    async () => {
      const text = await page.innerText("#view-overview");
      for (const wanted of [
        "0.9.0",
        "42",
        "41 (behind)",
        "copying",
        "fencing",
        "migrating",
        "5000",
      ]) {
        assert.ok(text.includes(wanted), `missing ${wanted}`);
      }
      for (const payload of XSS) {
        assert.ok(text.includes(payload), `not shown as text: ${payload}`);
      }
    },
  );
  if (shots) {
    await page.screenshot({
      path: `${shots}/console-overview.png`,
      fullPage: true,
    });
  }

  /** The Reviews panels, by their data-panel name, not their place. */
  const PANEL = {
    changesets: "#view-reviews [data-panel=changesets]",
    changeset: "#view-reviews [data-panel=changeset]",
    approvals: "#view-reviews [data-panel=approvals]",
    sagas: "#view-reviews [data-panel=sagas]",
  };

  async function tab(name, selector) {
    await page.click(`#tabs button[data-tab="${name}"]`);
    await page.waitForSelector(selector);
    await page.waitForFunction(() =>
      document.querySelector("#status")?.textContent?.startsWith("Loaded"),
    );
  }

  await check(
    "clients, a client's details and activity render as text",
    async () => {
      const listed = seen.length;
      await tab("clients", "#view-clients table");
      // The list alone: no request per client.
      assert.deepEqual(
        seen.slice(listed).map((request) => request.path),
        ["/admin/clients"],
      );
      const opened = seen.length;
      await page.click("#view-clients tbody tr:first-child button");
      await page.waitForFunction(() =>
        document
          .querySelector("#view-clients")
          ?.textContent?.includes("Recent activity"),
      );
      // Opening one client: its details and activity, not the list again.
      assert.deepEqual(
        seen
          .slice(opened)
          .map((request) => request.path)
          .sort(),
        [
          "/admin/clients/billing-agent",
          "/admin/clients/billing-agent/activity?limit=20",
        ],
      );
      const text = await page.innerText("#view-clients");
      assert.ok(text.includes("writes"));
      assert.ok(text.includes("97"));
      assert.ok(text.includes("100 writes/h"));
      for (const payload of XSS) {
        assert.ok(text.includes(payload), `not shown as text: ${payload}`);
      }
    },
  );
  if (shots) {
    await page.screenshot({
      path: `${shots}/console-clients.png`,
      fullPage: true,
    });
  }

  await check("a change set's diff renders as text", async () => {
    await tab("reviews", `${PANEL.sagas} table`);
    await page.click(`${PANEL.changesets} tbody tr:first-child button`);
    await page.waitForSelector(PANEL.changeset);
    const text = await page.innerText(PANEL.changeset);
    for (const payload of XSS) {
      assert.ok(text.includes(payload), `not shown as text: ${payload}`);
    }
  });

  await check("a saga stuck past its first step shows no step", async () => {
    const cells = await page.$$eval(`${PANEL.sagas} tbody tr`, (rows) =>
      rows
        .filter((row) => row.textContent?.includes("sg_6_before"))
        .map((row) => row.children[3]?.textContent ?? null),
    );
    assert.deepEqual(cells, ["-"]);
  });

  await check("stuck sagas render as text, read-only", async () => {
    const text = await page.innerText(PANEL.sagas);
    for (const wanted of [
      "sg_2_failing",
      "sg_5_doubt",
      "failing",
      "in_doubt",
      "#0 kv: compensating",
      "#0 kv: running",
      "precondition_failed",
    ]) {
      assert.ok(text.includes(wanted), `missing ${wanted}`);
    }
    for (const payload of [evil(1), evil(2), evil(3)]) {
      assert.ok(text.includes(payload), `not shown as text: ${payload}`);
    }
  });

  await check("no payload ran or became an element", async () => {
    const found = await page.evaluate(() => ({
      xss: window.__xss ?? null,
      elements: document.querySelectorAll(
        "img, svg, iframe, object, embed, a, form",
      ).length,
      scripts: document.querySelectorAll("script").length,
    }));
    assert.deepEqual(found, { xss: null, elements: 0, scripts: 1 });
    assert.deepEqual(problems, []);
  });

  /**
   * Clicks `open`, checks the dialog shows exactly the request, sends it,
   * and checks the server saw exactly it.
   */
  async function action(name, open, expected, shot) {
    await check(`action: ${name}`, async () => {
      const before = seen.length;
      await open();
      await page.waitForSelector("#confirm[open]");
      const shown = await page.innerText("#confirm-request");
      const wanted =
        `${expected.method} ${expected.path}\nAuthorization: Bearer <the admin token>` +
        (expected.body === undefined
          ? ""
          : `\nContent-Type: application/json\n\n${JSON.stringify(expected.body, null, 2)}`);
      assert.equal(shown, wanted);
      // Nothing is sent before the operator confirms (reads that
      // prepare it aside).
      assert.ok(
        seen.slice(before).every((request) => request.method === "GET"),
        "sent before confirming",
      );
      if (shot && shots) {
        await page.screenshot({ path: `${shots}/${shot}`, fullPage: false });
      }
      const at = seen.length;
      await page.click("#confirm-send");
      await page.waitForSelector("#confirm-answer:not(.hidden)");
      const sent = seen.slice(at).filter((request) => request.method !== "GET");
      assert.deepEqual(sent, [
        {
          method: expected.method,
          path: expected.path,
          authorization: `Bearer ${TOKEN}`,
          body: expected.body,
        },
      ]);
      const answerText = await page.innerText("#confirm-answer");
      assert.ok(
        answerText.includes("<svg onload="),
        "the answer is shown as text",
      );
      await page.click("#confirm-cancel");
      await page.waitForFunction(
        () => !document.querySelector("#confirm").open,
      );
    });
  }

  await check("cancel sends nothing", async () => {
    const before = seen.length;
    await page.click(`${PANEL.changeset} button:text('Reject…')`);
    await page.waitForSelector("#confirm[open]");
    await page.click("#confirm-cancel");
    await page.waitForFunction(() => !document.querySelector("#confirm").open);
    assert.ok(seen.slice(before).every((request) => request.method === "GET"));
  });

  await check("a late answer is not shown as the next request's", async () => {
    let release = () => {};
    writesHeld = new Promise((resolve) => (release = resolve));
    const reject = `${PANEL.approvals} button:text('Reject…')`;
    await page.click(reject);
    await page.click("#confirm-send");
    assert.equal(await page.innerText("#confirm-cancel"), "Close");
    await page.click("#confirm-cancel");
    await page.waitForFunction(() => !document.querySelector("#confirm").open);
    await page.click(`${PANEL.approvals} button:text('Approve…')`);
    await page.waitForSelector("#confirm[open]");
    release();
    writesHeld = null;
    await page.waitForFunction(() =>
      document
        .querySelector("#status")
        ?.textContent?.startsWith("POST /admin/approvals/ap_1_xyz/reject"),
    );
    assert.equal(await page.isHidden("#confirm-answer"), true);
    assert.equal(await page.isEnabled("#confirm-send"), true);
    await page.click("#confirm-cancel");
    await page.waitForFunction(() => !document.querySelector("#confirm").open);
  });

  // Reviews: the change set open from above, and the transfer.
  await page.fill(`${PANEL.changeset} input`, "looks right");
  await action(
    "approve a change set, with a note",
    () => page.click(`${PANEL.changeset} button:text('Approve…')`),
    {
      method: "POST",
      path: "/admin/changesets/cs_3_abc/approve",
      body: { note: "looks right" },
    },
    "console-confirm.png",
  );
  await tab("reviews", `${PANEL.sagas} table`);
  await action(
    "reject a change set, without a note",
    async () => {
      await page.click(`${PANEL.changesets} tbody tr:first-child button`);
      await page.waitForSelector(PANEL.changeset);
      await page.click(`${PANEL.changeset} button:text('Reject…')`);
    },
    { method: "POST", path: "/admin/changesets/cs_3_abc/reject" },
  );
  await action(
    "approve a transfer",
    () => page.click(`${PANEL.approvals} button:text('Approve…')`),
    { method: "POST", path: "/admin/approvals/ap_1_xyz/approve" },
  );
  await action(
    "reject a transfer",
    () => page.click(`${PANEL.approvals} button:text('Reject…')`),
    { method: "POST", path: "/admin/approvals/ap_1_xyz/reject" },
  );

  // Reviews: stuck sagas. The dialog says when each action is safe.
  const sagaRow = (id) => `${PANEL.sagas} tbody tr:has-text("${id}")`;
  await check("retrying a saga says when it is safe", async () => {
    await page.click(`${sagaRow("sg_2_failing")} button:text('Retry…')`);
    await page.waitForSelector("#confirm[open]");
    const failing = await page.innerText("#confirm-what");
    assert.ok(failing.includes("once the cause shown is fixed"), failing);
    await page.click("#confirm-cancel");
    await page.waitForFunction(() => !document.querySelector("#confirm").open);
    await page.click(`${sagaRow("sg_5_doubt")} button:text('Retry…')`);
    await page.waitForSelector("#confirm[open]");
    const doubt = await page.innerText("#confirm-what");
    assert.ok(
      doubt.includes("Safe only if you checked that it did not land"),
      doubt,
    );
    assert.ok(doubt.includes("abandon instead"), doubt);
    await page.click("#confirm-cancel");
    await page.waitForFunction(() => !document.querySelector("#confirm").open);
    await page.click(`${sagaRow("sg_5_doubt")} button:text('Abandon…')`);
    await page.waitForSelector("#confirm[open]");
    const abandon = await page.innerText("#confirm-what");
    assert.ok(abandon.includes("nothing is undone or written"), abandon);
    assert.ok(abandon.includes("settled them by hand"), abandon);
    await page.click("#confirm-cancel");
    await page.waitForFunction(() => !document.querySelector("#confirm").open);
  });
  await action(
    "retry a stuck saga, without a note",
    () => page.click(`${sagaRow("sg_2_failing")} button:text('Retry…')`),
    { method: "POST", path: "/admin/sagas/sg_2_failing/retry" },
  );
  await page.fill(
    `${PANEL.sagas} input[aria-label='saga note']`,
    `settled ${evil(0)}`,
  );
  await action(
    "abandon a stuck saga, with a note",
    () => page.click(`${sagaRow("sg_5_doubt")} button:text('Abandon…')`),
    {
      method: "POST",
      path: "/admin/sagas/sg_5_doubt/abandon",
      body: { note: `settled ${evil(0)}` },
    },
  );

  // Clients.
  await tab("clients", "#view-clients table");
  await page.waitForFunction(() =>
    document
      .querySelector("#view-clients")
      ?.textContent?.includes("Recent activity"),
  );
  await page.fill(
    "#view-clients input[aria-label=reason]",
    "runaway <b>loop</b>",
  );
  await page.selectOption("#view-clients select", { index: 1 });
  await page.fill("#view-clients input[aria-label='for seconds']", "900");
  const beforeClientActions = seen.length;
  await action(
    "suspend a client",
    () => page.click("#view-clients button:text('Suspend…')"),
    {
      method: "POST",
      path: "/admin/clients/billing-agent/suspend",
      body: { scope: "writes", reason: "runaway <b>loop</b>", forSeconds: 900 },
    },
    "console-confirm-suspend.png",
  );
  await action(
    "resume a client",
    () => page.click("#view-clients button:text('Resume…')"),
    { method: "POST", path: "/admin/clients/billing-agent/resume" },
  );
  await check(
    "an action on a client re-reads that client, not the list",
    async () => {
      const after = seen.slice(beforeClientActions).map((r) => r.path);
      assert.ok(!after.includes("/admin/clients"), after.join(" "));
    },
  );
  await check(
    "an attacker-named client's path is percent-encoded",
    async () => {
      await page.click("#view-clients tbody tr:nth-child(2) button");
      await page.waitForFunction(
        (name) =>
          document
            .querySelector("#view-clients")
            ?.textContent?.includes(`Client ${name}`),
        evil(1),
      );
      const encoded = `/admin/clients/${encodeURIComponent(evil(1))}`;
      assert.ok(seen.some((request) => request.path === encoded));
    },
  );

  // Overview: slot moves and placements.
  await tab("overview", "#view-overview table");
  await page.fill("#view-overview input[aria-label='shard count']", "8");
  await action(
    "start slot moves",
    () => page.click("#view-overview button:text('Rebalance…')"),
    { method: "POST", path: "/admin/rebalance", body: { shardCount: 8 } },
  );
  await action(
    "abort slot moves",
    () => page.click("#view-overview button:text('Abort moves')"),
    { method: "DELETE", path: "/admin/rebalance" },
  );
  await action(
    "migrate a placement",
    () => page.click("#view-overview button:text('Migrate')"),
    { method: "POST", path: "/admin/placements/3/migrate" },
  );
  await action(
    "abort a placement migration",
    () => page.click("#view-overview button:text-is('Abort')"),
    { method: "DELETE", path: "/admin/placements/3/migrate" },
  );

  // Configuration.
  await tab("config", "#view-config table");
  await action(
    "turn read-only mode on: readOnly alone, by PATCH",
    () => page.click("#view-config button"),
    { method: "PATCH", path: "/admin/config", body: { readOnly: true } },
  );

  await check(
    "every request went to /admin with the token, or to /health without",
    async () => {
      assert.ok(seen.length > 20);
      for (const request of seen) {
        if (request.path === "/health") {
          assert.equal(request.authorization, null);
        } else {
          assert.ok(request.path.startsWith("/admin/"), request.path);
          assert.notEqual(request.path, "/admin/console");
          assert.equal(request.authorization, `Bearer ${TOKEN}`);
        }
      }
    },
  );

  await check("a reload forgets the token", async () => {
    await page.reload();
    await page.waitForSelector("#token-box:not(.hidden)");
    const before = seen.length;
    assert.equal(await page.isHidden("#tabs"), true);
    await page.waitForTimeout(200);
    assert.equal(seen.length, before, "requests without a token");
  });

  await check("a 401 forgets the token", async () => {
    await page.fill("#token-input", "wrong-token");
    await page.click("#connect");
    await page.waitForSelector("#token-box:not(.hidden)");
    assert.ok((await page.innerText("#status")).includes("refused"));
  });

  await check("no violation, dialog or error at all", async () => {
    // A 401 is logged by the browser as a failed resource load.
    const real = problems.filter((problem) => !/status of 401/.test(problem));
    assert.deepEqual(real, []);
  });
} finally {
  await browser.close();
  server.close();
}

console.log(`${checks} passed, ${failures.length} failed`);
if (failures.length > 0) {
  process.exit(1);
}
