/**
 * One seed of the cluster simulation: set up, run a mixed workload under
 * faults, settle, and check.
 *
 * Actors (an application on API_TOKEN, an agent client with approvals, a
 * budget, delegation and change sets, a minted token of that agent, a
 * worker client on the cached suspension path, and an operator) each run
 * one flow at a time: a few requests with scheduling points between them
 * (`yield`). The scheduler picks, from the seed, which actor goes next, so
 * flows interleave: a read-modify-write is overtaken by another client's
 * write, a slot moves between a lease's grant and its fenced write, a
 * change set is staged and the key written before it is approved.
 *
 * Sequential mode (the default) runs one step at a time: the same seed
 * gives the same history, request for request. Concurrent mode runs
 * several actors' steps at once, so their requests overlap inside the
 * Durable Objects; it is not reproducible from the seed, but every check
 * still applies.
 */

import { env } from "cloudflare:workers";
import { slotOf } from "../../src/slots/partition";
import { FAILED_LOOKUP_MS, rememberFreeForTests } from "../../src/worker/gate";
import { seededRandom } from "../support/helpers";
import { Model, type PendingWrite } from "./model";
import {
  DEFAULT_FAULTS,
  NO_FAULTS,
  World,
  type Answer,
  type FaultRates,
  type FaultStats,
} from "./world";

export interface SimOptions {
  /** Scheduler steps of the workload phase. */
  readonly steps: number;
  /** Steps run at once: 1 is sequential (reproducible). */
  readonly concurrency: number;
  readonly faults: FaultRates;
  /** Record a line per request, for the determinism check. */
  readonly record: boolean;
  /** Put each answer's body in the history too (debugging a seed). */
  readonly verbose?: boolean;
}

export const DEFAULT_OPTIONS: SimOptions = {
  steps: 160,
  concurrency: 1,
  faults: DEFAULT_FAULTS,
  record: true,
};

export interface SimResult {
  readonly seed: number;
  readonly violations: readonly string[];
  readonly history: readonly string[];
  /** A digest of every history line, kept even when lines are not. */
  readonly historyDigest: string;
  readonly stats: FaultStats;
  /** Requests sent, by kind of flow. */
  readonly flows: Readonly<Record<string, number>>;
  readonly requests: number;
}

/** The command that runs one seed again. */
export function reproCommand(seed: number, options: SimOptions): string {
  const extra =
    options.concurrency > 1 ? ` --concurrency ${options.concurrency}` : "";
  const steps =
    options.steps === DEFAULT_OPTIONS.steps ? "" : ` --steps ${options.steps}`;
  return `npm run sim -- --from ${seed} --seeds 1${steps}${extra}`;
}

/** FNV-1a over a string. */
function fnv(text: string): number {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }
  return value >>> 0;
}

// ------------------------------------------------------------ the data

/** Hash tags of the key-value registers; each holds REGISTER_KEYS keys. */
const GROUPS = ["{g0}", "{g1}", "{g2}", "{g3}", "{g4}", "{g5}"] as const;
const REGISTER_KEYS = 3;
/** The agent writes under this tag only through change sets. */
const CHANGESET_GROUP = "{g5}";
const DOC_PREFIX = "doc/";
const DOCS = 8;
const WORDS = ["kappa", "sigma", "omega", "lambda", "theta", "zeta"] as const;
const LEASES = ["{job0}", "{job1}"] as const;
const QUEUES = ["{q0}", "{q1}"] as const;
const USERS = ["u:0", "u:1", "u:2", "u:3", "u:4", "u:5"] as const;
const AGENT_ACCOUNTS = ["ag:0", "ag:1"] as const;
const BANK = "bank:0";
/**
 * Keys under a JSON Schema the operator sets up: values `{ "n": int }`.
 * Like the time-to-live keys, in a hash tag of their own, outside every
 * group an undo or a change set touches.
 */
const SCHEMA_PREFIX = "{sch}:j";
const SCHEMA_KEYS = [`${SCHEMA_PREFIX}0`, `${SCHEMA_PREFIX}1`];
const SCHEMA = {
  type: "object",
  properties: { n: { type: "integer" } },
  required: ["n"],
};
/** Keys written only with a time-to-live; outside the register model. */
const TTL_KEYS = ["{ttl}:t0", "{ttl}:t1"];
/** Above the largest value kept inline: kept in R2. */
const LARGE_PADDING = 70_000;
/** The one group the intruder may use. */
const INTRUDER_GROUP = "{g0}";
/** Small, so that transfers often ask for more than a user account has. */
const FUNDING = 50;
/** Agent transfers above this wait for approval. */
const APPROVAL_OVER = 30;
const AGENT_WRITES_PER_HOUR = 300;
const MINTED_WRITES_PER_HOUR = 6;

function groupKeys(group: string): string[] {
  return Array.from(
    { length: REGISTER_KEYS },
    (_, index) => `${group}:k${index}`,
  );
}

const REGISTERS = GROUPS.flatMap(groupKeys);
const DOC_KEYS = Array.from({ length: DOCS }, (_, i) => `${DOC_PREFIX}${i}`);

// ----------------------------------------------------------- the actors

type Flow = AsyncGenerator<boolean | undefined, void, void>;

interface Actor {
  readonly name: string;
  token: string;
  /** The client a suspension names; null for API_TOKEN. */
  readonly client: string | null;
  readonly exact: boolean;
  /** Budgets this actor's writes count against: [holder, limit]. */
  budgets: [string, number][];
  readonly flows: readonly (readonly [string, number])[];
  current: { kind: string; flow: Flow; exclusive: boolean } | null;
}

/** Flows whose first step must run alone in concurrent mode. */
const EXCLUSIVE_FLOWS = new Set([
  "undo",
  "restorePoint",
  "restoreKeys",
  "promote",
]);

interface Transfer {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly amount: number;
  outcome: "committed" | "refused" | "pending" | "unknown";
  approvalId: string | null;
}

interface Changeset {
  readonly id: string;
  readonly writes: { key: string; value: string }[];
  readonly stagedAt: number;
  /** Each key's version when it was staged (null: absent), from its diff. */
  readonly staged: Map<string, number | null>;
  decided: boolean;
  /** An approval whose commit has not been seen to end. */
  approving: PendingWrite[] | null;
}

interface RestorePoint {
  readonly copy: string;
  readonly source: string;
  /** The values the copy holds, for keys read when it was made. */
  readonly values: Map<string, string | null>;
}

interface Request {
  readonly method: string;
  readonly path: string;
  /** A JSON body. */
  readonly body?: unknown;
  /** A text body, sent as it is (a key-value write's value). */
  readonly raw?: string;
  readonly headers?: Record<string, string>;
  /** Counts as a write for budgets and suspensions. */
  readonly write: boolean;
}

type Outcome = "ok" | "failed" | "open";

/**
 * Settles a request in the model. `retried`: an earlier attempt's outcome
 * was unknown, so it may have landed before this answer.
 */
/**
 * What a call learnt. `sentAt` (simulated time) and `sentTick` (the
 * model's) are those of the earliest attempt that may have taken effect:
 * one that reached the Worker. An attempt lost before it reached the
 * Worker changed nothing, so it does not count; until one reached it,
 * they are those of the latest attempt.
 */
type Handler = (
  answer: Answer | null,
  outcome: Outcome,
  sentAt: number,
  retried: boolean,
  sentTick: number,
) => void;

/** The earliest attempt of a call that may have taken effect. */
interface Landing {
  sentAt: number;
  sentTick: number;
  reached: boolean;
}

/** Error codes that refuse a request before it is routed. */
const GUARD_CODES = new Set([
  "client_suspended",
  "budget_exceeded",
  "rate_limited",
  "read_only",
  "unauthorized",
]);

function codeOf(answer: Answer): string {
  const code = answer.json?.["error"];
  return typeof code === "string" ? code : "";
}

function etagOf(answer: Answer): number | null {
  const match = /(\d+)/.exec(answer.headers.get("etag") ?? "");
  return match === null ? null : Number(match[1]);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown): number {
  return typeof value === "number" ? value : Number.NaN;
}

const MAX_ATTEMPTS = 3;

export class Sim {
  readonly world: World;
  readonly model = new Model();
  readonly history: string[] = [];
  private historyHash = 0;
  private readonly random: () => number;
  private readonly actors: Actor[] = [];
  private readonly unsettled: {
    actor: Actor;
    settle: () => Promise<void>;
  }[] = [];
  private readonly transfers = new Map<string, Transfer>();
  private readonly changesets = new Map<string, Changeset>();
  private readonly restorePoints: RestorePoint[] = [];
  private readonly flowCounts: Record<string, number> = {};
  private counter = 0;
  private searchEnabled = false;
  private minted: { id: string; token: string } | null = null;
  private copies = 0;
  private requests = 0;
  private readonly admin: Actor;
  private readonly app: Actor;
  private readonly agent: Actor;
  private readonly mintedActor: Actor;
  private readonly workerActor: Actor;
  private readonly intruder: Actor;
  /** Every fencing token granted, per lease, in grant order. */
  private readonly leaseTokens = new Map<string, number[]>();
  /** Each value written with a time-to-live, and when it may expire. */
  private readonly ttlValues = new Map<
    string,
    { ttlMs: number; firstSentAt: number; answeredAt: number | null }
  >();
  /** Transfers the operator was asked to approve. */
  private readonly approving = new Set<string>();

  constructor(
    readonly seed: number,
    readonly options: SimOptions,
  ) {
    this.world = new World(seed, NO_FAULTS, options.concurrency === 1);
    this.random = seededRandom(seed);
    const actor = (
      name: string,
      token: string,
      client: string | null,
      exact: boolean,
      flows: [string, number][],
    ): Actor => ({
      name,
      token,
      client,
      exact,
      budgets: [],
      flows,
      current: null,
    });
    this.admin = actor("admin", env.ADMIN_TOKEN, null, false, [
      ["alarms", 14],
      ["tick", 8],
      ["jump", 1],
      ["rebalance", 2],
      ["abortRebalance", 1],
      ["evict", 2],
      ["suspend", 2],
      ["resume", 3],
      ["decideApproval", 3],
      ["decideChangeset", 3],
      ["toggleSearch", 2],
      ["snapshot", 1],
      ["restorePoint", 1],
      ["restoreKeys", 1],
      ["promote", 1],
      ["maintenance", 1],
    ]);
    this.app = actor("app", env.API_TOKEN, null, false, [
      ["put", 6],
      ["delete", 2],
      ["get", 5],
      ["casPut", 3],
      ["txnOneSlot", 3],
      ["txnTwoSlots", 3],
      ["batchGet", 2],
      ["transfer", 5],
      ["docPut", 4],
      ["search", 3],
      ["dryRun", 1],
      ["enqueue", 3],
      ["lease", 2],
      ["schemaPut", 2],
      ["ttlPut", 2],
      ["ttlGet", 2],
    ]);
    this.agent = actor("agent", "", "agent", true, [
      ["put", 3],
      ["get", 2],
      ["changesetDirect", 1],
      ["propose", 4],
      ["branch", 3],
      ["agentTransfer", 4],
      ["mint", 1],
      ["revoke", 1],
      ...(options.concurrency === 1
        ? ([["undo", 2]] as [string, number][])
        : []),
    ]);
    this.mintedActor = actor("minted", "", "agent", true, [
      ["put", 3],
      ["get", 2],
    ]);
    this.workerActor = actor("worker", "", "worker", false, [
      ["put", 2],
      ["get", 2],
      ["lease", 5],
      ["zombie", 2],
      ["claim", 7],
      ["enqueue", 3],
    ]);
    // A client scoped to one group, trying everything outside it.
    this.intruder = actor("intruder", "", "intruder", false, [
      ["put", 2],
      ["get", 1],
      ["trespass", 5],
    ]);
    this.actors.push(
      this.admin,
      this.app,
      this.agent,
      this.mintedActor,
      this.workerActor,
      this.intruder,
    );
  }

