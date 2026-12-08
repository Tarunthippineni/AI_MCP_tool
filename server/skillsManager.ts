import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { CallerContext, SkillManifest } from './contracts.js';
import type { WorkspaceDb } from './db.js';
import { wrapUntrustedData } from './guardrails.js';

export const MAX_SKILL_BYTES = 20 * 1024; // 20 KB hard limit

export interface StoredSkillRecord extends SkillManifest {
  markdownBody: string;
  rawSkillMd: string;
}

interface DbSkillRow {
  skill_id: string;
  tenant_id: string;
  owner_id: string;
  name: string;
  short_desc: string;
  triggers_json: string;
  allowed_tools_json: string;
  markdown_body: string;
  raw_skill_md: string;
  version: number;
  is_active: number;
  updated_at: string;
}

export const SkillUpsertSchema = z.object({
  id: z.string().optional(),
  rawSkillMd: z.string().min(10, 'SKILL.md content is required.'),
  isActive: z.boolean().optional().default(true),
});

function parseYamlListValue(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
  }
  return trimmed
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

/**
 * Validates YAML frontmatter (`name`, `description`, `allowed_tools`) and enforces 20 KB cap.
 */
export function parseAndValidateSkillMd(rawSkillMd: string): {
  name: string;
  description: string;
  allowedTools: string[];
  triggers: string[];
  markdownBody: string;
} {
  const byteSize = Buffer.byteLength(rawSkillMd, 'utf8');
  if (byteSize > MAX_SKILL_BYTES) {
    throw new Error(
      `SKILL.md exceeds the 20 KB size limit (${Math.round(byteSize / 1024)} KB provided).`,
    );
  }

  const match = rawSkillMd.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    throw new Error(
      'SKILL.md must begin with YAML frontmatter (---) containing name, description, and allowed_tools.',
    );
  }

  const fmBlock = match[1] ?? '';
  const body = (match[2] ?? '').trim();
  if (!body) {
    throw new Error('SKILL.md markdown body cannot be empty.');
  }

  const fields = new Map<string, string>();
  const listFields = new Map<string, string[]>();
  let activeArrayKey: string | null = null;

  for (const rawLine of fmBlock.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('- ') && activeArrayKey) {
      const arr = listFields.get(activeArrayKey) ?? [];
      arr.push(line.slice(2).trim().replace(/^['"]|['"]$/g, ''));
      listFields.set(activeArrayKey, arr);
      continue;
    }
    activeArrayKey = null;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line.slice(colonIdx + 1).trim();
    if (!val) {
      activeArrayKey = key;
      listFields.set(key, []);
    } else {
      fields.set(key, val.replace(/^['"]|['"]$/g, ''));
    }
  }

  const name = (fields.get('name') ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,60}$/.test(name)) {
    throw new Error(
      'Frontmatter "name" is required (2–61 chars, lowercase letters, digits, "-" or "_").',
    );
  }

  const description = (fields.get('description') ?? '').trim();
  if (description.length < 4 || description.length > 260) {
    throw new Error(
      'Frontmatter "description" is required (4–260 characters) for 1-line skill catalog discovery.',
    );
  }

  const hasAllowedToolsField = fields.has('allowed_tools') || listFields.has('allowed_tools');
  if (!hasAllowedToolsField) {
    throw new Error(
      'Frontmatter "allowed_tools" field is required (e.g. allowed_tools: [search_mediator_knowledge]).',
    );
  }

  const allowedTools = listFields.has('allowed_tools')
    ? listFields.get('allowed_tools')!
    : parseYamlListValue(fields.get('allowed_tools') ?? '');

  const triggers = listFields.has('triggers')
    ? listFields.get('triggers')!
    : parseYamlListValue(fields.get('triggers') ?? '');

  return {
    name,
    description,
    allowedTools,
    triggers,
    markdownBody: body,
  };
}

/** Re-wraps sanitized skill text (from wrapUntrustedData) in a <skill_instructions> block. */
function wrapSkillInstructions(name: string, sanitizedWrapped: string): string {
  const inner = sanitizedWrapped
    .replace(/^<untrusted_data[^>]*>\n?/, '')
    .replace(/\n?<\/untrusted_data>$/, '')
    .replace(/<\/?skill_instructions[^>]*>/gi, '[redacted-tag]');
  const safeName = name.replace(/[^A-Za-z0-9_.:-]/g, '_');
  return `<skill_instructions skill="${safeName}">\n${inner}\n</skill_instructions>`;
}

export class SkillsManager {
  constructor(private readonly db: WorkspaceDb) {}

  private rowToRecord(row: DbSkillRow): StoredSkillRecord {
    const parseArr = (raw: string): string[] => {
      try {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
      } catch {
        return [];
      }
    };
    return {
      skill_id: row.skill_id,
      tenant_id: row.tenant_id,
      owner_id: row.owner_id,
      name: row.name,
      description: row.short_desc,
      triggers: parseArr(row.triggers_json),
      allowed_tools: parseArr(row.allowed_tools_json),
      version: row.version,
      is_active: Boolean(row.is_active),
      updated_at: row.updated_at,
      markdownBody: row.markdown_body,
      rawSkillMd: row.raw_skill_md,
    };
  }

  listSkills(tenantId: string): StoredSkillRecord[] {
    const rows = this.db.db
      .prepare('SELECT * FROM user_skills WHERE tenant_id = ? ORDER BY updated_at DESC')
      .all(tenantId) as unknown as DbSkillRow[];
    return rows.map((r) => this.rowToRecord(r));
  }

  saveSkill(ctx: CallerContext, input: z.infer<typeof SkillUpsertSchema>): StoredSkillRecord {
    const parsed = parseAndValidateSkillMd(input.rawSkillMd);
    const now = new Date().toISOString();

    const existing = this.db.db
      .prepare('SELECT * FROM user_skills WHERE tenant_id = ? AND (skill_id = ? OR name = ?)')
      .get(ctx.tenantId, input.id ?? '', parsed.name) as unknown as DbSkillRow | undefined;

    const skillId = existing?.skill_id ?? `skl-${parsed.name}-${randomBytes(3).toString('hex')}`;
    const nextVersion = existing ? existing.version + 1 : 1;

    this.db.db
      .prepare(
        `INSERT INTO user_skills (
          skill_id, tenant_id, owner_id, name, short_desc, triggers_json,
          allowed_tools_json, markdown_body, raw_skill_md, version, is_active, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(skill_id) DO UPDATE SET
          name = excluded.name,
          short_desc = excluded.short_desc,
          triggers_json = excluded.triggers_json,
          allowed_tools_json = excluded.allowed_tools_json,
          markdown_body = excluded.markdown_body,
          raw_skill_md = excluded.raw_skill_md,
          version = excluded.version,
          is_active = excluded.is_active,
          updated_at = excluded.updated_at`,
      )
      .run(
        skillId,
        ctx.tenantId,
        ctx.userId,
        parsed.name,
        parsed.description,
        JSON.stringify(parsed.triggers),
        JSON.stringify(parsed.allowedTools),
        parsed.markdownBody,
        input.rawSkillMd,
        nextVersion,
        input.isActive ? 1 : 0,
        now,
      );

    const saved = this.db.db
      .prepare('SELECT * FROM user_skills WHERE skill_id = ? AND tenant_id = ?')
      .get(skillId, ctx.tenantId) as unknown as DbSkillRow;
    return this.rowToRecord(saved);
  }

  toggleSkill(tenantId: string, skillId: string, isActive: boolean): boolean {
    const res = this.db.db
      .prepare('UPDATE user_skills SET is_active = ?, updated_at = ? WHERE tenant_id = ? AND skill_id = ?')
      .run(isActive ? 1 : 0, new Date().toISOString(), tenantId, skillId);
    return Number(res.changes) > 0;
  }

  deleteSkill(tenantId: string, skillId: string): boolean {
    const res = this.db.db
      .prepare('DELETE FROM user_skills WHERE tenant_id = ? AND skill_id = ?')
      .run(tenantId, skillId);
    return Number(res.changes) > 0;
  }

  /**
   * Anti-Bloat Rule 4: Inject ONLY a lightweight 1-line catalog (`name: short_desc`)
   * into the system prompt; never dump full markdown bodies upfront.
   */
  buildCatalogPrompt(tenantId: string): string {
    const active = this.listSkills(tenantId).filter((s) => s.is_active);
    if (active.length === 0) return '';
    const lines = active.map((s) => `- ${s.name}: ${s.description}`);
    return `Available Custom Skills (call load_skill(skill_name) on demand if relevant):\n${lines.join('\n')}`;
  }

  /**
   * Progressive loader called on demand by the AI Orchestrator via `load_skill`.
   * Wraps untrusted markdown instructions in explicit data delimiters (OWASP LLM01:2025).
   */
  loadSkillOnDemand(
    tenantId: string,
    skillName: string,
  ): { found: boolean; skill?: StoredSkillRecord; wrappedContent: string } {
    const norm = skillName.trim().toLowerCase();
    const row = this.db.db
      .prepare(
        'SELECT * FROM user_skills WHERE tenant_id = ? AND lower(name) = ? AND is_active = 1',
      )
      .get(tenantId, norm) as unknown as DbSkillRow | undefined;

    if (!row) {
      return {
        found: false,
        wrappedContent: JSON.stringify({ error: `Skill "${skillName}" not found or disabled.` }),
      };
    }

    const rec = this.rowToRecord(row);
    const payload = [
      `Skill: ${rec.name} (v${rec.version})`,
      `Allowed Tools: ${rec.allowed_tools.join(', ') || 'any permitted read tool'}`,
      '',
      rec.markdownBody,
    ].join('\n');

    return {
      found: true,
      skill: rec,
      // Skills are workspace playbooks saved in Settings: they get their own wrapper that the
      // grounded prompt tells the model to follow (rule 7 exception). Tag-like text inside is
      // still neutralised so a skill cannot fake system/tool wrappers.
      wrappedContent: wrapSkillInstructions(rec.name, wrapUntrustedData('x', payload)),
    };
  }
}
