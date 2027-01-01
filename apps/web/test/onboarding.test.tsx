/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactroveApiError } from "@factrove/api-client";

const createOrganization = vi.fn();
const redirect = vi.hoisted(() => vi.fn((path: string) => {
  throw new Error(`REDIRECT ${path}`);
}));
const api = vi.hoisted(() => ({
  getContext: vi.fn(),
  listArtifacts: vi.fn(),
  getArtifact: vi.fn(),
  previewInvitation: vi.fn(),
  getOnboarding: vi.fn(async () => ({ creation: "open", join: null, signInAgain: false }))
}));
const inviteCookie = vi.hoisted(() => ({ value: undefined as string | undefined }));

vi.mock("@/api/client", () => ({
  createWebClient: () => ({ createOrganization })
}));

vi.mock("@/api/server-client", () => ({
  createRequestClient: async () => api,
  createAnonymousServerClient: () => api
}));

vi.mock("next/navigation", () => ({ redirect }));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      if (name !== "factrove-invite-next" || inviteCookie.value === undefined) {
        return undefined;
      }
      return { name, value: inviteCookie.value };
    },
    delete: (name: string) => {
      if (name === "factrove-invite-next") {
        inviteCookie.value = undefined;
      }
    }
  })
}));

import { CreateOrganizationForm } from "../src/components/create-organization-form";
import OnboardingPage from "../src/app/(browse)/onboarding/page";
import HomePage from "../src/app/(browse)/page";
import ArtifactPage from "../src/app/(browse)/artifacts/[id]/page";

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  createOrganization.mockReset();
  redirect.mockClear();
  api.getContext.mockReset();
  api.listArtifacts.mockReset();
  api.getArtifact.mockReset();
  api.previewInvitation.mockReset();
  inviteCookie.value = undefined;
});

