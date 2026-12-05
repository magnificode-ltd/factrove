import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertContentMatchesExtension, MAX_UPLOAD_BYTES, readUploadFile } from "../src/upload-file.service.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("upload file validation", () => {
  it("reads a regular HTML file and keeps its basename", async () => {
    const directory = await makeTemp();
    const nested = join(directory, "reports");
    await mkdir(nested);
    const source = join(nested, "my report.HTML");
    const contents = Uint8Array.from([0x3c, 0x70, 0x3e, 0xff, 0x3c, 0x2f, 0x70, 0x3e]);
    await writeFile(source, contents);

    const upload = await readUploadFile(source);

    expect(upload.filename).toBe("my report.HTML");
    expect(upload.bytes).toEqual(contents);
  });

  it("follows a symlink and uses the link basename", async () => {
    const directory = await makeTemp();
    const target = join(directory, "target.html");
    const link = join(directory, "linked.htm");
    await writeFile(target, "<p>linked</p>");
    await symlink(target, link);

    const upload = await readUploadFile(link);

    expect(upload.filename).toBe("linked.htm");
    expect(Buffer.from(upload.bytes).toString("utf8")).toBe("<p>linked</p>");
  });

  it("accepts a file at the 10 MiB limit and rejects a larger one before reading it all into an upload", async () => {
    const directory = await makeTemp();
    const exact = join(directory, "exact.html");
    const oversize = join(directory, "oversize.html");
    await writeFile(exact, Buffer.alloc(MAX_UPLOAD_BYTES, 0x61));
    await writeFile(oversize, Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0x61));

    await expect(readUploadFile(exact)).resolves.toMatchObject({ filename: "exact.html" });
    await expect(readUploadFile(oversize)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "The file exceeds the 10 MiB limit.",
    });
  });

  it("reports missing files, directories, empty files, and unsupported extensions", async () => {
    const directory = await makeTemp();
    const empty = join(directory, "empty.html");
    const text = join(directory, "notes.txt");
    await writeFile(empty, "");
    await writeFile(text, "<p>nope</p>");

    await expect(readUploadFile(join(directory, "missing.html"))).rejects.toMatchObject({
      code: "FILE_NOT_FOUND",
      message: `No such file: ${resolve(directory, "missing.html")}`,
    });
    await expect(readUploadFile(directory)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: `Path is a directory: ${directory}`,
    });
    await expect(readUploadFile(empty)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "The file is empty.",
    });
    await expect(readUploadFile(text)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "Only .html, .htm, .md, and .markdown files are supported.",
    });
  });

  it("rejects content that does not match the extension unless the caller skips the check", async () => {
    const htmlDocument = new TextEncoder().encode("\uFEFF  <!DOCTYPE HTML><html><body>hi</body></html>");
    const markdown = new TextEncoder().encode("# Notes\n\n<https://example.com>\n");
    const taglessHtml = new TextEncoder().encode("# Notes\n");
    expect(() => assertContentMatchesExtension({ filename: "notes.md", bytes: htmlDocument })).toThrow(
      /does not match the \.md extension/,
    );
    expect(() => assertContentMatchesExtension({ filename: "notes.markdown", bytes: htmlDocument })).toThrow(
      /Rename the file to \.html/,
    );
    expect(() => assertContentMatchesExtension({ filename: "notes.md", bytes: markdown })).not.toThrow();
    expect(() => assertContentMatchesExtension({ filename: "notes.html", bytes: taglessHtml })).toThrow(
      /does not contain any HTML tags/,
    );
    expect(() => assertContentMatchesExtension({ filename: "notes.htm", bytes: new TextEncoder().encode("<p>Hi</p>") })).not.toThrow();
    const invalid = Uint8Array.from([0xff, 0xfe, 0x00]);
    expect(() => assertContentMatchesExtension({ filename: "notes.md", bytes: invalid })).not.toThrow();
  });

  it("reads markdown extensions", async () => {
    const directory = await makeTemp();
    await writeFile(join(directory, "notes.md"), "# Hi\n");
    await writeFile(join(directory, "spec.markdown"), "# Spec\n");
    await expect(readUploadFile(join(directory, "notes.md"))).resolves.toMatchObject({ filename: "notes.md" });
    await expect(readUploadFile(join(directory, "spec.markdown"))).resolves.toMatchObject({ filename: "spec.markdown" });
  });

  it("resolves a relative path from the process directory and ignores INIT_CWD", async () => {
    const directory = await makeTemp();
    const other = await makeTemp();
    await writeFile(join(directory, "note.html"), "<p>here</p>");
    const previous = process.env.INIT_CWD;
    process.env.INIT_CWD = directory;
    try {
      const upload = await readUploadFile("./note.html", directory);
      expect(upload.filename).toBe("note.html");
      expect(Buffer.from(upload.bytes).toString("utf8")).toBe("<p>here</p>");

      await expect(readUploadFile("missing.html", directory)).rejects.toMatchObject({
        code: "FILE_NOT_FOUND",
        message: `No such file: ${resolve(directory, "missing.html")}`,
      });
      await expect(readUploadFile("./note.html", other)).rejects.toMatchObject({
        code: "FILE_NOT_FOUND",
        message: `No such file: ${resolve(other, "note.html")}`,
      });
    } finally {
      if (previous === undefined) {
        delete process.env.INIT_CWD;
      } else {
        process.env.INIT_CWD = previous;
      }
    }
  });
});

async function makeTemp(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "factrove-cli-"));
  directories.push(directory);
  return directory;
}
