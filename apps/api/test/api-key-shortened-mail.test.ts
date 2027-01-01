import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EmailSender } from "../src/mail/email-sender.js";
import { INVITE_QUEUE_LIMIT, InviteMailer } from "../src/mail/invite-mailer.js";
import type { ApiConfig } from "../src/services/api-config.js";

const config = {
  webOrigin: "http://localhost:3000",
  emailFromAddress: "library@example.com",
  emailLogoUrl: null,
  brevoApiKey: null,
  smtp: null,
} as ApiConfig;

const message = {
  email: "creator@example.com",
  organizationName: "Org",
  keyNames: ["secret-project-name"],
  maxDays: 30,
  expiresAt: new Date("2027-01-31T12:00:00.000Z"),
};
const ids = { organizationId: "org-1", userId: "user-1" };
const label = "organization org-1 user user-1";

function lines(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((args) => args.join(" ")).join("\n");
}

describe("API key expiry mail queue", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs ids, not the address or the provider error, when a send fails", async () => {
    const logged = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const sender: EmailSender = {
      async send(email) {
        throw new Error(`mailbox rejected ${email.to}`);
      },
    };
    new InviteMailer(sender, config).queueApiKeyShortened(message, ids);
    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
    expect(lines(logged)).toBe(`API key expiry change failed for ${label}.`);
  });

  it("logs ids when the queue is full and when shutdown leaves sends unfinished", async () => {
    const warned = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const logged = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const mailer = new InviteMailer({ send: () => new Promise<void>(() => {}) }, config);
    mailer.concurrency = 1;
    mailer.shutdownTimeoutMs = 10;
    // One in flight, then a full queue.
    for (let index = 0; index <= INVITE_QUEUE_LIMIT; index += 1) {
      mailer.queueApiKeyShortened(message, ids);
    }
    expect(warned).not.toHaveBeenCalled();
    mailer.queueApiKeyShortened(message, ids);
    expect(lines(warned)).toBe(`API key expiry change skipped for ${label}. The send queue is full.`);
    await mailer.onApplicationShutdown();
    expect(lines(logged)).toContain(`unfinished: ${label}, ${label}`);
    for (const text of [lines(warned), lines(logged)]) {
      expect(text).not.toContain(message.email);
      expect(text).not.toContain("secret-project-name");
    }
  });
});
