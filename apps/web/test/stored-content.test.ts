import { describe, expect, it } from "vitest";
import { downloadFilename, storedContentUrl } from "../src/viewer/stored-content";

const grant = "v2.grant-secret.sig";
const markdownUrl = `http://localhost:3001/api/v1/artifacts/id/content?access=${encodeURIComponent(grant)}&format=html`;
const htmlUrl = `http://localhost:3001/api/v1/artifacts/id/content?access=${encodeURIComponent(grant)}`;

describe("stored content URLs", () => {
  it("opens stored markdown without presentation and keeps the access grant unchanged", () => {
    const raw = storedContentUrl(`${markdownUrl}&presentation=viewer#section`, "markdown");
    expect(raw).toBe(`http://localhost:3001/api/v1/artifacts/id/content?access=${encodeURIComponent(grant)}&format=markdown`);
    expect(raw).not.toContain("presentation");
    expect(raw).not.toContain("#");
    expect(raw).toContain(encodeURIComponent(grant));
  });

  it("downloads stored HTML by omitting format so the response is not a conversion", () => {
    const file = storedContentUrl(`${htmlUrl}&format=markdown&presentation=viewer`, "html");
    expect(file).toBe(htmlUrl);
    expect(file).not.toContain("format=");
    expect(file).not.toContain("presentation");
  });

  it("keeps an already-encoded access value byte for byte", () => {
    const encoded = "v2.abc%2Bdef.sig";
    const url = `http://localhost:3001/api/v1/artifacts/id/content?access=${encoded}&format=html`;
    expect(storedContentUrl(url, "markdown")).toBe(
      `http://localhost:3001/api/v1/artifacts/id/content?access=${encoded}&format=markdown`
    );
  });

  it("uses the public filename and rejects a path", () => {
    const id = "123e4567-e89b-42d3-a456-426614174000";
    expect(downloadFilename(`${id}.md`, id, "markdown")).toBe(`${id}.md`);
    expect(downloadFilename("../secret.md", id, "markdown")).toBe(`${id}.md`);
    expect(downloadFilename(undefined, id, "html")).toBe(`${id}.html`);
  });
});
