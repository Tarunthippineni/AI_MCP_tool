import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ConnectionCards } from '../components/ConnectionCards.js';
import { ConnectWizardModal } from '../components/ConnectWizardModal.js';
import { ActiveSourcesIndicator, ChatOnboardingChecklist, ToolExecutionRows } from '../components/ChatAssist.js';
import {
  resetClientStoreForTests,
  setWorkspaceSnapshotState,
  type ToolExecutionBadge,
  type WorkspaceSnapshot,
} from '../store/appStore.js';
import {
  buildConnectionCards,
  buildDynamicSuggestedPrompts,
  buildOnboardingSteps,
  formatPlainExecutionRow,
} from '../ui/copy.js';

function makeSnapshot(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    aiProviders: { activeProviderId: null, primarySlot: null, fastSlot: null, providers: [] },
    activeProvider: null,
    dataApis: [
      {
        id: 'api-po',
        name: 'SAP Purchase Orders',
        toolName: 'sap_purchase_orders',
        description: 'Purchase orders with supplier and amount.',
        url: 'https://user:pw@erp.example.test/odata/PurchaseOrders?sap-client=100',
        method: 'GET',
        accessMode: 'read-only',
        headers: [],
        queryParams: [],
        bodyTemplate: '',
        envSecrets: {},
        enabled: true,
        connected: true,
        lastStatus: 200,
        lastSyncedAt: new Date().toISOString(),
      },
      {
        id: 'api-hr',
        name: 'HR Leave',
        toolName: 'hr_leave',
        description: '',
        url: 'https://hr.example.test/leave',
        method: 'GET',
        headers: [],
        queryParams: [],
        bodyTemplate: '',
        envSecrets: {},
        enabled: false,
        connected: false,
      },
    ],
    mcpServers: [
      {
        id: 'mcp-sap',
        name: 'SAP Enterprise Projects',
        transport: 'http',
        target: 'https://mcp.example.test/mcp?token=abc',
        envKeys: [],
        connected: true,
        enabled: true,
        lastTestedAt: new Date().toISOString(),
        tools: [
          { name: 'list_projects', description: 'List projects', inputSchema: {}, accessMode: 'read-only', enabled: true },
          { name: 'update_project', description: 'Update', inputSchema: {}, accessMode: 'write', enabled: true },
          { name: 'delete_project', description: 'Delete', inputSchema: {}, accessMode: 'write', enabled: true },
        ],
      },
      {
        id: 'mcp-crm',
        name: 'CRM Connector',
        transport: 'sse',
        target: 'https://crm.example.test/sse',
        envKeys: [],
        connected: false,
        enabled: true,
        lastError: 'Handshake failed',
        tools: [],
      },
    ],
    skillsCount: 0,
    mediatorCount: 0,
    ragContext: '',
    connectedCount: 2,
    ...overrides,
  };
}

const sapExec: ToolExecutionBadge = {
  id: 'exec-1',
  callId: 'c1',
  source: 'mcp',
  providerName: 'SAP Enterprise Projects',
  toolName: 'list_projects',
  status: 'success',
  durationMs: 120,
  summary: 'MCP OK (120ms)',
  recordCount: 12,
  arguments: { status: 'Released' },
};