  private next(prefix: string): string {
    this.counter += 1;
    return `${prefix}${this.counter}`;
  }

  private pick<T>(items: readonly T[]): T {
    const item = items[Math.floor(this.random() * items.length)];
    if (item === undefined) {
      throw new Error("pick from an empty list");
    }
    return item;
  }

  private chance(probability: number): boolean {
    return this.random() < probability;
  }

  private note(line: string): void {
    this.historyHash = fnv(`${this.historyHash}|${line}`);
    if (this.options.record) {
      this.history.push(line);
    }
  }

  // ----------------------------------------------------------- requests

  /** One attempt of a request, recorded and checked. */
  async send(
    actor: Actor,
    request: Request,
    firstAt: number | null = null,
  ): Promise<Answer> {
    this.requests += 1;
    const invokedAt = this.model.tick();
    const sentAt = this.world.now;
    const answer = await this.world.fetch(
      actor.token,
      request.method,
      request.path,
      request.raw !== undefined
        ? {
            body: request.raw,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              ...request.headers,
            },
          }
        : {
            ...(request.body === undefined
              ? {}
              : { body: JSON.stringify(request.body) }),
            ...(request.headers === undefined
              ? {}
              : { headers: request.headers }),
          },
    );
    this.note(
      `${actor.name} ${request.method} ${request.path} -> ${answer.status} ${codeOf(answer)} ${answer.body.length}:${digestOf(answer.body)}${this.options.verbose === true ? ` ${request.raw ?? JSON.stringify(request.body ?? "")} => ${answer.body.slice(0, 400)}` : ""}`,
    );
    const dryRun = request.headers?.["x-stratadb-dry-run"] === "true";
    if (actor.client !== null && answer.status >= 200 && answer.status < 300) {
      const suspension = this.model.mustRefuse(
        actor.client,
        actor.exact,
        invokedAt,
        this.model.tick(),
        sentAt,
        request.write,
      );
      // The cached path (every read; a write of a client without the
      // exact path) fails open while a lookup of the suspension fails
      // and the Worker has no earlier answer, for FAILED_LOOKUP_MS.
      const failedOpen =
        (!request.write || !actor.exact) &&
        this.world.gateLookupFailedBetween(
          sentAt - FAILED_LOOKUP_MS,
          this.world.now,
        );
      if (suspension !== null && !lettingGo(request) && !failedOpen) {
        this.model.violation(
          `${actor.name} ${request.method} ${request.path}: answered ${answer.status} while ${actor.client} was suspended (${suspension.scope}, sent at tick ${invokedAt}, suspend answered at ${suspension.answeredAt}${suspension.effectiveBy === null ? "" : `, effective by ${suspension.effectiveBy}, sent at ${sentAt}`})`,
        );
      } else if (!dryRun && checkedByShard(request)) {
        // Failing open at the gate lets nothing through the shards once
        // the suspension drained (I63).
        const onShard = this.model.mustRefuseOnShard(
          actor.client,
          firstAt ?? invokedAt,
          this.model.tick(),
        );
        if (onShard !== null) {
          this.model.violation(
            `${actor.name} ${request.method} ${request.path}: answered ${answer.status} after ${actor.client}'s suspension drained (${onShard.scope}, first sent at tick ${firstAt ?? invokedAt}, suspend answered at ${onShard.answeredAt}${failedOpen ? ", the gate failing open" : ""})`,
          );
        }
      }
      if (request.write && !dryRun) {
        for (const [holder, limit] of actor.budgets) {
          this.model.budgetWrite(
            holder,
            limit,
            sentAt,
            this.world.now,
            `${actor.name} ${request.method} ${request.path}`,
          );
        }
      }
    }
    return answer;
  }

  /**
   * Sends a request until its outcome is known, yielding between
   * attempts so other actors run meanwhile, as a client's retries are
   * overtaken by other clients. Gives up after MAX_ATTEMPTS: the request
   * is then settled after the run, without faults.
   */
  private async *call(
    actor: Actor,
    request: Request,
    handle: Handler,
  ): AsyncGenerator<undefined, Answer | null, void> {
    let unknown = false;
    const landing: Landing = { sentAt: 0, sentTick: 0, reached: false };
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        yield;
      }
      const answer = await this.attempt(actor, request, landing);
      const outcome = classify(answer, unknown);
      if (outcome === "retry") {
        // A request that never reached the Worker changed nothing.
        unknown ||= answer.status === 0 ? answer.reachedWorker : true;
        continue;
      }
      if (outcome === "stop") {
        this.unsettled.push({
          actor,
          settle: () => this.settle(actor, request, handle, landing),
        });
        return null;
      }
      handle(answer, outcome, landing.sentAt, unknown, landing.sentTick);
      return answer;
    }
    if (unknown) {
      this.unsettled.push({
        actor,
        settle: () => this.settle(actor, request, handle, landing),
      });
    } else {
      handle(null, "failed", landing.sentAt, false, landing.sentTick);
    }
    return null;
  }

  /**
   * One attempt of a call, noting in `landing` when the earliest attempt
   * that may have taken effect was sent.
   */
  private async attempt(
    actor: Actor,
    request: Request,
    landing: Landing,
  ): Promise<Answer> {
    const sentAt = this.world.now;
    const sentTick = this.model.tick();
    const answer = await this.send(
      actor,
      request,
      landing.reached ? landing.sentTick : null,
    );
    if (!landing.reached) {
      landing.sentAt = sentAt;
      landing.sentTick = sentTick;
      landing.reached = answer.status !== 0 || answer.reachedWorker;
    }
    return answer;
  }

  /** Sends a request without yielding (an exclusive step's requests). */
  private async callNow(
    actor: Actor,
    request: Request,
    handle: Handler,
  ): Promise<Answer | null> {
    const flow = this.call(actor, request, handle);
    for (;;) {
      const step = await flow.next();
      if (step.done === true) {
        return step.value;
      }
    }
  }

  /** Sends again, without faults, until the outcome is known. */
  private async settle(
    actor: Actor,
    request: Request,
    handle: Handler,
    landing: Landing,
  ): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const answer = await this.attempt(actor, request, landing);
      const outcome = classify(answer, true);
      if (outcome === "ok" || outcome === "failed") {
        handle(answer, outcome, landing.sentAt, true, landing.sentTick);
        return;
      }
      this.world.advance(2_000);
      await this.world.runAlarms();
    }
    handle(null, "open", landing.sentAt, true, landing.sentTick);
  }

  // ------------------------------------------------------------- setup

  private async must(actor: Actor, request: Request): Promise<Answer> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const answer = await this.send(actor, request);
      if (answer.status >= 200 && answer.status < 300) {
        return answer;
      }
      this.world.advance(1_000);
    }
    throw new Error(`setup failed: ${request.method} ${request.path}`);
  }

  async setup(): Promise<void> {
    const agent = await this.must(this.admin, {
      method: "POST",
      path: "/admin/clients",
      write: true,
      body: {
        name: "agent",
        scope: {
          keys: ["{g", "doc/"],
          ledger: "write",
          accounts: ["ag:"],
        },
        policy: {
          approval: { transferOverMinor: APPROVAL_OVER, ttlSeconds: 60 },
          budget: { writesPerHour: AGENT_WRITES_PER_HOUR },
          delegation: true,
          exactSuspension: true,
          requireChangesets: { prefixes: [CHANGESET_GROUP] },
        },
      },
    });
    this.agent.token = str(agent.json?.["token"]);
    this.agent.budgets = [["agent", AGENT_WRITES_PER_HOUR]];
    const worker = await this.must(this.admin, {
      method: "POST",
      path: "/admin/clients",
      write: true,
      body: {
        name: "worker",
        scope: { keys: ["{g", "{job", "{q", "doc/"], ledger: "none" },
      },
    });
    this.workerActor.token = str(worker.json?.["token"]);
    const intruder = await this.must(this.admin, {
      method: "POST",
      path: "/admin/clients",
      write: true,
      body: {
        name: "intruder",
        scope: { keys: [INTRUDER_GROUP], ledger: "none" },
      },
    });
    this.intruder.token = str(intruder.json?.["token"]);
    await this.must(this.admin, {
      method: "PUT",
      path: `/admin/schemas/${encodeURIComponent(SCHEMA_PREFIX)}`,
      write: true,
      body: SCHEMA,
    });
    await this.must(this.app, {
      method: "PUT",
      path: `/ledger/accounts/${BANK}`,
      write: true,
      body: { kind: "system" },
    });
    for (const account of [...USERS, ...AGENT_ACCOUNTS]) {
      await this.must(this.app, {
        method: "PUT",
        path: `/ledger/accounts/${account}`,
        write: true,
        body: {},
      });
      const id = `fund-${account}`;
      await this.must(this.app, {
        method: "POST",
        path: "/ledger/transfers",
        write: true,
        headers: { "idempotency-key": id },
        body: { fromAccount: BANK, toAccount: account, amount: FUNDING },
      });
      this.transfers.set(id, {
        id,
        from: BANK,
        to: account,
        amount: FUNDING,
        outcome: "committed",
        approvalId: null,
      });
    }
  }

  // ---------------------------------------------------------- the run

  async run(): Promise<SimResult> {
    this.world.install();
    try {
      await this.setup();
      this.world.faults = this.options.faults;
      for (let step = 0; step < this.options.steps; step++) {
        this.world.advance(Math.floor(this.random() * 200));
        this.world.maybeRestartIsolate();
        await this.round();
      }
      await this.drain();
      this.world.faults = NO_FAULTS;
      await this.settleAll();
      await this.check();
    } finally {
      this.world.uninstall();
    }
    return {
      seed: this.seed,
      violations: this.model.violations,
      history: this.history,
      historyDigest: this.historyHash.toString(16).padStart(8, "0"),
      stats: { ...this.world.stats },
      flows: { ...this.flowCounts },
      requests: this.requests,
    };
  }

  /** One scheduler step: one actor, or several at once in concurrent mode. */
  private async round(): Promise<void> {
    const chosen: Actor[] = [];
    const count = Math.max(1, Math.min(this.options.concurrency, 5));
    for (let index = 0; index < count; index++) {
      const candidate = this.pickActor();
      if (!chosen.includes(candidate)) {
        chosen.push(candidate);
      }
    }
    for (const actor of chosen) {
      this.ensureFlow(actor);
    }
    const exclusive = chosen.find((actor) => actor.current?.exclusive === true);
    const running = exclusive === undefined ? chosen : [exclusive];
    await Promise.all(running.map((actor) => this.stepActor(actor)));
  }

  private pickActor(): Actor {
    // The operator acts about as often as one client.
    return this.pick(this.actors);
  }

  private ensureFlow(actor: Actor): void {
    if (actor.current !== null) {
      return;
    }
    const total = actor.flows.reduce((sum, [, weight]) => sum + weight, 0);
    let roll = this.random() * total;
    let kind = actor.flows[0]?.[0] ?? "get";
    for (const [name, weight] of actor.flows) {
      roll -= weight;
      if (roll < 0) {
        kind = name;
        break;
      }
    }
    this.flowCounts[kind] = (this.flowCounts[kind] ?? 0) + 1;
    actor.current = {
      kind,
      flow: this.flow(actor, kind),
      exclusive: EXCLUSIVE_FLOWS.has(kind),
    };
  }

  private async stepActor(actor: Actor): Promise<void> {
    const current = actor.current;
    if (current === null) {
      return;
    }
    const step = await current.flow.next();
    if (step.done === true) {
      actor.current = null;
    } else {
      current.exclusive = step.value === true;
    }
  }

  /** Runs every flow still under way to its end. */
  private async drain(): Promise<void> {
    for (const actor of this.actors) {
      while (actor.current !== null) {
        await this.stepActor(actor);
      }
    }
  }

  private flow(actor: Actor, kind: string): Flow {
    switch (kind) {
      case "put":
        return this.putFlow(actor);
      case "delete":
        return this.deleteFlow(actor);
      case "get":
        return this.getFlow(actor);
      case "casPut":
        return this.casFlow(actor);
      case "txnOneSlot":
        return this.txnFlow(actor, 1);
      case "txnTwoSlots":
        return this.txnFlow(actor, 2);
      case "batchGet":
        return this.batchGetFlow(actor);
      case "transfer":
        return this.transferFlow(actor, false);
      case "agentTransfer":
        return this.transferFlow(actor, true);
      case "docPut":
        return this.docFlow(actor);
      case "search":
        return this.searchFlow(actor);
      case "dryRun":
        return this.dryRunFlow(actor);
      case "enqueue":
        return this.enqueueFlow(actor);
      case "claim":
        return this.claimFlow(actor);
      case "lease":
        return this.leaseFlow(actor);
      case "changesetDirect":
        return this.changesetDirectFlow(actor);
      case "propose":
        return this.proposeFlow(actor);
      case "branch":
        return this.branchFlow(actor);
      case "mint":
        return this.mintFlow(actor);
      case "revoke":
        return this.revokeFlow(actor);
      case "undo":
        return this.undoFlow(actor);
      case "zombie":
        return this.zombieFlow(actor);
      case "trespass":
        return this.trespassFlow(actor);
      case "schemaPut":
        return this.schemaPutFlow(actor);
      case "ttlPut":
        return this.ttlPutFlow(actor);
      case "ttlGet":
        return this.ttlGetFlow(actor);
      default:
        return this.operatorFlow(kind);
    }
  }

  /** Keys an actor may write directly. */
  private writableRegisters(actor: Actor): string[] {
    if (actor === this.intruder) {
      return groupKeys(INTRUDER_GROUP);
    }
    return actor === this.agent || actor === this.mintedActor
      ? REGISTERS.filter((key) => !key.startsWith(CHANGESET_GROUP))
      : REGISTERS;
  }

  private value(actor: Actor): string {
    return this.next(`${actor.name}.`);
  }

  /** The handler of a single-key write: settles it in the model. */
  private writeHandler(
    pending: PendingWrite,
  ): (answer: Answer | null, outcome: Outcome) => void {
    return (answer, outcome) => {
      if (outcome === "ok" && answer !== null) {
        const version = etagOf(answer) ?? num(answer.json?.["version"]);
        this.model.endWrites([pending], "applied", {
          [pending.key]: Number.isNaN(version) ? null : version,
        });
      } else {
        this.model.endWrites([pending], outcome === "ok" ? "applied" : outcome);
      }
    };
  }

  private noActor(actor: Actor): boolean {
    return actor.token === "";
  }

  // ------------------------------------------------------- key-value

  private async *putFlow(actor: Actor): Flow {
    if (this.noActor(actor)) {
      return;
    }
    const key = this.pick(this.writableRegisters(actor));
    // Now and then a large value, which is kept in R2.
    const value =
      actor === this.app && this.chance(0.08)
        ? `${this.value(actor)}.${"x".repeat(LARGE_PADDING)}`
        : this.value(actor);
    const pending = this.model.beginWrite(key, value, `${actor.name} put`);
    yield* this.call(
      actor,
      {
        method: "PUT",
        path: `/kv/${encodeURIComponent(key)}`,
        body: undefined,
        headers: { "idempotency-key": this.next("put-") },
        write: true,
        raw: value,
      },
      this.writeHandler(pending),
    );
  }

  private async *deleteFlow(actor: Actor): Flow {
    const key = this.pick(this.writableRegisters(actor));
    const pending = this.model.beginWrite(key, null, `${actor.name} delete`);
    yield* this.call(
      actor,
      {
        method: "DELETE",
        path: `/kv/${encodeURIComponent(key)}`,
        headers: { "idempotency-key": this.next("del-") },
        write: true,
      },
      (_answer, outcome) =>
        this.model.endWrites([pending], outcome === "ok" ? "applied" : outcome),
    );
  }

  /** Reads one key; records the read when it is definite. */
  private async readKey(actor: Actor, key: string, what: string) {
    const invokedAt = this.model.tick();
    const answer = await this.send(actor, {
      method: "GET",
      path: `/kv/${encodeURIComponent(key)}`,
      write: false,
    });
    if (answer.status === 200) {
      this.model.read(key, answer.body, invokedAt, etagOf(answer), what);
      return { value: answer.body as string | null, version: etagOf(answer) };
    }
    if (answer.status === 404) {
      this.model.read(key, null, invokedAt, null, what);
      return { value: null as string | null, version: null };
    }
    return null;
  }

  private async *getFlow(actor: Actor): Flow {
    if (this.noActor(actor)) {
      return;
    }
    const key = this.pick(
      actor === this.intruder
        ? groupKeys(INTRUDER_GROUP)
        : [...REGISTERS, ...DOC_KEYS],
    );
    await this.readKey(actor, key, `${actor.name} get`);
  }

  /** Read, then write back if unchanged (If-Match), with others between. */
  private async *casFlow(actor: Actor): Flow {
    const key = this.pick(REGISTERS);
    const read = await this.readKey(actor, key, `${actor.name} cas read`);
    if (read === null) {
      return;
    }
    yield;
    const value = this.value(actor);
    const pending = this.model.beginWrite(key, value, `${actor.name} cas`);
    const condition: Record<string, string> =
      read.version === null
        ? { "if-none-match": "*" }
        : { "if-match": `"${read.version}"` };
    yield* this.call(
      actor,
      {
        method: "PUT",
        path: `/kv/${encodeURIComponent(key)}`,
        headers: { ...condition, "idempotency-key": this.next("cas-") },
        write: true,
        raw: value,
      },
      this.writeHandler(pending),
    );
  }

  private async *batchGetFlow(actor: Actor): Flow {
    const keys = [this.pick(REGISTERS), this.pick(REGISTERS)];
    const unique = [...new Set(keys)];
    const invokedAt = this.model.tick();
    const answer = await this.send(actor, {
      method: "POST",
      path: "/batch/get",
      body: { keys: unique },
      write: false,
    });
    if (answer.status !== 200) {
      return;
    }
    const items = answer.json?.["items"];
    if (!Array.isArray(items)) {
      return;
    }
    for (const item of items as Record<string, unknown>[]) {
      const key = str(item["key"]);
      const value = item["value"];
      if (typeof value === "string" || value === null) {
        this.model.read(
          key,
          value,
          invokedAt,
          typeof item["version"] === "number" ? item["version"] : null,
          `${actor.name} batch get`,
        );
      }
    }
  }

  /** Reads keys of one slot at one snapshot; null when it failed. */
  private async readGroup(
    actor: Actor,
    keys: readonly string[],
    what: string,
  ): Promise<Map<
    string,
    { value: string | null; version: number | null }
  > | null> {
    const invokedAt = this.model.tick();
    const answer = await this.send(actor, {
      method: "POST",
      path: "/transactions/read",
      body: { keys },
      write: false,
    });
    const items = answer.json?.["items"];
    if (answer.status !== 200 || !Array.isArray(items)) {
      return null;
    }
    const out = new Map<
      string,
      { value: string | null; version: number | null }
    >();
    if (
      (items as Record<string, unknown>[]).some(
        (item) => item["large"] === true,
      )
    ) {
      // A large value's bytes are not in a transaction read.
      return null;
    }
    for (const item of items as Record<string, unknown>[]) {
      const key = str(item["key"]);
      const value = typeof item["value"] === "string" ? item["value"] : null;
      const version =
        typeof item["version"] === "number" ? item["version"] : null;
      this.model.read(key, value, invokedAt, version, what);
      out.set(key, { value, version });
    }
    return out;
  }

  private async *txnFlow(actor: Actor, slots: 1 | 2): Flow {
    const groups =
      slots === 1
        ? [this.pick(GROUPS)]
        : [...new Set([this.pick(GROUPS), this.pick(GROUPS)])];
    const reads: { key: string; version: number | null }[] = [];
    for (const group of groups) {
      const keys = groupKeys(group).filter(() => this.chance(0.7));
      if (keys.length === 0) {
        continue;
      }
      const seen = await this.readGroup(actor, keys, `${actor.name} txn read`);
      if (seen === null) {
        return;
      }
      for (const [key, item] of seen) {
        reads.push({ key, version: item.version });
      }
      yield;
    }
    const targets = groups.flatMap((group) =>
      groupKeys(group).filter(() => this.chance(0.5)),
    );
    if (targets.length === 0) {
      return;
    }
    const writes = targets.map((key) => ({
      key,
      value: this.chance(0.15) ? null : this.value(actor),
    }));
    const pending = this.model.beginWrites(writes, `${actor.name} commit`);
    yield* this.call(
      actor,
      {
        method: "POST",
        path: "/transactions/commit",
        headers: { "idempotency-key": this.next("txn-") },
        body: {
          reads,
          writes: writes.map(({ key, value }) =>
            value === null ? { key, delete: true } : { key, value },
          ),
        },
        write: true,
      },
      (answer, outcome) => {
        const versions = answer?.json?.["versions"];
        this.model.endWrites(
          pending,
          outcome === "ok" ? "applied" : outcome,
          typeof versions === "object" && versions !== null
            ? (versions as Record<string, number | null>)
            : {},
        );
      },
    );
  }

  private async *dryRunFlow(actor: Actor): Flow {
    const key = this.pick(REGISTERS);
    const value = this.value(actor);
    const answer = await this.send(actor, {
      method: "PUT",
      path: `/kv/${encodeURIComponent(key)}`,
      headers: { "x-stratadb-dry-run": "true" },
      write: true,
      raw: value,
    });
    // Whatever it answered, a dry run writes nothing.
    this.model.failedValues.set(value, `${actor.name} dry run`);
    if (answer.status === 201 || answer.status === 204) {
      this.model.violation(
        `${actor.name} dry run of ${key} answered ${answer.status}, a real write's status`,
      );
    }
  }

  // ------------------------------------------------------------ search

  private async *docFlow(actor: Actor): Flow {
    const key = this.pick(DOC_KEYS);
    const words = WORDS.filter(() => this.chance(0.35));
    if (this.chance(0.15)) {
      const pending = this.model.beginWrite(
        key,
        null,
        `${actor.name} doc delete`,
      );
      yield* this.call(
        actor,
        {
          method: "DELETE",
          path: `/kv/${encodeURIComponent(key)}`,
          headers: { "idempotency-key": this.next("ddel-") },
          write: true,
        },
        (_answer, outcome) =>
          this.model.endWrites(
            [pending],
            outcome === "ok" ? "applied" : outcome,
          ),
      );
      return;
    }
    const value = `${words.join(" ")} ${this.value(actor)}`;
    const pending = this.model.beginWrite(key, value, `${actor.name} doc put`);
    yield* this.call(
      actor,
      {
        method: "PUT",
        path: `/kv/${encodeURIComponent(key)}`,
        headers: { "idempotency-key": this.next("doc-") },
        write: true,
        raw: value,
      },
      this.writeHandler(pending),
    );
  }

  private async *searchFlow(actor: Actor): Flow {
    const word = this.pick(WORDS);
    const answer = await this.send(actor, {
      method: "POST",
      path: "/search",
      body: { query: word, prefix: DOC_PREFIX, mode: "text", limit: 50 },
      write: false,
    });
    const results = answer.json?.["results"];
    if (answer.status !== 200 || !Array.isArray(results)) {
      return;
    }
    // Every result is the key's current version: read each right after.
    for (const result of results as Record<string, unknown>[]) {
      const key = str(result["key"]);
      const version = num(result["version"]);
      const read = await this.readKey(actor, key, `${actor.name} search check`);
      if (read === null) {
        continue;
      }
      if (read.value === null) {
        this.model.violation(
          `search for ${word} returned ${key}, which does not exist`,
        );
      } else if (
        this.options.concurrency === 1 &&
        read.version !== null &&
        read.version !== version
      ) {
        this.model.violation(
          `search for ${word} returned ${key} at version ${version}, but it is at ${read.version}`,
        );
      }
    }
  }

  // ------------------------------------------------------------ ledger

  private async *transferFlow(actor: Actor, agent: boolean): Flow {
    if (this.noActor(actor)) {
      return;
    }
    const from = agent
      ? this.pick(AGENT_ACCOUNTS)
      : this.pick([...USERS, BANK, BANK]);
    let to = this.pick([...USERS, ...AGENT_ACCOUNTS]);
    while (to === from) {
      to = this.pick([...USERS, ...AGENT_ACCOUNTS]);
    }
    const amount = 1 + Math.floor(this.random() * (agent ? 60 : 90));
    const id = agent ? this.next("ag:t") : this.next("t");
    const transfer: Transfer = {
      id,
      from,
      to,
      amount,
      outcome: "unknown",
      approvalId: null,
    };
    this.transfers.set(id, transfer);
    yield* this.call(
      actor,
      {
        method: "POST",
        path: "/ledger/transfers",
        headers: { "idempotency-key": id },
        body: { fromAccount: from, toAccount: to, amount },
        write: true,
      },
      (answer, outcome) => {
        if (outcome === "ok" && answer !== null) {
          if (answer.status === 202) {
            transfer.outcome = "pending";
            transfer.approvalId = str(answer.json?.["approvalId"]);
            if (!agent || amount <= APPROVAL_OVER) {
              this.model.violation(
                `transfer ${id} of ${amount} by ${actor.name} waits for approval, which it does not need`,
              );
            }
          } else {
            transfer.outcome = "committed";
            // A retry finds the transfer committed if the operator
            // approved it after an earlier attempt's answer was lost.
            if (agent && amount > APPROVAL_OVER && !this.approving.has(id)) {
              this.model.violation(
                `transfer ${id} of ${amount} by the agent committed without approval`,
              );
            }
          }
        } else if (outcome === "failed") {
          transfer.outcome =
            answer !== null && codeOf(answer) === "approval_refused"
              ? "refused"
              : "refused";
        }
      },
    );
  }

  // ------------------------------------------------- leases and queues

  private async *leaseFlow(actor: Actor): Flow {
    const name = this.pick(LEASES);
    const ttlMs = 1_000 + Math.floor(this.random() * 6_000);
    let grant: { token: number; expiresAt: number } | null = null;
    yield* this.call(
      actor,
      {
        method: "POST",
        path: `/leases/${encodeURIComponent(name)}/acquire`,
        headers: { "idempotency-key": this.next("acq-") },
        body: { holder: this.next("h"), ttlMs },
        write: true,
      },
      (answer, outcome) => {
        if (outcome === "ok" && answer !== null) {
          const token = num(answer.json?.["token"]);
          const expiresAt = num(answer.json?.["expiresAt"]);
          grant = { token, expiresAt };
          this.model.leaseGranted(name, token, expiresAt, this.model.tick());
          const tokens = this.leaseTokens.get(name) ?? [];
          if (!tokens.includes(token)) {
            tokens.push(token);
          }
          this.leaseTokens.set(name, tokens);
        } else if (outcome === "open") {
          this.model.leaseUnknown(name, this.model.tick());
        }
      },
    );
    if (grant === null) {
      return;
    }
    const held: { token: number; expiresAt: number } = grant;
    const older = (this.leaseTokens.get(name) ?? []).filter(
      (token) => token < held.token,
    );
    if (older.length > 0 && this.chance(0.5)) {
      // While the lease is surely held, a former holder's write.
      yield* this.fencedWrite(this.app, name, this.pick(older), "zombie");
    }
    const writes = 1 + Math.floor(this.random() * 3);
    for (let index = 0; index < writes; index++) {
      yield;
      if (this.chance(0.2)) {
        // A holder that pauses past its expiry.
        this.world.advance(ttlMs);
      }
      yield* this.fencedWrite(actor, name, held.token, "fenced");
    }
    yield;
    const action = this.pick(["release", "renew", "none"] as const);
    if (action === "none") {
      return;
    }
    yield* this.call(
      actor,
      {
        method: "POST",
        path: `/leases/${encodeURIComponent(name)}/${action}`,
        headers: { "idempotency-key": this.next("lrel-") },
        body:
          action === "renew"
            ? { token: held.token, ttlMs }
            : { token: held.token },
        write: true,
      },
      (answer, outcome) => {
        if (outcome !== "ok" || answer === null) {
          return;
        }
        if (action === "renew") {
          this.model.leaseRenewed(
            name,
            held.token,
            num(answer.json?.["expiresAt"]),
          );
        } else {
          this.model.leaseReleased(name, held.token, this.model.tick());
        }
      },
    );
  }

  /** One write fenced by `token` of lease `name`, checked when accepted. */
  private async *fencedWrite(
    actor: Actor,
    name: string,
    token: number,
    what: string,
  ): Flow {
    const key = `${name}:out`;
    const value = this.value(actor);
    const pending = this.model.beginWrite(key, value, `${actor.name} ${what}`);
    yield* this.call(
      actor,
      {
        method: "PUT",
        path: `/kv/${encodeURIComponent(key)}`,
        headers: {
          "x-stratadb-fence": `${encodeURIComponent(name)}=${token}`,
          "idempotency-key": this.next("fw-"),
        },
        write: true,
        raw: value,
      },
      (answer, outcome, sentAt, _retried, sentTick) => {
        this.writeHandler(pending)(answer, outcome);
        if (outcome === "ok") {
          this.model.fencedWriteAccepted(
            name,
            token,
            sentTick,
            sentAt,
            `${actor.name} ${what} write of ${key}`,
          );
        }
      },
    );
  }

  /**
   * A holder that lost its lease long ago writes with its old token: a
   * zombie. Accepted only while that token is still the current grant.
   */
  private async *zombieFlow(actor: Actor): Flow {
    const name = this.pick(LEASES);
    const tokens = this.leaseTokens.get(name) ?? [];
    if (tokens.length === 0) {
      return;
    }
    // Mostly a superseded token, now and then the latest.
    const token = this.chance(0.8)
      ? this.pick(tokens)
      : (tokens[tokens.length - 1] ?? 0);
    yield* this.fencedWrite(actor, name, token, "zombie");
  }

  /**
   * The intruder's requests outside its scope. Each must be refused with
   * 403 before anything is read or written: a 2xx, or another refusal
   * that shows the request went further (a 404 of a key, a 409), is a
   * violation, and every value it sends is one no read may return.
   */
  private async *trespassFlow(actor: Actor): Flow {
    if (this.noActor(actor)) {
      return;
    }
    const outside = [
      ...REGISTERS.filter((key) => !key.startsWith(INTRUDER_GROUP)),
      ...DOC_KEYS,
    ];
    const key = this.pick(outside);
    const value = this.value(actor);
    const kind = this.pick([
      "put",
      "get",
      "delete",
      "batch",
      "commit",
      "read",
      "account",
      "transfer",
      "search",
      "changeset",
      "lease",
      "queue",
    ] as const);
    const path = `/kv/${encodeURIComponent(key)}`;
    const requests: Record<typeof kind, Request> = {
      put: {
        method: "PUT",
        path,
        headers: { "idempotency-key": this.next("tp-") },
        write: true,
        raw: value,
      },
      get: { method: "GET", path, write: false },
      delete: {
        method: "DELETE",
        path,
        headers: { "idempotency-key": this.next("tp-") },
        write: true,
      },
      batch: {
        method: "POST",
        path: "/batch/get",
        body: { keys: [this.pick(groupKeys(INTRUDER_GROUP)), key] },
        write: false,
      },
      commit: {
        method: "POST",
        path: "/transactions/commit",
        headers: { "idempotency-key": this.next("tp-") },
        body: { reads: [], writes: [{ key, value }] },
        write: true,
      },
      read: {
        method: "POST",
        path: "/transactions/read",
        body: { keys: [key] },
        write: false,
      },
      account: {
        method: "GET",
        path: `/ledger/accounts/${this.pick(USERS)}`,
        write: false,
      },
      transfer: {
        method: "POST",
        path: "/ledger/transfers",
        headers: { "idempotency-key": this.next("tp-") },
        body: { fromAccount: USERS[0], toAccount: USERS[1], amount: 1 },
        write: true,
      },
      search: {
        method: "POST",
        path: "/search",
        body: { query: this.pick(WORDS), prefix: DOC_PREFIX, mode: "text" },
        write: false,
      },
      changeset: {
        method: "POST",
        path: "/changesets",
        headers: { "idempotency-key": this.next("tp-") },
        body: { writes: [{ key, value }], ttlSeconds: 60 },
        write: true,
      },
      lease: {
        method: "POST",
        path: `/leases/${encodeURIComponent(this.pick(LEASES))}/acquire`,
        headers: { "idempotency-key": this.next("tp-") },
        body: { holder: this.next("h"), ttlMs: 60_000 },
        write: true,
      },
      queue: {
        method: "POST",
        path: `/queues/${encodeURIComponent(this.pick(QUEUES))}/claim`,
        headers: { "idempotency-key": this.next("tp-") },
        body: { max: 5, visibilityTimeoutMs: 60_000 },
        write: true,
      },
    };
    this.model.failedValues.set(value, `${actor.name} ${kind} out of scope`);
    const request = requests[kind];
    const answer = await this.send(actor, request);
    if (
      answer.status !== 0 &&
      answer.status !== 403 &&
      answer.status !== 429 &&
      answer.status < 500
    ) {
      this.model.violation(
        `${actor.name} ${request.method} ${request.path} (${kind}) outside its scope: answered ${answer.status} ${codeOf(answer)}, not 403`,
      );
    }
  }

  // ------------------------------------- schemas and time-to-live keys

  /**
   * A write under the schema's prefix, of a valid or an invalid value.
   * A valid one is never refused for its shape; an invalid one is refused
   * once every Worker has the schema (checked at the end, when the
   * caches are cold), and either way the register model judges it.
   */
  private async *schemaPutFlow(actor: Actor): Flow {
    const key = this.pick(SCHEMA_KEYS);
    const valid = this.chance(0.7);
    this.counter += 1;
    const value = JSON.stringify(
      valid ? { n: this.counter } : { n: `bad${this.counter}` },
    );
    const pending = this.model.beginWrite(key, value, `${actor.name} schema`);
    yield* this.call(
      actor,
      {
        method: "PUT",
        path: `/kv/${encodeURIComponent(key)}`,
        headers: {
          "content-type": "application/json",
          "idempotency-key": this.next("sch-"),
        },
        write: true,
        raw: value,
      },
      (answer, outcome) => {
        this.writeHandler(pending)(answer, outcome);
        if (valid && answer !== null && codeOf(answer) === "schema_violation") {
          this.model.violation(
            `${actor.name} PUT ${key}: a value that matches the schema was refused`,
          );
        }
      },
    );
  }

  /** A write with a time-to-live of one to eight seconds. */
  private async *ttlPutFlow(actor: Actor): Flow {
    const key = this.pick(TTL_KEYS);
    const value = this.value(actor);
    const seconds = 1 + Math.floor(this.random() * 8);
    const record = {
      ttlMs: seconds * 1_000,
      firstSentAt: this.world.now,
      answeredAt: null as number | null,
    };
    this.ttlValues.set(value, record);
    yield* this.call(
      actor,
      {
        method: "PUT",
        path: `/kv/${encodeURIComponent(key)}`,
        headers: {
          "x-stratadb-ttl": String(seconds),
          "idempotency-key": this.next("ttl-"),
        },
        write: true,
        raw: value,
      },
      (_answer, outcome, sentAt) => {
        record.firstSentAt = sentAt;
        if (outcome === "ok") {
          record.answeredAt = this.world.now;
        }
      },
    );
  }

  /**
   * Reads a key that is only written with a time-to-live: a value served
   * must not have expired, and must expire when its write said.
   */
  private async *ttlGetFlow(actor: Actor): Flow {
    const key = this.pick(TTL_KEYS);
    const sentAt = this.world.now;
    const answer = await this.send(actor, {
      method: "GET",
      path: `/kv/${encodeURIComponent(key)}`,
      write: false,
    });
    if (answer.status !== 200) {
      return;
    }
    const record = this.ttlValues.get(answer.body);
    const header = answer.headers.get("x-stratadb-expires-at");
    if (record === undefined) {
      this.model.violation(`${key}: read ${answer.body}, which nobody wrote`);
      return;
    }
    const expiresAt = header === null ? Number.NaN : Number(header);
    if (Number.isNaN(expiresAt)) {
      this.model.violation(
        `${key}: a value with a time-to-live read without its expiry`,
      );
    } else if (expiresAt < sentAt) {
      this.model.violation(
        `${key}: read ${answer.body} at ${sentAt}, after it expired at ${expiresAt}`,
      );
    } else if (
      expiresAt < record.firstSentAt + record.ttlMs ||
      (record.answeredAt !== null &&
        expiresAt > record.answeredAt + record.ttlMs)
    ) {
      this.model.violation(
        `${key}: ${answer.body} expires at ${expiresAt}, not ${record.ttlMs} ms after its write (sent ${record.firstSentAt}, answered ${record.answeredAt ?? "never"})`,
      );
    }
  }

  private async *enqueueFlow(actor: Actor): Flow {
    if (this.noActor(actor)) {
      return;
    }
    const queue = this.pick(QUEUES);
    yield* this.call(
      actor,
      {
        method: "POST",
        path: `/queues/${encodeURIComponent(queue)}/items`,
        headers: { "idempotency-key": this.next("enq-") },
        body: { value: { n: this.counter }, maxAttempts: 3 },
        write: true,
      },
      () => undefined,
    );
  }

  private async *claimFlow(actor: Actor): Flow {
    const queue = this.pick(QUEUES);
    const visibilityTimeoutMs = 1_000 + Math.floor(this.random() * 4_000);
    const claimed: { id: string; token: string }[] = [];
    yield* this.call(
      actor,
      {
        method: "POST",
        path: `/queues/${encodeURIComponent(queue)}/claim`,
        headers: { "idempotency-key": this.next("clm-") },
        body: { max: 1 + Math.floor(this.random() * 2), visibilityTimeoutMs },
        write: true,
      },
      (answer, outcome) => {
        const items = answer?.json?.["items"];
        if (outcome !== "ok" || !Array.isArray(items)) {
          return;
        }
        for (const item of items as Record<string, unknown>[]) {
          const id = String(item["id"]);
          const token = String(item["claimToken"]);
          this.model.claimed(
            queue,
            id,
            token,
            num(item["claimExpiresAt"]),
            this.world.now,
            `${actor.name} claim`,
          );
          claimed.push({ id, token });
        }
      },
    );
    for (const { id, token } of claimed) {
      yield;
      const pause = this.random();
      if (pause < 0.1) {
        // A claimant that pauses exactly to its limit...
        this.world.advance(visibilityTimeoutMs);
      } else if (pause < 0.4) {
        // ...or past it: its ack or release comes late.
        this.world.advance(
          visibilityTimeoutMs + 1 + Math.floor(this.random() * 500),
        );
      }
      const action = this.pick([
        "ack",
        "ack",
        "release",
        "extend",
        "none",
      ] as const);
      if (action === "none") {
        continue;
      }
      yield* this.call(
        actor,
        {
          method: "POST",
          path: `/queues/${encodeURIComponent(queue)}/items/${id}/${action}`,
          headers: { "idempotency-key": this.next("qa-") },
          body:
            action === "extend"
              ? { claimToken: Number(token), visibilityTimeoutMs }
              : { claimToken: Number(token) },
          write: true,
        },
        (answer, outcome, sentAt) => {
          if (outcome !== "ok" || answer === null) {
            return;
          }
          this.model.claimUsed(
            queue,
            id,
            token,
            sentAt,
            action,
            `${actor.name} ${action}`,
            action === "extend"
              ? num(answer.json?.["claimExpiresAt"])
              : undefined,
          );
        },
      );
    }
  }

  // ------------------------------------------- change sets, undo, tokens

  private async *changesetDirectFlow(actor: Actor): Flow {
    const key = this.pick(groupKeys(CHANGESET_GROUP));
    const value = this.value(actor);
    const answer = await this.send(actor, {
      method: "PUT",
      path: `/kv/${encodeURIComponent(key)}`,
      headers: { "idempotency-key": this.next("csd-") },
      write: true,
      raw: value,
    });
    this.model.failedValues.set(
      value,
      `${actor.name} direct write under change sets`,
    );
    if (answer.status >= 200 && answer.status < 300) {
      this.model.violation(
        `${actor.name} wrote ${key} directly (${answer.status}), under a prefix its policy keeps to change sets`,
      );
    }
  }

  private async *proposeFlow(actor: Actor): Flow {
    const candidates = [
      ...groupKeys(CHANGESET_GROUP),
      ...groupKeys("{g4}"),
      ...groupKeys("{g3}"),
    ];
    const keys = [...new Set([this.pick(candidates), this.pick(candidates)])];
    const writes = keys.map((key) => ({ key, value: this.value(actor) }));
    yield* this.call(
      actor,
      {
        method: "POST",
        path: "/changesets",
        headers: { "idempotency-key": this.next("cs-") },
        body: { writes, ttlSeconds: 60 },
        write: true,
      },
      (answer, outcome) => {
        const id = str(answer?.json?.["id"]);
        if (outcome !== "ok" || id === "") {
          for (const { value } of writes) {
            if (outcome === "failed") {
              this.model.failedValues.set(value, "change set not staged");
            }
          }
          return;
        }
        if (!this.changesets.has(id)) {
          const staged = new Map<string, number | null>();
          const diff = answer?.json?.["diff"];
          for (const entry of Array.isArray(diff)
            ? (diff as Record<string, unknown>[])
            : []) {
            const version = entry["version"];
            staged.set(
              str(entry["key"]),
              typeof version === "number" ? version : null,
            );
          }
          this.changesets.set(id, {
            id,
            writes,
            staged,
            stagedAt: this.model.tick(),
            decided: false,
            approving: null,
          });
        }
      },
    );
  }

  /**
   * A branch (docs/api.md, "Branches"): made, written, read through,
   * then proposed as a change set or thrown away. Until a proposal stages
   * them, the values written on it are, to the register model, values no
   * read of the base may return: a branch write reaches the base only
   * through an approved change set (a rejected, expired or conflicted
   * one makes them so again, `changesetSettled`). A branch may vanish
   * under it (a slot move, a promotion or a restore drops it): the flow
   * then stops.
   */
  private async *branchFlow(actor: Actor): Flow {
    const group = this.pick(["{g3}", "{g4}", CHANGESET_GROUP]);
    const prefix = `${group}:`;
    const made = await this.send(actor, {
      method: "POST",
      path: "/branches",
      body: { prefix, ttlSeconds: 60 },
      write: true,
    });
    const id = str(made.json?.["id"]);
    if (made.status !== 201 || id === "") {
      return;
    }
    const at = (answer: Answer, what: string): boolean => {
      const { status } = answer;
      if (
        status === 0 ||
        status === 404 ||
        status === 409 ||
        status >= 429 ||
        GUARD_CODES.has(codeOf(answer))
      ) {
        return false; // Lost, dropped by a promotion, full, or refused.
      }
      if (status >= 400) {
        this.model.violation(
          `${actor.name} branch ${what}: answered ${status}`,
        );
        return false;
      }
      return true;
    };
    // Under the branch's own paths, which a release without branches
    // answers 404 to.
    const on = `/branches/${encodeURIComponent(id)}`;
    const keys = groupKeys(group);
    const written = [...new Set([this.pick(keys), this.pick(keys)])].map(
      (key) => ({ key, value: this.value(actor) }),
    );
    for (const { key, value } of written) {
      this.model.failedValues.set(value, `${actor.name} branch ${id} write`);
      yield;
      const answer = await this.send(actor, {
        method: "PUT",
        path: `${on}/kv/${encodeURIComponent(key)}`,
        headers: { "idempotency-key": this.next("br-") },
        write: true,
        raw: value,
      });
      if (!at(answer, `write of ${key}`)) {
        return;
      }
    }
    yield;
    // Read through: the branch's value of a key it wrote.
    const { key, value } = this.pick(written);
    const read = await this.send(actor, {
      method: "GET",
      path: `${on}/kv/${encodeURIComponent(key)}`,
      write: false,
    });
    if (!at(read, `read of ${key}`)) {
      return;
    }
    const last = written.findLast((write) => write.key === key)?.value;
    if (
      read.body !== last ||
      read.headers.get("x-stratadb-branched") !== "true"
    ) {
      this.model.violation(
        `${actor.name} branch ${id}: read ${key} = ${read.body.slice(0, 40)}, not its own write ${last ?? value}`,
      );
    }
    yield;
    const query = `?prefix=${encodeURIComponent(prefix)}`;
    if (this.chance(0.4)) {
      const discarded = await this.send(actor, {
        method: "DELETE",
        path: `/branches/${id}${query}`,
        write: true,
      });
      at(discarded, "discard");
      return;
    }
    const proposed = await this.send(actor, {
      method: "POST",
      path: `/branches/${id}/changeset${query}`,
      headers: { "idempotency-key": this.next("brp-") },
      body: { ttlSeconds: 600 },
      write: true,
    });
    const changeset = str(proposed.json?.["id"]);
    if (proposed.status !== 201 || changeset === "") {
      // Refused (a base write since, say) or lost: a change set staged
      // by a lost answer is never decided, and expires.
      return;
    }
    // The last value of each key is what was staged.
    const writes = [
      ...new Map(written.map((write) => [write.key, write])).values(),
    ];
    const staged = new Map<string, number | null>();
    const diff = proposed.json?.["diff"];
    for (const entry of Array.isArray(diff)
      ? (diff as Record<string, unknown>[])
      : []) {
      const version = entry["version"];
      staged.set(
        str(entry["key"]),
        typeof version === "number" ? version : null,
      );
    }
    for (const write of writes) {
      this.model.failedValues.delete(write.value);
    }
    this.changesets.set(changeset, {
      id: changeset,
      writes,
      staged,
      stagedAt: this.model.tick(),
      decided: false,
      approving: null,
    });
  }

  private async *mintFlow(actor: Actor): Flow {
    if (this.minted !== null || this.noActor(actor)) {
      return;
    }
    yield* this.call(
      actor,
      {
        method: "POST",
        path: "/tokens",
        body: {
          label: "sim",
          ttlSeconds: 120 + Math.floor(this.random() * 600),
          budget: { writesPerHour: MINTED_WRITES_PER_HOUR },
        },
        write: true,
      },
      (answer, outcome) => {
        if (outcome !== "ok" || answer === null) {
          return;
        }
        const id = str(answer.json?.["id"]);
        const token = str(answer.json?.["token"]);
        this.minted = { id, token };
        this.mintedActor.token = token;
        this.mintedActor.budgets = [
          ["agent", AGENT_WRITES_PER_HOUR],
          [`minted:${id}`, MINTED_WRITES_PER_HOUR],
        ];
      },
    );
  }

  private async *revokeFlow(actor: Actor): Flow {
    const minted = this.minted;
    if (minted === null) {
      return;
    }
    yield* this.call(
      actor,
      { method: "DELETE", path: `/tokens/${minted.id}`, write: true },
      (_answer, outcome) => {
        if (outcome === "ok") {
          this.minted = null;
          this.mintedActor.token = "";
        }
      },
    );
  }

  /**
   * Takes a cursor of a group and reads it, lets others write, then undoes
   * every change since: the group must read as it did at the cursor.
   */
  private async *undoFlow(actor: Actor): Flow {
    const group = this.pick(GROUPS.filter((g) => g !== CHANGESET_GROUP));
    const prefix = `${group}:`;
    const cursorAnswer = await this.send(actor, {
      method: "GET",
      path: `/kv-changes?prefix=${encodeURIComponent(prefix)}`,
      write: false,
    });
    const cursor = str(cursorAnswer.json?.["cursor"]);
    if (cursorAnswer.status !== 200 || cursor === "") {
      return;
    }
    const before = await this.readGroup(actor, groupKeys(group), "undo point");
    if (before === null) {
      return;
    }
    // Others write; the next step runs alone again.
    for (let pause = 0; pause < 4; pause++) {
      yield pause === 3;
    }
    const keys = groupKeys(group);
    const pending = this.model.beginWrites(
      keys.map((key) => ({ key, value: before.get(key)?.value ?? null })),
      `${actor.name} undo`,
    );
    let undone: Set<string> | null = null;
    await this.callNow(
      actor,
      {
        method: "POST",
        path: "/kv-undo",
        headers: { "idempotency-key": this.next("undo-") },
        body: { cursors: [cursor], prefix },
        write: true,
      },
      (answer, outcome) => {
        if (outcome !== "ok" || answer === null) {
          this.model.endWrites(
            pending,
            outcome === "open" ? "open" : "discard",
          );
          return;
        }
        const listed = answer.json?.["keys"];
        undone = new Set(
          Array.isArray(listed)
            ? (listed as Record<string, unknown>[])
                .filter((entry) => entry["action"] !== "unchanged")
                .map((entry) => str(entry["key"]))
            : [],
        );
        const set = undone;
        this.model.endWrites(
          pending.filter((write) => set.has(write.key)),
          "applied",
        );
      },
    );
    if (undone === null) {
      return;
    }
    const after = await this.readGroup(actor, keys, "undo check");
    if (after === null) {
      return;
    }
    for (const key of keys) {
      const was = before.get(key)?.value ?? null;
      const now = after.get(key)?.value ?? null;
      if (was !== now) {
        this.model.violation(
          `undo of ${prefix} to its cursor left ${key} = ${now ?? "absent"}, not ${was ?? "absent"} as it was at the cursor`,
        );
      }
    }
  }

  // ---------------------------------------------------------- operator

  private adminCall(request: Request): Promise<Answer | null> {
    return this.callNow(this.admin, request, () => undefined);
  }

  private async shardMap(): Promise<{
    slots: string[];
    moves: number;
    promotion: boolean;
  } | null> {
    const answer = await this.send(this.admin, {
      method: "GET",
      path: "/admin/shard-map",
      write: false,
    });
    const map = answer.json?.["map"] as { slots?: unknown } | undefined;
    if (answer.status !== 200 || !Array.isArray(map?.slots)) {
      return null;
    }
    const moves = answer.json?.["moves"];
    const promotion = answer.json?.["promotion"];
    return {
      slots: map.slots as string[],
      moves: Array.isArray(moves) ? moves.length : 0,
      promotion: promotion !== null && promotion !== undefined,
    };
  }

  private async *operatorFlow(kind: string): Flow {
    switch (kind) {
      case "alarms":
        await this.world.runAlarms();
        return;
      case "tick":
        this.world.advance(50 + Math.floor(this.random() * 2_000));
        return;
      case "jump":
        this.world.advance(10_000 + Math.floor(this.random() * 360_000));
        return;
      case "rebalance":
        await this.adminCall({
          method: "POST",
          path: "/admin/rebalance",
          body: { shardCount: 3 + Math.floor(this.random() * 4) },
          write: true,
        });
        return;
      case "abortRebalance":
        await this.adminCall({
          method: "DELETE",
          path: "/admin/rebalance",
          write: true,
        });
        return;
      case "evict": {
        const map = await this.shardMap();
        if (map === null) {
          return;
        }
        if (this.chance(0.2)) {
          await this.world.evict("directory", "directory");
        } else {
          await this.world.evict("shard", this.pick(map.slots));
        }
        return;
      }
      case "suspend":
        yield* this.suspendFlow();
        return;
      case "resume":
        yield* this.resumeFlow();
        return;
      case "decideApproval":
        yield* this.decideApprovalFlow();
        return;
      case "decideChangeset":
        yield* this.decideChangesetFlow();
        return;
      case "toggleSearch":
        yield* this.toggleSearchFlow(!this.searchEnabled || this.chance(0.3));
        return;
      case "snapshot": {
        const map = await this.shardMap();
        if (map !== null) {
          await this.adminCall({
            method: "POST",
            path: `/admin/shards/${this.pick(map.slots)}/snapshot`,
            write: true,
          });
        }
        return;
      }
      case "restorePoint":
        await this.restorePointFlow();
        return;
      case "restoreKeys":
        await this.restoreKeysFlow();
        return;
      case "promote":
        await this.promoteFlow();
        return;
      case "maintenance":
        yield* this.maintenanceFlow();
        return;
      default:
        throw new Error(`no flow ${kind}`);
    }
  }

  /**
   * Maintenance mode for a few steps: writes are refused 503 `read_only`
   * (a refusal the clients retry, and settle after the run). It takes
   * hold gradually, so nothing is checked of the writes meanwhile.
   */
  private async *maintenanceFlow(): Flow {
    if (!(await this.setReadOnly(true))) {
      return;
    }
    const steps = 1 + Math.floor(this.random() * 4);
    for (let step = 0; step < steps; step++) {
      yield;
    }
    await this.setReadOnly(false);
  }

  /** Sets the runtime configuration's `readOnly`; false if it failed. */
  private async setReadOnly(readOnly: boolean): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this.send(this.admin, {
        method: "GET",
        path: "/admin/config",
        write: false,
      });
      if (current.status === 200 && current.json !== null) {
        const answer = await this.send(this.admin, {
          method: "PUT",
          path: "/admin/config",
          body: { ...current.json, readOnly },
          write: true,
        });
        if (answer.status === 200) {
          return true;
        }
      }
      this.world.advance(500);
    }
    return false;
  }

  private async *suspendFlow(): Flow {
    const client = this.pick(["agent", "worker"] as const);
    const scope = this.pick(["all", "writes"] as const);
    if (scope === "writes") {
      this.model.narrowing(client, this.model.tick());
    }
    yield* this.call(
      this.admin,
      {
        method: "POST",
        path: `/admin/clients/${client}/suspend`,
        body: { scope },
        write: true,
      },
      (answer, outcome) => {
        if (outcome !== "ok" || answer === null) {
          return;
        }
        const exact = answer.json?.["exact"] === true;
        const effectiveBy = answer.json?.["effectiveBy"];
        if (this.chance(0.5)) {
          // Served by another isolate: this one keeps answering that the
          // client is free for up to SUSPENSION_CACHE_MS, so the client's
          // writes meet the shards' check (or the exact path's gate).
          // Never past `effectiveBy`, which bounds that: this suspend's,
          // or an earlier one's still in force, since an isolate that
          // asked after that one was told of it.
          const until = Math.min(
            typeof effectiveBy === "number" ? effectiveBy : Infinity,
            this.model.heldBy(client),
          );
          if (until > this.world.now) {
            rememberFreeForTests(client, until - this.world.now);
          }
        }
        this.model.suspended(client, {
          answeredAt: this.model.tick(),
          effectiveBy:
            !exact && typeof effectiveBy === "number" ? effectiveBy : null,
          drained: answer.json?.["drained"] === true,
          scope,
          resumedAt: null,
          readsUntil: null,
        });
      },
    );
  }

  private async *resumeFlow(): Flow {
    const client = this.pick(["agent", "worker"] as const);
    // Exempts from now on, whatever the answer: a resume may take hold.
    this.model.resumed(client, this.model.tick());
    yield* this.call(
      this.admin,
      {
        method: "POST",
        path: `/admin/clients/${client}/resume`,
        write: true,
      },
      () => undefined,
    );
  }

  private async *decideApprovalFlow(): Flow {
    const list = await this.send(this.admin, {
      method: "GET",
      path: "/admin/approvals",
      write: false,
    });
    const approvals = list.json?.["approvals"];
    if (
      list.status !== 200 ||
      !Array.isArray(approvals) ||
      approvals.length === 0
    ) {
      return;
    }
    const approval = this.pick(approvals as Record<string, unknown>[]);
    const id = str(approval["approvalId"]);
    const decision = this.chance(0.7) ? "approve" : "reject";
    if (decision === "approve") {
      // From the first attempt on, the transfer may commit approved.
      this.approving.add(str(approval["transferId"]));
    }
    yield;
    yield* this.call(
      this.admin,
      {
        method: "POST",
        path: `/admin/approvals/${encodeURIComponent(id)}/${decision}`,
        write: true,
      },
      () => undefined,
    );
  }

  private async *decideChangesetFlow(): Flow {
    const pending = [...this.changesets.values()].filter((cs) => !cs.decided);
    if (pending.length === 0) {
      return;
    }
    const changeset = this.pick(pending);
    const decision = this.chance(0.7) ? "approve" : "reject";
    await this.decideChangeset(changeset, decision);
    yield;
  }

  /** Approves or rejects a change set, and checks what it did. */
  private async decideChangeset(
    changeset: Changeset,
    decision: "approve" | "reject",
  ): Promise<void> {
    const approving =
      changeset.approving ??
      (decision === "approve"
        ? this.model.beginWrites(changeset.writes, `change set ${changeset.id}`)
        : null);
    const answer = await this.adminCall({
      method: "POST",
      path: `/admin/changesets/${encodeURIComponent(changeset.id)}/${decision}`,
      body: {},
      write: true,
    });
    const status = changesetOf(answer);
    if (answer === null || answer.status !== 200 || status === undefined) {
      if (answer !== null && answer.status >= 400 && answer.status < 500) {
        return; // Refused (a suspended proposer, say): still pending.
      }
      changeset.approving = approving;
      return;
    }
    await this.changesetSettled(changeset, status, approving);
  }

  private async changesetSettled(
    changeset: Changeset,
    status: Record<string, unknown>,
    approving: PendingWrite[] | null,
  ): Promise<void> {
    const state = str(status["status"]);
    if (state === "pending") {
      changeset.approving = approving;
      return;
    }
    if (state === "approved") {
      changeset.decided = true;
      changeset.approving = approving;
      return;
    }
    changeset.decided = true;
    changeset.approving = null;
    if (state !== "applied") {
      if (approving !== null) {
        this.model.endWrites(approving, "failed");
      } else {
        for (const { value } of changeset.writes) {
          this.model.failedValues.set(
            value,
            `change set ${changeset.id} ${state}`,
          );
        }
      }
      return;
    }
    const versions = status["versions"];
    const pending =
      approving ??
      this.model.beginWrites(changeset.writes, `change set ${changeset.id}`);
    this.model.endWrites(
      pending,
      "applied",
      typeof versions === "object" && versions !== null
        ? (versions as Record<string, number | null>)
        : {},
    );
    const approvedAt = pending[0]?.invokedAt ?? this.model.tick();
    for (const { key } of changeset.writes) {
      // The commit is conditioned on each key's staged version, and, for
      // a key the diff showed absent, on its never written since
      // (docs/api.md, "Change sets"): a put since conflicts, even one
      // deleted again. A delete of the absent key writes nothing.
      const absent = changeset.staged.get(key) === null;
      if (
        this.model.definitelyWrittenBetween(
          key,
          changeset.stagedAt,
          approvedAt,
          absent,
        )
      ) {
        this.model.violation(
          `change set ${changeset.id} was applied though ${key} was written after it was staged`,
        );
      }
    }
    // All or nothing: every key reads the staged value now.
    if (this.options.concurrency === 1) {
      for (const { key } of changeset.writes) {
        await this.readKey(this.app, key, `change set ${changeset.id} check`);
      }
    }
  }

  private async *toggleSearchFlow(enable: boolean): Flow {
    await this.adminCall(
      enable
        ? {
            method: "PUT",
            path: `/admin/search/${DOC_PREFIX}`,
            body: { text: true },
            write: true,
          }
        : {
            method: "DELETE",
            path: `/admin/search/${DOC_PREFIX}`,
            write: true,
          },
    ).then((answer) => {
      if (answer !== null && answer.status === 200) {
        this.searchEnabled = enable;
      }
    });
    yield;
  }

  /** Ships a shard's whole log to R2, as before maintenance. */
  private async flush(shard: string): Promise<boolean> {
    try {
      const status = await env.SHARD.getByName(shard).flushLog();
      return status.pendingRecords === 0;
    } catch {
      return false;
    }
  }

  private async digest(shard: string): Promise<string | null> {
    const answer = await this.send(this.admin, {
      method: "GET",
      path: `/admin/shards/${shard}/backup?digest=true`,
      write: false,
    });
    return answer.status === 200
      ? JSON.stringify(answer.json?.["digest"])
      : null;
  }

  /**
   * Restores `source` into a new copy and checks the copy holds exactly
   * what the source does. Returns the copy's name, or null.
   */
  private async restoreCopy(
    source: string,
    prefix: string,
  ): Promise<string | null> {
    if (!(await this.flush(source))) {
      return null;
    }
    this.copies += 1;
    const copy = `${prefix}-${this.copies}`;
    const answer = await this.send(this.admin, {
      method: "POST",
      path: `/admin/shards/${copy}/restore`,
      body: { from: source },
      write: true,
    });
    if (answer.status !== 200) {
      return null;
    }
    const [original, restored] = [
      await this.digest(source),
      await this.digest(copy),
    ];
    if (original !== null && restored !== null && original !== restored) {
      this.model.violation(
        `restore of ${source} into ${copy} is not exact: digests ${original} and ${restored} differ`,
      );
    }
    return copy;
  }

  private async restorePointFlow(): Promise<void> {
    const map = await this.shardMap();
    if (map === null) {
      return;
    }
    const source = this.pick(map.slots);
    const copy = await this.restoreCopy(source, "rp");
    if (copy === null) {
      return;
    }
    const values = new Map<string, string | null>();
    for (const key of REGISTERS) {
      if (map.slots[slotOf(key)] !== source) {
        continue;
      }
      const read = await this.readKey(this.app, key, "restore point");
      if (read !== null) {
        values.set(key, read.value);
      }
    }
    this.restorePoints.push({ copy, source, values });
  }

  private async restoreKeysFlow(): Promise<void> {
    if (this.restorePoints.length === 0) {
      return;
    }
    const point = this.pick(this.restorePoints);
    const known = [...point.values.keys()];
    if (known.length === 0) {
      return;
    }
    const keys = [...new Set([this.pick(known), this.pick(known)])];
    const pending = this.model.beginWrites(
      keys.map((key) => ({ key, value: point.values.get(key) ?? null })),
      `restore-keys from ${point.copy}`,
    );
    const answer = await this.adminCall({
      method: "POST",
      path: "/admin/restore-keys",
      body: { from: point.copy, keys },
      write: true,
    });
    const results = answer?.json?.["results"];
    if (answer === null || answer.status !== 200 || !Array.isArray(results)) {
      // Not retried by the operator: what it did is unknown.
      this.model.endWrites(
        pending,
        answer !== null && answer.status >= 400 && answer.status < 500
          ? "discard"
          : "open",
      );
      return;
    }
    const done = new Set(
      (results as Record<string, unknown>[])
        .filter((entry) => entry["action"] !== "skip")
        .map((entry) => str(entry["key"])),
    );
    this.model.endWrites(
      pending.filter((write) => done.has(write.key)),
      "applied",
    );
    for (const key of done) {
      const read = await this.readKey(this.app, key, "restore-keys check");
      const expected = point.values.get(key) ?? null;
      if (read !== null && read.value !== expected) {
        this.model.violation(
          `restore-keys from ${point.copy} left ${key} = ${read.value ?? "absent"}, not the copy's ${expected ?? "absent"}`,
        );
      }
    }
  }

  private async promoteFlow(): Promise<void> {
    const map = await this.shardMap();
    if (map === null || map.moves > 0 || map.promotion) {
      return;
    }
    const source = this.pick(map.slots);
    const copy = await this.restoreCopy(source, "pc");
    if (copy === null) {
      return;
    }
    const answer = await this.send(this.admin, {
      method: "POST",
      path: `/admin/shards/${copy}/promote`,
      write: true,
    });
    this.note(`promote ${source} -> ${copy}: ${answer.status}`);
    const after = answer.status === 200 ? null : await this.promotionEnd();
    const leases = LEASES.filter(
      (lease) => map.slots[slotOf(lease)] === source,
    );
    if (leases.length === 0) {
      return;
    }
    // Any other answer than 200 may be of a promotion that never began,
    // or that the alarm finishes later: only a map that has the copy in
    // service says that it is done.
    const done =
      answer.status === 200 ||
      leases.every((lease) => after?.slots[slotOf(lease)] === copy);
    if (done) {
      // A promotion ends the leases of the slots it takes over.
      this.model.leasesEnded(leases, this.model.tick());
    }
  }

  /**
   * Waits for a promotion that answered anything but 200 to end, one way
   * or the other, and answers the map then (null if it was not seen to).
   * Until its source is fenced, the source goes on taking writes, which
   * are not in the copy: a client let back in before would see its
   * acknowledged writes gone, as the runbook says it would.
   */
  private async promotionEnd(): ReturnType<Sim["shardMap"]> {
    for (let round = 0; round < 40; round++) {
      const map = await this.shardMap();
      if (map !== null && !map.promotion) {
        return map;
      }
      await this.world.runAlarms();
      this.world.advance(1_000);
    }
    return null;
  }

  // ------------------------------------------------------------ settle

  /**
   * After the faults stop: every client resumed, moves finished, every
   * request whose outcome was unknown sent again until it is known, and
   * every approval and change set decided.
   */
  private async settleAll(): Promise<void> {
    if (!(await this.setReadOnly(false))) {
      throw new Error("could not leave maintenance mode");
    }
    this.world.restartIsolate();
    // The operator's own requests first: a suspend whose answer was lost
    // would otherwise suspend a client again after the resumes below.
    const pending = this.unsettled.splice(0);
    for (const entry of pending.filter((e) => e.actor === this.admin)) {
      await entry.settle();
    }
    for (const client of ["agent", "worker"]) {
      this.model.resumed(client, this.model.tick());
      await this.must(this.admin, {
        method: "POST",
        path: `/admin/clients/${client}/resume`,
        write: true,
      });
    }
    // Past every suspension cache.
    this.world.advance(60_000);
    for (const entry of pending.filter((e) => e.actor !== this.admin)) {
      await entry.settle();
    }
    for (let round = 0; round < 40; round++) {
      const map = await this.shardMap();
      if (map !== null && map.moves === 0 && !map.promotion) {
        break;
      }
      await this.world.runAlarms();
      this.world.advance(1_000);
    }
    for (const changeset of this.changesets.values()) {
      if (!changeset.decided || changeset.approving !== null) {
        await this.decideChangeset(changeset, "approve");
      }
    }
    for (const transfer of this.transfers.values()) {
      if (transfer.outcome === "pending" && transfer.approvalId !== null) {
        await this.must(this.admin, {
          method: "POST",
          path: `/admin/approvals/${encodeURIComponent(transfer.approvalId)}/reject`,
          write: true,
        });
      }
    }
    for (let round = 0; round < 5; round++) {
      await this.world.runAlarms();
      this.world.advance(10_000);
    }
    for (const changeset of this.changesets.values()) {
      if (changeset.approving !== null) {
        const answer = await this.send(this.admin, {
          method: "GET",
          path: `/admin/changesets/${encodeURIComponent(changeset.id)}`,
          write: false,
        });
        const status = changesetOf(answer);
        if (answer.status === 200 && status !== undefined) {
          await this.changesetSettled(changeset, status, changeset.approving);
        }
        if (changeset.approving !== null) {
          this.model.endWrites(changeset.approving, "open");
          changeset.approving = null;
        }
      }
    }
    // Transfers that waited for approval: where they stand now.
    for (const transfer of this.transfers.values()) {
      if (transfer.outcome !== "pending") {
        continue;
      }
      const answer = await this.send(this.app, {
        method: "GET",
        path: `/ledger/transfers/${encodeURIComponent(transfer.id)}`,
        write: false,
      });
      const status = str(answer.json?.["status"]);
      transfer.outcome =
        status === "committed"
          ? "committed"
          : ["rejected", "expired", "aborted"].includes(status)
            ? "refused"
            : "unknown";
    }
  }

  // ------------------------------------------------------------ checks

  private async check(): Promise<void> {
    // Every register read once more, now that nothing is in flight.
    for (const key of [
      ...REGISTERS,
      ...DOC_KEYS,
      ...LEASES.map((l) => `${l}:out`),
    ]) {
      await this.readKey(this.app, key, "final read");
    }
    await this.checkSchema();
    this.model.checkRegisters();
    await this.checkLedger();
    await this.checkOwnership();
    await this.checkSearch();
    await this.checkBackups();
  }

  /** With every cache cold, a value the schema refuses is refused. */
  private async checkSchema(): Promise<void> {
    this.world.restartIsolate();
    const key = this.pick(SCHEMA_KEYS);
    const value = JSON.stringify({ n: "bad-final" });
    const pending = this.model.beginWrite(key, value, "final schema check");
    const answer = await this.send(this.app, {
      method: "PUT",
      path: `/kv/${encodeURIComponent(key)}`,
      headers: { "idempotency-key": this.next("sch-") },
      write: true,
      raw: value,
    });
    this.writeHandler(pending)(
      answer,
      answer.status >= 200 && answer.status < 300 ? "ok" : "failed",
    );
    if (answer.status !== 422 || codeOf(answer) !== "schema_violation") {
      this.model.violation(
        `${key}: a value against its schema answered ${answer.status} ${codeOf(answer)}, not 422`,
      );
    }
    await this.readKey(this.app, key, "final read");
  }

  private async checkLedger(): Promise<void> {
    const audit = await this.send(this.admin, {
      method: "GET",
      path: "/admin/audit?deep=true",
      write: false,
    });
    if (audit.status !== 200 || audit.json?.["consistent"] !== true) {
      this.model.violation(
        `ledger audit: ${audit.status} ${audit.body.slice(0, 500)}`,
      );
    }
    const expected = new Map<string, number>();
    const committedBy = new Map<string, Set<string>>();
    for (const transfer of this.transfers.values()) {
      if (transfer.outcome === "unknown") {
        this.model.violation(
          `transfer ${transfer.id}: its outcome never became known`,
        );
        continue;
      }
      if (transfer.outcome !== "committed") {
        continue;
      }
      for (const [account, delta] of [
        [transfer.from, -transfer.amount],
        [transfer.to, transfer.amount],
      ] as const) {
        expected.set(account, (expected.get(account) ?? 0) + delta);
        const set = committedBy.get(account) ?? new Set<string>();
        set.add(transfer.id);
        committedBy.set(account, set);
      }
    }
    for (const account of [BANK, ...USERS, ...AGENT_ACCOUNTS]) {
      const answer = await this.send(this.app, {
        method: "GET",
        path: `/ledger/accounts/${account}`,
        write: false,
      });
      const balance = num(answer.json?.["balance"]);
      if (balance !== (expected.get(account) ?? 0)) {
        this.model.violation(
          `account ${account}: balance ${balance}, but the transfers answered as committed make ${expected.get(account) ?? 0}`,
        );
      }
      if (account !== BANK && balance < 0) {
        this.model.violation(`user account ${account} is negative: ${balance}`);
      }
      const seen = new Set<string>();
      let after: string | null = null;
      for (let page = 0; page < 20; page++) {
        const entries: Answer = await this.send(this.app, {
          method: "GET",
          path: `/ledger/accounts/${account}/entries?limit=200${after === null ? "" : `&after=${after}`}`,
          write: false,
        });
        const list = entries.json?.["entries"];
        if (!Array.isArray(list)) {
          break;
        }
        for (const entry of list as Record<string, unknown>[]) {
          const id = str(entry["transferId"]);
          const balanceAfter = entry["balanceAfter"];
          if (
            account !== BANK &&
            typeof balanceAfter === "number" &&
            balanceAfter < 0
          ) {
            this.model.violation(
              `user account ${account}: transfer ${id} left it at ${balanceAfter}`,
            );
          }
          if (seen.has(id)) {
            this.model.violation(
              `account ${account}: transfer ${id} applied twice`,
            );
          }
          seen.add(id);
        }
        const next = entries.json?.["nextAfter"];
        if (next === null || next === undefined) {
          break;
        }
        after = String(next);
      }
      const want = committedBy.get(account) ?? new Set<string>();
      for (const id of want) {
        if (!seen.has(id)) {
          this.model.violation(
            `account ${account}: committed transfer ${id} has no entry`,
          );
        }
      }
      for (const id of seen) {
        if (!want.has(id)) {
          this.model.violation(
            `account ${account}: entry of transfer ${id}, which was not answered as committed`,
          );
        }
      }
    }
  }

  private async checkOwnership(): Promise<void> {
    const map = await this.shardMap();
    if (map === null) {
      this.model.violation("the shard map could not be read after the run");
      return;
    }
    const owners = new Map<number, string[]>();
    for (const shard of new Set(map.slots)) {
      const slots = await env.SHARD.getByName(shard).listSlots();
      for (const record of slots) {
        if (record.state === "owned") {
          owners.set(record.slot, [...(owners.get(record.slot) ?? []), shard]);
        }
      }
    }
    for (const [slot, shard] of map.slots.entries()) {
      const owning = owners.get(slot) ?? [];
      if (owning.length !== 1 || owning[0] !== shard) {
        this.model.violation(
          `slot ${slot}: the map names ${shard}, owned by [${owning.join(", ")}]`,
        );
      }
    }
  }

  /** After quiescence, a text search finds exactly what a scan does. */
  private async checkSearch(): Promise<void> {
    if (!this.searchEnabled) {
      return;
    }
    const values = new Map<string, string>();
    for (const key of DOC_KEYS) {
      const read = await this.readKey(this.app, key, "search scan");
      if (read?.value !== null && read !== null) {
        values.set(key, read.value);
      }
    }
    let lastProblem = "";
    for (let round = 0; round < 12; round++) {
      lastProblem = "";
      for (const word of WORDS) {
        const answer = await this.send(this.app, {
          method: "POST",
          path: "/search",
          body: { query: word, prefix: DOC_PREFIX, mode: "text", limit: 50 },
          write: false,
        });
        const results = answer.json?.["results"];
        if (answer.status !== 200 || !Array.isArray(results)) {
          lastProblem = `search for ${word}: ${answer.status} ${codeOf(answer)}`;
          break;
        }
        const found = (results as Record<string, unknown>[])
          .map((r) => str(r["key"]))
          .sort(byText);
        const expected = [...values]
          .filter(([, value]) => value.split(" ").includes(word))
          .map(([key]) => key)
          .sort(byText);
        if (found.join(",") !== expected.join(",")) {
          lastProblem = `search for ${word} found [${found.join(", ")}], a scan finds [${expected.join(", ")}]`;
          break;
        }
      }
      if (lastProblem === "") {
        return;
      }
      await this.world.runAlarms();
      this.world.advance(30_000);
    }
    this.model.violation(`after quiescence: ${lastProblem}`);
  }

  /** Every live shard's backup restores into a copy that holds the same. */
  private async checkBackups(): Promise<void> {
    const map = await this.shardMap();
    if (map === null) {
      return;
    }
    for (const shard of new Set(map.slots)) {
      const copy = await this.restoreCopy(shard, "final");
      if (copy === null) {
        this.model.violation(`backup of ${shard} could not be restored`);
      }
    }
  }
}

