// client-identity-by-id: a client's creation time is never compared;
// its id is, in src/core/client-id.ts.

import { sameClient } from "../core/client-id";

declare function clientByName(
  name: string,
): Promise<{ readonly id: string; readonly createdAt: number } | null>;

interface Credential {
  readonly clientId: string | null;
  readonly clientCreatedAt: number | null;
}

interface Branch {
  readonly createdAt: number;
}

// Caught: the creation times of two clients compared.
export async function standsByTime(
  name: string,
  credential: Credential,
  child: { readonly parentCreatedAt: number },
  row: { readonly client_created_at: number | null },
): Promise<boolean> {
  const client = await clientByName(name);
  const record = await clientByName(name);
  const createdAt = credential.clientCreatedAt ?? null;
  return (
    client?.createdAt === credential.clientCreatedAt ||
    record?.createdAt !== child.parentCreatedAt ||
    row.client_created_at != createdAt ||
    (credential.clientCreatedAt as number) == 1
  );
}

// Allowed: by id; a creation time compared with null or undefined; and
// another thing's own creation time.
export async function standsById(
  name: string,
  credential: Credential,
  branch: Branch,
  other: Branch,
): Promise<boolean> {
  const client = await clientByName(name);
  return (
    (client !== null && sameClient(client.id, credential.clientId)) ||
    credential.clientCreatedAt === null ||
    credential.clientCreatedAt !== undefined ||
    branch.createdAt === other.createdAt
  );
}

// Caught: the same times destructured, under their name or another, a
// closure's among them.
export async function standsByDestructured(
  name: string,
  credential: Credential,
  made: number,
): Promise<boolean> {
  const client = (await clientByName(name)) ?? { id: "", createdAt: 0 };
  const { createdAt } = client;
  const { createdAt: at } = client;
  const { clientCreatedAt } = credential;
  const { clientCreatedAt: then } = credential;
  const same = () => made === at;
  const plain = createdAt === made;
  const recorded = clientCreatedAt === made;
  const renamed = then === made;
  return plain || recorded || renamed || same();
}

// Allowed: another thing's creation time, destructured.
export function sameBranchAge(branch: Branch, other: Branch): boolean {
  const { createdAt } = branch;
  const { createdAt: then } = other;
  return createdAt === then;
}

// Caught: the column compared in SQL.
export const BY_COLUMN = "SELECT 1 FROM b WHERE client_created_at = ?";
export const BY_COLUMN_LAST = `SELECT 1 FROM b JOIN c
  ON c.made = b.client_created_at`;
export const BY_COLUMN_IS = "DELETE FROM b WHERE client_created_at IS ?";

// Allowed: written, read, and asked whether there is one.
export const INSERTED = "INSERT INTO b (id, client_created_at) VALUES (?, ?)";
export const READ = `SELECT client_id, client_created_at FROM b
  WHERE client_created_at IS NOT NULL OR client_created_at IS NULL`;
