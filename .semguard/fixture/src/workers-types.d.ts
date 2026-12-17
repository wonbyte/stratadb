// The Workers types that the type-resolved clauses of kv-writers.dl,
// r2-writers.dl match by name (lib.dom declares Cache), as
// @cloudflare/workers-types declares them (cut down).

interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}
interface R2Bucket {
  get(key: string): Promise<object | null>;
  put(key: string, value: string | ArrayBuffer): Promise<object>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string }): Promise<{ objects: object[] }>;
  createMultipartUpload(key: string): Promise<object>;
}
// And for objects-in-jurisdiction-typed.dl.
interface DurableObjectId {
  readonly jurisdiction?: string;
}
interface DurableObjectNamespace {
  get(id: DurableObjectId): object;
  getByName(name: string): object;
  idFromName(name: string): DurableObjectId;
  jurisdiction(jurisdiction: string): DurableObjectNamespace;
}
