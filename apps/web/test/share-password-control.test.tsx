/**
 * @vitest-environment happy-dom
 */
import { act, useState } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn()
  }
}));

import { toast } from "sonner";
import type { ShareState } from "@factrove/contracts";
import { ShareControl } from "../src/components/share-control";

const id = "123e4567-e89b-42d3-a456-426614174000";
const shareUrl = `https://library.example.com/share/${id}/${"a".repeat(43)}`;
let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

type Call = { url: string; method: string; credentials: RequestCredentials | undefined; body: string | null };

function ownerApi(initial: { passwordProtected?: boolean; guessesLockedOut?: boolean } = {}) {
  const calls: Call[] = [];
  let passwordProtected = Boolean(initial.passwordProtected);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      url: String(input),
      method: init?.method ?? "GET",
      credentials: init?.credentials,
      body: typeof init?.body === "string" ? init.body : null
    };
    calls.push(call);
    if (call.method === "POST" && call.body !== null) {
      passwordProtected = true;
    }
    if (call.method === "DELETE") {
      passwordProtected = false;
    }
    return new Response(
      JSON.stringify({
        share: {
          shared: true,
          shareUrl,
          passwordProtected,
          ...(initial.guessesLockedOut && passwordProtected ? { guessesLockedOut: true } : {})
        }
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" }
      }
    );
  });
  return calls;
}

function Control({ initial }: { initial: ShareState }) {
  const [share, setShare] = useState(initial);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  return (
    <ShareControl
      artifactId={id}
      share={share}
      onShareChange={setShare}
      opener={opener}
      onOpenerChange={setOpener}
      accessType="private"
    />
  );
}

async function renderControl(passwordProtected: boolean) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<Control initial={{ shared: true, shareUrl, passwordProtected }} />);
  });
  return container;
}

async function openPanel(container: HTMLElement) {
  const toggle = container.querySelector<HTMLButtonElement>("button[aria-controls]");
  if (!toggle) throw new Error("share toggle missing");
  if (toggle.getAttribute("aria-expanded") === "true") {
    return;
  }
  await act(async () => {
    toggle.click();
  });
}