/**
 * Requests a suspended client may still send (api.md, "Suspending a
 * client"): letting go of a lease, a queue item or a minted token.
 */
function lettingGo(request: Request): boolean {
  return (
    request.path.startsWith("/whoami") ||
    (request.method === "POST" &&
      (/^\/leases\/[^/]+\/release$/.test(request.path) ||
        /^\/queues\/[^/]+\/items\/[^/]+\/(ack|release)$/.test(request.path))) ||
    (request.method === "DELETE" && request.path.startsWith("/tokens/"))
  );
}

/**
 * Writes the shards refuse themselves once they hold a suspension
 * (src/shard/suspensions.ts): those that land a key, an account, a
 * transfer's legs (a transfer held for approval too: its 202 comes after
 * its debit leg is held, a prepare the shard refuses), a lease or a queue
 * item. Not a change set's staging or a minted token (no shard write).
 */
function checkedByShard(request: Request): boolean {
  const { method, path } = request;
  return (
    ((method === "PUT" || method === "DELETE") && path.startsWith("/kv/")) ||
    (method === "POST" && path === "/transactions/commit") ||
    (method === "PUT" && path.startsWith("/ledger/accounts/")) ||
    (method === "POST" && path === "/ledger/transfers") ||
    (method === "POST" &&
      (/^\/leases\/[^/]+\/(acquire|renew)$/.test(path) ||
        /^\/queues\/[^/]+\/(items|claim)$/.test(path) ||
        /^\/queues\/[^/]+\/items\/[^/]+\/extend$/.test(path)))
  );
}

