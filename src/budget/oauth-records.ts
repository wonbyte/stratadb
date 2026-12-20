/**
 * A client's OAuth records (src/worker/oauth.ts), kept in its Budget
 * object (budget.ts): the authorization codes its token approved on the
 * consent page, the grants they made, and those grants' access and refresh
 * tokens, each secret only as its SHA-256 (I41).
 *
 * Why here and not in Workers KV. KV has no conditional write and caches
 * reads, so a code or a refresh token redeemed twice at once could be
 * honoured twice, and a revocation took up to two minutes to be seen
 * (THREAT-MODEL.md, N12 as it was). In the object, every step is one
 * synchronous storage transaction, a compare-and-set: a code is redeemed
 * exactly once, a refresh token rotates exactly once, a reuse of either
 * deletes its grant and every token of it in the same step, and a
 * revocation is seen by the next request (I47, I48).
 *
 * The object stores a grant as the Worker shaped it (`record`, JSON), and
 * reads only what it needs of it: the OAuth client it was issued to.
 */

/** How long a redeemed code is kept, so that presenting it again revokes. */
export const REDEEMED_CODE_KEPT_MS = 10 * 60 * 1_000;

export const OAUTH_STATEMENTS: readonly string[] = [
  `CREATE TABLE oauth_codes (
     hash TEXT PRIMARY KEY,
     oauth_client_id TEXT NOT NULL,
     redirect_uri TEXT NOT NULL,
     challenge TEXT NOT NULL,
     grant_record TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     redeemed_grant TEXT
   ) WITHOUT ROWID`,
  `CREATE TABLE oauth_grants (
     grant_id TEXT PRIMARY KEY,
     oauth_client_id TEXT NOT NULL,
     record TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     last_used_at INTEGER
   ) WITHOUT ROWID`,
  `CREATE TABLE oauth_tokens (
     hash TEXT PRIMARY KEY,
     kind TEXT NOT NULL,
     grant_id TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     used INTEGER NOT NULL DEFAULT 0
   ) WITHOUT ROWID`,
  "CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id)",
];

/** A new code, as the consent page approved it. */
export interface CodeToSave {
  readonly hash: string;
  readonly oauthClientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  /** The grant it makes, without its id and creation time (JSON). */
  readonly grant: string;
  readonly expiresAt: number;
}

/** The tokens one step issues: their digests and lifetimes. */
export interface TokensToIssue {
  readonly accessHash: string;
  readonly refreshHash: string;
  readonly accessExpiresAt: number;
  readonly refreshExpiresAt: number;
}

/** Why a code or refresh token was refused. */
export type OAuthRefusal =
  | "invalid"
  | "expired"
  | "client"
  | "redirect"
  | "verifier"
  | "reused"
  | "revoked";

export type OAuthStep =
  | { readonly ok: true; readonly grant: string }
  | { readonly ok: false; readonly refusal: OAuthRefusal };

/** Deletes what has expired. */
export function pruneOAuth(sql: SqlStorage, now: number): void {
  sql.exec("DELETE FROM oauth_codes WHERE expires_at <= ?", now);
  sql.exec("DELETE FROM oauth_tokens WHERE expires_at <= ?", now);
  sql.exec("DELETE FROM oauth_grants WHERE expires_at <= ?", now);
}

/** Deletes a grant and every token it issued. @returns whether it existed. */
export function deleteGrant(sql: SqlStorage, grantId: string): boolean {
  sql.exec("DELETE FROM oauth_tokens WHERE grant_id = ?", grantId);
  return (
    sql
      .exec<{
        grant_id: string;
      }>(
        "DELETE FROM oauth_grants WHERE grant_id = ? RETURNING grant_id",
        grantId,
      )
      .toArray().length > 0
  );
}