function button(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === name);
  if (!found) throw new Error(`button ${name} missing`);
  return found;
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit(input: HTMLInputElement) {
  await act(async () => {
    input.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("share password controls", () => {
  it("starts the viewer panel closed so it does not cover the artifact", async () => {
    ownerApi({ passwordProtected: true });
    const container = await renderControl(true);
    expect(container.querySelector('[data-testid="share-password"]')).toBeNull();
    expect(document.querySelector('[data-testid="share-password"]')).toBeNull();
    expect(container.querySelector('[aria-expanded="true"]')).toBeNull();
    expect(container.textContent).not.toContain(shareUrl);
    await openPanel(container);
    const section = document.querySelector('[data-testid="share-password"]');
    expect(section).not.toBeNull();
    expect(container.contains(section)).toBe(false);
    expect(section?.closest('[role="region"]')?.className).toContain("z-50");
    expect(document.body.textContent).toContain(shareUrl);
  });

  it("validates, then sets a password with the owner session", async () => {
    const calls = ownerApi();
    const writes = () => calls.filter((call) => call.method !== "GET");
    const container = await renderControl(false);
    await openPanel(container);
    const section = document.querySelector('[data-testid="share-password"]');
    expect(section?.getAttribute("data-protected")).toBe("false");
    expect(section?.textContent).toContain("No password");

    await act(async () => {
      button("Add password").click();
    });
    const input = document.querySelector<HTMLInputElement>('input[name="share-password"]');
    if (!input) throw new Error("password field missing");
    expect(input.type).toBe("password");
    expect(document.activeElement).toBe(input);

    await type(input, "short");
    await submit(input);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Use at least 10 characters.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(writes()).toHaveLength(0);

    await type(input, "password123");
    await submit(input);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Choose a less common password.");
    expect(writes()).toHaveLength(0);

    await type(input, "          ");
    await submit(input);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Choose a password with letters or numbers.");
    expect(writes()).toHaveLength(0);

    await type(input, "ababababab");
    await submit(input);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Use at least 4 different characters.");
    expect(writes()).toHaveLength(0);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Show password"]')?.click();
    });
    expect(input.type).toBe("text");

    const nfdLong = `${"é".normalize("NFD").repeat(64)}abcd`;
    expect(nfdLong.length).toBeGreaterThan(128);
    await type(input, nfdLong);
    expect(input.value).toBe(nfdLong);
    await type(input, "open sesame 42");
    await submit(input);
    expect(writes()).toEqual([
      {
        url: `http://localhost:3001/api/v1/artifacts/${id}/share`,
        method: "POST",
        credentials: "include",
        body: JSON.stringify({ password: "open sesame 42" })
      }
    ]);
    expect(toast.success).toHaveBeenCalledWith("Password set", expect.anything());
    expect(section?.getAttribute("data-protected")).toBe("true");
    expect(section?.textContent).toContain("Password protected");
    expect(document.querySelector('input[name="share-password"]')).toBeNull();
    expect(document.body.textContent).not.toContain("open sesame 42");
    expect(document.body.textContent).toContain("Anyone with this link and its password");
    expect(document.body.textContent).not.toContain("Too many wrong guesses");
  });

  it("shows the lockout recovery state when the share cap is hit", async () => {
    ownerApi({ passwordProtected: true, guessesLockedOut: true });
    const container = await renderControl(true);
    await openPanel(container);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.body.textContent).toContain("Too many wrong guesses: revoke and share again for a fresh link");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Too many wrong guesses");
  });

  it("gives protected copy the full row and keeps actions underneath", async () => {
    ownerApi({ passwordProtected: true });
    const container = await renderControl(true);
    await openPanel(container);
    const layout = document.querySelector('[data-testid="share-password-layout"]');
    const actions = document.querySelector('[data-testid="share-password-actions"]');
    expect(layout?.className).toContain("grid-cols-[auto_minmax(0,1fr)]");
    expect(layout?.className).not.toContain("flex-wrap");
    expect(actions?.className).toContain("col-start-2");
    expect(document.querySelector('[data-testid="share-password-copy"]')?.textContent).toContain(
      "Visitors unlock it once per tab. Access lasts 15 minutes."
    );
  });

  it("keeps the unlocked password controls in one wrapping row", async () => {
    ownerApi();
    const container = await renderControl(false);
    await openPanel(container);
    const layout = document.querySelector('[data-testid="share-password-layout"]');
    const actions = document.querySelector('[data-testid="share-password-actions"]');
    expect(layout?.className).toContain("flex-wrap");
    expect(layout?.className).toContain("items-center");
    expect(layout?.className).not.toContain("grid-cols-");
    expect(actions?.className).not.toContain("col-start-2");
    expect(document.querySelector('[data-testid="share-password-copy"]')?.textContent).toContain("No password");
  });

  it("changes and removes an existing password", async () => {
    const calls = ownerApi({ passwordProtected: true });
    const container = await renderControl(true);
    await openPanel(container);
    await act(async () => {
      button("Change password").click();
    });
    const input = document.querySelector<HTMLInputElement>('input[name="share-password"]');
    if (!input) throw new Error("password field missing");
    await type(input, "a brand new one");
    await submit(input);
    expect(toast.success).toHaveBeenCalledWith("Password changed", expect.anything());

    await act(async () => {
      button("Remove password").click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.at(-1)).toMatchObject({
      url: `http://localhost:3001/api/v1/artifacts/${id}/share/password`,
      method: "DELETE"
    });
    expect(toast.success).toHaveBeenCalledWith("Password removed");
    expect(document.querySelector('[data-testid="share-password"]')?.getAttribute("data-protected")).toBe("false");
  });
});
