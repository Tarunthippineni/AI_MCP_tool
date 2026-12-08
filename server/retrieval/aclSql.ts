import type { CallerContext } from '../contracts.js';

/**
 * Builds parameterized SQL clauses enforcing OWASP LLM08 tenant + ACL pre-filtering BEFORE
 * any lexical bm25(), vector cosine, or analytical computation runs.
 */
export function buildTenantAclSqlFilter(
  ctx: CallerContext,
  tableAlias = 'r',
): { clause: string; params: string[] } {
  const prefix = tableAlias ? `${tableAlias}.` : '';
  const userScopes = Array.from(
    new Set(ctx.aclRoles.map((role) => role.trim().toLowerCase()).filter(Boolean)),
  );

  if (userScopes.length === 0) {
    return {
      clause:
        `${prefix}tenant_id = ? AND (` +
        `${prefix}acl_scopes_json = '[]' OR EXISTS (` +
        `SELECT 1 FROM json_each(${prefix}acl_scopes_json) je WHERE lower(je.value) = '*'))`,
      params: [ctx.tenantId],
    };
  }

  const placeholders = userScopes.map(() => '?').join(', ');
  return {
    clause:
      `${prefix}tenant_id = ? AND (` +
      `${prefix}acl_scopes_json = '[]' OR EXISTS (` +
      `SELECT 1 FROM json_each(${prefix}acl_scopes_json) je ` +
      `WHERE lower(je.value) = '*' OR lower(je.value) IN (${placeholders})))`,
    params: [ctx.tenantId, ...userScopes],
  };
}
