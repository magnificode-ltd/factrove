import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const screenshotDir = process.env.FACTROVE_SCREENSHOT_DIR;

describe("sharing audience in a browser", () => {
  let browser: Browser;
  let vite: ViteDevServer;
  let pageOrigin: string;

  beforeAll(async () => {
    vite = await createViteServer({
      configFile: false,
      root: fileURLToPath(new URL("./browser", import.meta.url)),
      server: { host: "127.0.0.1", port: 0, strictPort: false },
      css: { postcss: fileURLToPath(new URL("../postcss.config.mjs", import.meta.url)) },
      resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
      esbuild: { jsx: "automatic" },
      define: {
        "process.env.NEXT_PUBLIC_API_URL": JSON.stringify("http://localhost:3001"),
        "process.env.NODE_ENV": JSON.stringify("test")
      }
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("Sharing audience harness did not start");
    }
    pageOrigin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
  });

  async function openPage(path: string, width: number, height = 700): Promise<Page> {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${pageOrigin}/${path}`);
    await page.getByTestId("artifact-access").first().waitFor({ timeout: 10_000 });
    return page;
  }

  for (const width of [1280, 320]) {
    for (const view of ["library", "viewer"]) {
      it(`goes public and back from the keyboard in the ${view} at ${width}px`, async () => {
        const page = await openPage(`share-audience.html?view=${view}`, width);
        try {
          const share = page.getByRole("button", { name: "Share", exact: true }).first();
          const badge = page.getByTestId("artifact-access").first();
          const popover = page.getByRole("region", { name: "Sharing" });
          const privateOption = popover.getByRole("radio", { name: "Private" });
          const organizationOption = popover.getByRole("radio", { name: "Organization" });
          const publicLink = popover.getByRole("switch", { name: "Public link" });

          await share.focus();
          await page.keyboard.press("Enter");
          await popover.waitFor();
          await expectFocused(privateOption);
          await page.keyboard.press("ArrowDown");
          await expectFocused(organizationOption);
          await page.keyboard.press("ArrowUp");
          await expectFocused(privateOption);
          await page.keyboard.press("Tab");
          await expectFocused(popover.getByRole("button", { name: "About Private" }));
          await expect.poll(() => page.getByRole("tooltip").textContent()).toContain("Only you can open this");
          await page.keyboard.press("Tab");
          await expectFocused(popover.getByRole("button", { name: "About Organization" }));
          await page.keyboard.press("Tab");
          await expectFocused(publicLink);
          expect(await writes(page)).toEqual([]);
          await expectInside(page, popover, width);
          await saveShot(page, `${view}-${width}-private.png`);

          await page.keyboard.press("Space");
          await popover.getByTestId("share-url").waitFor();
          await expectFocused(publicLink);
          expect(await writes(page)).toEqual(["POST"]);
          expect(await badge.innerText()).toBe("Public link");
          await expectInside(page, popover, width);
          await saveShot(page, `${view}-${width}-public.png`);

          await page.keyboard.press("Escape");
          await popover.waitFor({ state: "hidden" });
          const sharing = page.getByRole("button", { name: "Sharing", exact: true });
          await expectFocused(sharing);
          expect(await badge.evaluate((element) => element.tagName)).toBe("SPAN");

          await badge.hover();
          const badgeTip = page.getByRole("tooltip");
          await expect.poll(() => badgeTip.textContent()).toContain("Only you or anyone with the direct link can open it.");
          await saveShot(page, `${view}-${width}-badge-help.png`);
          // In steps, because Radix closes on a move after the one that leaves the badge.
          await page.mouse.move(0, 0, { steps: 5 });
          await expect.poll(() => badgeTip.count()).toBe(0);

          await sharing.click();
          await popover.waitFor();
          await popover.getByTestId("share-url").waitFor();
          // The controls ignore input until the current link has been read again.
          await expect.poll(() => publicLink.getAttribute("aria-disabled")).toBeNull();
          await publicLink.focus();
          await publicLink.press("Enter");
          await popover.getByTestId("share-url").waitFor({ state: "hidden" });
          await expectFocused(publicLink);
          expect(await writes(page)).toEqual(["POST", "DELETE"]);
          expect(await badge.innerText()).toBe("Private");

          await privateOption.focus();
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("Space");
          await expect.poll(() => badge.innerText()).toBe("Organization shared");
          await expect.poll(() => organizationOption.getAttribute("aria-checked")).toBe("true");
          await expectFocused(organizationOption);
          await expectInside(page, popover, width);
          await saveShot(page, `${view}-${width}-organization.png`);

          await publicLink.click();
          await expect.poll(() => badge.innerText()).toBe("Organization + public link");
          await expect.poll(() => publicLink.getAttribute("aria-disabled")).toBeNull();
          await privateOption.click();
          await expect.poll(() => badge.innerText()).toBe("Public link");
          await expect.poll(() => publicLink.getAttribute("aria-disabled")).toBeNull();
          expect(await privateOption.innerText()).toContain("plus anyone with the public link");
          expect(await popover.getByTestId("share-url").count()).toBe(1);
          await expectInside(page, popover, width);
          await saveShot(page, `${view}-${width}-private-link.png`);

          const help = popover.getByRole("button", { name: "About Organization" });
          await help.click();
          const tip = page.getByRole("tooltip");
          await expect.poll(() => tip.textContent()).toContain("members of Local Organization");
          await saveShot(page, `${view}-${width}-help.png`);
          await page.keyboard.press("Escape");
          await expect.poll(() => tip.count()).toBe(0);
          expect(await popover.isVisible()).toBe(true);
        } finally {
          await page.close();
        }
      }, 45_000);
    }
  }

  it("shows the whole panel without scrolling for a row anywhere on the page", async () => {
    for (const offset of [0, 90, 180, 250, 330, 410, 490, 560]) {
      const page = await openPage("share-audience.html", 1280, 720);
      try {
        await page.locator("main").evaluate((element, padding) => {
          element.style.paddingTop = `${padding}px`;
        }, offset);
        const share = page.getByRole("button", { name: "Share", exact: true }).first();
        await share.click();
        const popover = page.getByRole("region", { name: "Sharing" });
        await popover.waitFor();
        const option = popover.getByRole("radio", { name: "Private" });
        await expectWholePanel(popover, `${offset} private`);
        const start = (await option.boundingBox())!;

        await popover.getByRole("switch", { name: "Public link" }).click();
        await popover.getByTestId("share-url").waitFor();
        await expectWholePanel(popover, `${offset} public`);
        await expectUnmoved(option, start, offset);
        await saveShot(page, `row-${offset}-public.png`);

        await popover.getByRole("button", { name: "Add password" }).click();
        await popover.locator('input[name="share-password"]').waitFor();
        await expectWholePanel(popover, `${offset} password form`);
        await saveShot(page, `row-${offset}-form.png`);
        await popover.locator('input[name="share-password"]').fill("short");
        await popover.getByRole("button", { name: "Set password" }).click();
        await popover.getByRole("alert").waitFor();
        await expectWholePanel(popover, `${offset} password error`);

        await popover.locator('input[name="share-password"]').fill("correct horse 42");
        await popover.getByRole("button", { name: "Set password" }).click();
        await popover.getByRole("button", { name: "Change password" }).waitFor();
        await expectWholePanel(popover, `${offset} protected`);
        await saveShot(page, `row-${offset}-protected.png`);

        await popover.getByRole("button", { name: "Change password" }).click();
        await popover.locator('input[name="share-password"]').waitFor();
        await expectWholePanel(popover, `${offset} change form`);
      } finally {
        await page.close();
      }
    }
  }, 90_000);

  it("makes an organization row private from its menu", async () => {
    const page = await openPage("share-audience.html", 1280);
    try {
      const row = page.locator("li").nth(1);
      await row.getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: "Make private" }).click();
      const dialog = page.getByRole("dialog", { name: "Make private" });
      await dialog.waitFor();
      expect(await dialog.innerText()).toContain("Members of Local Organization will no longer be able to open it.");
      await expectFocused(dialog.getByRole("button", { name: "Cancel" }));
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await expectFocused(row.getByRole("button", { name: "More actions" }));

      await page.keyboard.press("Enter");
      await page.getByRole("menuitem", { name: "Make private" }).click();
      await dialog.waitFor();
      await saveShot(page, "make-private-dialog.png");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      await expectFocused(row.getByTestId("artifact-access"));
      expect(await row.getByTestId("artifact-access").innerText()).toBe("Private");
      await row.getByRole("button", { name: "More actions" }).click();
      expect(await page.getByRole("menuitem", { name: "Make private" }).count()).toBe(0);
      expect(await page.getByRole("menuitem", { name: "Share with Local Organization" }).count()).toBe(1);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("keeps the options in place when the panel grows for a row halfway down the page", async () => {
    const page = await openPage("share-audience.html", 1280);
    try {
      await page.locator("main").evaluate((element) => {
        element.style.paddingTop = "380px";
      });
      await page.getByRole("button", { name: "Share", exact: true }).first().click();
      const popover = page.getByRole("region", { name: "Sharing" });
      const top = page.getByRole("button", { name: "Share", exact: true }).first();
      const rowTop = (await top.boundingBox())!.y;
      expect((await popover.boundingBox())!.y).toBeLessThan(rowTop);

      await popover.getByRole("switch", { name: "Public link" }).click();
      await popover.getByTestId("share-url").waitFor();
      expect((await popover.boundingBox())!.y).toBeLessThan(rowTop);
      expect(await popover.evaluate((element) => element.scrollTop)).toBe(0);

      // A pointer click at the switch's position, without Playwright scrolling it into view first.
      const box = (await popover.getByRole("switch", { name: "Public link" }).boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await popover.getByTestId("share-url").waitFor({ state: "hidden" });
      expect(await writes(page)).toEqual(["POST", "DELETE"]);
    } finally {
      await page.close();
    }
  }, 30_000);
});

async function writes(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as Window & { __shareWrites?: string[] }).__shareWrites ?? []);
}

async function expectFocused(locator: Locator): Promise<void> {
  await expect.poll(() => locator.evaluate((element) => element === document.activeElement)).toBe(true);
}

async function expectInside(page: Page, popover: Locator, width: number): Promise<void> {
  const box = await popover.boundingBox();
  expect(box).toBeTruthy();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(width);
  expect(await popover.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
}

async function expectWholePanel(popover: Locator, state: string): Promise<void> {
  await expect
    .poll(
      () =>
        popover.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return {
            scrolls: element.scrollHeight > element.clientHeight,
            outside: box.top < 0 || box.left < 0 || box.bottom > window.innerHeight || box.right > window.innerWidth
          };
        }),
      { message: state }
    )
    .toEqual({ scrolls: false, outside: false });
}

async function expectUnmoved(option: Locator, start: { x: number; y: number }, offset: number): Promise<void> {
  const box = (await option.boundingBox())!;
  expect(Math.abs(box.x - start.x), `${offset} moved sideways`).toBeLessThanOrEqual(1);
  expect(Math.abs(box.y - start.y), `${offset} moved`).toBeLessThanOrEqual(1);
}

async function saveShot(page: Page, name: string): Promise<void> {
  if (!screenshotDir) {
    return;
  }
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: `${screenshotDir}/${name}` });
}
