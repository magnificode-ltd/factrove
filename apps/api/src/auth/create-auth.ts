import { AsyncLocalStorage } from "node:async_hooks";
import { Logger } from "@nestjs/common";
import { AUTH_PASSWORD_MAX_LENGTH, AUTH_PASSWORD_MIN_LENGTH, isCommonSharePassword } from "@factrove/contracts";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import type { PrismaClient } from "@prisma/client";
import {
  PASSWORD_RESET_EXPIRES_IN_SECONDS,
  PASSWORD_RESET_REQUEST_MAX,
  PASSWORD_RESET_REQUEST_WINDOW_SECONDS,
  PASSWORD_RESET_SUBMIT_MAX,
  PASSWORD_RESET_SUBMIT_WINDOW_SECONDS,
  EMAIL_VERIFICATION_EXPIRES_IN_SECONDS,
  EMAIL_VERIFICATION_REQUEST_MAX,
  EMAIL_VERIFICATION_REQUEST_WINDOW_SECONDS,
  emailVerificationUrl,
  invitationCallbackPath,
  passwordResetUrl,
} from "../mail/password-reset-link.js";
import { logWithoutThrowing } from "../mail/safe-log.js";
import { apiKeyLifetimeAdapter } from "./api-key-lifetime.js";
import { factroveApiKey } from "./api-key-plugin.js";
import { logAuthEvent } from "./auth-log.js";
import { scopeOrganizationApiKeyRequest } from "./api-key-scope.js";
import { CLIENT_IP_HEADER, normalizeClientIp } from "./client-ip.js";
import { enforceSignupTurnstile } from "./turnstile.js";
import {
  ORGANIZATION_SELECTION_REQUIRED_MESSAGE,
  ORGANIZATION_SETUP_REQUIRED_MESSAGE,
  resolveCurrentOrganization,
} from "./current-organization.js";
import { factroveOrganization, rejectClosedOrganizationAction } from "./organization-plugin.js";

export type CreatedAccount = {
  email: string;
  name: string;
};

export type PasswordResetEmail = {
  email: string;
  name: string;
  resetUrl: string;
};

export type VerificationEmail = {
  email: string;
  name: string;
  verifyUrl: string;
};

export type CreateAuthInput = {
  prisma: PrismaClient;
  baseURL: string;
  secret: string;
  trustedOrigins: string[];
  cookieDomain: string | null;
  webOrigin: string;
  onUserCreated: (account: CreatedAccount) => Promise<void>;
  sendPasswordResetEmail: (message: PasswordResetEmail) => Promise<void>;
  sendVerificationEmail: (message: VerificationEmail) => Promise<void>;
  // Runtime auth uses Prisma. Tests pass the memory adapter.
  database?: BetterAuthOptions["database"];
  // Unset skips the signup check. Sign-in and password reset never use it.
  turnstileSecret?: string | null;
  turnstileFetch?: typeof fetch;
  // Unset leaves Google sign-in off.
  google?: { clientId: string; clientSecret: string } | null;
  // False refuses every password route. Unset leaves password sign-in on.
  passwordSignIn?: boolean;
  // Google hosted domains that may sign in. Unset or null is no restriction.
  googleAllowedDomains?: readonly string[] | null;
  // Runs after a Google sign-in with an allowed domain creates a session.
  onGoogleSignIn?: (signIn: { userId: string; sessionId: string; hostedDomain: string }) => Promise<void>;
  // Runs after a password created a session. False refuses it.
  confirmPasswordSession?: (session: { userId: string; sessionId: string }) => Promise<boolean>;
  // Unset skips the check. Called before an organization API key is created.
  organizationAccess?: (organizationId: string) => Promise<"active" | "suspended">;
};

export type FactroveAuth = {
  handler: (request: Request) => Promise<Response>;
  api: {
    getSession: (input: { headers: Headers }) => Promise<{
      user: { id: string; name: string };
      session: { id: string; activeOrganizationId?: string | null };
    } | null>;
    verifyApiKey: (input: { body: { key: string } }) => Promise<{
      valid: boolean;
      key: { id: string; referenceId: string; metadata?: unknown } | null;
    }>;
  };
};

