import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactroveApiError } from "@factrove/api-client";
import type { SignInOptions } from "@factrove/contracts";

const query = vi.hoisted(() => ({ value: "" }));
const api = vi.hoisted(() => ({
  getContext: vi.fn(),
  listArtifacts: vi.fn(),
  getArtifact: vi.fn(),
  getArtifactShare: vi.fn(),
}));

vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useSearchParams: () => new URLSearchParams(query.value),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, toString: () => "" }) }));
vi.mock("@/api/server-client", () => ({
  createRequestClient: async () => api,
  createAnonymousServerClient: () => api,
}));

import ArtifactPage from "../src/app/(browse)/artifacts/[id]/page";
import LoginPage from "../src/app/(browse)/login/page";
import HomePage from "../src/app/(browse)/page";
import { SignInOptionsProvider } from "../src/auth/sign-in-options-context";

const open: SignInOptions = { google: true, password: true, automaticJoin: false, organizationCreation: true };
const closed: SignInOptions = { ...open, organizationCreation: false };
const googleOnly: SignInOptions = { ...open, password: false };
const invitation = "/invites/accept?token=abc";
const askOwner = "New here? Open your invitation link, or ask an owner to invite you.";
const useOrganizationAccount = "New here? Continue with Google using your organization&#x27;s account.";
const googleCreates = "Continuing with Google creates your account.";

afterEach(() => {
  query.value = "";
  for (const mock of Object.values(api)) {
    mock.mockReset();
  }
  vi.unstubAllGlobals();
});

function signedOut() {
  const refused = new FactroveApiError("Sign in to continue.", { status: 401, code: "UNAUTHENTICATED" });
  for (const mock of Object.values(api)) {
    mock.mockRejectedValue(refused);
  }
}

function answerOptions(body: Partial<SignInOptions> | null) {
  const fetch = vi.fn().mockImplementation(async () =>
    body === null ? new Response(null, { status: 500 }) : Response.json(body));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const pages = [
  ["library header", "Create account", () => HomePage({ searchParams: Promise.resolve({}) })],
  ["artifact sign-in page", "Create an account", () => ArtifactPage({ params: Promise.resolve({ id: "a" }) })],
] as const;

describe.each(pages)("signed-out %s", (_name, label, page) => {
  it.each([
    ["passwords on and creation open", open, true],
    ["creation closed", closed, false],
    ["closed with automatic joining", { ...closed, automaticJoin: true }, false],
    ["passwords off", googleOnly, false],
    ["options unavailable", null, true],
    ["an API without the new field", { google: false, password: true }, true],
  ])("with %s", async (_state, options, offered) => {
    signedOut();
    answerOptions(options);
    const html = renderToStaticMarkup(await page());
    expect(html).toContain("Sign in");
    expect(html.includes(label)).toBe(offered);
    expect(html.includes('href="/signup')).toBe(offered);
  });
});

describe("signed-in library", () => {
  it("does not ask for the sign-in options", async () => {
    api.getContext.mockResolvedValue({ user: { id: "u", name: "A" }, organization: { id: "o", name: "Company" } });
    api.listArtifacts.mockResolvedValue({ items: [] });
    const fetch = answerOptions(open);
    await HomePage({ searchParams: Promise.resolve({}) });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("signed-in artifact page", () => {
  it("does not ask for the sign-in options", async () => {
    api.getContext.mockResolvedValue({ user: { id: "u", name: "A" }, organization: { id: "o", name: "Company" } });
    api.getArtifact.mockResolvedValue({ artifact: { id: "a", creatorUserId: "someone-else" } });
    const fetch = answerOptions(open);
    const page = await ArtifactPage({ params: Promise.resolve({ id: "a" }) });
    expect(page.props.state.status).toBe("ready");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("login footer", () => {
  function login(options: SignInOptions | null, next = "") {
    query.value = next ? `next=${encodeURIComponent(next)}` : "";
    return renderToStaticMarkup(<SignInOptionsProvider options={options}><LoginPage /></SignInOptionsProvider>);
  }

  it.each([
    ["creation open", open],
    ["options not read yet", null],
  ])("offers an account with %s", (_state, options) => {
    const html = login(options);
    expect(html).toContain("Create an account");
    expect(html).toContain('href="/signup"');
  });

  it("asks for an invitation when creation is closed", () => {
    const html = login(closed);
    expect(html).not.toContain("/signup");
    expect(html).toContain(askOwner);
  });

  it("points at the organization's Google account when Google sign-in can join", () => {
    const html = login({ ...closed, automaticJoin: true });
    expect(html).not.toContain("/signup");
    expect(html).toContain(useOrganizationAccount);
  });

  it("still asks for an invitation when automatic joining is set without Google", () => {
    expect(login({ ...closed, google: false, automaticJoin: true })).toContain(askOwner);
  });

  it("keeps the sign-up link for an invited person", () => {
    const html = login(closed, invitation);
    expect(html).toContain(`href="/signup?next=${encodeURIComponent(invitation)}"`);
    expect(html).not.toContain(askOwner);
  });

  it.each([
    ["creation open", googleOnly, "", true],
    ["automatic joining", { ...googleOnly, organizationCreation: false, automaticJoin: true }, "", true],
    ["an invitation", { ...googleOnly, organizationCreation: false }, invitation, true],
    ["creation closed", { ...googleOnly, organizationCreation: false }, "", false],
  ])("with passwords off and %s", (_state, options, next, creates) => {
    const html = login(options, next);
    expect(html).not.toContain("/signup");
    expect(html.includes(googleCreates)).toBe(creates);
    expect(html.includes(askOwner)).toBe(!creates);
  });
});
