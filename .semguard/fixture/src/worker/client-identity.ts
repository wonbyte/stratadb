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