describe("create organization page", () => {
  it("asks a signed-in user with no organization for a name", async () => {
    api.getContext.mockRejectedValue(new FactroveApiError("Create an organization to continue.", {
      status: 403,
      code: "ORGANIZATION_SETUP_REQUIRED"
    }));
    const html = renderToStaticMarkup(await OnboardingPage());
    expect(html).toContain("Name your organization");
    expect(html).toContain("Organization name");
    expect(html).toContain("Create organization");
    expect(redirect).not.toHaveBeenCalled();
  });

  it("sends a signed-out visitor to sign in and a member home", async () => {
    api.getContext.mockRejectedValue(new FactroveApiError("Sign in to continue.", { status: 401, code: "UNAUTHENTICATED" }));
    await expect(OnboardingPage()).rejects.toThrow("REDIRECT /login?next=/onboarding");

    api.getContext.mockResolvedValue({
      user: { id: "user-1", name: "Ada" },
      organization: { id: "org-1", name: "Ada Lab" }
    });
    await expect(OnboardingPage()).rejects.toThrow("REDIRECT /");
  });

  it("posts the typed name and returns to the library", async () => {
    createOrganization.mockResolvedValue({ organization: { id: "org-1", name: "Ada Lab" } });
    const assigned = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    const container = await render(<CreateOrganizationForm />);
    const input = container.querySelector<HTMLInputElement>('input[name="name"]');
    if (!input) throw new Error("name field missing");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Ada Lab");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      const button = container.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (!button) throw new Error("submit button missing");
      button.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(createOrganization).toHaveBeenCalledWith("Ada Lab");
    expect(assigned).toHaveBeenCalledWith("/");
    assigned.mockRestore();
  });

  it("renders organization name validation inline and server failures on the form", async () => {
    const container = await render(<CreateOrganizationForm />);
    const found = container.querySelector<HTMLInputElement>('input[name="name"]');
    if (!found) throw new Error("name field missing");
    const input = found;
    async function submitName(value: string) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        const button = container.querySelector<HTMLButtonElement>('button[type="submit"]');
        if (!button) throw new Error("submit button missing");
        button.click();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    await submitName(" ");
    expect(createOrganization).not.toHaveBeenCalled();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe("organization-name-error");
    expect(container.querySelector("#organization-name-error")?.textContent).toBe(
      "name must be one line of 1 to 80 characters.",
    );
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("[body.");

    createOrganization.mockRejectedValueOnce(new FactroveApiError(
      "[body.name] name must be one line of 1 to 80 characters.",
      { status: 400, code: "INVALID_REQUEST" },
    ));
    await submitName("Ada\nLab");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe("organization-name-error");
    expect(container.querySelector("#organization-name-error")?.textContent).toBe(
      "name must be one line of 1 to 80 characters.",
    );
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("[body.");

    createOrganization.mockRejectedValueOnce(new FactroveApiError(
      "The organization could not be created.",
      { status: 500, code: "INTERNAL_ERROR" },
    ));
    await submitName("Ada Lab");
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The organization could not be created.",
    );
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });

  it("shows the library to a member and the name page to a user with no organization", async () => {
    api.getContext.mockRejectedValue(new FactroveApiError("Create an organization to continue.", {
      status: 403,
      code: "ORGANIZATION_SETUP_REQUIRED"
    }));
    api.listArtifacts.mockRejectedValue(new FactroveApiError("Create an organization to continue.", {
      status: 403,
      code: "ORGANIZATION_SETUP_REQUIRED"
    }));
    await expect(HomePage({ searchParams: Promise.resolve({}) })).rejects.toThrow("REDIRECT /onboarding");

    api.getContext.mockResolvedValue({
      user: { id: "user-1", name: "Ada" },
      organization: { id: "org-1", name: "Ada Lab" }
    });
    api.listArtifacts.mockResolvedValue({ items: [] });
    const html = renderToStaticMarkup(await HomePage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("My artifacts");
    expect(html).toContain("Ada Lab");

    api.getContext.mockRejectedValue(new FactroveApiError("Create an organization to continue.", {
      status: 403,
      code: "ORGANIZATION_SETUP_REQUIRED"
    }));
    api.getArtifact.mockRejectedValue(new FactroveApiError("Create an organization to continue.", {
      status: 403,
      code: "ORGANIZATION_SETUP_REQUIRED"
    }));
    await expect(ArtifactPage({ params: Promise.resolve({ id: "artifact-1" }) })).rejects.toThrow("REDIRECT /onboarding");
  });

  it("returns a pending invitation to the accept page and ignores an off-site cookie", async () => {
    const setupRequired = new FactroveApiError("Create an organization to continue.", {
      status: 403,
      code: "ORGANIZATION_SETUP_REQUIRED"
    });
    inviteCookie.value = encodeURIComponent("/invites/accept?token=invite-token");
    api.previewInvitation.mockResolvedValue({ email: "bea@example.com" });
    api.getContext.mockRejectedValue(setupRequired);
    api.listArtifacts.mockRejectedValue(setupRequired);
    api.getArtifact.mockRejectedValue(setupRequired);
    await expect(OnboardingPage()).rejects.toThrow("REDIRECT /invites/accept?token=invite-token");
    await expect(HomePage({ searchParams: Promise.resolve({}) })).rejects.toThrow("REDIRECT /invites/accept?token=invite-token");
    await expect(ArtifactPage({ params: Promise.resolve({ id: "artifact-1" }) })).rejects.toThrow("REDIRECT /invites/accept?token=invite-token");

    inviteCookie.value = encodeURIComponent("https://evil.example/steal");
    const html = renderToStaticMarkup(await OnboardingPage());
    expect(html).toContain("Name your organization");
    expect(html).not.toContain("evil.example");
    await expect(HomePage({ searchParams: Promise.resolve({}) })).rejects.toThrow("REDIRECT /onboarding");

    inviteCookie.value = encodeURIComponent("//evil.example");
    await expect(ArtifactPage({ params: Promise.resolve({ id: "artifact-1" }) })).rejects.toThrow("REDIRECT /onboarding");

    inviteCookie.value = encodeURIComponent("/invites/accept?token=invite-token");
    api.getContext.mockResolvedValue({
      user: { id: "user-1", name: "Ada" },
      organization: { id: "org-1", name: "Ada Lab" }
    });
    api.listArtifacts.mockResolvedValue({ items: [] });
    const member = renderToStaticMarkup(await HomePage({ searchParams: Promise.resolve({}) }));
    expect(member).toContain("My artifacts");
    await expect(OnboardingPage()).rejects.toThrow("REDIRECT /");
  });

  it("shows the name form when the stored invitation is no longer valid", async () => {
    const setupRequired = new FactroveApiError("Create an organization to continue.", {
      status: 403,
      code: "ORGANIZATION_SETUP_REQUIRED"
    });
    inviteCookie.value = encodeURIComponent("/invites/accept?token=dead-token");
    api.previewInvitation.mockRejectedValue(new FactroveApiError("This invitation link is not valid.", {
      status: 404,
      code: "INVITATION_INVALID"
    }));
    api.getContext.mockRejectedValue(setupRequired);
    api.listArtifacts.mockRejectedValue(setupRequired);
    const html = renderToStaticMarkup(await OnboardingPage());
    expect(html).toContain("Name your organization");
    expect(html).not.toContain("dead-token");
    expect(redirect).not.toHaveBeenCalled();
    expect(inviteCookie.value).toBeUndefined();

    inviteCookie.value = encodeURIComponent("/invites/accept?token=dead-token");
    await expect(HomePage({ searchParams: Promise.resolve({}) })).rejects.toThrow("REDIRECT /onboarding");
    expect(inviteCookie.value).toBeUndefined();

    inviteCookie.value = encodeURIComponent("/invites/accept?token=closed-token");
    api.previewInvitation.mockRejectedValue(new FactroveApiError("You already belong to an organization.", {
      status: 409,
      code: "ORGANIZATION_EXISTS"
    }));
    const closed = renderToStaticMarkup(await OnboardingPage());
    expect(closed).toContain("Name your organization");
    expect(inviteCookie.value).toBeUndefined();
  });

  it("keeps the accept path when the invitation check is forbidden or unavailable", async () => {
    const setupRequired = new FactroveApiError("Create an organization to continue.", {
      status: 403,
      code: "ORGANIZATION_SETUP_REQUIRED"
    });
    const acceptPath = "/invites/accept?token=invite-token";
    inviteCookie.value = encodeURIComponent(acceptPath);
    api.getContext.mockRejectedValue(setupRequired);
    api.listArtifacts.mockRejectedValue(setupRequired);
    for (const error of [
      new FactroveApiError("This request origin is not allowed.", { status: 403, code: "FORBIDDEN" }),
      new FactroveApiError("The API is unavailable.", { status: 503, code: "UNAVAILABLE" }),
      new FactroveApiError("Network request failed", { status: null, code: "NETWORK_ERROR" })
    ]) {
      inviteCookie.value = encodeURIComponent(acceptPath);
      api.previewInvitation.mockRejectedValue(error);
      await expect(OnboardingPage()).rejects.toThrow(`REDIRECT ${acceptPath}`);
      await expect(HomePage({ searchParams: Promise.resolve({}) })).rejects.toThrow(`REDIRECT ${acceptPath}`);
      expect(inviteCookie.value).toBe(encodeURIComponent(acceptPath));
    }
  });
});

async function render(node: ReactNode): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
  });
  return container;
}