export function createAuth(input: CreateAuthInput): FactroveAuth {
  const gate: { api?: FactroveAuth["api"] } = {};
  // Per request. Carries, from the request hook to the insert, whether expiresIn was omitted,
  // and, from Google's validated profile to the after hook, the hosted domain.
  const keyRequest = new AsyncLocalStorage<{ lifetimeDefaulted: boolean; googleHostedDomain: string | null }>();
  const passwordSignIn = input.passwordSignIn !== false;
  const allowedDomains = input.google ? input.googleAllowedDomains ?? null : null;
  const auth = betterAuth({
    baseURL: input.baseURL,
    secret: input.secret,
    trustedOrigins: input.trustedOrigins,
    logger: {
      log: logAuthEvent,
    },
    database: input.database ?? apiKeyLifetimeAdapter(
      input.prisma,
      () => keyRequest.getStore()?.lifetimeDefaulted === true,
    ),
    // The organization plugin owns session.activeOrganizationId (input: false).
    // Membership is checked when the session is read; a stored id the user does not belong to is ignored.
    emailAndPassword: {
      enabled: passwordSignIn,
      requireEmailVerification: false,
      autoSignIn: true,
      minPasswordLength: AUTH_PASSWORD_MIN_LENGTH,
      maxPasswordLength: AUTH_PASSWORD_MAX_LENGTH,
      resetPasswordTokenExpiresIn: PASSWORD_RESET_EXPIRES_IN_SECONDS,
      // A reset link must not leave an older browser signed in.
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, token }) => {
        const resetUrl = passwordResetUrl(input.webOrigin, token);
        const email = user.email.trim();
        if (resetUrl === null || email.length === 0) {
          return;
        }
        // Do not await the sender. A slow provider must not change the response
        // time between an address that exists and one that does not.
        void Promise.resolve()
          .then(() => input.sendPasswordResetEmail({
            email,
            name: user.name.trim(),
            resetUrl,
          }))
          .catch((error: unknown) => {
            logAuthFailure("Password reset email failed", email, error);
          });
      },
    },
    // Hash verification identifiers (reset-password:<token> and the rest)
    // before they are written. Better Auth 1.7.7 otherwise stores that
    // string in verification.identifier. Lookup still uses the raw token.
    verification: {
      storeIdentifier: "hashed",
    },
    emailVerification: {
      sendOnSignUp: true,
      // With passwords off, a link in an email must not be a second way to sign in.
      autoSignInAfterVerification: passwordSignIn,
      expiresIn: EMAIL_VERIFICATION_EXPIRES_IN_SECONDS,
      sendVerificationEmail: async ({ user, token, url }) => {
        const verifyUrl = emailVerificationUrl(input.webOrigin, token, invitationCallbackPath(url));
        const email = user.email.trim();
        if (verifyUrl === null || email.length === 0) {
          return;
        }
        // Signup already signs the person in. Do not wait on the provider.
        void Promise.resolve()
          .then(() => input.sendVerificationEmail({
            email,
            name: user.name.trim(),
            verifyUrl,
          }))
          .catch((error: unknown) => {
            logAuthFailure("Verification email failed", email, error);
          });
      },
    },
    // Implicit account linking keeps Better Auth's defaults on purpose. Google must
    // report a verified email, and the local email must already be verified. Do not
    // add google to trustedProviders or set requireLocalEmailVerified to false:
    // someone could register another person's address first and keep a password
    // on the account that person later reaches through Google.
    ...(input.google
      ? {
          socialProviders: {
            google: {
              clientId: input.google.clientId,
              clientSecret: input.google.clientSecret,
              includeGrantedScopes: false,
              // Without this, Google can silently reuse the account someone is trying to change.
              prompt: "select_account",
              // A hint for Google's account chooser only. The hd claim is checked below, and
              // Better Auth's own hd option is not used because it takes a single domain.
              ...(allowedDomains
                ? { authorizationEndpoint: googleAuthorizationEndpoint(allowedDomains) }
                : {}),
            },
          },
          // A password reset does not remove a linked Google identity. An account created
          // from an unverified address would stay open to its creator after the owner
          // of that address recovers it, so that identity is refused.
          // This runs for a new user, every later Google sign-in, and /link-social.
          user: {
            validateUserInfo: ({ user, source }) => {
              if (source.method !== "oauth") {
                return undefined;
              }
              if (user.emailVerified !== true) {
                return { error: "email_not_verified" };
              }
              if (!allowedDomains) {
                return undefined;
              }
              // The profile is the ID token Google's token endpoint returned to this server.
              // The email suffix is not evidence: a consumer account can use a company address.
              const domain = hostedDomain(source.oauth?.profile);
              if (domain === null || !allowedDomains.includes(domain)) {
                return { error: GOOGLE_DOMAIN_NOT_ALLOWED };
              }
              const store = keyRequest.getStore();
              if (store) {
                store.googleHostedDomain = domain;
              }
              return undefined;
            },
          },
          // A callback that cannot read its own state has no per-request error URL.
          onAPIError: { errorURL: new URL("/login", input.webOrigin).toString() },
        }
      : {}),
    telemetry: { enabled: false },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 10 },
        "/sign-up/email": { window: 60, max: 10 },
        // Without a rule, Better Auth allows 3 sign-in requests per 10 seconds.
        "/sign-in/social": { window: 60, max: 10 },
        "/request-password-reset": {
          window: PASSWORD_RESET_REQUEST_WINDOW_SECONDS,
          max: PASSWORD_RESET_REQUEST_MAX,
        },
        "/reset-password": {
          window: PASSWORD_RESET_SUBMIT_WINDOW_SECONDS,
          max: PASSWORD_RESET_SUBMIT_MAX,
        },
        "/send-verification-email": {
          window: EMAIL_VERIFICATION_REQUEST_WINDOW_SECONDS,
          max: EMAIL_VERIFICATION_REQUEST_MAX,
        },
      },
    },
    advanced: {
      ipAddress: {
        ipAddressHeaders: [CLIENT_IP_HEADER],
      },
      defaultCookieAttributes: {
        sameSite: "lax",
        secure: input.baseURL.startsWith("https://"),
        httpOnly: true,
        path: "/",
      },
      ...(input.cookieDomain
        ? { crossSubDomainCookies: { enabled: true, domain: input.cookieDomain } }
        : {}),
    },
    plugins: [factroveOrganization(), factroveApiKey()],
    // Account creation sends the welcome email. It is not an organization invite.
    // The address is stored in lower case and a plus tag is kept (name+tag@host).
    databaseHooks: {
      // Factrove does not call Google APIs, so provider tokens are never stored.
      account: {
        create: {
          before: async (account) => ({ data: withoutProviderTokens(account) }),
        },
        update: {
          before: async (account) => ({ data: withoutProviderTokens(account) }),
        },
      },
      session: {
        create: {
          // A user with exactly one membership signs in to that organization.
          // Several memberships stay unset. The client cannot send this field.
          before: async (session) => {
            const userId = session.userId;
            if (!userId || activeOrganizationIdFrom(session.activeOrganizationId) || !canReadMemberships(input.prisma)) {
              return;
            }
            const resolved = await resolveCurrentOrganization(input.prisma, userId, null);
            if (resolved.status !== "ready") {
              return;
            }
            return { data: { ...session, activeOrganizationId: resolved.organization.id } };
          },
        },
      },
      user: {
        create: {
          after: async (user) => {
            const email = user.email.trim();
            if (email.length === 0) {
              return;
            }
            // Sign-up must not wait on the mail provider. The .then also catches
            // a synchronous throw. The logger call cannot throw out of this chain.
            void Promise.resolve()
              .then(() => input.onUserCreated({
                email,
                name: user.name.trim(),
              }))
              .catch((error: unknown) => {
                logAuthFailure("Invite email failed", email, error);
              });
          },
        },
      },
    },
    hooks: {
      // Only the OAuth callback creates a session from Google. Linking creates none, so a
      // password session is never reported here.
      after: createAuthMiddleware(async (ctx) => {
        const fromPassword = ctx.context.newSession;
        if (fromPassword && PASSWORD_SESSION_PATHS.has(ctx.path) && input.confirmPasswordSession) {
          const confirmed = await input.confirmPasswordSession({
            userId: fromPassword.user.id,
            sessionId: fromPassword.session.id,
          });
          if (!confirmed) {
            throw new APIError("UNAUTHORIZED", {
              message: "Invalid email or password",
              code: "INVALID_EMAIL_OR_PASSWORD",
            });
          }
        }
        const domain = keyRequest.getStore()?.googleHostedDomain;
        const created = ctx.context.newSession;
        if (ctx.path !== "/callback/:id" || !domain || !created || !input.onGoogleSignIn) {
          return;
        }
        try {
          await input.onGoogleSignIn({
            userId: created.user.id,
            sessionId: created.session.id,
            hostedDomain: domain,
          });
        } catch (error) {
          // The person stays signed in. Onboarding shows what stopped the join.
          logAuthFailure("Joining the organization failed", created.user.email, error);
        }
      }),
      before: createAuthMiddleware(async (ctx) => {
        rejectClosedOrganizationAction(ctx.path);
        if (!passwordSignIn) {
          rejectPasswordRoute(ctx.path);
        }
        rejectExtendedSocialRequest(ctx.path, ctx.body);
        if (isEmailSignUp(ctx.path)) {
          await enforceSignupTurnstile({
            secret: input.turnstileSecret ?? null,
            body: ctx.body,
            remoteIp: normalizeClientIp(ctx.headers?.get(CLIENT_IP_HEADER) ?? ""),
            fetchImpl: input.turnstileFetch,
          });
        }
        if (isPasswordReset(ctx.path)) {
          const password = readNewPassword(ctx.body);
          if (password !== null && isCommonSharePassword(password)) {
            throw new APIError("BAD_REQUEST", {
              message: "Choose a less common password.",
            });
          }
        }
        if (!ctx.path?.includes("/api-key")) {
          return;
        }
        const authorization = ctx.headers?.get("authorization");
        if (authorization) {
          throw new APIError("UNAUTHORIZED", {
            message: "API key management requires a browser session.",
          });
        }
        const api = gate.api;
        if (!api) {
          return;
        }
        const session = await api.getSession({ headers: ctx.headers ?? new Headers() });
        if (!session?.user) {
          return;
        }
        if (!canReadMemberships(input.prisma)) {
          return;
        }
        const resolved = await resolveCurrentOrganization(
          input.prisma,
          session.user.id,
          activeOrganizationIdFrom(session.session.activeOrganizationId),
        );
        if (resolved.status === "setup-required") {
          throw new APIError("FORBIDDEN", {
            message: ORGANIZATION_SETUP_REQUIRED_MESSAGE,
            code: "ORGANIZATION_SETUP_REQUIRED",
          });
        }
        if (resolved.status === "selection-required") {
          throw new APIError("CONFLICT", {
            message: ORGANIZATION_SELECTION_REQUIRED_MESSAGE,
            code: "ORGANIZATION_SELECTION_REQUIRED",
          });
        }
        if (ctx.path?.endsWith("/api-key/create") && input.organizationAccess) {
          let status: "active" | "suspended";
          try {
            status = await input.organizationAccess(resolved.organization.id);
          } catch {
            throw new APIError("SERVICE_UNAVAILABLE", {
              message: "Organization access could not be checked. Try again.",
              code: "ACCESS_CHECK_UNAVAILABLE",
            });
          }
          if (status === "suspended") {
            throw new APIError("FORBIDDEN", {
              message: "Access to this organization is suspended.",
              code: "ACCESS_SUSPENDED",
            });
          }
        }
        const scoped = await scopeOrganizationApiKeyRequest(ctx, {
          prisma: input.prisma,
          userId: session.user.id,
          organizationId: resolved.organization.id,
          onDefaultLifetime: () => {
            const store = keyRequest.getStore();
            if (store) {
              store.lifetimeDefaulted = true;
            }
          },
        });
        if (scoped) {
          return { context: scoped };
        }
      }),
    },
  }) as unknown as FactroveAuth;
  gate.api = auth.api;
  return {
    handler: (request) => keyRequest.run(
      { lifetimeDefaulted: false, googleHostedDomain: null },
      () => auth.handler(request),
    ),
    api: auth.api,
  };
}

