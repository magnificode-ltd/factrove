// Hints for clients. openWorldHint is false because every tool talks to this server.
export const FACTROVE_TOOL_ANNOTATIONS = {
  factrove_upload: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  factrove_replace_content: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  factrove_list: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  factrove_get: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  factrove_get_current_auth_context: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  factrove_share: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  factrove_revoke_share: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  factrove_remove_share_password: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  factrove_rename: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  factrove_delete: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
} as const;

export const FACTROVE_TOOL_NAMES = Object.keys(FACTROVE_TOOL_ANNOTATIONS);

export const DESTRUCTIVE_FACTROVE_TOOLS = FACTROVE_TOOL_NAMES.filter(
  (name) => FACTROVE_TOOL_ANNOTATIONS[name as keyof typeof FACTROVE_TOOL_ANNOTATIONS].destructiveHint,
);
