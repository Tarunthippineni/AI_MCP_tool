/**
 * Built-in skills that every tenant gets once. They are stored as normal SKILL.md rows in
 * user_skills, so admins can edit, disable or delete them in Settings -> Skills like any other
 * skill. A per-tenant marker in schema_migrations makes sure a deleted built-in skill is not
 * re-created on the next server start.
 */
import type { WorkspaceDb } from './db.js';
import type { SkillsManager } from './skillsManager.js';

export const CHARTS_SKILL_NAME = 'charts-and-analytics';

export const CHARTS_SKILL_MD = `---
name: ${CHARTS_SKILL_NAME}
description: Use when the user asks for a chart, graph, plot, trend, comparison, ranking, top-N or breakdown of business data.
allowed_tools: [aggregate_api, execute_api, analyze_records]
triggers: [chart, graph, plot, visualize, trend, compare, comparison, top, ranking, breakdown, by month, by customer, distribution]
---
# Charts and analytics

## 1. Get exact numbers first
- Enterprise gateway data: call \`aggregate_api\` with \`group_by\` and \`metric\` (count / sum / avg / min / max),
  plus \`sum_field\` for sums (dotted paths such as \`to_Item.NetAmount\` expand line items),
  \`filter\` for date ranges and \`top_n\` for rankings.
- Synced workspace records: call \`analyze_records\` with \`groupBy\` and \`aggregates\`.
- Never add up, average or count rows yourself, and never take numbers from memory or older answers.

## 2. Choose the chart type
- **bar**: compare categories (customers, products, statuses). Sort descending.
- **line**: a trend over time (days, weeks, months). Keep x in time order and fill missing periods with 0 only if the tool says there were no records.
- **pie**: parts of one whole, only with 6 slices or fewer, and only for counts/amounts that add up to a total.
- More than 12 categories: keep the top 11 and group the rest as "Others" (use the tool's totals, do not estimate).

## 3. Output format (the chat renders this block as a chart)
Output exactly one fenced code block with the language \`chart\`:

\`\`\`chart
{"type":"bar","title":"Net amount by customer (Nov 2026)","x":["Customer A","Customer B"],"series":[{"name":"Net amount","values":[1200.5,800]}],"unit":"EUR"}
\`\`\`

Rules:
- \`x\` and every \`values\` array have the same length.
- Values are plain JSON numbers copied from the tool result (no thousands separators, no strings).
- Use 1–3 series; give each series a short \`name\`. \`unit\` is optional (currency or "orders").
- Keep labels short (shorten long names, keep IDs exact).

## 4. After the chart
- 1–2 sentences with the key takeaway (largest, smallest, trend direction).
- Name the source (API / connection) and the time range used.
- If the tool returned nothing or failed, say so plainly and do not draw an empty or guessed chart.
`;

interface BuiltInSkill {
  name: string;
  rawSkillMd: string;
}

const BUILT_IN_SKILLS: BuiltInSkill[] = [{ name: CHARTS_SKILL_NAME, rawSkillMd: CHARTS_SKILL_MD }];

/** Adds missing built-in skills to every tenant once. Safe to call on every start. */
export function seedBuiltInSkills(skills: SkillsManager, db: WorkspaceDb): number {
  let tenants: string[] = [];
  try {
    const rows = db.db
      .prepare(
        `SELECT tenant_id FROM users
         UNION SELECT tenant_id FROM tenant_settings
         UNION SELECT 'tenant-default'`,
      )
      .all() as unknown as Array<{ tenant_id: string }>;
    tenants = rows.map((r) => String(r.tenant_id)).filter(Boolean);
  } catch {
    tenants = ['tenant-default'];
  }

  let added = 0;
  for (const tenantId of tenants) {
    for (const skill of BUILT_IN_SKILLS) {
      const markerId = `seed_skill:${skill.name}:${tenantId}`;
      const seeded = db.db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(markerId);
      if (seeded) continue;
      const exists = skills.listSkills(tenantId).some((s) => s.name === skill.name);
      if (!exists) {
        skills.saveSkill(
          { userId: 'system', tenantId, aclRoles: ['admin'], sessionId: 'built-in-skills' },
          { rawSkillMd: skill.rawSkillMd, isActive: true },
        );
        added += 1;
      }
      db.db
        .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
        .run(markerId, new Date().toISOString());
    }
  }
  return added;
}
