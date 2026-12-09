import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WEB_ORIGIN,
  OG_IMAGE_ALT,
  OG_IMAGE_HEIGHT,
  OG_IMAGE_WIDTH,
  SITE_DESCRIPTION,
  SITE_TITLE,
  ogImageUrl,
  shareMetadata,
  siteMetadata,
  webOrigin,
} from "../src/site-metadata";

afterEach(() => {
  delete process.env.WEB_ORIGIN;
  vi.restoreAllMocks();
});

describe("site metadata", () => {
  it("uses the README positioning and stays short", () => {
    const readme = readFileSync(fileURLToPath(new URL("../../../README.md", import.meta.url)), "utf8");
    expect(readme).toContain(SITE_DESCRIPTION);
    expect(SITE_DESCRIPTION.length).toBeLessThanOrEqual(120);
    expect(SITE_DESCRIPTION).not.toMatch(/local html/i);
    expect(SITE_TITLE).toBe("Factrove");
    const layout = readFileSync(fileURLToPath(new URL("../src/app/layout.tsx", import.meta.url)), "utf8");
    expect(layout).toContain("siteMetadata()");
    expect(layout).not.toContain("Local HTML artifact library");
  });

  it("builds an absolute image URL from WEB_ORIGIN", () => {
    expect(webOrigin({})).toBe(DEFAULT_WEB_ORIGIN);
    expect(ogImageUrl({ WEB_ORIGIN: "https://library.example.com/" })).toBe("https://library.example.com/og.png");
    const metadata = siteMetadata({ WEB_ORIGIN: "https://library.example.com" });
    expect(metadata.metadataBase?.toString()).toBe("https://library.example.com/");
    expect(metadata.description).toBe(SITE_DESCRIPTION);
    expect(metadata.openGraph).toMatchObject({
      title: SITE_TITLE,
      description: SITE_DESCRIPTION,
      images: [
        {
          url: "https://library.example.com/og.png",
          width: OG_IMAGE_WIDTH,
          height: OG_IMAGE_HEIGHT,
          alt: OG_IMAGE_ALT,
        },
      ],
    });
    expect(metadata.twitter).toMatchObject({
      card: "summary_large_image",
      images: [expect.objectContaining({ url: "https://library.example.com/og.png" })],
    });
    expect(JSON.stringify(metadata)).not.toContain("factrove.app");
  });

  it("falls back when WEB_ORIGIN is missing or not an origin", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(ogImageUrl({ WEB_ORIGIN: "https://library.example.com/library" })).toBe(`${DEFAULT_WEB_ORIGIN}/og.png`);
    expect(ogImageUrl({ WEB_ORIGIN: "not a url" })).toBe(`${DEFAULT_WEB_ORIGIN}/og.png`);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(ogImageUrl({ WEB_ORIGIN: "  " })).toBe(`${DEFAULT_WEB_ORIGIN}/og.png`);
  });

  it("serves a 1200 by 630 PNG", () => {
    const png = readFileSync(fileURLToPath(new URL("../public/og.png", import.meta.url)));
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(630);
  });
});

describe("share metadata", () => {
  it("keeps the share title and robots rules and falls back to the site image", () => {
    const metadata = shareMetadata({ WEB_ORIGIN: "https://library.example.com" });
    expect(metadata.title).toBe("Shared artifact");
    expect(metadata.referrer).toBe("no-referrer");
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.description).toBe(SITE_DESCRIPTION);
    expect(metadata.openGraph).toMatchObject({
      title: "Shared artifact",
      images: [{ url: "https://library.example.com/og.png", width: 1200, height: 630, alt: OG_IMAGE_ALT }],
    });
    expect(metadata.twitter).toMatchObject({
      card: "summary_large_image",
      images: [expect.objectContaining({ url: "https://library.example.com/og.png" })],
    });
    const page = readFileSync(fileURLToPath(new URL("../src/app/share/[id]/[token]/page.tsx", import.meta.url)), "utf8");
    expect(page).toContain("shareMetadata()");
    expect(page).toContain("PublicShareLoader");
  });
});
