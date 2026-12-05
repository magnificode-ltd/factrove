import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The compiled entry and the published bundle each sit one directory under their package.json.
const manifestPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");

export function cliPackageVersion(): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unreadable";
    throw new Error(`Could not read the CLI package version from ${manifestPath}. ${detail}`);
  }
  if (!isPackageVersion(parsed)) {
    throw new Error(`CLI package.json at ${manifestPath} is missing a version.`);
  }
  return parsed.version;
}

function isPackageVersion(value: unknown): value is { version: string } {
  if (typeof value !== "object" || value === null || !("version" in value)) {
    return false;
  }
  const version = value.version;
  return typeof version === "string" && version.length > 0 && !version.includes("\n") && !version.includes("\r");
}
