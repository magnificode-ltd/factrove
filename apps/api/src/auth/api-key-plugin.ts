import { API_KEY_NAME_MAX_LENGTH, API_KEY_NAME_MIN_LENGTH } from "@factrove/contracts";
import { apiKey } from "@better-auth/api-key";
import type { BetterAuthPlugin } from "better-auth";

/**
 * Official Better Auth API key plugin. The secret is returned once at creation
 * and stored as a SHA-256 hash. The plugin rate limit stays off so a key is
 * not also capped at ten requests per day. Factrove limits API-key requests
 * itself. Create sets expiresIn. Omitting it means 90 days. null means no
 * expiry. The plugin default stays unset so null is not replaced.
 */
export function factroveApiKey(): BetterAuthPlugin {
  return apiKey({
    // referenceId is the organization. Metadata stores the creating user and
    // the membership id captured when the key was created.
    references: "organization",
    enableMetadata: true,
    defaultPrefix: "ftrv_",
    requireName: true,
    minimumNameLength: API_KEY_NAME_MIN_LENGTH,
    maximumNameLength: API_KEY_NAME_MAX_LENGTH,
    enableSessionForAPIKeys: false,
    rateLimit: { enabled: false },
    keyExpiration: {
      defaultExpiresIn: null,
      disableCustomExpiresTime: false,
      minExpiresIn: 30,
      maxExpiresIn: 365,
    },
    startingCharactersConfig: {
      shouldStore: true,
      charactersLength: 12,
    },
  }) as BetterAuthPlugin;
}
