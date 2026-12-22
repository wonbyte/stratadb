/**
 * MCP prompts (routes/mcp.ts): a few task templates that tell an agent how
 * to use stratadb's tools safely. Text only: a prompt calls nothing, and
 * its arguments are put in the text as given (they are the user's own,
 * sent back to the user's own model), never used to reach data.
 */

import { isObject } from "../core/validation";

interface PromptArgument {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
}

interface Prompt {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly arguments: readonly PromptArgument[];
  readonly text: (args: Readonly<Record<string, string>>) => string;
}

/** Longest value a prompt argument may have, in characters. */
const MAX_ARGUMENT_LENGTH = 512;

const PROMPTS: readonly Prompt[] = [
  {
    name: "safe_write",
    title: "Change a key without losing an update",
    description:
      "Read, change and write one key with a version check, retrying safely.",
    arguments: [
      { name: "key", description: "The key to change.", required: true },
      {
        name: "change",
        description: "What to do to its value.",
        required: false,
      },
    ],
    text: (args) =>
      [
        `Change the stratadb key ${JSON.stringify(args["key"] ?? "")}${args["change"] === undefined ? "" : `: ${args["change"]}`}.`,
        "1. Call whoami if you have not: the key must be under one of the token's key prefixes, and the token must not be read-only.",
        "2. Read it with kv_get. Note its `version` (null if `found` is false).",
        "3. Work out the new value from what you read.",
        "4. Write it with kv_put, passing `if_version` set to that version (or `if_absent: true` if the key did not exist).",
        "5. If the answer is `precondition_failed`, someone else changed it: go back to step 2. Never write without the check.",
        "6. If the outcome is unknown (`unavailable`, `overloaded`, `internal`, or no answer), call kv_put again with the same `idempotency_key` the result gave you, never a new one.",
        "For several keys at once, use transaction_read and transaction_commit, listing every key you read in `reads`.",
      ].join("\n"),
  },
  {
    name: "reconcile_ledger",
    title: "Check a ledger account against its entries",
    description:
      "Read an account and all its entries, and check that they add up to its balance.",
    arguments: [
      {
        name: "account_id",
        description: "The account to check.",
        required: true,
      },
    ],
    text: (args) =>
      [
        `Reconcile the stratadb ledger account ${JSON.stringify(args["account_id"] ?? "")}.`,
        "1. Read it with ledger_get_account: its kind and balance (integers in minor units).",
        "2. Page through ledger_list_entries until `nextAfter` is null (pass it as `after`), keeping every entry.",
        "3. Sum the entries' amounts as the entries say (credits in, debits out) and compare with the balance. A user account must never be below zero.",
        "4. Report the balance, the sum, the number of entries and any difference, with the transfer ids involved.",
        "Do not move money to fix a difference: report it. A transfer is applied at most once per transfer_id, so never retry a transfer under a new id after an unknown outcome.",
      ].join("\n"),
  },
  {
    name: "work_queue",
    title: "Work through a queue",
    description:
      "Take items one at a time, do the work, and mark each done, so that no item is lost or done twice.",
    arguments: [
      { name: "queue", description: "The queue's name.", required: true },
      {
        name: "task",
        description: "What to do with each item.",
        required: false,
      },
    ],
    text: (args) =>
      [
        `Work the stratadb queue ${JSON.stringify(args["queue"] ?? "")}${args["task"] === undefined ? "" : `: ${args["task"]}`}.`,
        "If tools/list has queue tools (their names start with `queue_`), use them: claim one item, do the work, then mark it done before claiming the next; if a claim or lease is lost, stop working on that item, since another worker has it.",
        "Without them, keep the queue as keys under one {hash tag}, such as `{queue:name}:item:1`: list them with kv_list, claim an item with transaction_commit (reading its claim key as absent and writing it), do the work, then delete the item and its claim in one transaction_commit.",
        "Pass the `idempotency_key` a write gave you when retrying an unknown outcome, and use kv_changes to wait for new items instead of polling.",
      ].join("\n"),
  },
];

const PROMPTS_BY_NAME: ReadonlyMap<string, Prompt> = new Map(
  PROMPTS.map((prompt) => [prompt.name, prompt]),
);

/** prompts/list. */
export function promptList(): Record<string, unknown> {
  return {
    prompts: PROMPTS.map(({ name, title, description, arguments: args }) => ({
      name,
      title,
      description,
      arguments: args,
    })),
  };
}

/** prompts/get: the messages, or what is wrong with the request. */
export function getPrompt(
  name: unknown,
  rawArgs: unknown,
):
  | { readonly ok: true; readonly result: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly message: string;
    } {
  const prompt =
    typeof name === "string" ? PROMPTS_BY_NAME.get(name) : undefined;
  if (prompt === undefined) {
    return { ok: false, message: "unknown prompt; see prompts/list" };
  }
  const given = rawArgs === undefined ? {} : isObject(rawArgs) ? rawArgs : null;
  if (given === null) {
    return { ok: false, message: "arguments must be an object" };
  }
  const args: Record<string, string> = {};
  for (const argument of prompt.arguments) {
    const value = Object.hasOwn(given, argument.name)
      ? given[argument.name]
      : undefined;
    if (value === undefined) {
      if (argument.required) {
        return { ok: false, message: `argument ${argument.name} is required` };
      }
      continue;
    }
    if (typeof value !== "string" || value.length > MAX_ARGUMENT_LENGTH) {
      return {
        ok: false,
        message: `argument ${argument.name} must be a string of at most ${MAX_ARGUMENT_LENGTH} characters`,
      };
    }
    args[argument.name] = value;
  }
  return {
    ok: true,
    result: {
      description: prompt.description,
      messages: [
        { role: "user", content: { type: "text", text: prompt.text(args) } },
      ],
    },
  };
}
