import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { linkInto } from "./ee-api-links.mjs";

describe("ee api links", () => {
  let base;
  let root;
  let outside;
  let target;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "ee-links-"));
    root = join(base, "root");
    outside = join(base, "outside");
    mkdirSync(join(root, "ee", "api"), { recursive: true });
    mkdirSync(outside);
    target = join(root, "target");
    mkdirSync(target);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it("creates directories one level at a time and links", () => {
    const path = join(root, "ee", "api", "node_modules", "@scope", "pkg");
    linkInto(root, path, target);
    assert.equal(lstatSync(path).isSymbolicLink(), true);
    assert.equal(readlinkSync(path), "../../../../target");
  });

  it("refuses a linked ancestor and creates nothing outside the root", () => {
    for (const linked of [join(root, "ee"), join(root, "ee", "api"), join(root, "ee", "api", "node_modules")]) {
      rmSync(join(root, "ee"), { recursive: true, force: true });
      mkdirSync(join(root, "ee", "api"), { recursive: true });
      rmSync(linked, { recursive: true, force: true });
      symlinkSync(outside, linked, "dir");
      assert.throws(() => linkInto(root, join(root, "ee", "api", "node_modules", "pkg"), target), /linked directory/);
      assert.deepEqual(existsSync(join(outside, "node_modules")) || existsSync(join(outside, "pkg")), false);
    }
  });

  it("never replaces a real file or directory", () => {
    const path = join(root, "ee", "api", "node_modules", "pkg");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "keep.txt"), "keep");
    assert.throws(() => linkInto(root, path, target), /real path/);
    assert.equal(readFileSync(join(path, "keep.txt"), "utf8"), "keep");
  });

  it("reuses a matching link and replaces a stale one", () => {
    const path = join(root, "ee", "api", "node_modules", "pkg");
    linkInto(root, path, target);
    linkInto(root, path, target);
    const other = join(root, "other");
    mkdirSync(other);
    linkInto(root, path, other);
    assert.equal(readlinkSync(path), "../../../other");
    assert.equal(existsSync(target), true);
  });
});
