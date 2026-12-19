// Minimal ambient declarations for the web globals the runtime image provides.
// The image build has no @types/node, so these are declared by hand. Keep them
// limited to what ee/api/src actually uses.

declare const crypto: {
  subtle: {
    importKey(
      format: "raw",
      keyData: Uint8Array,
      algorithm: { name: string; hash: string },
      extractable: boolean,
      keyUsages: string[],
    ): Promise<unknown>;
    sign(algorithm: string, key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
  };
};

declare class TextEncoder {
  encode(input?: string): Uint8Array;
}
