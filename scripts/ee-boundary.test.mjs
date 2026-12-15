import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { repoRoot } from "./local-runtime.mjs";

const skipDirectories = new Set(["node_modules", "dist", ".next", "coverage"]);
const scannedExtensions = new Set([
  ".mjs",
  ".js",
  ".cjs",
  ".mts",
  ".cts",
  ".ts",
  ".tsx",
  ".json",
  ".yml",
  ".yaml",
]);
const dependencyFields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

// A module specifier whose path has an `ee` segment: "../ee", "../../ee/x", "…/ee/index.js".
// The segment must follow a slash and be the whole segment, so free/, committee and tree do not match.
const eeSpecifier = String.raw`["'][^"'\n]*\/ee(?:\/[^"'\n]*)?["']`;
const eeImportPatterns = [
  new RegExp(String.raw`\bfrom\s*${eeSpecifier}`), // import … from, export … from
  new RegExp(String.raw`\bimport\s*${eeSpecifier}`), // side-effect import
  new RegExp(String.raw`\bimport\s*\(\s*${eeSpecifier}`),
  new RegExp(String.raw`\brequire\s*\(\s*${eeSpecifier}`),
];

export function referencesEeSource(text) {
  return /@factrove\/ee-/.test(text) || eeImportPatterns.some((pattern) => pattern.test(text));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function importsPackage(text, name) {
  const quoted = String.raw`["']${escapeRegExp(name)}(?:\/[^"']*)?["']`;
  return [
    new RegExp(String.raw`\bfrom\s*${quoted}`),
    new RegExp(String.raw`\bimport\s*${quoted}`),
    new RegExp(String.raw`\bimport\s*\(\s*${quoted}`),
    new RegExp(String.raw`\brequire\s*\(\s*${quoted}`),
  ].some((pattern) => pattern.test(text));
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function dependencyNames(manifest) {
  const names = [];
  for (const field of dependencyFields) {
    names.push(...Object.keys(manifest[field] ?? {}));
  }
  return names;
}

// A name that core's own manifests also declare (for example @nestjs/common or zod) is shared:
// ee resolves it from the API's node_modules and does not bring its own copy. Only the rest is ee-only.
export function eeOnlyNames(eeNames, coreNames) {
  return [...new Set(eeNames)].filter((name) => !name.startsWith("@factrove/") && !coreNames.has(name));
}

function coreDependencyNames() {
  const names = new Set(dependencyNames(readJson(join(repoRoot, "package.json"))));
  for (const area of ["apps", "packages"]) {
    for (const entry of readdirSync(join(repoRoot, area))) {
      const path = join(repoRoot, area, entry, "package.json");
      if (!existsSync(path)) {
        continue;
      }
      for (const name of dependencyNames(readJson(path))) {
        names.add(name);
      }
    }
  }
  return names;
}

function eeOnlyDependencies() {
  const names = [];
  for (const area of ["api", "web"]) {
    const path = join(repoRoot, "ee", area, "package.json");
    if (!existsSync(path)) {
      continue;
    }
    names.push(...dependencyNames(readJson(path)));
  }
  return eeOnlyNames(names, coreDependencyNames());
}

describe("ee boundary", () => {
  it("keeps ee out of the pnpm workspace", () => {
    const workspace = readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8");
    assert.doesNotMatch(workspace, /^\s*-\s*ee/m);
  });

  it("matches ee import styles and ignores look-alike names", () => {
    const positive = [
      'import x from "../ee/api/x";',
      "import x from '../../ee/index.js';",
      'export { x } from "../ee/x";',
      'export * from "../../ee";',
      'import("../ee/x.js")',
      'import( "../ee" )',
      'require("../ee/x")',
      'require("../../ee")',
      'const m = require("../../ee/index.js");',
      'import "../ee/side-effect";',
      'import {\n  a,\n} from\n  "../ee/x";',
      'import x from "@factrove/ee-api";',
    ];
    const negative = [
      'import x from "../free/x";',
      'import x from "../free";',
      'import x from "../committee/x";',
      'import x from "../tree/ee-ish";',
      'require("../committee")',
      'import("../tree")',
      'import x from "../eel/x";',
      'import x from "./feed";',
      'const text = "see ../ee in docs";',
    ];
    for (const sample of positive) {
      assert.equal(referencesEeSource(sample), true, sample);
    }
    for (const sample of negative) {
      assert.equal(referencesEeSource(sample), false, sample);
    }
  });

  it("matches package imports by exact name", () => {
    const positive = [
      'import x from "pkg";',
      'import x from "pkg/sub";',
      'export * from "@scope/pkg/sub";',
      'require("pkg")',
      'import("pkg/x")',
    ];
    const negative = ['import x from "pkg-other";', 'import x from "other/pkg";', 'require("mypkg")'];
    for (const sample of positive) {
      const name = sample.includes("@scope/pkg") ? "@scope/pkg" : "pkg";
      assert.equal(importsPackage(sample, name), true, sample);
    }
    for (const sample of negative) {
      assert.equal(importsPackage(sample, "pkg"), false, sample);
    }
  });

  it("treats names core also declares as shared and keeps the rest ee-only", () => {
    const core = new Set(["@nestjs/common", "zod", "@prisma/client"]);
    assert.deepEqual(
      eeOnlyNames(["@nestjs/common", "zod", "ee-only-sdk", "@factrove/api", "ee-only-sdk", "@prisma/client"], core),
      ["ee-only-sdk"],
    );
    assert.deepEqual(eeOnlyNames([], core), []);
  });

  it("does not let core depend on or import ee packages and ee-only dependencies", () => {
    const eeOnly = eeOnlyDependencies();
    const hits = [];
    for (const name of ["apps", "packages", "scripts"]) {
      walk(join(repoRoot, name), hits, eeOnly);
    }
    assert.deepEqual(hits, []);
  });
});

function walk(directory, hits, eeOnly) {
  for (const name of readdirSync(directory)) {
    if (skipDirectories.has(name)) {
      continue;
    }
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      walk(path, hits, eeOnly);
      continue;
    }
    const rel = relative(repoRoot, path);
    if (rel === "scripts/ee-boundary.test.mjs") {
      continue;
    }
    const extension = path.slice(path.lastIndexOf("."));
    if (!scannedExtensions.has(extension)) {
      continue;
    }
    const text = readFileSync(path, "utf8");
    if (referencesEeSource(text) || eeOnly.some((dependency) => importsPackage(text, dependency))) {
      hits.push(rel);
    }
    if (name === "package.json") {
      const declared = dependencyNames(JSON.parse(text));
      if (declared.some((dependency) => eeOnly.includes(dependency))) {
        hits.push(`${rel} (dependency)`);
      }
    }
  }
}
