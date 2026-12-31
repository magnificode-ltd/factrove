import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { renderArtifactPdf } from "../src/rendering/artifact-pdf.js";

const execFileAsync = promisify(execFile);

const markdown = [
  "# Quality report",
  "",
  "Intro with **bold words**, *italic words*, `inline code`, escaped \\( \\) \\*, an entity &amp;, and [link text](https://example.com/page).",
  "",
  "- first bullet",
  "  - nested bullet",
  "",
  "1. ordered one",
  "2. ordered two",
  "",
  "> quoted text",
  "",
  "```ts",
  "const value = 1;",
  "```",
  "",
  "---",
  "",
  "| Name | Value |",
  "| --- | --- |",
  "| Alpha | 42 |",
  "| Beta | 7 |",
  "",
  "![Alt text](https://example.com/a.png)",
  "",
  "Footnote[^1]",
  "",
  "[^1]: Footnote text",
].join("\n");

async function extractPdfText(pdf: Buffer): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "factrove-pdf-test-"));
  try {
    const path = join(directory, "artifact.pdf");
    await writeFile(path, pdf);
    const { stdout } = await execFileAsync("pdftotext", ["-layout", path, "-"]);
    return stdout;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("artifact PDF Markdown rendering", () => {
  it("renders parsed Markdown blocks and inline formatting without raw syntax", async () => {
    const pdf = await renderArtifactPdf("Quality report", markdown);
    expect(pdf.subarray(0, 4).toString("ascii")).toBe("%PDF");

    const text = await extractPdfText(pdf);

    expect(text.split("Quality report").length - 1).toBe(1);
    expect(text).toContain("bold words");
    expect(text).toContain("italic words");
    expect(text).toContain("inline code");
    expect(text).toContain("link text");
    expect(text).toContain("first bullet");
    expect(text).toContain("nested bullet");
    expect(text).toContain("ordered one");
    expect(text).toContain("ordered two");
    expect(text).toContain("quoted text");
    expect(text).toContain("const value = 1;");
    expect(text).toContain("Name");
    expect(text).toContain("Value");
    expect(text).toContain("Alpha");
    expect(text).toContain("42");
    expect(text).toContain("Beta");
    expect(text).toContain("7");
    expect(text).toContain("[image: Alt text]");
    expect(text).toContain("Footnote text");
    expect(text).toMatch(/entity\s+&/);

    expect(text).not.toContain("|");
    expect(text).not.toContain("**");
    expect(text).not.toContain("\\(");
    expect(text).not.toContain("\\)");
    expect(text).not.toContain("| --- |");
    expect(text).not.toContain("---");
    expect(text).not.toContain("[^1]");
    expect(text.split(/\r?\n/).every((line) => !line.trimStart().startsWith("- "))).toBe(true);
  });
});
