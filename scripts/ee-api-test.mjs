// Type-checks and tests ee/api. ee/api is not a workspace package, so this links the packages it
// shares with the core API into ee/api/node_modules, the same layout the API image uses:
// @factrove/api points at apps/api, and every other shared package at the copy apps/api uses.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { repoRoot } from "./local-runtime.mjs";

const eeApi = join(repoRoot, "ee", "api");
const apiRoot = join(repoRoot, "apps", "api");
const shared = ["@factrove/contracts", "@nestjs/common", "@nestjs/core", "@nestjs/testing", "@prisma/client", "reflect-metadata", "zod"];

// Creates one directory level at a time under the checkout, and refuses any level that is a link, so
// nothing outside the checkout is created or changed.
function ensureRealDirectory(path) {
  const parts = relative(repoRoot, path).split(sep);
  let current = repoRoot;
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

function link(name, target) {
  const path = join(eeApi, "node_modules", name);
  ensureRealDirectory(dirname(path));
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

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function run(command, args, cwd = repoRoot) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: process.env });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

link("@factrove/api", apiRoot);
for (const name of shared) {
  link(name, join(apiRoot, "node_modules", name));
}

run("pnpm", ["--filter", "@factrove/api...", "build"]);
run(join(repoRoot, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.json", "--noEmit"], eeApi);
run(join(repoRoot, "node_modules", ".bin", "vitest"), ["run", "--config", "vitest.config.ts"], eeApi);
