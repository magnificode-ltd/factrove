import { describe, expect, it } from "vitest";
import { verifyPaddleSignature } from "../src/billing/provider/paddle/paddle-signature.js";

const SECRET = "test-secret";
const BODY = new TextEncoder().encode(JSON.stringify({ event_id: "evt_1", event_type: "subscription.updated" }));
const NOW_MS = Date.parse("2027-03-04T10:15:22Z");
const NOW_TS = String(NOW_MS / 1000);

// Expected signatures are built with crypto.subtle too, mirroring the implementation.
async function sign(secret: string, ts: string, body: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const tsBytes = new TextEncoder().encode(ts);
  const payload = new Uint8Array(tsBytes.length + 1 + body.length);
  payload.set(tsBytes, 0);
  payload.set([0x3a], tsBytes.length);
  payload.set(body, tsBytes.length + 1);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, payload));
  return Array.from(signature, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function header(ts: string, ...h1Values: string[]): string {
  return "ts=" + ts + ";" + h1Values.map((h1) => "h1=" + h1).join(";");
}

describe("verifyPaddleSignature", () => {
  it("accepts a valid signature", async () => {
    const h1 = await sign(SECRET, NOW_TS, BODY);
    expect(await verifyPaddleSignature(BODY, header(NOW_TS, h1), SECRET, NOW_MS)).toBe(true);
  });

  it("rejects a wrong secret", async () => {
    const h1 = await sign("other-secret", NOW_TS, BODY);
    expect(await verifyPaddleSignature(BODY, header(NOW_TS, h1), SECRET, NOW_MS)).toBe(false);
  });

  it("rejects a tampered body", async () => {
    const h1 = await sign(SECRET, NOW_TS, BODY);
    const tampered = new Uint8Array(BODY);
    tampered[0] ^= 0xff;
    expect(await verifyPaddleSignature(tampered, header(NOW_TS, h1), SECRET, NOW_MS)).toBe(false);
  });

  it("rejects a stale timestamp in the past", async () => {
    const ts = String(NOW_MS / 1000 - 6);
    const h1 = await sign(SECRET, ts, BODY);
    expect(await verifyPaddleSignature(BODY, header(ts, h1), SECRET, NOW_MS)).toBe(false);
  });

  it("rejects a stale timestamp in the future", async () => {
    const ts = String(NOW_MS / 1000 + 6);
    const h1 = await sign(SECRET, ts, BODY);
    expect(await verifyPaddleSignature(BODY, header(ts, h1), SECRET, NOW_MS)).toBe(false);
  });

  it("accepts a timestamp exactly at the tolerance", async () => {
    const ts = String(NOW_MS / 1000 - 5);
    const h1 = await sign(SECRET, ts, BODY);
    expect(await verifyPaddleSignature(BODY, header(ts, h1), SECRET, NOW_MS)).toBe(true);
  });

  it("rejects a missing header", async () => {
    expect(await verifyPaddleSignature(BODY, undefined, SECRET, NOW_MS)).toBe(false);
  });

  it("rejects malformed headers", async () => {
    const h1 = await sign(SECRET, NOW_TS, BODY);
    expect(await verifyPaddleSignature(BODY, "h1=" + h1, SECRET, NOW_MS)).toBe(false); // no ts
    expect(await verifyPaddleSignature(BODY, "ts=" + NOW_TS, SECRET, NOW_MS)).toBe(false); // no h1
    expect(await verifyPaddleSignature(BODY, "garbage", SECRET, NOW_MS)).toBe(false);
    expect(await verifyPaddleSignature(BODY, "ts=abc;h1=" + h1, SECRET, NOW_MS)).toBe(false); // ts not all digits
  });

  it("accepts when the second of several h1 values matches", async () => {
    const rotated = await sign("rotated-secret", NOW_TS, BODY);
    const h1 = await sign(SECRET, NOW_TS, BODY);
    expect(await verifyPaddleSignature(BODY, header(NOW_TS, rotated, h1), SECRET, NOW_MS)).toBe(true);
  });

  it("rejects when none of several h1 values matches", async () => {
    const first = await sign("secret-a", NOW_TS, BODY);
    const second = await sign("secret-b", NOW_TS, BODY);
    expect(await verifyPaddleSignature(BODY, header(NOW_TS, first, second), SECRET, NOW_MS)).toBe(false);
  });

  it("rejects a non-hex h1", async () => {
    expect(await verifyPaddleSignature(BODY, header(NOW_TS, "z".repeat(64)), SECRET, NOW_MS)).toBe(false);
    expect(await verifyPaddleSignature(BODY, header(NOW_TS, "ab".repeat(31)), SECRET, NOW_MS)).toBe(false); // 62 chars
  });

  it("rejects an empty secret", async () => {
    const h1 = await sign(SECRET, NOW_TS, BODY);
    expect(await verifyPaddleSignature(BODY, header(NOW_TS, h1), "", NOW_MS)).toBe(false);
  });

  it("ignores unknown keys", async () => {
    const h1 = await sign(SECRET, NOW_TS, BODY);
    expect(await verifyPaddleSignature(BODY, "x=1;" + header(NOW_TS, h1) + ";y=2", SECRET, NOW_MS)).toBe(true);
  });

  it("rejects a header longer than 1000 characters", async () => {
    const h1 = await sign(SECRET, NOW_TS, BODY);
    expect(await verifyPaddleSignature(BODY, header(NOW_TS, h1) + ";pad=" + "z".repeat(1000), SECRET, NOW_MS)).toBe(false);
  });
});

