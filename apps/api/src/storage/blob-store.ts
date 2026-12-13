export const BLOB_STORE = Symbol("BLOB_STORE");

// One storage request. A purge aborts its delete before the row lock expires, and that
// lock is longer than this so a client timeout cannot land after the lock is gone.
export const STORAGE_REQUEST_TIMEOUT_MS = 60_000;

export type BlobPutInput = {
  objectKey: string;
  body: Uint8Array;
  contentType: string;
};

export type BlobGetResult = {
  body: AsyncIterable<Uint8Array>;
};

export interface BlobStore {
  put(input: BlobPutInput): Promise<void>;
  get(objectKey: string): Promise<BlobGetResult>;
  // signal aborts the request. The promise must reject, and the delete must not finish after that.
  delete(objectKey: string, signal?: AbortSignal): Promise<void>;
}

export class BlobNotFoundError extends Error {
  override readonly name = "BlobNotFoundError";
  readonly code = "BLOB_NOT_FOUND" as const;
  readonly objectKey: string;

  constructor(objectKey: string) {
    super("Stored object was not found");
    this.objectKey = objectKey;
  }
}

export class BlobStoreUnavailableError extends Error {
  override readonly name = "BlobStoreUnavailableError";
  readonly code = "BLOB_STORE_UNAVAILABLE" as const;

  constructor(message = "Object storage is unavailable", options?: { cause?: unknown }) {
    super(message, options);
  }
}
