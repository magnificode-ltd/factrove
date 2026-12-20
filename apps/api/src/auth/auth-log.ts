import { Logger } from "@nestjs/common";

const authLogger = new Logger("Auth");

const AUTH_LOG_REASONS: ReadonlyArray<readonly [string, string]> = [
  ["Invalid origin:", "Rejected origin"],
  ["Invalid callbackURL:", "Rejected callback URL"],
  ["Invalid redirectURL:", "Rejected redirect URL"],
  ["Invalid errorCallbackURL:", "Rejected error callback URL"],
  ["Invalid newUserCallbackURL:", "Rejected new user callback URL"],
  ["If it's a valid URL,", "Rejected URL"],
];

// Rejection text from Better Auth includes the URL. Log a fixed reason.
export function safeAuthLogText(message: string): string {
  for (const [prefix, reason] of AUTH_LOG_REASONS) {
    if (message.startsWith(prefix)) {
      return reason;
    }
  }
  if (/https?:\/\//i.test(message)) {
    return "Rejected request";
  }
  return message;
}

export function logAuthEvent(
  level: "debug" | "info" | "warn" | "error",
  message: string,
): void {
  const text = safeAuthLogText(message);
  if (level === "error") {
    authLogger.error(text);
    return;
  }
  if (level === "warn") {
    authLogger.warn(text);
    return;
  }
  if (level === "debug") {
    authLogger.debug(text);
    return;
  }
  authLogger.log(text);
}
