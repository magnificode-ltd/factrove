import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const viewports = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 375, height: 812 },
  { name: "narrow", width: 320, height: 700 }
] as const;

describe("share password layout", () => {
  let browser: Browser;
  let vite: ViteDevServer;
  let pageOrigin: string;

  beforeAll(async () => {
    vite = await createViteServer({
      configFile: false,
      root: fileURLToPath(new URL("./browser", import.meta.url)),
      server: { host: "127.0.0.1", port: 0, strictPort: false },
      css: { postcss: fileURLToPath(new URL("../postcss.config.mjs", import.meta.url)) },
      resolve: {
        alias: {
          "@": fileURLToPath(new URL("../src", import.meta.url))
        }
      },
      esbuild: { jsx: "automatic" }
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("Share popover harness did not start");
    }
    pageOrigin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
  });

  it("lets protected copy use the row and keeps the buttons below it", async () => {
    for (const viewport of viewports) {
      const page = await openPopover(browser, pageOrigin, viewport);
      try {
        const copy = page.getByTestId("share-password-copy");
        const actions = page.getByTestId("share-password-actions");
        const copyBox = await copy.boundingBox();
        const actionsBox = await actions.boundingBox();
        if (!copyBox || !actionsBox) {
          throw new Error(`missing boxes at ${viewport.name}`);
        }

        expect(copyBox.width, viewport.name).toBeGreaterThan(160);
        expect(actionsBox.y, viewport.name).toBeGreaterThanOrEqual(copyBox.y + copyBox.height - 2);
        expect(actionsBox.x, viewport.name).toBeGreaterThanOrEqual(copyBox.x - 2);
        expect(await copy.innerText()).toContain("Visitors unlock it once per tab. Access lasts 15 minutes.");
        expect(await copyIsClipped(page), viewport.name).toBe(false);
        expect(overlaps(copyBox, actionsBox), viewport.name).toBe(false);
      } finally {
        await page.close();
      }
    }
  }, 30_000);

  it("keeps unlocked password actions on the same wrapping row at desktop width", async () => {
    const page = await openPopover(browser, pageOrigin, viewports[0], false);
    try {
      const layout = page.getByTestId("share-password-layout");
      const copy = page.getByTestId("share-password-copy");
      const actions = page.getByTestId("share-password-actions");
      const layoutClass = (await layout.getAttribute("class")) ?? "";
      expect(layoutClass).toContain("flex-wrap");
      expect(layoutClass).not.toContain("grid-cols-[auto_minmax(0,1fr)]");
      const copyBox = await copy.boundingBox();
      const actionsBox = await actions.boundingBox();
      if (!copyBox || !actionsBox) {
        throw new Error("missing unlocked boxes");
      }
      expect(actionsBox.y).toBeLessThan(copyBox.y + copyBox.height);
      expect(actionsBox.x).toBeGreaterThan(copyBox.x + copyBox.width - 8);
    } finally {
      await page.close();
    }
  }, 15_000);

  it("paints the library share popover above later row actions", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
    await page.emulateMedia({ reducedMotion: "reduce" });
    try {
      await page.goto(`${pageOrigin}/share-stack.html`);
      await page.getByRole("button", { name: "Sharing", exact: true }).first().click();
      const region = page.getByRole("region", { name: "Sharing" });
      await region.waitFor();
      const regionBox = await region.boundingBox();
      if (!regionBox) {
        throw new Error("share popover missing");
      }
      expect(await focusIsInside(page, "Sharing")).toBe(true);

      const covered = await coveredByPopover(page, regionBox, page.getByRole("button", { name: "Share", exact: true }));
      await coveredByPopover(page, regionBox, page.getByRole("button", { name: "More actions" }));
      expect(covered).toBeGreaterThan(0);

      await page.getByRole("button", { name: "Sharing", exact: true }).first().click();
      await region.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Sharing", exact: true }).first().click();
      await region.waitFor();

      await page.getByRole("button", { name: "Add password" }).click();
      await page.locator('input[name="share-password"]').waitFor();
      await page.keyboard.press("Escape");
      expect(await page.locator('input[name="share-password"]').count()).toBe(0);
      await region.waitFor();
      expect(await isFocused(page, page.getByRole("button", { name: "Add password" }))).toBe(true);

      await page.keyboard.press("Escape");
      await region.waitFor({ state: "hidden" });
      // Radix returns focus just after the panel is removed.
      await expect.poll(() => isFocused(page, page.getByRole("button", { name: "Sharing", exact: true }).first())).toBe(true);

      await page.getByRole("button", { name: "Sharing", exact: true }).first().click();
      await region.waitFor();
      await page.getByRole("heading", { name: "My artifacts" }).click();
      await region.waitFor({ state: "hidden" });

      await page.getByRole("button", { name: "More actions" }).first().click();
      const menu = page.getByRole("menu");
      await menu.waitFor();
      const menuBox = await menu.boundingBox();
      if (!menuBox) {
        throw new Error("row menu missing");
      }
      await coveredByPopover(page, menuBox, page.getByRole("button", { name: "Share", exact: true }));
      expect(await menu.evaluate((element) => element.closest(".ft-card"))).toBeNull();
      await menu.getByRole("menuitem", { name: "Rename" }).waitFor();
    } finally {
      await page.close();
    }
  }, 30_000);

  it("keeps the share popover inside the viewport when the row is at the bottom", async () => {
    const viewport = { width: 1280, height: 640 };
    const page = await browser.newPage({ viewport });
    await page.emulateMedia({ reducedMotion: "reduce" });
    try {
      await page.goto(`${pageOrigin}/share-stack.html`);
      const last = page.getByRole("button", { name: "Sharing", exact: true }).last();
      await last.evaluate((element) => element.scrollIntoView({ block: "end" }));
      await last.click();
      const region = page.getByRole("region", { name: "Sharing" });
      await region.waitFor();
      const box = await region.boundingBox();
      if (!box) {
        throw new Error("share popover missing");
      }
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
      await coveredByPopover(page, box, page.getByRole("button", { name: "Share", exact: true }));
    } finally {
      await page.close();
    }
  }, 30_000);
});