const PROVIDER_TOKEN_FIELDS = [
  "accessToken",
  "refreshToken",
  "idToken",
  "accessTokenExpiresAt",
  "refreshTokenExpiresAt",
] as const;

function withoutProviderTokens<T extends object>(account: T): T {
  const data = { ...account } as Record<string, unknown>;
  for (const field of PROVIDER_TOKEN_FIELDS) {
    if (data[field] !== undefined) {
      data[field] = null;
    }
  }
  return data as T;
}

// Only the redirect flow with the basic openid, email, and profile scopes is used.
// A caller cannot widen the scopes, add authorization parameters, or post a token.
function rejectExtendedSocialRequest(path: string | undefined, body: unknown): void {
  if (path !== "/sign-in/social" && path !== "/link-social") {
    return;
  }
  if (typeof body !== "object" || body === null) {
    return;
  }
  const extended = ["scopes", "additionalParams", "idToken"].some((field) => field in body);
  if (extended) {
    throw new APIError("BAD_REQUEST", { message: "This sign-in option is not available." });
  }
}

export const GOOGLE_DOMAIN_NOT_ALLOWED = "domain_not_allowed";

// The routes that create a session on the strength of a password.
const PASSWORD_SESSION_PATHS: ReadonlySet<string> = new Set(["/sign-in/email", "/sign-up/email", "/change-password"]);

