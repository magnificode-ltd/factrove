import { FactroveApiError } from "@factrove/api-client";
import {
  ARTIFACT_FOLDER_MESSAGE,
  FOLDER_CYCLE_MESSAGE,
  FOLDER_DEPTH_MESSAGE,
  FOLDER_LIMIT_MESSAGE,
  FOLDER_NAME_TAKEN_MESSAGE,
  FOLDER_NOT_EMPTY_MESSAGE,
  FOLDER_NOT_FOUND_MESSAGE,
  FOLDER_PARENT_MESSAGE,
} from "@factrove/contracts";
import { describe, expect, it } from "vitest";
import { formatFailure } from "../src/cli-error.js";

describe("folder API error mapping", () => {
  it("tells the caller to empty a folder before deleting it", () => {
    expect(text(409, "FOLDER_NOT_EMPTY", FOLDER_NOT_EMPTY_MESSAGE)).toBe(
      "FOLDER_NOT_EMPTY: This folder is not empty. Empty it first, then delete it.\n",
    );
  });

  it("maps depth, cycle, and the folder cap", () => {
    expect(text(400, "INVALID_REQUEST", FOLDER_DEPTH_MESSAGE)).toBe(
      "INVALID_REQUEST: A folder can be nested at most 5 levels deep. Choose a parent closer to the root.\n",
    );
    expect(text(400, "INVALID_REQUEST", FOLDER_CYCLE_MESSAGE)).toBe(
      "INVALID_REQUEST: A folder cannot be moved into itself or into one of its subfolders.\n",
    );
    expect(json(400, "FOLDER_LIMIT", FOLDER_LIMIT_MESSAGE)).toBe(
      `${JSON.stringify({
        error: {
          code: "FOLDER_LIMIT",
          message: "This organization already has 200 folders. Delete one before creating another.",
        },
      })}\n`,
    );
  });

  it("maps a missing folder, a taken name, a parent mismatch, and a rejected artifact placement", () => {
    expect(text(404, "FOLDER_NOT_FOUND", FOLDER_NOT_FOUND_MESSAGE)).toBe(
      "FOLDER_NOT_FOUND: No folder with that id was found.\n",
    );
    expect(text(409, "FOLDER_NAME_TAKEN", FOLDER_NAME_TAKEN_MESSAGE)).toBe(
      "FOLDER_NAME_TAKEN: A folder with that name already exists here. Choose a different name.\n",
    );
    expect(text(400, "INVALID_REQUEST", FOLDER_PARENT_MESSAGE)).toBe(
      "INVALID_REQUEST: A folder can only be nested under a folder with the same access.\n",
    );
    expect(text(400, "INVALID_REQUEST", ARTIFACT_FOLDER_MESSAGE)).toBe(
      "INVALID_REQUEST: That artifact cannot be placed in this folder. Use one of your folders, or root.\n",
    );
  });

  it("leaves unrelated API errors unchanged", () => {
    expect(text(404, "ARTIFACT_NOT_FOUND", "Artifact was not found.")).toBe(
      "ARTIFACT_NOT_FOUND: Artifact was not found.\n",
    );
    expect(text(400, "INVALID_REQUEST", "The request is invalid.")).toBe(
      "INVALID_REQUEST: The request is invalid.\n",
    );
  });
});

function text(status: number, code: string, message: string): string {
  return formatFailure(new FactroveApiError(message, { status, code }), false);
}

function json(status: number, code: string, message: string): string {
  return formatFailure(new FactroveApiError(message, { status, code }), true);
}