async function openPopover(
  browser: Browser,
  pageOrigin: string,
  viewport: { width: number; height: number },
  passwordProtected = true
): Promise<Page> {
  const page = await browser.newPage({ viewport });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const query = passwordProtected ? "" : "?password=off";
  await page.goto(`${pageOrigin}/share-popover.html${query}`);
  await page.getByRole("button", { name: /Sharing/ }).click();
  await page.getByRole("region", { name: "Sharing" }).waitFor();
  return page;
}

async function copyIsClipped(page: Page): Promise<boolean> {
  return page.getByTestId("share-password-copy").evaluate((element) => {
    return element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1;
  });
}

async function coveredByPopover(
  page: Page,
  popover: { x: number; y: number; width: number; height: number },
  targets: ReturnType<Page["getByRole"]>
): Promise<number> {
  const count = await targets.count();
  let overlapped = 0;
  for (let index = 0; index < count; index += 1) {
    const target = await targets.nth(index).boundingBox();
    if (!target) {
      continue;
    }
    const point = overlapCenter(popover, target);
    if (!point) {
      continue;
    }
    overlapped += 1;
    const inPopover = await page.evaluate(({ x, y }) => {
      const element = document.elementFromPoint(x, y);
      return Boolean(element?.closest('[aria-label="Sharing"], [role="menu"]'));
    }, point);
    expect(inPopover).toBe(true);
  }
  return overlapped;
}

async function isFocused(page: Page, locator: ReturnType<Page["getByRole"]>): Promise<boolean> {
  return locator.evaluate((element) => element === document.activeElement);
}

async function focusIsInside(page: Page, label: string): Promise<boolean> {
  return page.evaluate((name) => {
    const active = document.activeElement;
    return Boolean(active?.closest(`[aria-label="${name}"]`));
  }, label);
}

function overlapCenter(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): { x: number; y: number } | null {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right - left < 4 || bottom - top < 4) {
    return null;
  }
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

function overlaps(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}
