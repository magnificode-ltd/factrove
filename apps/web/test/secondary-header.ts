import { expect } from "vitest";

const headerInnerClass =
  "mx-auto flex min-h-14 w-full max-w-6xl flex-nowrap items-center gap-x-3 px-5 py-2 max-[360px]:gap-x-2 max-[340px]:gap-x-1.5 sm:gap-x-3 sm:px-8";
const backSlotClass = "flex shrink-0 items-center";
const actionSlotClass = "ml-auto flex shrink-0 items-center gap-1";

export function expectSecondaryHeader(
  container: HTMLElement,
  back: { href: string; label: string } | null
) {
  const header = container.querySelector("header");
  expect(header).toBeTruthy();
  if (!header) {
    return;
  }

  expect(header.className).toContain("sticky top-0 z-30");
  expect(header.className).toContain("border-b border-border bg-white");

  const inner = header.firstElementChild;
  expect(inner?.className).toBe(headerInnerClass);

  const innerChildren = inner ? [...inner.children] : [];
  expect(innerChildren).toHaveLength(3);
  expect(innerChildren[0]?.textContent?.trim()).toBe("factrove");
  expect(innerChildren[0]?.className).toContain("wm");
  expect(innerChildren[1]?.className).toBe(backSlotClass);
  expect(innerChildren[2]?.className).toBe(actionSlotClass);

  const backSlot = innerChildren[1];
  const actionSlot = innerChildren[2];

  const backControls = backSlot ? [...backSlot.querySelectorAll("a, button")] : [];
  if (back) {
    expect(backControls).toHaveLength(1);
    const control = backControls[0];
    expect(control?.tagName).toBe("A");
    expect(control?.textContent?.trim()).toBe(back.label);
    expect(control?.getAttribute("href")).toBe(back.href);
    expect(control?.getAttribute("data-slot")).toBe("button");
    expect(control?.getAttribute("data-variant")).toBe("outline");
    expect(control?.className).toContain("h-8 bg-white");
    const controlClasses = control?.className?.split(/\s+/) ?? [];
    expect(controlClasses).toContain("border-peri");
    expect(controlClasses).toContain("hover:border-peri-d");
    expect(controlClasses).toContain("hover:bg-muted");
    expect(controlClasses).toContain("hover:text-foreground");
    expect(controlClasses).not.toContain("border-border");
    expect(control?.className).toContain("focus-visible:outline-peri-d");
    expect(controlClasses).toContain("px-2.5");
    expect(controlClasses).toContain("max-[340px]:px-1.5");
    expect(controlClasses).toContain("sm:px-2.5");
    expect(controlClasses).not.toContain("px-1.5");
  } else {
    expect(backControls).toHaveLength(0);
  }

  const actionControls = actionSlot ? [...actionSlot.querySelectorAll("button")] : [];
  expect(actionControls).toHaveLength(1);
  expect(actionControls[0]?.textContent?.trim()).toBe("Sign out");
  expect(actionControls[0]?.className).toContain("h-8 bg-white");
  const actionClasses = actionControls[0]?.className?.split(/\s+/) ?? [];
  expect(actionClasses).toContain("px-2.5");
  expect(actionClasses).toContain("max-[340px]:px-1.5");
  expect(actionClasses).toContain("sm:px-2.5");
  expect(actionClasses).not.toContain("px-1.5");

  const labels = [...header.querySelectorAll("a, button")]
    .map((element) => element.textContent?.trim())
    .filter((label): label is string => Boolean(label));
  expect(labels).toEqual([
    "factrove",
    ...(back ? [back.label] : []),
    "Sign out",
  ]);

  expect(
    [...header.querySelectorAll("a")].filter(
      (anchor) => anchor.textContent?.trim() === "Docs"
    )
  ).toHaveLength(0);
  expect(
    [...header.querySelectorAll("a")].filter(
      (anchor) => anchor.textContent?.trim() === "Source code"
    )
  ).toHaveLength(0);
}
