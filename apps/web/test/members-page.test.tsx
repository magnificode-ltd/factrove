/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactroveApiError } from "@factrove/api-client";

const listOrganizationMembers = vi.fn();
const createOrganizationInvitation = vi.fn();
const resendOrganizationInvitation = vi.fn();
const revokeOrganizationInvitation = vi.fn();
const previewMemberRemoval = vi.fn();
const removeOrganizationMember = vi.fn();
const getEntitlements = vi.fn();

vi.mock("@/api/client", () => ({
  createWebClient: () => ({
    listOrganizationMembers,
    createOrganizationInvitation,
    resendOrganizationInvitation,
    revokeOrganizationInvitation,
    previewMemberRemoval,
    removeOrganizationMember,
    getEntitlements,
  }),
}));

import MembersPage from "../src/app/(browse)/account/members/page";
import { expectSecondaryHeader } from "./secondary-header";

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  listOrganizationMembers.mockReset();
  createOrganizationInvitation.mockReset();
  resendOrganizationInvitation.mockReset();
  revokeOrganizationInvitation.mockReset();
  previewMemberRemoval.mockReset();
  removeOrganizationMember.mockReset();
  getEntitlements.mockReset();
});

const ownerPage = {
  caller: { id: "member-ada", role: "owner" as const },
  members: [
    { id: "member-ada", name: "Ada Owner", email: "ada@example.com", role: "owner" as const },
    { id: "member-bea", name: "Bea Member", email: "bea@example.com", role: "member" as const },
  ],
  invitations: [
    {
      id: "invite-1",
      email: "new@example.com",
      role: "member" as const,
      status: "pending" as const,
      expiresAt: "2026-12-01T12:00:00.000Z",
      lastSentAt: "2026-11-24T12:00:00.000Z",
      createdAt: "2026-11-24T12:00:00.000Z",
    },
  ],
  nextCursor: null,
};