describe('Phase 3: plain-language copy helpers', () => {
  it('formats tool rows in plain language', () => {
    expect(formatPlainExecutionRow(sapExec)).toBe('Checked SAP Enterprise Projects · 12 records · just now');
    expect(formatPlainExecutionRow({ ...sapExec, recordCount: 1 })).toBe('Checked SAP Enterprise Projects · 1 record · just now');
    expect(formatPlainExecutionRow({ ...sapExec, status: 'error', summary: 'Timed out' })).toBe(
      'Could not check SAP Enterprise Projects · Timed out',
    );
  });

  it('builds unified connection cards with status, access level and masked technical details', () => {
    const cards = buildConnectionCards(makeSnapshot());
    const byName = Object.fromEntries(cards.map((c) => [c.name, c]));
    expect(byName['SAP Enterprise Projects']).toMatchObject({ statusLabel: 'Connected', accessLabel: 'Can delete (asks approval)' });
    expect(byName['CRM Connector']).toMatchObject({ statusLabel: 'Needs attention', accessLabel: 'Read only' });
    expect(byName['SAP Purchase Orders']).toMatchObject({ statusLabel: 'Connected', accessLabel: 'Read only', lastSyncedLabel: 'just now' });
    expect(byName['HR Leave']).toMatchObject({ statusLabel: 'Disabled' });
    const technical = JSON.stringify(cards.map((c) => c.technical));
    expect(technical).not.toContain('pw@');
    expect(technical).not.toContain('sap-client');
    expect(technical).not.toContain('token=abc');
  });

  it('derives suggested prompts and onboarding steps from what is connected', () => {
    expect(buildDynamicSuggestedPrompts(makeSnapshot({ dataApis: [], mcpServers: [] }))).toEqual([
      'What sources are connected?',
      'Summarize workspace capabilities',
      'Help me connect an app or API',
    ]);
    const prompts = buildDynamicSuggestedPrompts(makeSnapshot());
    expect(prompts).toContain('List active SAP enterprise projects');
    expect(prompts).toContain('What sources are connected?');

    // An SAP API gateway (sales orders etc.) with no project tools must not suggest projects.
    const gatewayOnly = buildDynamicSuggestedPrompts(
      makeSnapshot({
        dataApis: [{ ...makeSnapshot().dataApis[0]!, name: 'SAP A_SalesOrder (Query)', toolName: 'query_a_salesorder' }],
        mcpServers: [
          {
            ...makeSnapshot().mcpServers[0]!,
            name: 'enterprise-api-gateway_mcp',
            tools: ['list_domains', 'search_apis', 'describe_api', 'execute_api'].map((name) => ({
              name,
              description: name,
              inputSchema: {},
              accessMode: 'read-only' as const,
              enabled: true,
            })),
          },
        ],
      }),
    );
    expect(gatewayOnly).not.toContain('List active SAP enterprise projects');
    expect(gatewayOnly).toContain('Show the 5 latest sales orders');

    expect(buildOnboardingSteps(makeSnapshot()).map((s) => s.done)).toEqual([false, true]);
    expect(
      buildOnboardingSteps(
        makeSnapshot({ activeProvider: { id: 'p', label: 'Google AI', provider: 'google', model: 'gemini-2.5-flash' } }),
      ).every((s) => s.done),
    ).toBe(true);
  });
});

describe('Phase 3: chat rows, sources indicator and onboarding', () => {
  afterEach(() => cleanup());

  it('shows a plain row that expands to the technical tool details', () => {
    render(<ToolExecutionRows executions={[sapExec]} />);
    const summary = screen.getByText('Checked SAP Enterprise Projects · 12 records · just now');
    // Native <details>/<summary>: collapsed by default, expands when the plain row is clicked.
    expect(summary.tagName).toBe('SUMMARY');
    const details = summary.closest('details')!;
    expect(details.open).toBe(false);
    expect(within(details).getByText(/MCP · list_projects · MCP OK \(120ms\)/)).toBeTruthy();
    expect(within(details).getByText(/"status":"Released"/)).toBeTruthy();
    expect(within(details).getByText(/120 ms/)).toBeTruthy();
  });

  it('shows active sources near the composer and a 2-step checklist that ticks itself', () => {
    const onAddAiKey = vi.fn();
    const snapshot = makeSnapshot();
    render(
      <>
        <ActiveSourcesIndicator snapshot={snapshot} />
        <ChatOnboardingChecklist snapshot={snapshot} onAddAiKey={onAddAiKey} />
      </>,
    );
    expect(screen.getByRole('status', { name: 'Active sources' }).textContent).toBe(
      'Connected sources: SAP Enterprise Projects, CRM Connector, SAP Purchase Orders',
    );
    const checklist = screen.getByRole('region', { name: 'Get started checklist' });
    const items = within(checklist).getAllByRole('listitem');
    expect(items[0]!.getAttribute('data-done')).toBe('false');
    expect(items[1]!.getAttribute('data-done')).toBe('true');
    fireEvent.click(within(checklist).getByRole('button', { name: 'Add an AI key' }));
    expect(onAddAiKey).toHaveBeenCalledTimes(1);
  });
});

