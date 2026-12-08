/**
 * Enterprise API Gateway prompt sections (Steps 1 + 2 of the gateway latency/accuracy plan).
 *
 *  - Step 1: the gateway's compact API catalog is put in the system prompt up front, so the model
 *    can call execute_api / aggregate_api on its FIRST step instead of spending LLM and MCP round
 *    trips on list_domains / search_apis / describe_api.
 *  - Step 2: Enterprise gateway rules (OData V2/V4 date literals, "latest" tie-break sorting, exact
 *    server-side counting, $select) are added ONLY when a gateway is connected, so other
 *    workspaces do not carry irrelevant instructions.
 *
 * Pure functions: no I/O, deterministic output, unit-testable.
 */
import type { ManifestMcpCatalogApi } from './workspaceManifest.js';
import { scrubSecrets } from './workspaceManifest.js';

/** A connected MCP server that exposes the gateway meta-tools (search_apis + execute_api). */
export interface GatewayServerInfo {
  id: string;
  name: string;
  /** Underlying MCP tool names exposed by the server (execute_api, aggregate_api, ...). */
  toolNames: string[];
  catalogApis: ManifestMcpCatalogApi[];
}

/** Hard cap so a very large catalog cannot blow the prompt; beyond it the model uses search_apis. */
export const GATEWAY_CATALOG_MAX_APIS = 60;
const SUMMARY_MAX_CHARS = 150;

/** True when an MCP server exposes the enterprise API gateway meta-tools. */
export function isGatewayToolSet(toolNames: string[]): boolean {
  const set = new Set(toolNames);
  return set.has('execute_api') && set.has('search_apis');
}

function oneLine(text: string, max: number): string {
  const clean = scrubSecrets(text).replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 3).trimEnd()}...` : clean;
}

function catalogLine(api: ManifestMcpCatalogApi): string {
  const meta = [api.domain, api.access, api.odataVersion].filter((x) => x && String(x).trim()).join(', ');
  const summary = api.summary ? `: ${oneLine(api.summary, SUMMARY_MAX_CHARS)}` : '';
  const params = api.params && api.params.length > 0 ? ` | params: ${api.params.slice(0, 12).join(', ')}` : '';
  return `- \`${api.api_id}\`${meta ? ` [${meta}]` : ''}${summary}${params}`;
}

/**
 * Step 1: "PREFETCHED API CATALOG" block. Empty string when no gateway has a catalog
 * (for example a gateway connected by URL, whose catalog was never indexed): the model then
 * falls back to search_apis, which still works, just with one more round trip.
 */
export function buildGatewayCatalogBlock(servers: GatewayServerInfo[]): string {
  const sections: string[] = [];
  for (const srv of servers) {
    const apis = srv.catalogApis ?? [];
    if (apis.length === 0) continue;
    const shown = apis.slice(0, GATEWAY_CATALOG_MAX_APIS).map(catalogLine);
    const more =
      apis.length > shown.length
        ? `\n(+${apis.length - shown.length} more APIs: use search_apis to find them.)`
        : '';
    sections.push(
      `PREFETCHED API CATALOG for "${oneLine(srv.name, 60)}" (${apis.length} APIs, already discovered):\n` +
        `${shown.join('\n')}${more}`,
    );
  }
  return sections.join('\n\n');
}

/**
 * Step 2: Enterprise gateway rules. Only call when at least one gateway server is connected.
 * `hasCatalog` switches the "call directly on the first step" instruction on.
 */
export function buildSapGatewayRules(opts: { hasCatalog: boolean; hasAggregate: boolean }): string {
  const lines: string[] = ['ENTERPRISE API GATEWAY RULES (a gateway is connected):'];

  lines.push(
    opts.hasCatalog
      ? '1. If the needed api_id is in the PREFETCHED API CATALOG, call execute_api' +
          (opts.hasAggregate ? ' or aggregate_api' : '') +
          ' DIRECTLY on your first step. Do NOT call list_domains, search_apis or describe_api first. ' +
          'Call describe_api only when you need the full nested example payload for a write API, or after an invalid_params error. ' +
          'Call search_apis only if the API is not in the catalog. Never invent an api_id.'
      : '1. Find the API with search_apis, check its fields with describe_api, then call execute_api. Never invent an api_id.',
  );
  lines.push(
    '2. Pass execute_api `params` as a JSON object keyed by exact OData parameter names, e.g. ' +
      '{"$top": 5, "$orderby": "CreationDate desc,SalesOrder desc"}. Never a string, never a query string, never placeholder values like <ID> or TBD.',
  );
  lines.push(
    '3. Listing without an ID ("latest", "recent", "show", "list"): call the matching list_* API with $top and $orderby. Do not ask the user for an ID.',
  );
  lines.push(
    '4. "Latest" needs a tie-breaker because enterprise systems can use several number ranges: purchase orders ' +
      '$orderby="CreationDate desc,PurchaseOrder desc"; sales orders $orderby="CreationDate desc,SalesOrder desc". ' +
      'Never sort by the document number alone.',
  );
  lines.push(
    '5. Date filters go in $filter, server side, and the literal depends on the API\'s OData version shown in the catalog: ' +
      "OData V2 -> CreationDate ge datetime'2026-11-01T00:00:00'; OData V4 -> CreationDate ge 2026-11-01 (unquoted). " +
      'Never filter or count dates yourself.',
  );
  lines.push(
    '6. For list queries add $select with only the columns needed for the answer, unless the user asks for all fields. ' +
      'For "all" / "export all" use fetch_all=true and report the count, not hundreds of rows.',
  );
  if (opts.hasAggregate) {
    lines.push(
      '7. Counts, totals, sums, averages, top-N, rankings ("how many", "total", "top 5", "best-selling", "by customer"): ' +
        'call aggregate_api on the FIRST step, e.g. aggregate_api(api_id="list_sales_orders", metric="count", select="SalesOrder"), ' +
        'or with group_by / sum_field (dotted paths like "to_Item.NetAmount" expand line items). ' +
        'Never count rows from a $top-limited list, and never answer such questions from chat history or memory.',
    );
  } else {
    lines.push(
      '7. Counts and totals: use an exact server-side query ($count / $inlinecount or a filter). Never count rows from a $top-limited list.',
    );
  }
  lines.push(
    '8. Write APIs: call execute_api WITHOUT confirm_token. The gateway returns a preview and the app asks the user for approval. Never invent or reuse a confirm_token. ' +
      'If required business values are missing, ask the user for them first.',
  );
  lines.push(
    '9. Live SAP data always comes from these tools. Never answer SAP figures from memory, earlier answers or synced copies when the gateway can be queried.',
  );
  return lines.join('\n');
}