describe("Members page", () => {
  it("renders the shared secondary header with one back control and sign out", async () => {
    listOrganizationMembers.mockResolvedValue(ownerPage);
    const container = await render(<MembersPage />);
    await flush();
    expectSecondaryHeader(container, { href: "/", label: "Back to library" });
    expect(container.querySelector("main")?.className).toBe(
      "mx-auto w-full max-w-6xl px-5 py-10 sm:px-8 sm:py-14",
    );
  });

  it("lets an owner invite, resend, and revoke", async () => {
    listOrganizationMembers.mockResolvedValue(ownerPage);
    createOrganizationInvitation.mockResolvedValue({});
    const container = await render(<MembersPage />);
    await flush();
    expect(container.textContent).toContain("Ada Owner");
    expect(container.textContent).toContain("bea@example.com");
    expect(container.textContent).toContain("You");
    expect(container.textContent).toContain("new@example.com");
    expect(container.querySelector("form")).toBeTruthy();

    const email = container.querySelector<HTMLInputElement>("#invite-email");
    expect(email).toBeTruthy();
    if (email) {
      email.value = "next@example.com";
    }
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(createOrganizationInvitation).toHaveBeenCalledWith("next@example.com");

    resendOrganizationInvitation.mockResolvedValue({});
    const resend = [...container.querySelectorAll("button")].find((button) => button.textContent === "Resend");
    await act(async () => {
      resend?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(resendOrganizationInvitation).toHaveBeenCalledWith("invite-1");

    revokeOrganizationInvitation.mockResolvedValue(undefined);
    const revoke = [...container.querySelectorAll("button")].find((button) => button.textContent === "Revoke");
    await act(async () => {
      revoke?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(revokeOrganizationInvitation).toHaveBeenCalledWith("invite-1");
  });

  it("links to billing when an invitation hits the seat limit", async () => {
    listOrganizationMembers.mockResolvedValue(ownerPage);
    createOrganizationInvitation.mockRejectedValue(new FactroveApiError("All seats are in use. Add seats in Billing.", {
      status: 403,
      code: "LIMIT_REACHED",
    }));
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: { members: 1 },
      billing: { enabled: true },
    });
    const container = await render(<MembersPage />);
    await flush();
    const email = container.querySelector<HTMLInputElement>("#invite-email");
    if (email) {
      email.value = "next@example.com";
    }
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(container.textContent).toContain("All seats are in use. Add seats in Billing.");
    expect(container.querySelector('a[href="/billing"]')).toBeTruthy();
  });

  it("does not reuse enabled billing state when entitlements fail", async () => {
    listOrganizationMembers.mockResolvedValue(ownerPage);
    createOrganizationInvitation.mockRejectedValue(new FactroveApiError("All seats are in use. Add seats in Billing.", {
      status: 403,
      code: "LIMIT_REACHED",
    }));
    getEntitlements.mockResolvedValue({
      status: "active",
      limits: { members: 1 },
      billing: { enabled: true },
    });
    const container = await render(<MembersPage />);
    await flush();
    const email = container.querySelector<HTMLInputElement>("#invite-email");
    expect(email).toBeTruthy();
    if (email) {
      email.value = "first@example.com";
    }
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(container.textContent).toContain("All seats are in use. Add seats in Billing.");
    expect(container.querySelector('a[href="/billing"]')).not.toBeNull();

    getEntitlements.mockReset();
    getEntitlements.mockRejectedValue(new Error("network"));
    if (email) {
      email.value = "second@example.com";
    }
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(createOrganizationInvitation).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("All seats are in use. Add seats in Billing.");
    expect(container.querySelector('a[href="/billing"]')).toBeNull();
  });

  it("hides invitations and the invite form from a member", async () => {
    listOrganizationMembers.mockResolvedValue({
      ...ownerPage,
      caller: { id: "member-bea", role: "member" },
      invitations: [],
    });
    const container = await render(<MembersPage />);
    await flush();
    expect(container.textContent).toContain("Bea Member");
    expect(container.querySelector("form")).toBeNull();
    expect(container.textContent).not.toContain("Pending invitations");
    expect(container.textContent).not.toContain("Send invitation");
    expect(container.textContent).not.toContain("Remove");
  });

  it("removes a member after the owner chooses what happens to their artifacts", async () => {
    listOrganizationMembers.mockResolvedValue(ownerPage);
    previewMemberRemoval.mockResolvedValue({
      member: { id: "member-bea", name: "Bea Member" },
      artifacts: { total: 12, private: 4, orgShared: 8, withPublicLink: 2, deleting: 0 },
      version: "a".repeat(64),
    });
    removeOrganizationMember.mockResolvedValue({
      removed: true,
      artifacts: { action: "delete", count: 12, failedToDelete: 2, supportEmail: "library@example.com" },
    });
    const container = await render(<MembersPage />);
    await flush();
    const remove = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove");
    await act(async () => {
      remove?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(previewMemberRemoval).toHaveBeenCalledWith("member-bea");
    expect(container.textContent).toContain("Bea Member has 12 artifacts");
    expect(container.textContent).toContain("Transfer artifacts");
    expect(container.textContent).toContain("Delete artifacts");
    expect(container.textContent).toContain("2 have a public link");
    expect(container.textContent).toContain("Projects they created stay in the organization and become owned by you");

    const radios = [...container.querySelectorAll<HTMLInputElement>('input[name="artifact-action"]')];
    expect(radios).toHaveLength(2);
    await act(async () => {
      radios[1]?.click();
    });
    const confirm = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove and delete 12 artifacts");
    expect(confirm).toBeTruthy();
    await act(async () => {
      confirm?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(removeOrganizationMember).toHaveBeenCalledWith("member-bea", { artifacts: "delete", version: "a".repeat(64) });
    expect(container.textContent).toContain("2 artifacts couldn't be deleted. Contact support at library@example.com.");
  });

  it("names a transfer in the confirm button and asks what to do with private artifacts", async () => {
    listOrganizationMembers.mockResolvedValue(ownerPage);
    previewMemberRemoval.mockResolvedValue({
      member: { id: "member-bea", name: "Bea Member" },
      artifacts: { total: 12, private: 4, orgShared: 8, withPublicLink: 2, deleting: 0 },
      version: "b".repeat(64),
    });
    removeOrganizationMember.mockResolvedValue({
      removed: true,
      artifacts: { action: "transfer", count: 12, recipientMemberId: "member-ada" },
    });
    const container = await render(<MembersPage />);
    await flush();
    const remove = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove");
    await act(async () => {
      remove?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    const radios = [...container.querySelectorAll<HTMLInputElement>('input[name="artifact-action"]')];
    await act(async () => {
      radios[0]?.click();
    });
    expect(container.textContent).toContain("Keep private for the recipient");
    expect(container.textContent).toContain("Share all with the organization");
    expect(container.textContent).toContain("Ada Owner (you)");
    const confirm = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove and transfer 12 artifacts");
    await act(async () => {
      confirm?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(removeOrganizationMember).toHaveBeenCalledWith("member-bea", {
      artifacts: "transfer",
      recipientMemberId: "member-ada",
      privateArtifacts: "keep_private",
      version: "b".repeat(64),
    });
  });

  it("refreshes the count when the artifact set changed", async () => {
    listOrganizationMembers.mockResolvedValue(ownerPage);
    previewMemberRemoval
      .mockResolvedValueOnce({
        member: { id: "member-bea", name: "Bea Member" },
        artifacts: { total: 1, private: 1, orgShared: 0, withPublicLink: 0, deleting: 0 },
        version: "a".repeat(64),
      })
      .mockResolvedValueOnce({
        member: { id: "member-bea", name: "Bea Member" },
        artifacts: { total: 2, private: 2, orgShared: 0, withPublicLink: 0, deleting: 1 },
        version: "c".repeat(64),
      });
    removeOrganizationMember.mockRejectedValue(new FactroveApiError("That member changed. Refresh and try again.", {
      status: 409,
      code: "MEMBER_CHANGED",
    }));
    const container = await render(<MembersPage />);
    await flush();
    const remove = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove");
    await act(async () => {
      remove?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    const radios = [...container.querySelectorAll<HTMLInputElement>('input[name="artifact-action"]')];
    await act(async () => {
      radios[1]?.click();
    });
    const confirm = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove and delete 1 artifact");
    const rosterCalls = listOrganizationMembers.mock.calls.length;
    await act(async () => {
      confirm?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(container.textContent).toContain("Those artifacts changed. Review the new count before removing this member.");
    expect(container.textContent).toContain("Bea Member has 2 artifacts");
    expect(container.textContent).toContain("1 is already being deleted and will not be transferred.");
    expect(container.textContent).not.toContain("Remove and delete 1 artifact");
    expect(previewMemberRemoval).toHaveBeenCalledTimes(2);
    expect(listOrganizationMembers.mock.calls.length).toBeGreaterThan(rosterCalls);
  });

  it("keeps confirmation disabled when the refresh fails", async () => {
    listOrganizationMembers.mockResolvedValue(ownerPage);
    previewMemberRemoval
      .mockResolvedValueOnce({
        member: { id: "member-bea", name: "Bea Member" },
        artifacts: { total: 1, private: 1, orgShared: 0, withPublicLink: 0, deleting: 0 },
        version: "a".repeat(64),
      })
      .mockRejectedValueOnce(new FactroveApiError("Try again.", { status: 500, code: "INTERNAL_ERROR" }));
    removeOrganizationMember.mockRejectedValue(new FactroveApiError("That member changed. Refresh and try again.", {
      status: 409,
      code: "MEMBER_CHANGED",
    }));
    const container = await render(<MembersPage />);
    await flush();
    const remove = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove");
    await act(async () => {
      remove?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    const radios = [...container.querySelectorAll<HTMLInputElement>('input[name="artifact-action"]')];
    await act(async () => {
      radios[1]?.click();
    });
    const confirm = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove and delete 1 artifact");
    await act(async () => {
      confirm?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(container.textContent).toContain("The member list could not be refreshed. Close this dialog and try again.");
    await act(async () => {
      radios[1]?.click();
    });
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove and delete 1 artifact");
    expect(retry?.hasAttribute("disabled")).toBe(true);
  });

  it("closes the confirmation when the member is already gone", async () => {
    listOrganizationMembers.mockResolvedValue(ownerPage);
    previewMemberRemoval.mockResolvedValue({
      member: { id: "member-bea", name: "Bea Member" },
      artifacts: { total: 1, private: 1, orgShared: 0, withPublicLink: 0, deleting: 0 },
      version: "a".repeat(64),
    });
    removeOrganizationMember.mockRejectedValue(new FactroveApiError("Member was not found.", {
      status: 404,
      code: "MEMBER_NOT_FOUND",
    }));
    const container = await render(<MembersPage />);
    await flush();
    const remove = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove");
    await act(async () => {
      remove?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    const radios = [...container.querySelectorAll<HTMLInputElement>('input[name="artifact-action"]')];
    await act(async () => {
      radios[1]?.click();
    });
    const confirm = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove and delete 1 artifact");
    await act(async () => {
      confirm?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(container.textContent).toContain("This member was already removed.");
    expect([...container.querySelectorAll("button")].some((button) => button.textContent?.startsWith("Remove and"))).toBe(false);
  });

  it("sends a signed-in user with no organization to onboarding", async () => {
    const assigned = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    listOrganizationMembers.mockRejectedValue(new FactroveApiError("Create an organization to continue.", {
      status: 403,
      code: "ORGANIZATION_SETUP_REQUIRED",
    }));
    await render(<MembersPage />);
    await flush();
    expect(assigned).toHaveBeenCalledWith("/onboarding");
    assigned.mockRestore();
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

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
