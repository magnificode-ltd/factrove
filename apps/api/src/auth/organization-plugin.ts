import { APIError } from "better-auth/api";
import { organization } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements } from "better-auth/plugins/organization/access";
import { organizationSchema } from "./organization-schema.js";

export const ORGANIZATION_ACTION_UNAVAILABLE = "This organization action is not available.";

// Organization plugin HTTP paths this product leaves open.
// An empty list rejects every /organization/* route, including one a later
// Better Auth release adds. Product invitations stay on /api/v1.
const ALLOWED_ORGANIZATION_PATHS = [] as const;

const CLOSED_API_KEY_PATHS = ["/api-key/get", "/api-key/update"] as const;

function closedOrganizationAction(): never {
  throw new APIError("FORBIDDEN", {
    message: ORGANIZATION_ACTION_UNAVAILABLE,
  });
}

// Same statements as Better Auth's default owner, admin, and member roles.
// apiKey is added for every role: any member of the active organization can
// create, list, and delete that organization's keys.
const apiKeyActions = ["create", "read", "update", "delete"] as const;
const organizationAccess = createAccessControl({
  ...defaultStatements,
  apiKey: apiKeyActions,
});
const organizationRoles = {
  owner: organizationAccess.newRole({
    organization: ["update", "delete"],
    member: ["create", "update", "delete"],
    invitation: ["create", "cancel"],
    team: ["create", "update", "delete"],
    ac: ["create", "read", "update", "delete"],
    apiKey: apiKeyActions,
  }),
  admin: organizationAccess.newRole({
    organization: ["update"],
    member: ["create", "update", "delete"],
    invitation: ["create", "cancel"],
    team: ["create", "update", "delete"],
    ac: ["create", "read", "update", "delete"],
    apiKey: apiKeyActions,
  }),
  member: organizationAccess.newRole({
    organization: [],
    member: [],
    invitation: [],
    team: [],
    ac: ["read"],
    apiKey: apiKeyActions,
  }),
};

export function factroveOrganization() {
  return organization({
    allowUserToCreateOrganization: false,
    creatorRole: "owner",
    disableOrganizationDeletion: true,
    ac: organizationAccess,
    roles: organizationRoles,
    schema: organizationSchema,
    organizationHooks: {
      beforeCreateOrganization: async () => {
        closedOrganizationAction();
      },
      beforeUpdateOrganization: async () => {
        closedOrganizationAction();
      },
      beforeDeleteOrganization: async () => {
        closedOrganizationAction();
      },
      beforeCreateInvitation: async () => {
        closedOrganizationAction();
      },
      beforeAcceptInvitation: async () => {
        closedOrganizationAction();
      },
      beforeRejectInvitation: async () => {
        closedOrganizationAction();
      },
      beforeCancelInvitation: async () => {
        closedOrganizationAction();
      },
      beforeRemoveMember: async () => {
        closedOrganizationAction();
      },
      beforeUpdateMemberRole: async () => {
        closedOrganizationAction();
      },
    },
  });
}

/**
 * Organization plugin routes are mounted. Every /organization/* path is
 * rejected here. Product invitations are /api/v1/organization/invitations and
 * /api/v1/invitations. Signup still creates no membership. The first
 * organization is POST /api/v1/onboarding/organization, because the plugin
 * create route takes a client slug. API key create, list, and delete stay
 * open. get and update are rejected with the same response.
 */
export function rejectClosedOrganizationAction(path: string | undefined): void {
  const normalized = normalizeAuthPath(path);
  if (!normalized) {
    return;
  }
  if (isOrganizationPath(normalized) && !matchesAnyPath(normalized, ALLOWED_ORGANIZATION_PATHS)) {
    closedOrganizationAction();
  }
  if (matchesAnyPath(normalized, CLOSED_API_KEY_PATHS)) {
    closedOrganizationAction();
  }
}

function isOrganizationPath(path: string): boolean {
  return path.split("/").includes("organization");
}

function matchesAnyPath(path: string, suffixes: readonly string[]): boolean {
  return suffixes.some((suffix) => path === suffix || path.endsWith(suffix));
}

function normalizeAuthPath(path: string | undefined): string | null {
  if (!path) {
    return null;
  }
  const withoutQuery = path.split("?")[0] ?? "";
  if (withoutQuery.length === 0) {
    return null;
  }
  return withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`;
}
