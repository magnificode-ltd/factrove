/**
 * @vitest-environment happy-dom
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  AppBar,
  SecondaryPageShell,
  secondaryPageMainClass,
  secondaryPageMainClassNoPadding,
  secondaryPageMainClassWide,
} from "../src/components/chrome";
import { expectSecondaryHeader } from "./secondary-header";

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
});

function render(node: ReactNode): HTMLElement {
  if (root) {
    act(() => {
      root?.unmount();
    });
  }
  document.body.innerHTML = "";
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
  return container;
}

describe("SecondaryPageShell", () => {
  it("renders the shared header, anchored back slot, right-aligned sign out slot, and default main container", () => {
    const container = render(
      <SecondaryPageShell back={{ href: "/", label: "Back to library" }}>
        <p>Members</p>
      </SecondaryPageShell>,
    );

    expectSecondaryHeader(container, { href: "/", label: "Back to library" });
    expect(container.querySelector("main")?.className).toBe(secondaryPageMainClass);
    expect(container.querySelector("main")?.textContent).toBe("Members");
    const canvas = container.querySelector(".ft-canvas");
    expect(canvas?.className).toBe("ft-canvas min-h-dvh");
    expect(canvas?.querySelector(".ft-hero")?.className).toBe("ft-hero");
  });

  it("keeps the same back slot and control classes when the label and href change", () => {
    const library = render(
      <SecondaryPageShell back={{ href: "/", label: "Back to library" }}>
        <p>Members</p>
      </SecondaryPageShell>,
    );
    const libraryHeader = library.querySelector("header");
    const librarySlot = libraryHeader?.firstElementChild?.children[1];
    const libraryControl = librarySlot?.querySelector("a");
    expectSecondaryHeader(library, { href: "/", label: "Back to library" });

    const billing = render(
      <SecondaryPageShell back={{ href: "/billing", label: "Back to billing" }}>
        <p>Checkout</p>
      </SecondaryPageShell>,
    );
    const billingHeader = billing.querySelector("header");
    const billingSlot = billingHeader?.firstElementChild?.children[1];
    const billingControl = billingSlot?.querySelector("a");
    expectSecondaryHeader(billing, { href: "/billing", label: "Back to billing" });

    expect(billingSlot?.className).toBe(librarySlot?.className);
    expect(billingControl?.className).toBe(libraryControl?.className);
    expect(billingHeader?.firstElementChild?.className).toBe(libraryHeader?.firstElementChild?.className);
    expect(billingControl?.getAttribute("href")).toBe("/billing");
    expect(billingControl?.textContent?.trim()).toBe("Back to billing");
  });

  it("hides the back control while keeping the same header slots and sign out action", () => {
    const container = render(
      <SecondaryPageShell back={null}>
        <p>Page not found</p>
      </SecondaryPageShell>,
    );

    expectSecondaryHeader(container, null);
    expect(container.querySelector('header a[href="/billing"]')).toBeNull();
  });

  it("allows an unpadded main container and renders overlays outside main", () => {
    const container = render(
      <SecondaryPageShell
        back={{ href: "/", label: "Back to library" }}
        mainClassName={secondaryPageMainClassNoPadding}
        overlay={<div data-testid="overlay">Dialog</div>}
      >
        <p>Page not found</p>
      </SecondaryPageShell>,
    );

    expectSecondaryHeader(container, { href: "/", label: "Back to library" });
    expect(container.querySelector("main")?.className).toBe(secondaryPageMainClassNoPadding);
    const overlay = container.querySelector('[data-testid="overlay"]');
    expect(overlay).not.toBeNull();
    expect(container.querySelector("main")?.contains(overlay)).toBe(false);
    expect(overlay?.parentElement?.className).toBe("ft-canvas min-h-dvh");
  });

  it("supports a wide main container while keeping the shared header unchanged", () => {
    const container = render(
      <SecondaryPageShell
        back={{ href: "/", label: "Back to library" }}
        mainClassName={secondaryPageMainClassWide}
      >
        <p>Members</p>
      </SecondaryPageShell>,
    );

    expectSecondaryHeader(container, { href: "/", label: "Back to library" });
    expect(container.querySelector("main")?.className).toBe(
      "mx-auto w-full max-w-6xl px-5 py-10 sm:px-8 sm:py-14",
    );
  });

  it("keeps the default AppBar wrapping behavior for other headers", () => {
    const container = render(<AppBar />);

    expect(container.querySelector("header")?.firstElementChild?.className).toBe(
      "mx-auto flex min-h-14 w-full max-w-6xl flex-wrap items-center gap-x-3 gap-y-2 px-5 py-2 sm:px-8",
    );
  });
});

describe("root scrollbar gutter", () => {
  it("reserves a stable gutter on the root scrolling element", () => {
    const cssPath = existsSync(join(process.cwd(), "src/app/globals.css"))
      ? join(process.cwd(), "src/app/globals.css")
      : join(process.cwd(), "apps/web/src/app/globals.css");
    const css = readFileSync(cssPath, "utf8");
    const htmlRule = css.match(/html\s*\{[^}]*\}/)?.[0] ?? "";
    const scrollLockRule =
      css.match(/@supports \(scrollbar-gutter: stable\)\s*\{\s*html body\[data-scroll-locked\]\s*\{[^}]*\}\s*\}/)?.[0] ?? "";

    expect(htmlRule).toContain("scrollbar-gutter: stable;");
    expect(scrollLockRule).toContain("@supports (scrollbar-gutter: stable) {");
    expect(scrollLockRule).toContain("margin-right: 0 !important;");
    expect(scrollLockRule).toContain("padding-right: 0 !important;");
  });
});