// Every Better Auth route that signs in with, creates, resets, changes, or verifies a password.
// These are endpoint patterns, so the spelling of a request URL does not matter.
const PASSWORD_PATHS: ReadonlySet<string> = new Set([
  "/sign-in/email",
  "/sign-up/email",
  "/request-password-reset",
  "/reset-password",
  "/reset-password/:token",
  "/change-password",
  "/set-password",
  "/verify-password",
  // Deletion is not enabled. It also accepts a password.
  "/delete-user",
]);

function rejectPasswordRoute(path: string | undefined): void {
  if (path !== undefined && PASSWORD_PATHS.has(path)) {
    throw new APIError("FORBIDDEN", {
      message: "Password sign-in is turned off on this server.",
      code: "PASSWORD_SIGN_IN_DISABLED",
    });
  }
}

function hostedDomain(profile: unknown): string | null {
  if (typeof profile !== "object" || profile === null || !("hd" in profile)) {
    return null;
  }
  return typeof profile.hd === "string" && profile.hd.length > 0 ? profile.hd.toLowerCase() : null;
}

function googleAuthorizationEndpoint(domains: readonly string[]): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  // "*" asks for any Google Workspace account when several domains are allowed.
  url.searchParams.set("hd", domains.length === 1 ? domains[0] ?? "*" : "*");
  return url.toString();
}

function activeOrganizationIdFrom(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function canReadMemberships(prisma: PrismaClient): boolean {
  const member = prisma.member as { findMany?: unknown; findFirst?: unknown } | undefined;
  return typeof member?.findMany === "function" && typeof member.findFirst === "function";
}

function isEmailSignUp(path: string | undefined): boolean {
  return path?.split("?")[0] === "/sign-up/email";
}

function isPasswordReset(path: string | undefined): boolean {
  return path === "/reset-password";
}

function readNewPassword(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("newPassword" in body)) {
    return null;
  }
  const value = body.newPassword;
  return typeof value === "string" ? value : null;
}

function logAuthFailure(label: string, email: string, error: unknown): void {
  let message = `${label} for ${email}.`;
  try {
    const detail = error instanceof Error ? error.message : "request failed";
    message = `${label} for ${email}. ${detail}`;
  } catch {
    message = `${label} for ${email}.`;
  }
  logWithoutThrowing((line) => {
    new Logger("Auth").error(line);
  }, message);
}
