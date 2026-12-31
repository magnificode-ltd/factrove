export type AuthError = {
  message?: string;
  code?: string;
  status?: number | null;
};

export type AuthFieldErrors = Record<string, string>;

export type ParsedAuthError = {
  fields: AuthFieldErrors;
  form: string | null;
};

export type ParseAuthErrorOptions = {
  aliases?: Readonly<Record<string, string>>;
  fields?: readonly string[];
};

const VALIDATION_PREFIX = /^\[(?:body|query)(?:\.([^\]]+))?\]\s*/;
const RAW_VALIDATION_PREFIX = /\[(?:body|query)(?:\.[^\]]*)?\]\s*/g;

const FIELD_ERROR_CODES: Record<string, string> = {
  INVALID_EMAIL: "email",
  USER_ALREADY_EXISTS: "email",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "email",
  INVALID_PASSWORD: "password",
  PASSWORD_TOO_SHORT: "password",
  PASSWORD_TOO_LONG: "password",
};

export function parseAuthError(
  error: AuthError | null | undefined,
  options: ParseAuthErrorOptions = {},
): ParsedAuthError {
  const fields: AuthFieldErrors = {};
  const formMessages: string[] = [];
  const aliases = options.aliases ?? {};
  const knownFields = options.fields;
  const message = error?.message?.trim() ?? "";

  for (const rawPart of message.split(";")) {
    const part = rawPart.trim();
    if (part.length === 0) {
      continue;
    }
    const match = VALIDATION_PREFIX.exec(part);
    const body = stripRawPrefixes(match ? part.slice(match[0].length) : part);
    if (body.length === 0) {
      continue;
    }
    const path = match?.[1];
    if (path) {
      const fieldPath = path.split(".")[0] ?? path;
      const field = aliases[fieldPath] ?? fieldPath;
      if (knownFields && !knownFields.includes(field)) {
        formMessages.push(body);
        continue;
      }
      const previous = fields[field];
      fields[field] = previous ? `${previous} ${body}` : body;
    } else {
      formMessages.push(body);
    }
  }

  const codeField = error?.code ? FIELD_ERROR_CODES[error.code] : undefined;
  if (codeField && Object.keys(fields).length === 0 && formMessages.length === 1) {
    const field = aliases[codeField] ?? codeField;
    if (!knownFields || knownFields.includes(field)) {
      fields[field] = stripRawPrefixes(formMessages[0] ?? "");
      formMessages.length = 0;
    }
  }

  return {
    fields,
    form: formMessages.length > 0 ? formMessages.join(" ") : null,
  };
}

function stripRawPrefixes(value: string): string {
  return value.replace(RAW_VALIDATION_PREFIX, "").trim();
}
