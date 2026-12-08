export interface CallerContext {
  userId: string;
  tenantId: string;
  aclRoles: string[];
  sessionId: string;
}

export interface MediatorRecordEnvelope {
  record_id: string;
  tenant_id: string;
  source_system: string;
  entity_type: string;
  external_id: string;
  acl_scopes: string[];
  normalized_data: Record<string, unknown>;
  searchable_text: string;
  updated_at: string;
  schema_version: string;
}

export type ToolSourceType = 'mediator-rag' | 'data-api' | 'mcp' | 'skill';
export type ToolAccessMode = 'read-only' | 'write';

export interface ToolInvocationSpec {
  tool_name: string;
  source: ToolSourceType;
  access_mode: ToolAccessMode;
  input_schema: Record<string, unknown>;
  pagination: {
    limit: number;
    cursor?: string;
    fields?: string[];
  };
  caller: {
    tenant_id: string;
    user_id: string;
    user_scopes: string[];
  };
}

export interface ToolResultEnvelope {
  status: 'ok' | 'error' | 'auth_required';
  summary: string;
  payload: unknown;
  metadata: {
    source: string;
    fetched_at: string;
    truncated: boolean;
    record_count: number;
    freshness_notice?: string;
    latency_ms?: number;
    http_status?: number;
  };
}

export interface SyncBatchEvent {
  event_id: string;
  tenant_id: string;
  adapter_id: string;
  operation: 'upsert' | 'delete' | 'full_sync';
  records: MediatorRecordEnvelope[];
  idempotency_key: string;
  occurred_at: string;
}

export interface SkillManifest {
  skill_id: string;
  tenant_id: string;
  owner_id: string;
  name: string;
  description: string;
  triggers: string[];
  allowed_tools: string[];
  version: number;
  is_active: boolean;
  updated_at: string;
}

export type MemoryCategory = 'preference' | 'workflow' | 'domain_fact' | 'unresolved_error';
export type MemoryScope = 'user' | 'tenant' | 'session';

export interface MemoryFact {
  memory_id: string;
  tenant_id: string;
  user_id: string;
  scope: MemoryScope;
  category: MemoryCategory;
  fact_text: string;
  confidence: number;
  updated_at: string;
}

/**
 * Isolated Anti-Corruption Adapter Port for syncing heterogeneous external systems
 * into canonical MediatorRecordEnvelope / SyncBatchEvent contracts.
 */
export interface MediatorSyncAdapter {
  readonly adapterId: string;
  pullSync(
    ctx: CallerContext,
    opts?: { cursor?: string; fullSync?: boolean },
  ): Promise<SyncBatchEvent>;
  normalizeWebhook(
    ctx: CallerContext,
    payload: unknown,
    idempotencyKey?: string,
  ): SyncBatchEvent;
}

/**
 * Isolated Anti-Corruption Adapter Port for executing live tools (Data APIs / MCP)
 * behind strict JSON Schema validation, RBAC scope checks, and ToolResultEnvelope outputs.
 */
export interface LiveToolAdapter {
  readonly spec: ToolInvocationSpec;
  execute(args: Record<string, unknown>, ctx: CallerContext): Promise<ToolResultEnvelope>;
}
