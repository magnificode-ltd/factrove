// Paddle webhook signature verification, per .ref/paddle/webhook-signature-verification.md.
// Header: "ts=<unix seconds>;h1=<hex>", with any number of h1 values during secret
// rotation. The event verifies when ANY h1 matches HMAC-SHA256(secret, ts + ":" + rawBody).
// The raw body bytes are concatenated as-is; never decode or re-encode them.

const MAX_HEADER_LENGTH = 1000;
const TS_PATTERN = /^\d+$/;
const H1_PATTERN = /^[0-9a-fA-F]{64}$/;
const ORGANIZATION_SIG_PATTERN = /^[0-9a-f]{64}$/;
const COLON = 0x3a;
const ORGANIZATION_BINDING_PREFIX = "factrove-org:";

export async function verifyPaddleSignature(
  rawBody: Uint8Array,
  header: string | undefined,
  secret: string,
  nowMs: number,
  toleranceSeconds = 5,
): Promise<boolean> {
  if (secret.length === 0) return false;
  if (header === undefined || header.length > MAX_HEADER_LENGTH) return false;
  let ts: string | null = null;
  const h1Values: string[] = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (key === "ts") ts = value;
    else if (key === "h1") h1Values.push(value);
    // Unknown keys are ignored.
  }
  if (ts === null || h1Values.length === 0) return false;
  if (!TS_PATTERN.test(ts)) return false;
  const tsMs = Number(ts) * 1000;
  if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > toleranceSeconds * 1000) return false;
  const tsBytes = new TextEncoder().encode(ts);
  const payload = new Uint8Array(tsBytes.length + 1 + rawBody.length);
  payload.set(tsBytes, 0);
  payload.set([COLON], tsBytes.length);
  payload.set(rawBody, tsBytes.length + 1);
  const expected = await hmacSha256(secret, payload);
  return h1Values.some((h1) => H1_PATTERN.test(h1) && constantTimeEquals(expected, hexToBytes(h1)));
}

// Lowercase hex HMAC-SHA256(secret, "factrove-org:" + organizationId).
export async function signOrganizationBinding(secret: string, organizationId: string): Promise<string> {
  if (secret.length === 0) return "";
  const payload = new TextEncoder().encode(ORGANIZATION_BINDING_PREFIX + organizationId);
  return bytesToHex(await hmacSha256(secret, payload));
}

export async function verifyOrganizationBinding(
  secret: string,
  organizationId: string,
  signature: unknown,
): Promise<boolean> {
  if (secret.length === 0 || typeof signature !== "string" || !ORGANIZATION_SIG_PATTERN.test(signature)) {
    return false;
  }
  const payload = new TextEncoder().encode(ORGANIZATION_BINDING_PREFIX + organizationId);
  const expected = await hmacSha256(secret, payload);
  return constantTimeEquals(expected, hexToBytes(signature));
}

async function hmacSha256(secret: string, payload: Uint8Array): Promise<Uint8Array> {
  const data = new Uint8Array(payload.length);
  data.set(payload);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function constantTimeEquals(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
