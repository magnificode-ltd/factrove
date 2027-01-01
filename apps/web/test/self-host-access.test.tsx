/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactroveApiError } from "@factrove/api-client";

const query = vi.hoisted(() => ({ value: "" }));
const api = vi.hoisted(() => ({
  getContext: vi.fn(),
  getOnboarding: vi.fn(),
  joinOrganization: vi.fn(),
  createOrganization: vi.fn(),
  previewInvitation: vi.fn(),
}));
const auth = vi.hoisted(() => ({ getSession: vi.fn() }));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(query.value),
  redirect: (path: string) => {
    throw new Error(`REDIRECT ${path}`);
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, toString: () => "" }) }));
vi.mock("@/api/client", () => ({ createWebClient: () => api }));
vi.mock("@/api/server-client", () => ({
  createRequestClient: async () => api,
  createAnonymousServerClient: () => api,
}));
vi.mock("@/auth/client", () => ({ authClient: auth }));

import ForgotPasswordPage from "../src/app/(browse)/forgot-password/page";
import LoginPage from "../src/app/(browse)/login/page";
import OnboardingPage from "../src/app/(browse)/onboarding/page";
import ResetPasswordPage from "../src/app/(browse)/reset-password/page";
import { SignupForm } from "../src/app/(browse)/signup/signup-form";
import { fetchSignInOptions } from "../src/auth/sign-in-options";
import { SignInOptionsProvider } from "../src/auth/sign-in-options-context";
import { AcceptInvite } from "../src/components/accept-invite";
import { CreateOrganizationForm } from "../src/components/create-organization-form";
import { JoinOrganization } from "../src/components/join-organization";
import { VerifyEmailNotice } from "../src/components/verify-email-notice";

const googleOnly = { google: true, password: false, automaticJoin: true, organizationCreation: true };

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  query.value = "";
  for (const mock of [...Object.values(api), auth.getSession]) {
    mock.mockReset();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("passwords off", () => {
  function withOptions(node: ReactNode) {
    return <SignInOptionsProvider options={googleOnly}>{node}</SignInOptionsProvider>;
  }

  it("renders only Google on sign in, from the first paint", () => {
    const html = renderToStaticMarkup(withOptions(<LoginPage />));
    expect(html).toContain("Continue with Google");
    expect(html).not.toContain("<form");
    expect(html).not.toContain('type="password"');
    expect(html).not.toContain("Forgot password");
    expect(html).not.toContain("/signup");
  });

  it("renders no form and no Turnstile widget on signup", async () => {
    const container = await render(withOptions(<SignupForm siteKey="1x00000000000000000000AA" />));
    expect(container.querySelector("form")).toBeNull();
    expect(container.querySelector("[data-turnstile]")).toBeNull();
    expect(document.querySelector("script[src*='turnstile']")).toBeNull();
    expect(container.textContent).toContain("Continue with Google");
  });

  it.each([
    ["forgot password", ForgotPasswordPage],
    ["reset password", ResetPasswordPage],
  ])("replaces %s with a way to sign in", async (_label, Page) => {
    query.value = "token=reset-token&next=%2Fartifacts%2F1";
    const container = await render(withOptions(<Page />));
    expect(container.querySelector("form")).toBeNull();
    expect(container.textContent).toContain("Password sign-in is off");
    expect(container.querySelector("a[href='/login?next=%2Fartifacts%2F1']")).not.toBeNull();
  });

  it.each(["account_not_linked", "email_not_verified", "email_not_found", "unknown_code"])(
    "does not point at a password for %s",
    async (code) => {
      query.value = `error=${code}`;
      const container = await render(withOptions(<LoginPage />));
      const message = container.querySelector('[role="alert"]')?.textContent ?? "";
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toMatch(/password|with email/i);
    },
  );

  it("explains a refused domain without echoing the query", async () => {
    query.value = "error=domain_not_allowed&error_description=evil-text";
    const container = await render(withOptions(<LoginPage />));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("domain is not allowed here");
    expect(container.textContent).not.toContain("evil-text");
  });

  it("asks the API itself when the server had no answer", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json(googleOnly)));
    const container = await render(<LoginPage />);
    expect(container.querySelector("form")).toBeNull();
    expect(container.textContent).toContain("Continue with Google");
  });

  it("keeps a way forward when the options cannot be read at all", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const container = await render(<LoginPage />);
    expect(container.querySelector("form")).not.toBeNull();
    expect(container.textContent).toContain("Try again");
  });

  it("warns on the verify notice what an unconfirmed address means", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json(googleOnly)));
    auth.getSession.mockResolvedValue({ data: { user: { id: "u", email: "a@company.example", emailVerified: false } } });
    const container = await render(<VerifyEmailNotice />);
    expect(container.textContent).toContain("Google sign-in cannot connect to an unconfirmed address.");
    expect(container.textContent).not.toMatch(/password/i);
  });
});

