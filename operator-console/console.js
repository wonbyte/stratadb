// @ts-check
/*
 * The operator console's script, inlined into GET /admin/console by
 * scripts/build-console.mjs and allowed to run by its SHA-256 alone.
 *
 * Security rules this file keeps (THREAT-MODEL.md, S20; semguard
 * `console-token-in-memory`):
 * - The admin token lives in the `token` variable of this closure and
 *   nowhere else: no storage of any kind, no cookie, no URL, no history
 *   entry. Reloading the page forgets it; so does any 401.
 * - Every value from the API reaches the page as text: `textContent`, or
 *   `append` of a string (a Text node), never an HTML sink. The page's
 *   Content-Security-Policy requires Trusted Types as well.
 * - Requests go only to this origin, to /admin/... with the token or to
 *   /health without it, never follow a redirect, and send no referrer.
 * - Every action that changes something is shown first, as the exact
 *   request, and sent only when the operator confirms it.
 */
(() => {
  "use strict";

  /** The admin token, in memory only. @type {string | null} */
  let token = null;

  /**
   * @typedef {{ method: string, path: string, body?: unknown }} AdminRequest
   * @typedef {{ status: number, body: any, text: string }} Answer
   */

  /** @param {string} id */
  function byId(id) {
    const node = document.getElementById(id);
    if (node === null) {
      throw new Error(`missing #${id}`);
    }
    return node;
  }

  /**
   * An element with text content and children, never HTML.
   * @param {string} tag
   * @param {{ className?: string, text?: unknown }} [options]
   * @param {...(Node | string)} children
   * @returns {HTMLElement}
   */
  function el(tag, options = {}, ...children) {
    const node = document.createElement(tag);
    if (options.className !== undefined) {
      node.className = options.className;
    }
    if (options.text !== undefined && options.text !== null) {
      node.textContent = String(options.text);
    }
    node.append(...children);
    return node;
  }

  /**
   * @param {string} label
   * @param {() => void} onClick
   * @param {string} [className]
   */
  function button(label, onClick, className) {
    const node = el("button", {
      text: label,
      ...(className ? { className } : {}),
    });
    node.setAttribute("type", "button");
    node.addEventListener("click", onClick);
    return node;
  }

  /**
   * A table: one column per [header, cell] pair; a cell is text or a node.
   * @template T
   * @param {readonly T[]} rows
   * @param {[string, (row: T) => Node | string | number | null | undefined][]} columns
   * @param {string} [empty]
   */
  function table(rows, columns, empty = "None.") {
    if (rows.length === 0) {
      return el("p", { className: "note", text: empty });
    }
    const head = el(
      "tr",
      {},
      ...columns.map(([name]) => el("th", { text: name })),
    );
    const body = rows.map((row) =>
      el(
        "tr",
        {},
        ...columns.map(([, cell]) => {
          const value = cell(row);
          return value instanceof Node
            ? el("td", {}, value)
            : el("td", { text: value ?? "" });
        }),
      ),
    );
    return el("table", {}, el("thead", {}, head), el("tbody", {}, ...body));
  }

  /**
   * @param {string} text
   * @param {"ok" | "warn" | "bad" | ""} [kind]
   */
  function pill(text, kind = "") {
    return el("span", { className: `pill ${kind}`, text });
  }

  /** @param {string} label @param {unknown} value */
  function card(label, value) {
    return el(
      "div",
      { className: "card" },
      el("div", { className: "label", text: label }),
      el("div", { className: "value", text: value ?? "-" }),
    );
  }

  /** @param {string} title @param {...Node} children */
  function panel(title, ...children) {
    return el(
      "div",
      { className: "panel" },
      el("h2", { text: title }),
      ...children,
    );
  }

  /**
   * A panel marked with `data-panel` (a fixed name, never data), so that
   * the browser test finds it by what it is, not where it stands.
   * @param {string} name @param {string} title @param {...Node} children
   */
  function namedPanel(name, title, ...children) {
    const node = panel(title, ...children);
    node.dataset["panel"] = name;
    return node;
  }

  /** @param {unknown} ms */
  function time(ms) {
    return typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : "-";
  }

  /** @param {unknown} ms */
  function age(ms) {
    if (typeof ms !== "number" || ms <= 0) {
      return "never";
    }
    const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (seconds < 120) {
      return `${seconds} s ago`;
    }
    if (seconds < 7200) {
      return `${Math.round(seconds / 60)} min ago`;
    }
    if (seconds < 172800) {
      return `${Math.round(seconds / 3600)} h ago`;
    }
    return `${Math.round(seconds / 86400)} days ago`;
  }

  /** @param {unknown} value */
  function json(value) {
    return JSON.stringify(value, null, 2) ?? "";
  }

  /** A path segment: the value percent-encoded. @param {unknown} value */
  function seg(value) {
    return encodeURIComponent(String(value));
  }

  // Requests

  /** How long one request may take: a cluster restore is not sent from here. */
  const REQUEST_TIMEOUT_MS = 60_000;

  /** Paths the console may send the token to: /admin, never the console. */
  const ADMIN_PATH =
    /^\/admin\/[A-Za-z0-9._~%!'()*/-]+(\?[A-Za-z0-9._~%=&-]*)?$/;

  /**
   * Sends one /admin request with the token.
   * @param {AdminRequest} request
   * @returns {Promise<Answer>}
   */
  async function send(request) {
    if (token === null) {
      throw new Error("paste the admin token first");
    }
    if (
      !ADMIN_PATH.test(request.path) ||
      // A "." or ".." segment would be resolved away by fetch, to a path
      // this check did not see.
      /\/\.{1,2}(\/|\?|$)/.test(request.path) ||
      request.path.startsWith("/admin/console")
    ) {
      throw new Error("not an /admin API path");
    }
    /** @type {Record<string, string>} */
    const headers = { authorization: `Bearer ${token}` };
    /** @type {RequestInit} */
    const init = {
      method: request.method,
      headers,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    };
    if (request.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(request.body);
    }
    const response = await fetch(request.path, init);
    const answer = await answerOf(response);
    if (response.status === 401) {
      forget("The admin token was refused; paste it again.");
    }
    return answer;
  }

  /** @param {Response} response @returns {Promise<Answer>} */
  async function answerOf(response) {
    const text = await response.text();
    /** @type {any} */
    let body = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: response.status, body, text };
  }

  /**
   * A read: its body, or an Error that says what the API answered.
   * @param {string} path
   * @returns {Promise<any>}
   */
  async function read(path) {
    const answer = await send({ method: "GET", path });
    if (answer.status !== 200) {
      throw new Error(failure(answer));
    }
    return answer.body;
  }

  /** @param {Answer} answer */
  function failure(answer) {
    const body = answer.body;
    return body !== null &&
      typeof body === "object" &&
      typeof body.error === "string"
      ? `${answer.status} ${body.error}: ${String(body.reason ?? "")}`
      : `${answer.status}`;
  }

  /** /health, which takes no token. */
  async function health() {
    const response = await fetch("/health", {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return (await answerOf(response)).body;
  }

  /**
   * Runs `work` with at most `limit` at a time, in order.
   * @template T, R
   * @param {readonly T[]} items
   * @param {number} limit
   * @param {(item: T) => Promise<R>} work
   * @returns {Promise<R[]>}
   */
  async function pooled(items, limit, work) {
    /** @type {R[]} */
    const results = new Array(items.length);
    let next = 0;
    const runner = async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        const item = /** @type {T} */ (items[index]);
        results[index] = await work(item);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(limit, items.length) }, runner),
    );
    return results;
  }

  // The actions: exactly the requests docs/api.md documents for them.

  const ACTIONS = {
    /** @param {string} name @param {Record<string, unknown>} terms */
    suspend: (name, terms) => ({
      method: "POST",
      path: `/admin/clients/${seg(name)}/suspend`,
      body: terms,
    }),
    /** @param {string} name */
    resume: (name) => ({
      method: "POST",
      path: `/admin/clients/${seg(name)}/resume`,
    }),
    /** @param {string} id @param {"approve" | "reject"} decision @param {string} note */
    decideChangeset: (id, decision, note) => ({
      method: "POST",
      path: `/admin/changesets/${seg(id)}/${decision}`,
      ...(note === "" ? {} : { body: { note } }),
    }),
    /** @param {string} id @param {"approve" | "reject"} decision */
    decideTransfer: (id, decision) => ({
      method: "POST",
      path: `/admin/approvals/${seg(id)}/${decision}`,
    }),
    /** @param {string} id @param {"retry" | "abandon"} action @param {string} note */
    resolveSaga: (id, action, note) => ({
      method: "POST",
      path: `/admin/sagas/${seg(id)}/${action}`,
      ...(note === "" ? {} : { body: { note } }),
    }),
    /** @param {boolean} readOnly */
    setReadOnly: (readOnly) => ({
      method: "PATCH",
      path: "/admin/config",
      body: { readOnly },
    }),
    /** @param {number} shardCount */
    rebalance: (shardCount) => ({
      method: "POST",
      path: "/admin/rebalance",
      body: { shardCount },
    }),
    abortRebalance: () => ({ method: "DELETE", path: "/admin/rebalance" }),
    /** @param {number} id */
    migratePlacement: (id) => ({
      method: "POST",
      path: `/admin/placements/${seg(id)}/migrate`,
    }),
    /** @param {number} id */
    abortMigration: (id) => ({
      method: "DELETE",
      path: `/admin/placements/${seg(id)}/migrate`,
    }),
  };

  // The confirm step

  const dialog = /** @type {HTMLDialogElement} */ (byId("confirm"));
  const dialogSend = /** @type {HTMLButtonElement} */ (byId("confirm-send"));
  const dialogCancel = /** @type {HTMLButtonElement} */ (
    byId("confirm-cancel")
  );
  const dialogAnswer = byId("confirm-answer");
  /** @type {(() => Promise<void>) | null} */
  let pending = null;
  /** Which confirmation the dialog shows: an answer is shown only in its own. */
  let shown = 0;

  /**
   * Shows the exact request and sends it only on "Send".
   * @param {string} title
   * @param {string} what
   * @param {AdminRequest} request
   */
  function confirmRequest(title, what, request) {
    byId("confirm-title").textContent = title;
    byId("confirm-what").textContent = what;
    byId("confirm-request").textContent =
      `${request.method} ${request.path}\nAuthorization: Bearer <the admin token>` +
      (request.body === undefined
        ? ""
        : `\nContent-Type: application/json\n\n${json(request.body)}`);
    dialogAnswer.textContent = "";
    dialogAnswer.classList.add("hidden");
    dialogSend.disabled = false;
    dialogSend.classList.remove("hidden");
    dialogCancel.textContent = "Cancel";
    shown += 1;
    const mine = shown;
    pending = async () => {
      dialogSend.disabled = true;
      // Sent: closing the dialog no longer cancels it.
      dialogCancel.textContent = "Close";
      let text;
      try {
        const answer = await send(request);
        text = `${answer.status}\n${answer.body === null ? answer.text : json(answer.body)}`;
      } catch (error) {
        text = `Not sent or no answer: ${error instanceof Error ? error.message : "error"}`;
      }
      const inDialog = mine === shown && dialog.open;
      if (inDialog) {
        dialogAnswer.classList.remove("hidden");
        dialogAnswer.textContent = text;
        // Before Send, which may have the focus, goes.
        dialogCancel.focus();
        dialogSend.classList.add("hidden");
      }
      // The open view again, but not lists it already holds (the
      // clients): an action costs its request and the view's own reads.
      await refresh(true);
      if (!inDialog && token !== null) {
        // Closed meanwhile, and maybe open on another request: this
        // answer must not read as that one's, nor be lost.
        status(`${request.method} ${request.path} answered: ${text}`);
      }
    };
    dialog.showModal();
  }

  dialogSend.addEventListener("click", () => {
    const run = pending;
    pending = null;
    if (run !== null) {
      void run();
    }
  });
  dialogCancel.addEventListener("click", () => {
    pending = null;
    dialog.close();
  });
  dialog.addEventListener("close", () => {
    pending = null;
  });

  // Views

  /** @type {"overview" | "clients" | "reviews" | "config"} */
  let current = "overview";
  /** The client whose details are open, if any. @type {string | null} */
  let openClient = null;
  /** The change set being reviewed, if any. @type {string | null} */
  let openChangeset = null;
  /** The clients as last listed. @type {any[] | null} */
  let clientList = null;

  /** @param {string} text @param {boolean} [bad] */
  function status(text, bad = false) {
    const node = byId("status");
    node.textContent = text;
    node.classList.toggle("bad", bad);
  }

  /** @param {unknown} error */
  function errorText(error) {
    return el("p", {
      className: "error",
      text: error instanceof Error ? error.message : "failed",
    });
  }

  /**
   * Runs a read that fills part of a view; a failure shows in its place.
   * @param {() => Promise<Node[]>} load
   * @returns {Promise<Node[]>}
   */
  async function section(load) {
    try {
      return await load();
    } catch (error) {
      return [errorText(error)];
    }
  }

  async function renderOverview() {
    const [server, map, placements, search, push, config] = await Promise.all([
      health().catch(() => null),
      read("/admin/shard-map"),
      read("/admin/placements").catch(() => null),
      read("/admin/search").catch(() => null),
      read("/admin/push").catch(() => null),
      read("/admin/config").catch(() => null),
    ]);
    showReadOnly(config);
    /** @type {string[]} */
    const slots = map.map.slots;
    /** @type {Map<string, number>} */
    const owned = new Map();
    for (const shard of slots) {
      owned.set(shard, (owned.get(shard) ?? 0) + 1);
    }
    const placementShards = (placements?.placements ?? []).flatMap(
      (/** @type {any} */ placement) => placement.shards,
    );
    const shards = [...new Set([...owned.keys(), ...placementShards])];
    const backups = await pooled(shards, 8, async (shard) => {
      try {
        return {
          shard,
          ...(await read(`/admin/shards/${seg(shard)}/backup`)).status,
        };
      } catch (error) {
        return {
          shard,
          error: error instanceof Error ? error.message : "failed",
        };
      }
    });
    const behind = map.publishedVersion < map.map.version;
    const nodes = [
      el(
        "div",
        { className: "cards" },
        card("Server version", server?.serverVersion ?? "-"),
        card("Deploy", server?.version ?? "-"),
        card("Health", server?.status ?? "unreachable"),
        card("Jurisdiction", server?.jurisdiction || "none"),
        card("Shards", shards.length),
        card("Slots", slots.length),
        card("Map version", map.map.version),
        card(
          "Published to KV",
          behind ? `${map.publishedVersion} (behind)` : map.publishedVersion,
        ),
        card("Moves", map.moves.length),
        card(
          "Promotion",
          map.promotion === null ? "none" : map.promotion.state,
        ),
      ),
      panel(
        "Shards and backups",
        table(backups, [
          ["Shard", (b) => el("span", { className: "mono", text: b.shard })],
          ["Slots", (b) => owned.get(b.shard) ?? 0],
          ["LSN", (b) => b.currentLsn],
          ["Shipped", (b) => b.shippedLsn],
          [
            "Not in R2",
            (b) =>
              b.error !== undefined
                ? pill(b.error, "bad")
                : pill(
                    String(b.pendingRecords),
                    b.pendingRecords > 1000 ? "warn" : "",
                  ),
          ],
          [
            "Last snapshot",
            (b) => (b.error !== undefined ? "" : age(b.snapshotAt)),
          ],
          ["Restored from", (b) => b.restoredFrom ?? ""],
        ]),
      ),
      panel(
        "Slot moves",
        table(map.moves, [
          ["Slot", (m) => m.slot],
          ["From", (m) => m.from],
          ["To", (m) => m.to],
          ["State", (m) => pill(m.state, m.state === "aborting" ? "warn" : "")],
          ["Placement", (m) => (m.placement ? `#${m.placement.id}` : "")],
        ]),
        rebalanceControls(map.moves.length > 0),
      ),
      panel(
        "Promotion",
        map.promotion === null
          ? el("p", { className: "note", text: "No promotion under way." })
          : table(
              [map.promotion],
              [
                ["Id", (p) => p.id],
                ["Copy", (p) => p.copy],
                ["Source", (p) => p.source],
                ["State", (p) => pill(p.state, p.abandoning ? "bad" : "warn")],
                ["Slots", (p) => p.slots.length],
                ["Map version", (p) => p.version],
              ],
            ),
        el("p", {
          className: "note",
          text: "Promotions and restores are run from the runbook, not from the console.",
        }),
      ),
      panel(
        "Tenant placements",
        placements === null
          ? errorText(new Error("could not read /admin/placements"))
          : table(placements.placements, [
              ["Id", (p) => p.id],
              [
                "Prefix",
                (p) => el("span", { className: "mono", text: p.prefix }),
              ],
              ["Shards", (p) => p.shards.length],
              ["Slots placed", (p) => p.slotsPlaced],
              ["State", (p) => pill(p.state, p.state === "placed" ? "ok" : "")],
              [
                "",
                (p) =>
                  el(
                    "div",
                    { className: "row" },
                    button("Migrate", () =>
                      confirmRequest(
                        "Migrate a placement",
                        `Move the keys under placement ${p.id}'s prefix to its shards, slot by slot.`,
                        ACTIONS.migratePlacement(p.id),
                      ),
                    ),
                    button(
                      "Abort",
                      () =>
                        confirmRequest(
                          "Abort a placement migration",
                          `Undo placement ${p.id}'s moves that have not committed.`,
                          ACTIONS.abortMigration(p.id),
                        ),
                      "danger",
                    ),
                  ),
              ],
            ]),
      ),
      panel(
        "Feeds",
        feedTable("Search", search),
        feedTable("Change push", push),
      ),
    ];
    return nodes;
  }

  /** @param {boolean} moving */
  function rebalanceControls(moving) {
    const count = /** @type {HTMLInputElement} */ (el("input", {}));
    count.type = "number";
    count.min = "1";
    count.max = "64";
    count.placeholder = "shards";
    count.setAttribute("aria-label", "shard count");
    return el(
      "div",
      { className: "row" },
      count,
      button("Rebalance…", () => {
        const shardCount = Number(count.value);
        if (!Number.isInteger(shardCount) || shardCount < 1) {
          status("Give the number of shards to spread the slots over.", true);
          return;
        }
        confirmRequest(
          "Start slot moves",
          `Spread the slots evenly over ${shardCount} shards. Moves run in the Directory's alarm.`,
          ACTIONS.rebalance(shardCount),
        );
      }),
      button(
        "Abort moves",
        () =>
          confirmRequest(
            "Abort slot moves",
            "Undo every move that has not committed yet.",
            ACTIONS.abortRebalance(),
          ),
        moving ? "danger" : "",
      ),
    );
  }

  /** @param {string} name @param {any} feed */
  function feedTable(name, feed) {
    if (feed === null) {
      return el(
        "div",
        {},
        el("h3", { text: name }),
        errorText(new Error("could not read it")),
      );
    }
    const binding =
      feed.vectors !== undefined
        ? `vectors binding: ${feed.vectors ? "yes" : "no"}`
        : `queue binding: ${feed.queue ? "yes" : "no"}`;
    const failing = (feed.shards ?? []).filter(
      (/** @type {any} */ s) => s.error !== undefined,
    );
    return el(
      "div",
      {},
      el("h3", { text: name }),
      el("p", {
        className: "note",
        text: `${binding}; ${failing.length} of ${(feed.shards ?? []).length} shards not answering`,
      }),
      table(
        feed.prefixes ?? [],
        [
          ["Prefix", (p) => el("span", { className: "mono", text: p.prefix })],
          [
            "Settings",
            (p) =>
              el("span", {
                className: "mono",
                text: json({ ...p, prefix: undefined }),
              }),
          ],
        ],
        "No prefix.",
      ),
    );
  }

  /** @param {any} config */
  function showReadOnly(config) {
    byId("read-only-banner").classList.toggle(
      "hidden",
      config?.readOnly !== true,
    );
  }

  /**
   * The Clients tab: the list (one request), and the details of the one
   * client the operator opens (two more). `reuse` keeps the list already
   * read, after an action or when opening a client.
   * @param {boolean} reuse
   */
  async function renderClients(reuse) {
    if (!reuse || clientList === null) {
      clientList = (await read("/admin/clients")).clients;
    }
    /** @type {any[]} */
    const clients = clientList ?? [];
    /** @type {Node[]} */
    const nodes = [
      panel(
        "Clients",
        table(clients, [
          ["Name", (c) => el("span", { className: "mono", text: c.name })],
          ["Created", (c) => time(c.createdAt)],
          ["Ledger", (c) => c.scope.ledger],
          [
            "Keys",
            (c) =>
              c.scope.keys === null ? "all" : `${c.scope.keys.length} prefixes`,
          ],
          ["Read-only", (c) => (c.scope.readOnly ? "yes" : "")],
          ["Budget", (c) => policyBudgetText(c.policy.budget)],
          ["Minting", (c) => (c.policy.delegation ? "yes" : "")],
          [
            "",
            (c) =>
              button("Open", () => {
                openClient = c.name;
                void refresh(true);
              }),
          ],
        ]),
        el("p", {
          className: "note",
          text: "Open a client for its suspension, budget use, minted tokens and activity.",
        }),
      ),
    ];
    if (openClient !== null) {
      nodes.push(
        ...(await section(() =>
          clientDetail(/** @type {string} */ (openClient)),
        )),
      );
    }
    return nodes;
  }

  /** A budget policy's limits. @param {any} budget */
  function policyBudgetText(budget) {
    if (budget === null || budget === undefined) {
      return "";
    }
    return [
      budget.writesPerHour == null ? "" : `${budget.writesPerHour} writes/h`,
      budget.transferMinorPerDay == null
        ? ""
        : `${budget.transferMinorPerDay} minor/day`,
    ]
      .filter((part) => part !== "")
      .join(", ");
  }

  /** @param {any} budget */
  function budgetText(budget) {
    if (budget === null || budget === undefined) {
      return "";
    }
    return Object.entries(budget)
      .map(([kind, view]) => `${kind} ${view.used ?? "?"}/${view.limit}`)
      .join(", ");
  }

  /** @param {string} name */
  async function clientDetail(name) {
    const [detail, activity] = await Promise.all([
      read(`/admin/clients/${seg(name)}`),
      read(`/admin/clients/${seg(name)}/activity?limit=20`),
    ]);
    const suspension = detail.suspension;
    return [
      panel(
        `Client ${name}`,
        el("h3", { text: "Suspension" }),
        suspension === null
          ? el("p", { className: "note", text: "Not suspended." })
          : table(
              [suspension],
              [
                ["Since", (s) => time(s.since)],
                [
                  "Until",
                  (s) =>
                    s.until === null ? "resumed by an operator" : time(s.until),
                ],
                ["Scope", (s) => s.scope],
                ["Reason", (s) => s.reason ?? ""],
              ],
            ),
        suspendControls(name, suspension !== null),
        el("h3", { text: "Budget" }),
        table(
          Object.entries(detail.budget ?? {}),
          [
            ["Kind", ([kind]) => kind],
            ["Limit", ([, v]) => v.limit],
            ["Used", ([, v]) => v.used ?? "?"],
            ["Resets", ([, v]) => time(v.resetAt)],
          ],
          "No budget.",
        ),
        el("h3", { text: "Minted tokens" }),
        table(
          detail.tokens,
          [
            ["Id", (t) => el("span", { className: "mono", text: t.id })],
            ["Label", (t) => t.label],
            ["Created", (t) => time(t.createdAt)],
            ["Expires", (t) => time(t.expiresAt)],
            ["Budget", (t) => budgetText(t.usage)],
          ],
          "No live minted token.",
        ),
        el("h3", { text: "Recent activity" }),
        table(activity.entries, [
          ["At", (e) => time(e.at)],
          ["Route", (e) => e.route],
          ["Method", (e) => e.method],
          [
            "Status",
            (e) =>
              e.outcome === "unknown" ? pill("unknown", "warn") : e.status,
          ],
          ["Error", (e) => e.error ?? ""],
          ["Credential", (e) => e.auth],
          ["Token", (e) => e.tokenId ?? ""],
          ["Count", (e) => e.count],
        ]),
      ),
    ];
  }

  /** @param {string} name @param {boolean} suspended */
  function suspendControls(name, suspended) {
    const reason = /** @type {HTMLInputElement} */ (el("input", {}));
    reason.placeholder = "reason (for operators)";
    reason.setAttribute("aria-label", "reason");
    const scope = /** @type {HTMLSelectElement} */ (
      el(
        "select",
        {},
        el("option", { text: "all requests" }),
        el("option", { text: "writes only" }),
      )
    );
    scope.setAttribute("aria-label", "scope");
    const seconds = /** @type {HTMLInputElement} */ (el("input", {}));
    seconds.type = "number";
    seconds.min = "1";
    seconds.placeholder = "seconds";
    seconds.setAttribute("aria-label", "for seconds");
    return el(
      "div",
      { className: "row" },
      reason,
      scope,
      seconds,
      button(
        "Suspend…",
        () => {
          /** @type {Record<string, unknown>} */
          const terms = { scope: scope.selectedIndex === 1 ? "writes" : "all" };
          if (reason.value.trim() !== "") {
            terms["reason"] = reason.value;
          }
          if (seconds.value !== "") {
            terms["forSeconds"] = Number(seconds.value);
          }
          confirmRequest(
            "Suspend a client",
            `Refuse ${name}'s ${terms["scope"] === "writes" ? "writes" : "requests"} until resumed${seconds.value === "" ? "" : " or the time given"}.`,
            ACTIONS.suspend(name, terms),
          );
        },
        "danger",
      ),
      button("Resume…", () =>
        confirmRequest(
          "Resume a client",
          suspended
            ? `Lift ${name}'s suspension.`
            : `${name} is not suspended; resuming changes nothing.`,
          ACTIONS.resume(name),
        ),
      ),
    );
  }

  async function renderReviews() {
    const [changesets, approvals] = await Promise.all([
      read("/admin/changesets"),
      read("/admin/approvals"),
    ]);
    /** @type {Node[]} */
    const nodes = [
      namedPanel(
        "changesets",
        "Change sets waiting",
        table(changesets.changesets, [
          ["Id", (c) => el("span", { className: "mono", text: c.id })],
          ["Client", (c) => c.client],
          ["Status", (c) => pill(c.status, "warn")],
          ["Keys", (c) => c.diff.length],
          ["Staged", (c) => time(c.createdAt)],
          ["Expires", (c) => time(c.expiresAt)],
          [
            "",
            (c) =>
              button("Review", () => {
                openChangeset = c.id;
                void refresh();
              }),
          ],
        ]),
      ),
    ];
    if (openChangeset !== null) {
      nodes.push(
        ...(await section(() =>
          changesetDetail(/** @type {string} */ (openChangeset)),
        )),
      );
    }
    nodes.push(
      namedPanel(
        "approvals",
        "Transfers waiting for approval",
        table(approvals.approvals, [
          [
            "Transfer",
            (t) => el("span", { className: "mono", text: t.transferId }),
          ],
          [
            "From",
            (t) => el("span", { className: "mono", text: t.fromAccount }),
          ],
          ["To", (t) => el("span", { className: "mono", text: t.toAccount })],
          ["Amount", (t) => t.amount],
          ["Client", (t) => t.client ?? ""],
          ["Requested", (t) => time(t.requestedAt)],
          ["Expires", (t) => time(t.expiresAt)],
          [
            "",
            (t) =>
              el(
                "div",
                { className: "row" },
                button("Approve…", () =>
                  confirmRequest(
                    "Approve a transfer",
                    `Let transfer ${t.transferId} of ${t.amount} from ${t.fromAccount} to ${t.toAccount} commit, exactly once.`,
                    ACTIONS.decideTransfer(t.approvalId, "approve"),
                  ),
                ),
                button(
                  "Reject…",
                  () =>
                    confirmRequest(
                      "Reject a transfer",
                      `Abort transfer ${t.transferId}: its money is released, nothing moves.`,
                      ACTIONS.decideTransfer(t.approvalId, "reject"),
                    ),
                  "danger",
                ),
              ),
          ],
        ]),
      ),
      ...(await section(stuckSagas)),
    );
    return nodes;
  }

  /**
   * The sagas stuck for an operator (`GET /admin/sagas?status=stuck`),
   * read-only but for Retry and Abandon, each through the confirm step,
   * whose text says when it is safe (docs/runbook.md, "Stuck sagas").
   * @returns {Promise<Node[]>}
   */
  async function stuckSagas() {
    const { sagas } = await read("/admin/sagas?status=stuck");
    const note = /** @type {HTMLInputElement} */ (el("input", {}));
    note.placeholder = "note for the agent (optional)";
    note.setAttribute("aria-label", "saga note");
    note.maxLength = 1000;
    /** @param {any} saga */
    const stepOf = (saga) => saga.steps?.[saga.position] ?? null;
    /** @param {any} saga */
    const stepText = (saga) => {
      const step = stepOf(saga);
      return step === null ? "-" : `#${step.index} ${step.kind}: ${step.state}`;
    };
    /** @param {any} saga */
    const causeText = (saga) => {
      const cause = stepOf(saga)?.compensationError ?? stepOf(saga)?.error;
      return cause ? `${cause.code}: ${cause.reason}` : "";
    };
    return [
      namedPanel(
        "sagas",
        "Stuck sagas",
        el("p", {
          className: "note",
          text: 'Stuck until an operator acts: read the step\'s keys first (docs/runbook.md, "Stuck sagas").',
        }),
        table(
          sagas,
          [
            ["Id", (g) => el("span", { className: "mono", text: g.id })],
            ["Client", (g) => g.client],
            [
              "Why",
              (g) =>
                pill(
                  g.stuckReason ?? "-",
                  g.stuckReason === "in_doubt" ? "bad" : "warn",
                ),
            ],
            ["Step", (g) => stepText(g)],
            ["Cause", (g) => el("pre", { text: causeText(g) })],
            ["Updated", (g) => time(g.updatedAt)],
            ["", (g) => sagaActions(g, note)],
          ],
          "No saga is stuck.",
        ),
        el("div", { className: "row" }, note),
      ),
    ];
  }

  /**
   * A stuck saga's Retry and Abandon, each through the confirm step, whose
   * text says when it is safe (docs/runbook.md, "Stuck sagas").
   * @param {any} saga @param {HTMLInputElement} note
   */
  function sagaActions(saga, note) {
    const retryWhat =
      saga.stuckReason === "in_doubt"
        ? `Plan saga ${saga.id}'s step in doubt again and run on. Safe only if you checked that it did not land (its keys do not hold what it wrote): a step that landed would run a second time. If it landed, or you cannot tell, abandon instead.`
        : `Run saga ${saga.id} again from where it stopped, its attempts reset. Safe once the cause shown is fixed; a step it sent is sent again exactly as before, so nothing is applied twice. If it fails 8 more times, it is stuck again.`;
    const abandonWhat = `End saga ${saga.id} as abandoned: nothing is undone or written, and its applied steps stay as they are. Safe once you have settled them by hand, or decided to leave them; the agent sees the note.`;
    return el(
      "div",
      { className: "row" },
      button("Retry…", () =>
        confirmRequest(
          "Retry a stuck saga",
          retryWhat,
          ACTIONS.resolveSaga(saga.id, "retry", note.value),
        ),
      ),
      button(
        "Abandon…",
        () =>
          confirmRequest(
            "Abandon a stuck saga",
            abandonWhat,
            ACTIONS.resolveSaga(saga.id, "abandon", note.value),
          ),
        "danger",
      ),
    );
  }

  /** @param {any} preview */
  function previewText(preview) {
    if (preview === null || preview === undefined) {
      return "(absent)";
    }
    if (preview.large) {
      return `(large value, ${preview.size} bytes)`;
    }
    return `${preview.preview}${preview.truncated ? " …" : ""}`;
  }

  /** @param {string} id */
  async function changesetDetail(id) {
    const { changeset } = await read(`/admin/changesets/${seg(id)}`);
    const note = /** @type {HTMLInputElement} */ (el("input", {}));
    note.placeholder = "note for the agent (optional)";
    note.setAttribute("aria-label", "note");
    note.maxLength = 1000;
    const decide = (/** @type {"approve" | "reject"} */ decision) =>
      confirmRequest(
        decision === "approve" ? "Approve a change set" : "Reject a change set",
        decision === "approve"
          ? `Apply change set ${id}'s ${changeset.diff.length} writes as one commit, if no key changed since it was staged.`
          : `Drop change set ${id}; nothing is written.`,
        ACTIONS.decideChangeset(id, decision, note.value),
      );
    return [
      namedPanel(
        "changeset",
        `Change set ${id}`,
        el("p", {
          className: "note",
          text: `From ${changeset.client}, staged ${time(changeset.createdAt)}, status ${changeset.status}.`,
        }),
        table(changeset.diff, [
          ["Key", (d) => el("span", { className: "mono", text: d.key })],
          [
            "Change",
            (d) => pill(d.change, d.change === "deleted" ? "bad" : ""),
          ],
          ["Version", (d) => d.version ?? "absent"],
          ["Now", (d) => el("pre", { text: previewText(d.current) })],
          [
            "Proposed",
            (d) =>
              el("pre", {
                text: d.op === "delete" ? "(deleted)" : previewText(d.proposed),
              }),
          ],
          [
            "Fields",
            (d) =>
              (d.fields?.changes ?? [])
                .map((/** @type {any} */ f) => `${f.op} ${f.path}`)
                .join("\n"),
          ],
          [
            "Schema",
            (d) =>
              (d.schemaWarnings ?? []).length === 0
                ? ""
                : pill(`${d.schemaWarnings.length} warnings`, "warn"),
          ],
        ]),
        el(
          "div",
          { className: "row" },
          note,
          button("Approve…", () => decide("approve")),
          button("Reject…", () => decide("reject"), "danger"),
        ),
      ),
    ];
  }

  async function renderConfig() {
    const config = await read("/admin/config");
    showReadOnly(config);
    return [
      panel(
        "Runtime configuration",
        table(Object.entries(config), [
          [
            "Setting",
            ([name]) => el("span", { className: "mono", text: name }),
          ],
          ["Value", ([, value]) => json(value)],
        ]),
        el(
          "div",
          { className: "row" },
          button(
            config.readOnly
              ? "Turn read-only mode off…"
              : "Turn read-only mode on…",
            () => setReadOnly(!config.readOnly),
            "danger",
          ),
        ),
        el("p", {
          className: "note",
          text: "Read-only mode refuses every write with 503 once each Worker's copy of the configuration expires: allow about a minute. Suspend one client from the Clients tab instead when only it misbehaves.",
        }),
      ),
    ];
  }

  /**
   * Changes readOnly alone, on the configuration as stored (PATCH): never
   * a whole copy read earlier, which could undo another operator's change.
   * @param {boolean} on
   */
  function setReadOnly(on) {
    confirmRequest(
      on ? "Turn read-only mode on" : "Turn read-only mode off",
      on
        ? "Refuse every data write with 503, within about a minute, until it is turned off. Only readOnly changes."
        : "Accept writes again, within about a minute. Only readOnly changes.",
      ACTIONS.setReadOnly(on),
    );
  }

  const VIEWS = {
    overview: renderOverview,
    clients: renderClients,
    reviews: renderReviews,
    config: renderConfig,
  };

  let generation = 0;

  /** @param {boolean} [reuse] keep the lists a view already read */
  async function refresh(reuse = false) {
    if (token === null) {
      return;
    }
    generation += 1;
    const mine = generation;
    const view = current;
    status("Loading…");
    const nodes = await section(() => VIEWS[view](reuse));
    if (mine !== generation || token === null) {
      return;
    }
    byId(`view-${view}`).replaceChildren(...nodes);
    status(`Loaded ${new Date().toISOString()}.`);
  }

  /** @param {"overview" | "clients" | "reviews" | "config"} view */
  function show(view) {
    current = view;
    for (const tab of document.querySelectorAll("#tabs button")) {
      const active = tab.getAttribute("data-tab") === view;
      tab.classList.toggle("active", active);
      tab.ariaCurrent = active ? "page" : null;
    }
    for (const name of Object.keys(VIEWS)) {
      byId(`view-${name}`).classList.toggle("hidden", name !== view);
    }
    void refresh();
  }

  // The token

  const input = /** @type {HTMLInputElement} */ (byId("token-input"));

  function connect() {
    const value = input.value.trim();
    // Out of the DOM at once: only the closure keeps it.
    input.value = "";
    if (value === "") {
      status("Paste the admin token first.", true);
      return;
    }
    token = value;
    byId("token-box").classList.add("hidden");
    byId("session-box").classList.remove("hidden");
    byId("tabs").classList.remove("hidden");
    show(current);
  }

  /** @param {string} why */
  function forget(why) {
    token = null;
    generation += 1;
    openClient = null;
    openChangeset = null;
    clientList = null;
    for (const name of Object.keys(VIEWS)) {
      const view = byId(`view-${name}`);
      view.replaceChildren();
      view.classList.add("hidden");
    }
    byId("token-box").classList.remove("hidden");
    byId("session-box").classList.add("hidden");
    byId("tabs").classList.add("hidden");
    byId("read-only-banner").classList.add("hidden");
    if (dialog.open) {
      dialog.close();
    }
    status(why, true);
  }

  byId("connect").addEventListener("click", connect);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      connect();
    }
  });
  byId("refresh").addEventListener("click", () => void refresh());
  byId("forget").addEventListener("click", () => forget("Token forgotten."));
  for (const tab of document.querySelectorAll("#tabs button")) {
    tab.addEventListener("click", () => {
      const view = tab.getAttribute("data-tab");
      if (
        view === "overview" ||
        view === "clients" ||
        view === "reviews" ||
        view === "config"
      ) {
        show(view);
      }
    });
  }
})();