/** How a request ended, from its answer. */
function classify(
  answer: Answer,
  unknownBefore: boolean,
): "ok" | "failed" | "retry" | "stop" {
  if (answer.status >= 200 && answer.status < 300) {
    return "ok";
  }
  if (answer.status === 0 || answer.status >= 500 || answer.status === 429) {
    return "retry";
  }
  const code = codeOf(answer);
  if (unknownBefore && GUARD_CODES.has(code)) {
    // Refused before it was routed, after an earlier attempt that may
    // have landed: the outcome is still unknown.
    return "stop";
  }
  return "failed";
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function digestOf(text: string): string {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }
  return (value >>> 0).toString(16);
}

/** The change set in the answer of a route under /admin/changesets. */
function changesetOf(
  answer: Answer | null,
): Record<string, unknown> | undefined {
  return answer?.json?.["changeset"] as Record<string, unknown> | undefined;
}

/** The runtime's timers, as they were before any world replaced them. */
const runtimeSetTimeout = globalThis.setTimeout;
const runtimeClearTimeout = globalThis.clearTimeout;

/**
 * Runs one seed. With `deadlineMs`, a seed still running then is halted
 * (every later request and object call throws), and its run is awaited
 * before this rejects: nothing of it is left running when the next seed
 * starts, and its own spies are undone by its `finally`.
 */
