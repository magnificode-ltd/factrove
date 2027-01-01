/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const query = vi.hoisted(() => ({ value: "" }));
const social = vi.fn();

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(query.value),
}));

vi.mock("@/auth/client", () => ({
  authClient: {
    signIn: {
      social: (...args: unknown[]) => social(...args),
    },
  },
}));

import LoginPage from "../src/app/(browse)/login/page";
import SignupPage from "../src/app/(browse)/signup/page";

const invitePath = "/invites/accept?token=invite-token";

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  document.cookie = "factrove-invite-next=; Path=/; Max-Age=0";
  query.value = "";
  social.mockReset();
  vi.unstubAllGlobals();
});

describe.each([
  ["sign-in", LoginPage, "/login"],
  ["signup", SignupPage, "/signup"],
] as const)("Continue with Google on %s", (_label, Page, path) => {
  it("is hidden when the API has Google off", async () => {
    const request = answerOptions({ google: false });
    const container = await render(<Page />);
    expect(request).toHaveBeenCalledWith(
      "http://localhost:3001/api/v1/sign-in-options",
      { credentials: "omit", cache: "no-store" },
    );
    expect(googleButton(container)).toBeUndefined();
  });

  it("is hidden when the API cannot be asked", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const container = await render(<Page />);
    expect(googleButton(container)).toBeUndefined();
  });

  it("starts with absolute return URLs and shows a pending state", async () => {
    answerOptions({ google: true });
    social.mockReturnValue(new Promise(() => undefined));
    const container = await render(<Page />);
    const button = googleButton(container);
    expect(button?.getAttribute("type")).toBe("button");
    expect(button?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    await click(button);
    expect(social).toHaveBeenCalledWith({
      provider: "google",
      callbackURL: `${window.location.origin}/`,
      errorCallbackURL: `${window.location.origin}${path}`,
    });
    expect(googleButton(container)?.disabled).toBe(true);
    expect(googleButton(container)?.textContent).toBe("Opening Google…");
  });

  it("returns to an invitation with the token intact", async () => {
    query.value = `next=${encodeURIComponent(invitePath)}`;
    answerOptions({ google: true });
    social.mockResolvedValue({ error: null });
    const container = await render(<Page />);
    await click(googleButton(container));
    expect(social).toHaveBeenCalledWith({
      provider: "google",
      callbackURL: `${window.location.origin}${invitePath}`,
      errorCallbackURL: `${window.location.origin}${path}?next=${encodeURIComponent(invitePath)}`,
    });
  });

  it("drops an off-site return path", async () => {
    query.value = `next=${encodeURIComponent("//evil.example.com/steal")}`;
    answerOptions({ google: true });
    social.mockResolvedValue({ error: null });
    const container = await render(<Page />);
    await click(googleButton(container));
    expect(JSON.stringify(social.mock.calls)).not.toContain("evil.example.com");
  });

  it("explains an account that is not linked", async () => {
    query.value = "error=account_not_linked";
    answerOptions({ google: true });
    const container = await render(<Page />);
    expect(alertText(container)).toBe(
      "An account already uses that email address. Sign in with your password, or use Forgot password to set one. Confirm the address, then you can continue with Google.",
    );
  });

  it("explains an email Google has not verified", async () => {
    query.value = "error=email_not_verified";
    answerOptions({ google: true });
    const container = await render(<Page />);
    expect(alertText(container)).toContain("Google has not verified that email address.");
  });

  it("stays quiet when the person cancels at Google", async () => {
    query.value = "error=access_denied";
    answerOptions({ google: true });
    const container = await render(<Page />);
    expect(alertText(container)).toBeUndefined();
  });

  it.each(["<script>steal()</script>", "constructor", "Call 555-0100 to unlock"])(
    "never shows query text: %s",
    async (value) => {
      query.value = `error=${encodeURIComponent(value)}&error_description=${encodeURIComponent(value)}`;
      answerOptions({ google: true });
      const container = await render(<Page />);
      expect(alertText(container)).toBe("Google sign-in did not finish. Try again, or sign in with email.");
      expect(container.textContent).not.toContain(value);
    },
  );

  it("lets the person try again when the start call fails", async () => {
    answerOptions({ google: true });
    social.mockResolvedValue({ error: { status: 429 } });
    const container = await render(<Page />);
    await click(googleButton(container));
    expect(alertText(container)).toBe("Too many requests. Please try again in a minute.");
    expect(googleButton(container)?.disabled).toBe(false);
  });
});

describe("invitation signup with Google", () => {
  it("keeps the invited email on the way back from an error", async () => {
    query.value = `next=${encodeURIComponent(invitePath)}&email=bea@example.com`;
    answerOptions({ google: true });
    social.mockResolvedValue({ error: null });
    const container = await render(<SignupPage />);
    await click(googleButton(container));
    expect(social.mock.calls[0]?.[0]).toMatchObject({
      errorCallbackURL: `${window.location.origin}/signup?next=${encodeURIComponent(invitePath)}&email=bea%40example.com`,
    });
    expect(decodeURIComponent(document.cookie)).toContain(invitePath);
  });
});

function answerOptions(body: { google: boolean }) {
  const request = vi.fn().mockImplementation(async () =>
    Response.json({ password: true, automaticJoin: false, ...body }));
  vi.stubGlobal("fetch", request);
  return request;
}

function googleButton(container: HTMLElement): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((button) => /Google/.test(button.textContent ?? ""));
}

function alertText(container: HTMLElement): string | undefined {
  return container.querySelector('[role="alert"]')?.textContent ?? undefined;
}

async function click(button: HTMLButtonElement | undefined): Promise<void> {
  expect(button).toBeDefined();
  await act(async () => {
    button?.click();
  });
}

async function render(node: ReactNode): Promise<HTMLDivElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}
