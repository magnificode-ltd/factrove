import { describe, expect, it } from "vitest";
import { HTML_FRAME_SANDBOX, MARKDOWN_FRAME_SANDBOX, viewerContentUrl } from "../src/components/artifact-frame";

describe("viewerContentUrl", () => {
  it("appends the viewer presentation without rewriting the grant", () => {
    const grant = "v2.abc+def/ghi=.sig";
    const contentUrl = `http://localhost:3001/api/v1/artifacts/id/content?access=${encodeURIComponent(grant)}&format=html`;
    const framed = viewerContentUrl(contentUrl);
    expect(framed.startsWith("http://localhost:3001/api/v1/artifacts/id/content?access=")).toBe(true);
    expect(framed).toContain(`access=${encodeURIComponent(grant)}`);
    expect(framed).toContain("format=html");
    expect(framed.endsWith("&presentation=viewer")).toBe(true);
  });
});

describe("frame sandbox", () => {
  it("keeps HTML popups inside the sandbox and lets Markdown popups leave it", () => {
    expect(HTML_FRAME_SANDBOX).toBe("allow-scripts allow-popups");
    expect(MARKDOWN_FRAME_SANDBOX).toBe("allow-popups allow-popups-to-escape-sandbox");
    expect(HTML_FRAME_SANDBOX).not.toContain("allow-popups-to-escape-sandbox");
    expect(HTML_FRAME_SANDBOX).not.toContain("allow-same-origin");
    expect(HTML_FRAME_SANDBOX).not.toContain("allow-top-navigation");
    expect(MARKDOWN_FRAME_SANDBOX).not.toContain("allow-scripts");
    expect(MARKDOWN_FRAME_SANDBOX).not.toContain("allow-same-origin");
    expect(MARKDOWN_FRAME_SANDBOX).not.toContain("allow-top-navigation");
  });
});