export function saveCode(sql: SqlStorage, code: CodeToSave): void {
  sql.exec(
    `INSERT INTO oauth_codes (hash, oauth_client_id, redirect_uri, challenge, grant_record, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    code.hash,
    code.oauthClientId,
    code.redirectUri,
    code.challenge,
    code.grant,
    code.expiresAt,
  );
}

function insertTokens(
  sql: SqlStorage,
  grantId: string,
  tokens: TokensToIssue,
): void {
  sql.exec(
    "INSERT INTO oauth_tokens (hash, kind, grant_id, expires_at) VALUES (?, 'access', ?, ?)",
    tokens.accessHash,
    grantId,
    tokens.accessExpiresAt,
  );
  sql.exec(
    "INSERT INTO oauth_tokens (hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, ?)",
    tokens.refreshHash,
    grantId,
    tokens.refreshExpiresAt,
  );
}

/** Stores a grant and its first tokens. */
export function insertGrant(
  sql: SqlStorage,
  grantId: string,
  oauthClientId: string,
  record: string,
  tokens: TokensToIssue,
): void {
  sql.exec(
    "INSERT INTO oauth_grants (grant_id, oauth_client_id, record, expires_at) VALUES (?, ?, ?, ?)",
    grantId,
    oauthClientId,
    record,
    tokens.refreshExpiresAt,
  );
  insertTokens(sql, grantId, tokens);
}

/**
 * Redeems a code, once: checks it, its client, redirect URI and PKCE
 * challenge (`challenge` is the one the verifier gives, null for a
 * malformed verifier; compared with `equal`, constant time), and makes the
 * grant and its tokens. A code presented again deletes the grant it made.
 */
export function redeemCode(
  sql: SqlStorage,
  request: {
    readonly hash: string;
    readonly oauthClientId: string;
    readonly redirectUri: string | null;
    readonly challenge: string | null;
    readonly grantId: string;
    readonly tokens: TokensToIssue;
  },
  now: number,
  equal: (a: string, b: string) => boolean,
): OAuthStep {
  const code = sql
    .exec<{
      oauth_client_id: string;
      redirect_uri: string;
      challenge: string;
      grant_record: string;
      expires_at: number;
      redeemed_grant: string | null;
    }>(
      "SELECT oauth_client_id, redirect_uri, challenge, grant_record, expires_at, redeemed_grant FROM oauth_codes WHERE hash = ?",
      request.hash,
    )
    .toArray()[0];
  if (code === undefined) {
    return { ok: false, refusal: "invalid" };
  }
  if (code.redeemed_grant !== null) {
    // A second use: whoever has the code may have its tokens too.
    deleteGrant(sql, code.redeemed_grant);
    return { ok: false, refusal: "reused" };
  }
  if (code.expires_at <= now) {
    return { ok: false, refusal: "expired" };
  }
  if (code.oauth_client_id !== request.oauthClientId) {
    return { ok: false, refusal: "client" };
  }
  if (request.redirectUri !== code.redirect_uri) {
    return { ok: false, refusal: "redirect" };
  }
  if (request.challenge === null || !equal(request.challenge, code.challenge)) {
    return { ok: false, refusal: "verifier" };
  }
  const grant = JSON.stringify({
    ...(JSON.parse(code.grant_record) as Record<string, unknown>),
    id: request.grantId,
    createdAt: now,
  });
  sql.exec(
    "UPDATE oauth_codes SET redeemed_grant = ?, expires_at = ? WHERE hash = ?",
    request.grantId,
    now + REDEEMED_CODE_KEPT_MS,
    request.hash,
  );
  insertGrant(
    sql,
    request.grantId,
    code.oauth_client_id,
    grant,
    request.tokens,
  );
  return { ok: true, grant };
}

/**
 * Rotates a refresh token, once: the old one is marked used, new tokens
 * are stored, and the grant lives on from now. One presented again after
 * it was used deletes its grant and every token of it.
 */
export function refresh(
  sql: SqlStorage,
  request: {
    readonly hash: string;
    readonly oauthClientId: string;
    readonly tokens: TokensToIssue;
  },
  now: number,
): OAuthStep {
  const token = sql
    .exec<{
      grant_id: string;
      expires_at: number;
      used: number;
    }>(
      "SELECT grant_id, expires_at, used FROM oauth_tokens WHERE hash = ? AND kind = 'refresh'",
      request.hash,
    )
    .toArray()[0];
  if (token === undefined || token.expires_at <= now) {
    return { ok: false, refusal: "invalid" };
  }
  const grant = sql
    .exec<{
      oauth_client_id: string;
      record: string;
      expires_at: number;
    }>(
      "SELECT oauth_client_id, record, expires_at FROM oauth_grants WHERE grant_id = ?",
      token.grant_id,
    )
    .toArray()[0];
  if (grant === undefined || grant.expires_at <= now) {
    return { ok: false, refusal: "revoked" };
  }
  if (grant.oauth_client_id !== request.oauthClientId) {
    return { ok: false, refusal: "client" };
  }
  if (token.used !== 0) {
    deleteGrant(sql, token.grant_id);
    return { ok: false, refusal: "reused" };
  }
  sql.exec("UPDATE oauth_tokens SET used = 1 WHERE hash = ?", request.hash);
  sql.exec(
    "UPDATE oauth_grants SET expires_at = ? WHERE grant_id = ?",
    request.tokens.refreshExpiresAt,
    token.grant_id,
  );
  insertTokens(sql, token.grant_id, request.tokens);
  return { ok: true, grant: grant.record };
}

/** The grant of a live access token, or null. */
export function grantOfAccess(
  sql: SqlStorage,
  hash: string,
  now: number,
): string | null {
  const row = sql
    .exec<{ record: string; grant_id: string; last_used_at: number | null }>(
      `SELECT g.record AS record, g.grant_id AS grant_id, g.last_used_at AS last_used_at
       FROM oauth_tokens t
       JOIN oauth_grants g ON g.grant_id = t.grant_id
       WHERE t.hash = ? AND t.kind = 'access' AND t.expires_at > ? AND g.expires_at > ?`,
      hash,
      now,
      now,
    )
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  // When the operator's listing says it was last used: to the minute, so
  // that a busy connector writes at most once a minute here.
  if (
    row.last_used_at === null ||
    now - row.last_used_at >= LAST_USED_STEP_MS
  ) {
    sql.exec(
      "UPDATE oauth_grants SET last_used_at = ? WHERE grant_id = ?",
      now,
      row.grant_id,
    );
  }
  return row.record;
}

/** How finely a grant's last use is kept, in milliseconds. */
export const LAST_USED_STEP_MS = 60_000;

/** A live grant, as the operator's listing shows it. */
export interface StoredGrant {
  /** The grant (JSON). */
  readonly record: string;
  /** When one of its access tokens was last used, to the minute; or null. */
  readonly lastUsedAt: number | null;
}

/**
 * RFC 7009: deletes the grant of a token (access or refresh) issued to
 * `oauthClientId`. @returns whether one was deleted.
 */
export function revokeByToken(
  sql: SqlStorage,
  hash: string,
  oauthClientId: string,
): boolean {
  const row = sql
    .exec<{ grant_id: string }>(
      `SELECT t.grant_id AS grant_id FROM oauth_tokens t
       JOIN oauth_grants g ON g.grant_id = t.grant_id
       WHERE t.hash = ? AND g.oauth_client_id = ?`,
      hash,
      oauthClientId,
    )
    .toArray()[0];
  return row === undefined ? false : deleteGrant(sql, row.grant_id);
}

/** Every live grant, as stored. */
export function liveGrants(sql: SqlStorage, now: number): StoredGrant[] {
  return sql
    .exec<{
      record: string;
      last_used_at: number | null;
    }>(
      "SELECT record, last_used_at FROM oauth_grants WHERE expires_at > ? ORDER BY grant_id",
      now,
    )
    .toArray()
    .map((row) => ({ record: row.record, lastUsedAt: row.last_used_at }));
}

/**
 * Deletes one grant, or all, with every code not yet redeemed: a code is
 * a grant to be, and revoking them all must leave none to redeem later.
 * A redeemed code stays until it expires, so that its replay is still
 * seen. @returns how many grants.
 */
export function revokeGrants(sql: SqlStorage, grantId: string | null): number {
  if (grantId !== null) {
    return deleteGrant(sql, grantId) ? 1 : 0;
  }
  const all = sql
    .exec<{ grant_id: string }>("SELECT grant_id FROM oauth_grants")
    .toArray();
  sql.exec("DELETE FROM oauth_codes WHERE redeemed_grant IS NULL");
  sql.exec("DELETE FROM oauth_tokens");
  sql.exec("DELETE FROM oauth_grants");
  return all.length;
}
