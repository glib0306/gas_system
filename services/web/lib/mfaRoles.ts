/** Permissions that need MFA; the API has the same list (services/api/src/sessions.ts, SDD 10.3). */
export const MFA_PERMISSIONS: readonly string[] = ['user.manage', 'role.manage', 'system.admin', 'ai.deploy', 'change.approve'];

/** Names of the chosen roles that need MFA. */
export const rolesNeedingMfa = (roles: readonly { code: string; name: string; permissions: string[] }[], chosen: readonly string[]): string[] =>
  roles.filter((r) => chosen.includes(r.code) && r.permissions.some((p) => MFA_PERMISSIONS.includes(p))).map((r) => r.name);