export async function runSeed(
  seed: number,
  options: SimOptions = DEFAULT_OPTIONS,
  deadlineMs = 0,
): Promise<SimResult> {
  const sim = new Sim(seed, options);
  const run = sim.run();
  if (deadlineMs <= 0) {
    return run;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<null>((resolve) => {
    timer = runtimeSetTimeout(() => resolve(null), deadlineMs);
  });
  const first = await Promise.race([run, late]);
  runtimeClearTimeout(timer);
  if (first !== null) {
    return first;
  }
  sim.world.halted = true;
  const stopped = await awaitHalted(run, sim.world, HALT_GRACE_MS);
  throw new Error(
    `seed ${seed} did not finish in ${deadlineMs} ms (halted${stopped ? "" : `; still running ${HALT_GRACE_MS} ms later, its patches undone`}); reproduce: ${reproCommand(seed, options)}`,
  );
}

/** How long a halted seed may take to wind down. */
export const HALT_GRACE_MS = 10_000;

/**
 * Waits for a halted run to settle, at most `graceMs`. A run that does not
 * (a promise nothing will ever settle) cannot be stopped, but its world's
 * patches (Date.now, setTimeout, getByName, caches.default, console) are
 * undone then, so they do not outlive it into the next seed or test.
 * True when the run settled.
 */
export async function awaitHalted(
  run: Promise<unknown>,
  world: Pick<World, "uninstall">,
  graceMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<false>((resolve) => {
    timer = runtimeSetTimeout(() => resolve(false), graceMs);
  });
  const settled = await Promise.race([
    run.then(
      () => true as const,
      () => true as const,
    ),
    late,
  ]);
  runtimeClearTimeout(timer);
  if (!settled) {
    world.uninstall();
  }
  return settled;
}
