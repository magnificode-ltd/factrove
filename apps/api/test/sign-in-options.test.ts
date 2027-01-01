import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActorService } from "../src/auth/actor.service.js";
import type { CreateFirstOrganizationService } from "../src/auth/create-first-organization.js";
import { ContextController } from "../src/controllers/context.controller.js";
import type { ApiConfig } from "../src/services/api-config.js";

const config = { google: null, passwordSignIn: true, singleOrganization: true, googleAllowedDomains: null } as unknown as ApiConfig;

function controller(creationOpen: () => Promise<boolean>): ContextController {
  return new ContextController({} as ActorService, config, { creationOpen } as unknown as CreateFirstOrganizationService);
}

const methods = { google: false, password: true, automaticJoin: false };

describe("sign-in options when the organization lookup does not answer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports creation as the lookup found it, and leaves no timer behind", async () => {
    vi.useFakeTimers();
    await expect(controller(async () => false).signInOptions()).resolves.toEqual({ ...methods, organizationCreation: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers open when the lookup fails", async () => {
    vi.useFakeTimers();
    const failing = controller(async () => {
      throw new Error("database is down");
    });
    await expect(failing.signInOptions()).resolves.toEqual({ ...methods, organizationCreation: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers open after a second when the lookup hangs, and absorbs a later failure", async () => {
    vi.useFakeTimers();
    let fail: (error: Error) => void = () => undefined;
    const hanging = controller(() => new Promise<boolean>((_resolve, reject) => {
      fail = reject;
    }));
    let answer: unknown;
    const pending = hanging.signInOptions().then((options) => {
      answer = options;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(answer).toEqual({ ...methods, organizationCreation: true });
    expect(vi.getTimerCount()).toBe(0);
    // Vitest fails the run on an unhandled rejection.
    fail(new Error("connection reset"));
    await vi.advanceTimersByTimeAsync(0);
  });
});
