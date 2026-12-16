// Link helpers for scripts/ee-api-test.mjs. Every directory between the root and a link must be a real
// directory, and a real file or directory is never replaced, so nothing outside the root is touched.
import { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

export function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

// Creates one directory level at a time under root, and refuses any level that is a link.
export function ensureRealDirectory(root, path) {
  const parts = relative(root, path).split(sep);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    if (isLink(current)) {
      throw new Error("Refusing to use a linked directory: " + current);
    }
    if (!existsSync(current)) {
      mkdirSync(current);
    }
  }
}

// Points path at target (relative link). Reuses a matching link, replaces a stale link, and refuses a real path.
export function linkInto(root, path, target) {
  ensureRealDirectory(root, dirname(path));
  const wanted = relative(dirname(path), target);
  if (isLink(path)) {
    if (readlinkSync(path) === wanted) {
      return;
    }
    unlinkSync(path);
  } else if (existsSync(path)) {
    throw new Error("Refusing to replace a real path: " + path);
  }
  symlinkSync(wanted, path, "dir");
}