describe('Phase 3: Connection Cards and "Connect something" wizard', () => {
  beforeEach(() => {
    resetClientStoreForTests();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders unified cards with badges, collapsed technical details and a working Test action', async () => {
    const snapshot = makeSnapshot();
    act(() => setWorkspaceSnapshotState(snapshot));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) === '/api/data-apis/api-po/retest') {
        return new Response(JSON.stringify({ connected: true, status: 200, statusText: 'OK', snapshot }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    render(<ConnectionCards />);
    const list = screen.getByRole('list', { name: 'Connection cards' });
    const sapCard = within(list).getByRole('listitem', { name: 'Connection SAP Enterprise Projects' });
    expect(within(sapCard).getByText('Connected')).toBeTruthy();
    expect(within(sapCard).getByText('Can delete (asks approval)')).toBeTruthy();
    const tech = within(sapCard).getByText('Technical details').closest('details')!;
    expect(tech.open).toBe(false);
    expect(within(tech).getByText('MCP (http)')).toBeTruthy();

    expect(within(list).getByRole('listitem', { name: 'Connection HR Leave' }).textContent).toContain('Disabled');

    const poCard = within(list).getByRole('listitem', { name: 'Connection SAP Purchase Orders' });
    for (const label of ['Test SAP Purchase Orders', 'Refresh data for SAP Purchase Orders', 'Disable SAP Purchase Orders', 'Remove SAP Purchase Orders']) {
      expect(within(poCard).getByRole('button', { name: label })).toBeTruthy();
    }
    fireEvent.click(within(poCard).getByRole('button', { name: 'Test SAP Purchase Orders' }));
    expect(await within(poCard).findByText('SAP Purchase Orders answered (HTTP 200).')).toBeTruthy();
    expect(fetchSpy).toHaveBeenCalledWith('/api/data-apis/api-po/retest', expect.objectContaining({ method: 'POST' }));
  });

  it('connects a business app by link and shows a plain summary; Advanced opens the full Plugins modal', async () => {
    const snapshot = makeSnapshot();
    act(() => setWorkspaceSnapshotState(snapshot));
    let sentBody: Record<string, unknown> = {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input) === '/api/connections/detect') {
        sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            result: {
              ok: true,
              kind: 'data-source',
              technicalKind: 'odata',
              name: 'SAP Enterprise Projects',
              plainSummary: 'Connected "SAP Enterprise Projects" with 2 readable data collection(s): A_EnterpriseProject, A_EnterpriseProjectElement.',
              accessLevel: 'read-only',
              accessLabel: 'Read only',
              capabilities: ['A_EnterpriseProject', 'A_EnterpriseProjectElement'],
              importedApisCount: 2,
              importedApiNames: ['SAP Enterprise Projects: A_EnterpriseProject', 'SAP Enterprise Projects: A_EnterpriseProjectElement'],
              apiIds: ['a1', 'a2'],
            },
            snapshot,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const onClose = vi.fn();
    const onOpenAdvanced = vi.fn();
    render(<ConnectWizardModal open onClose={onClose} onOpenAdvanced={onOpenAdvanced} />);
    const dialog = screen.getByRole('dialog', { name: 'Connect something' });
    expect(within(dialog).getByRole('button', { name: /Add an AI Key/ })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: /Connect a Business App/ }));

    fireEvent.change(within(dialog).getByLabelText('App web link'), {
      target: { value: 'https://sap.example.test/sap/opu/odata/sap/API_ENTERPRISE_PROJECT_SRV' },
    });
    fireEvent.change(within(dialog).getByLabelText('Sign-in details (optional)'), { target: { value: 'USER:pass' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Detect and connect' }));

    const result = await within(dialog).findByRole('region', { name: 'Connection result' });
    expect(result.textContent).toContain('2 readable data collection(s)');
    expect(within(result).getByText('Read only')).toBeTruthy();
    expect(result.textContent).toContain('Also added 2 data sources');
    expect(sentBody).toEqual({
      url: 'https://sap.example.test/sap/opu/odata/sap/API_ENTERPRISE_PROJECT_SRV',
      credentials: 'USER:pass',
    });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced' }));
    expect(onClose).toHaveBeenCalled();
    expect(onOpenAdvanced).toHaveBeenCalledTimes(1);
  });

  it('shows a clear error when detection fails', async () => {
    act(() => setWorkspaceSnapshotState(makeSnapshot()));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Sign-in required: that service rejected access.' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    render(<ConnectWizardModal open initialStep="business-app" onClose={vi.fn()} onOpenAdvanced={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: 'Connect something' });
    fireEvent.change(within(dialog).getByLabelText('App web link'), { target: { value: 'https://locked.example.test/odata' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Detect and connect' }));
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/Sign-in required/);
  });
});