describe("closed onboarding", () => {
  function setupRequired() {
    api.getContext.mockRejectedValue(new FactroveApiError("Create an organization to continue.", {
      status: 403,
      code: "ORGANIZATION_SETUP_REQUIRED",
    }));
  }

  it("asks the person to get an invitation and offers sign out", async () => {
    setupRequired();
    api.getOnboarding.mockResolvedValue({ creation: "closed", join: null, signInAgain: false });
    const html = renderToStaticMarkup(await OnboardingPage());
    expect(html).toContain("Ask an owner to invite you");
    expect(html).toContain("Sign out");
    expect(html).not.toContain("Organization name");
  });

  it("asks for a new Google sign-in when the old one expired", async () => {
    setupRequired();
    api.getOnboarding.mockResolvedValue({ creation: "closed", join: null, signInAgain: true });
    const html = renderToStaticMarkup(await OnboardingPage());
    expect(html).toContain("Continue with Google again");
    expect(html).toContain("Sign out");
    expect(html).not.toContain("Ask an owner");
  });

  it("shows the name form when an older API has no onboarding route", async () => {
    setupRequired();
    api.getOnboarding.mockRejectedValue(new FactroveApiError("Request failed with HTTP 404", { status: 404, code: "INTERNAL_ERROR" }));
    const html = renderToStaticMarkup(await OnboardingPage());
    expect(html).toContain("Organization name");
  });

  it("reads the sign-in options of an older API", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ google: true })));
    await expect(fetchSignInOptions("http://localhost:3001")).resolves.toEqual({ google: true, password: true, automaticJoin: false, organizationCreation: true });
  });

  it("does not tell a member to switch accounts", async () => {
    api.previewInvitation.mockResolvedValue({
      organization: { name: "Company" },
      inviter: { name: "Ada" },
      email: "other@company.example",
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
    api.getContext.mockResolvedValue({ user: { id: "u", name: "A" }, organization: { id: "o", name: "Company" } });
    auth.getSession.mockResolvedValue({ data: { user: { email: "me@company.example", emailVerified: true } } });
    const container = await render(<AcceptInvite token="t" />);
    expect(container.textContent).toContain("already belong to Company");
    expect(container.textContent).not.toContain("Sign in with other@company.example to join.");
  });

  it("offers to join", async () => {
    setupRequired();
    api.getOnboarding.mockResolvedValue({ creation: "closed", join: { organization: { name: "Company" } }, signInAgain: false });
    const html = renderToStaticMarkup(await OnboardingPage());
    expect(html).toContain("Join Company");
    expect(html).toContain("Sign out");
    expect(html).not.toContain("Organization name");
  });

  it("joins and goes to the library", async () => {
    api.joinOrganization.mockResolvedValue({ organization: { id: "o", name: "Company" } });
    const assigned = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    const container = await render(<JoinOrganization />);
    await click(container, "Join organization");
    expect(assigned).toHaveBeenCalledWith("/");
  });

  it("shows why joining failed", async () => {
    api.joinOrganization.mockRejectedValue(new FactroveApiError("The members limit is reached.", { status: 403, code: "LIMIT_REACHED" }));
    const container = await render(<JoinOrganization />);
    await click(container, "Join organization");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("The members limit is reached.");
  });

  it.each([
    ["ORGANIZATION_CREATION_CLOSED", 403, "/onboarding"],
    ["ORGANIZATION_EXISTS", 409, "/"],
  ])("moves on from the name form after %s", async (code, status, path) => {
    api.createOrganization.mockRejectedValue(new FactroveApiError("No.", { status, code }));
    const assigned = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    const container = await render(<CreateOrganizationForm />);
    const input = container.querySelector<HTMLInputElement>('input[name="name"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Lab");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(container, "Create organization");
    expect(assigned).toHaveBeenCalledWith(path);
  });

  it("tells a person who joined on the way back that the invitation is done", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json(googleOnly)));
    api.previewInvitation.mockRejectedValue(new FactroveApiError("This invitation link is not valid.", { status: 404, code: "INVITATION_INVALID" }));
    api.getContext.mockResolvedValue({ user: { id: "u", name: "A" }, organization: { id: "o", name: "Company" } });
    auth.getSession.mockResolvedValue({ data: null });
    const container = await render(<AcceptInvite token="used" />);
    expect(container.textContent).toContain("You are in Company");
    expect(container.textContent).not.toContain("not valid");
  });
});

async function click(container: HTMLElement, label: string): Promise<void> {
  const button = [...container.querySelectorAll("button")].find((item) => item.textContent === label);
  expect(button).toBeDefined();
  await act(async () => {
    button?.click();
  });
  await settle();
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

async function render(node: ReactNode): Promise<HTMLDivElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
  });
  await settle();
  return container;
}
