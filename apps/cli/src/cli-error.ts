import { FactroveApiError } from "@factrove/api-client";
import {
  ARTIFACT_FOLDER_MESSAGE,
  FOLDER_CYCLE_MESSAGE,
  FOLDER_DEPTH_MESSAGE,
  FOLDER_PARENT_MESSAGE,
} from "@factrove/contracts";

export type LocalCliCode = "FILE_NOT_FOUND" | "INVALID_INPUT" | "NETWORK_ERROR";

export class CliError extends Error {
  readonly code: string;

  constructor(code: LocalCliCode, message: string) {
    super(message);
    this.name = "CliError";
    this.code = code;
  }
}

const FOLDER_NOT_EMPTY_CLI = "This folder is not empty. Empty it first, then delete it.";
const FOLDER_NAME_TAKEN_CLI = "A folder with that name already exists here. Choose a different name.";
const FOLDER_LIMIT_CLI = "This organization already has 200 folders. Delete one before creating another.";
const FOLDER_NOT_FOUND_CLI = "No folder with that id was found.";
const FOLDER_DEPTH_CLI = "A folder can be nested at most 5 levels deep. Choose a parent closer to the root.";
const FOLDER_CYCLE_CLI = "A folder cannot be moved into itself or into one of its subfolders.";
const FOLDER_PARENT_CLI = "A folder can only be nested under a folder with the same access.";
const ARTIFACT_FOLDER_CLI = "That artifact cannot be placed in this folder. Use one of your folders, or root.";

export function formatFailure(error: unknown, json: boolean): string {
  const payload = failurePayload(error);
  if (json) {
    return `${JSON.stringify({ error: { code: payload.code, message: payload.message } })}\n`;
  }
  return `${payload.code}: ${payload.message}\n`;
}

function failurePayload(error: unknown): { code: string; message: string } {
  if (error instanceof CliError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof FactroveApiError) {
    return { code: error.code, message: folderFailureMessage(error) };
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return { code: "INTERNAL_ERROR", message: error.message };
  }
  return { code: "INTERNAL_ERROR", message: "The command failed." };
}

function folderFailureMessage(error: FactroveApiError): string {
  if (error.code === "FOLDER_NOT_EMPTY") {
    return FOLDER_NOT_EMPTY_CLI;
  }
  if (error.code === "FOLDER_NAME_TAKEN") {
    return FOLDER_NAME_TAKEN_CLI;
  }
  if (error.code === "FOLDER_LIMIT") {
    return FOLDER_LIMIT_CLI;
  }
  if (error.code === "FOLDER_NOT_FOUND") {
    return FOLDER_NOT_FOUND_CLI;
  }
  if (error.code === "INVALID_REQUEST" && error.message === FOLDER_DEPTH_MESSAGE) {
    return FOLDER_DEPTH_CLI;
  }
  if (error.code === "INVALID_REQUEST" && error.message === FOLDER_CYCLE_MESSAGE) {
    return FOLDER_CYCLE_CLI;
  }
  if (error.code === "INVALID_REQUEST" && error.message === FOLDER_PARENT_MESSAGE) {
    return FOLDER_PARENT_CLI;
  }
  if (error.code === "INVALID_REQUEST" && error.message === ARTIFACT_FOLDER_MESSAGE) {
    return ARTIFACT_FOLDER_CLI;
  }
  return error.message;
}
