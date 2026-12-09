import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from '../App.js';
import { resetClientStoreForTests } from '../store/appStore.js';

describe('Universal AI Chat Workspace Frontend (All 5 Modules)', () => {
  afterEach(() => {
    cleanup();
    resetClientStoreForTests();
    vi.restoreAllMocks();
  });

  it('requires login, unlocks via password/PIN, fits full-screen workspace, edits profile, auto-detects AI keys, manages Data APIs & drag-drops MCP files', async () => {
    let authedUser: Record<string, unknown> | null = null;
    const mockSnapshot = {
      aiProviders: {
        activeProviderId: null as string | null,
        providers: [] as Array<Record<string, unknown>>,
      },
      activeProvider: null as Record<string, unknown> | null,
      dataApis: [] as Array<Record<string, unknown>>,
      mcpServers: [] as Array<Record<string, unknown>>,
      ragContext: 'Use Markdown tables',
      connectedCount: 0,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url === '/api/auth/session') {
        return new Response(
          JSON.stringify({ authenticated: Boolean(authedUser), user: authedUser }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === '/api/auth/login' && method === 'POST') {
        authedUser = {
          id: 'usr-1',
          tenantId: 'tenant-default',
          username: 'admin',
          email: 'admin@workspace.local',
          name: 'Alex Morgan',
          role: 'AI Systems Architect',
          aclRoles: ['admin', 'member'],
          avatarUrl: '',
          hasPin: true,
          preferences: {
            theme: 'light',
            defaultView: 'workspace',
            autoOpenMini: false,
            hitlConfirmMutations: true,
            systemInstruction: 'Be helpful.',
          },
          vaultStatus: {
            encryptedAtRest: true,
            algorithm: 'aes-256-gcm',
            secureFolder: '.secure',
            masterKeySource: 'local-dev-keyfile',
          },
          createdAt: '2026-12-03T10:00:00.000Z',
        };
        return new Response(
          JSON.stringify({ authenticated: true, user: authedUser }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === '/api/auth/logout' && method === 'POST') {
        authedUser = null;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      if (url === '/api/profile' && method === 'PUT') {
        authedUser = {
          ...authedUser!,
          ...(body.name ? { name: body.name } : {}),
          ...(body.role ? { role: body.role } : {}),
          ...(body.preferences
            ? { preferences: { ...(authedUser!.preferences as object), ...(body.preferences as object) } }
            : {}),
        };
        return new Response(
          JSON.stringify({ user: authedUser }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === '/api/workspace/snapshot') {
        return new Response(JSON.stringify(mockSnapshot), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === '/api/providers/detect-validate' && method === 'POST') {
        const prov = {
          id: 'ai-anthropic-1',
          label: 'Anthropic Claude',
          provider: 'anthropic',
          hasApiKey: true,
          maskedApiKey: 'sk-a••••9999',
          baseUrl: 'https://api.anthropic.com/v1',
          activeModel: 'claude-sonnet-4-20250514',
          availableModels: ['claude-sonnet-4-20250514', 'claude-haiku-3.5'],
          enabled: true,
          connected: true,
        };
        mockSnapshot.aiProviders.providers = [prov];
        mockSnapshot.aiProviders.activeProviderId = prov.id;
        mockSnapshot.activeProvider = {
          id: prov.id,
          label: prov.label,
          provider: prov.provider,
          model: prov.activeModel,
        };
        mockSnapshot.connectedCount = 1;
        return new Response(
          JSON.stringify({
            connected: true,
            detectedProvider: 'anthropic',
            confidence: 'prefix',
            models: prov.availableModels,
            snapshot: mockSnapshot,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === '/api/data-apis/test' && method === 'POST') {
        const apiEntry = {
          id: 'dapi-1',
          name: String(body.name ?? 'Orders API'),
          toolName: 'orders_api',
          description: String(body.description ?? ''),
          url: String(body.url ?? ''),
          method: String(body.method ?? 'PUT'),
          headers: [],
          queryParams: [],
          bodyTemplate: String(body.bodyTemplate ?? ''),
          envSecrets: { API_TOKEN: '••••5678' },
          enabled: true,
          connected: true,
          lastStatus: 200,
        };
        mockSnapshot.dataApis = [apiEntry];
        mockSnapshot.connectedCount = 2;
        return new Response(
          JSON.stringify({ connected: true, status: 200, statusText: 'OK', preview: '{}', snapshot: mockSnapshot }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === '/api/mcp/ingest' && method === 'POST') {
        const srv = {
          id: 'mcp-weather',
          name: 'weather_server',
          transport: 'stdio',
          target: 'python ./mcp-servers/weather_server.py',
          runtime: 'python',
          envKeys: ['WEATHER_API_KEY'],
          connected: true,
          enabled: true,
          tools: [{ name: 'get_forecast', description: 'Get weather forecast', inputSchema: {}, enabled: true }],
        };
        mockSnapshot.mcpServers = [srv];
        mockSnapshot.connectedCount = 3;
        return new Response(
          JSON.stringify({
            ok: true,
            summary: ['Saved script ./mcp-servers/weather_server.py (auto-detected runtime: python)'],
            boundEnvKeys: ['WEATHER_API_KEY'],
            savedScripts: [{ fileName: 'weather_server.py', runtime: 'python', path: './mcp-servers/weather_server.py' }],
            snapshot: mockSnapshot,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === '/api/chat' && method === 'POST') {
        return new Response(
          JSON.stringify({
            text: '| Tool | Result |\n| --- | --- |\n| Orders API | HTTP 200 OK |',
            model: 'claude-sonnet-4-20250514',
            providerLabel: 'Anthropic Claude',
            toolExecutions: [
              {
                id: 'ex-1',
                callId: 'c1',
                source: 'data-api',
                providerName: 'Orders API',
                toolName: 'orders_api',
                status: 'success',
                httpStatus: 200,
                durationMs: 40,
                summary: 'HTTP 200 (40ms)',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response('{}', { status: 404 });
    });

    render(<App />);

    // 1. Login gate renders first
    expect(await screen.findByRole('region', { name: 'Workspace Authentication' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Fill Demo' }));
    fireEvent.click(screen.getByRole('button', { name: /Sign In to Workspace/i }));

    // 2. Full-screen workspace loads after auth
    const workspace = await screen.findByLabelText('Integration Assistance Workspace');
    expect(workspace.className).toContain('is-page');
    const legacyCompanyRegex = new RegExp(['Company', 'Data'].join('\\s+'), 'i');
    expect(screen.queryByText(legacyCompanyRegex)).toBeNull();

    // 3. Movable Floating Mini Window works cleanly inside Settings -> Workspace
    fireEvent.click(screen.getByRole('button', { name: /Settings/i }));
    fireEvent.click(screen.getByRole('tab', { name: /Workspace/i }));
    fireEvent.click(screen.getByRole('button', { name: /Mini Window/i }));
    const dialog = screen.getByRole('dialog', { name: 'Floating AI Assistant Window' });
    const header = dialog.querySelector('header.advisor-header')!;
    fireEvent.mouseDown(header, { clientX: 640, clientY: 185, button: 0 });
    fireEvent.mouseMove(window, { clientX: 340, clientY: 125 });
    fireEvent.mouseUp(window);
    expect(dialog.style.left).toBe('286px');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close AI Assistant' }));

    // 4. Settings View & Inline Profile Editing works cleanly in Account tab
    fireEvent.click(screen.getByRole('tab', { name: /Account/i }));
    expect(screen.getByText(/AES-256-GCM · \.secure/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Edit Profile/i }));
    fireEvent.change(screen.getByLabelText('Full Name'), { target: { value: 'Taylor Chen' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Profile/i }));
    expect(await screen.findByText('Taylor Chen')).toBeTruthy();

    // 5. PluginsModal opens from Settings -> Connections: Provider Auto-Detection + Data APIs + Drag-and-Drop MCP
    fireEvent.click(screen.getByRole('tab', { name: /Connections/i }));
    fireEvent.click(screen.getByRole('button', { name: /Plugins/i }));
    const modal = screen.getByRole('dialog', { name: 'Universal Plugins & Integrations' });

    // AI key prefix auto-detection
    const keyInput = within(modal).getByLabelText('API Key');
    fireEvent.change(keyInput, { target: { value: 'sk-ant-api03-test9999' } });
    expect(within(modal).getByText('Auto-Detected: Anthropic Claude')).toBeTruthy();
    fireEvent.click(within(modal).getByRole('button', { name: /Detect & Fetch Models/i }));
    expect(await within(modal).findByText(/2 models loaded/i)).toBeTruthy();

    // Data APIs tab (all HTTP methods supported)
    fireEvent.click(within(modal).getByRole('tab', { name: /Data APIs/i }));
    expect(within(modal).queryByText(legacyCompanyRegex)).toBeNull();
    fireEvent.change(within(modal).getByLabelText('API Name'), { target: { value: 'Orders API' } });
    fireEvent.change(within(modal).getByLabelText('HTTP Method'), { target: { value: 'PUT' } });
    fireEvent.click(within(modal).getByRole('button', { name: /Test API/i }));
    expect(await within(modal).findByText(/HTTP 200 OK · Verified & Saved/i)).toBeTruthy();

    // MCP Servers tab + Drag-and-Drop file upload
    fireEvent.click(within(modal).getByRole('tab', { name: /MCP Servers/i }));
    const dropzone = within(modal).getByRole('button', { name: 'MCP Drag and Drop File Dropzone' });
    const pyFile = new File(['print("ok")'], 'weather_server.py', { type: 'text/x-python' });
    Object.defineProperty(pyFile, 'text', { value: async () => 'print("ok")' });
    fireEvent.drop(dropzone, { dataTransfer: { files: [pyFile] } });
    expect(await within(modal).findByText(/auto-detected runtime: python/i)).toBeTruthy();
    expect(within(modal).getByText('.env: WEATHER_API_KEY')).toBeTruthy();

    fireEvent.click(within(modal).getByRole('button', { name: 'Close Plugins modal' }));
    fireEvent.click(screen.getByRole('button', { name: /Open Full Workspace/i }));

    // Chat displays Data API badge + Markdown table from universal provider
    const composer = screen.getByPlaceholderText(/Message Anthropic Claude/i);
    fireEvent.change(composer, { target: { value: 'Check orders' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    expect(await screen.findByText(/Data API · orders_api · HTTP 200/i)).toBeTruthy();
    const table = screen.getByRole('table');
    expect(table.textContent).toContain('Orders API');
    expect(table.textContent).toContain('HTTP 200 OK');
  });

  it('shows clear user-friendly errors on invalid registration inputs and empty 502 proxy responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/auth/session') {
        return new Response(JSON.stringify({ authenticated: false, user: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/auth/register') {
        // Simulate Vite /api proxy failure returning an empty 502 body
        return new Response('', { status: 502, statusText: 'Bad Gateway' });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    render(<App />);

    const createTab = await screen.findByRole('button', { name: /Create Account/i });
    fireEvent.click(createTab);

    fireEvent.change(screen.getByLabelText('Full Name'), { target: { value: 'Tarun Teja' } });
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'tarunlibra' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'tarun@example.com' } });
    fireEvent.change(screen.getByLabelText('Password (min 6 chars)'), { target: { value: 'abc' } });

    fireEvent.click(screen.getByRole('button', { name: /Create Encrypted Account/i }));

    const clientAlert = await screen.findByRole('alert');
    expect(clientAlert.textContent).toContain('Password must be at least 6 characters long.');

    // Now submit valid password against an empty 502 server response
    fireEvent.change(screen.getByLabelText('Password (min 6 chars)'), {
      target: { value: 'securepass99' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Create Encrypted Account/i }));

    const serverAlert = await screen.findByRole('alert');
    expect(serverAlert.textContent).not.toMatch(/Unexpected end of JSON|Failed to execute 'json'/i);
    expect(serverAlert.textContent?.trim().length).toBeGreaterThan(15);
  });

  it('renders HITL consent modal before mutating calls, renders fenced code blocks, and opens Skills & Telemetry Governance modal', async () => {
    const authedUser = {
      id: 'usr-1',
      tenantId: 'tenant-default',
      username: 'admin',
      email: 'admin@workspace.local',
      name: 'Alex Morgan',
      role: 'Enterprise Architect',
      avatarUrl: '',
      aclRoles: ['admin', 'member'],
      preferences: {
        theme: 'light',
        defaultView: 'workspace',
        autoOpenMini: false,
        systemInstruction: 'Be concise.',
        hitlConfirmMutations: true,
      },
      vaultStatus: {
        encryptedAtRest: true,
        algorithm: 'aes-256-gcm',
        secureFolder: '.secure',
        masterKeySource: 'local-dev-keyfile',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const skillsList: Array<Record<string, unknown>> = [];
    const mockSnapshot = {
      aiProviders: {
        activeProviderId: 'prov-1',
        primarySlot: {
          providerId: 'prov-1',
          provider: 'openai',
          label: 'OpenAI',
          model: 'gpt-4.1',
        },
        fastSlot: null,
        providers: [
          {
            id: 'prov-1',
            provider: 'openai',
            label: 'OpenAI',
            baseUrl: 'https://api.openai.com/v1',
            maskedKey: 'sk-••••9999',
            availableModels: ['gpt-4.1'],
            activeModel: 'gpt-4.1',
            slot: 'primary',
            connected: true,
            enabled: true,
            autoDetected: true,
          },
        ],
      },
      activeProvider: {
        id: 'prov-1',
        label: 'OpenAI',
        provider: 'openai',
        model: 'gpt-4.1',
      },
      dataApis: [],
      mcpServers: [],
      skillsCount: 0,
      mediatorCount: 1,
      ragContext: '',
      connectedCount: 1,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url === '/api/auth/session') {
        return new Response(JSON.stringify({ authenticated: true, user: authedUser }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/workspace/snapshot') {
        return new Response(JSON.stringify(mockSnapshot), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/skills' && method === 'GET') {
        return new Response(JSON.stringify({ skills: skillsList }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/skills' && method === 'POST') {
        const saved = {
          skill_id: 'sk-1',
          tenant_id: 'tenant-default',
          owner_id: 'usr-1',
          name: 'executive-ops-brief',
          description: 'Summarize synced orders and live inventory with action items.',
          triggers: ['executive summary'],
          allowed_tools: ['search_mediator_knowledge'],
          version: 1,
          is_active: true,
          updated_at: new Date().toISOString(),
          markdownBody: '1. Query search_mediator_knowledge first.',
          rawSkillMd: '---\nname: executive-ops-brief\ndescription: Summarize synced orders.\nallowed_tools: [search_mediator_knowledge]\n---\n\n1. Query search_mediator_knowledge first.',
        };
        skillsList.splice(0, skillsList.length, saved);
        mockSnapshot.skillsCount = 1;
        return new Response(JSON.stringify({ skill: saved, snapshot: mockSnapshot }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/memories' && method === 'GET') {
        return new Response(
          JSON.stringify({
            memories: [
              {
                memory_id: 'mem-1',
                tenant_id: 'tenant-default',
                user_id: 'usr-1',
                scope: 'user',
                category: 'preference',
                fact_text: 'User prefers concise Markdown inventory summaries.',
                confidence: 0.92,
                updated_at: new Date().toISOString(),
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/api/audit-logs') {
        return new Response(
          JSON.stringify({
            auditLogs: [
              {
                audit_id: 'aud-1',
                trace_id: 'trace-abc123456789',
                server_name: 'WMS API',
                tool_name: 'update_inventory',
                access_mode: 'write',
                args_redacted: '{"sku":"SKU-9","qty":42}',
                record_count: 1,
                result_summary: 'HTTP 200',
                latency_ms: 48,
                status: 'success',
                created_at: new Date().toISOString(),
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/api/telemetry/traces') {
        return new Response(
          JSON.stringify({
            metrics: {
              totalSpans: 2,
              avgOperationDurationMs: 55,
              totalInputTokens: 120,
              totalOutputTokens: 45,
            },
            spans: [
              {
                traceId: 'trace-abc123456789',
                spanId: 'span-1',
                name: 'invoke_agent',
                model: 'gpt-4.1',
                durationMs: 90,
                status: 'ok',
              },
              {
                traceId: 'trace-abc123456789',
                spanId: 'span-2',
                parentSpanId: 'span-1',
                name: 'chat',
                model: 'gpt-4.1',
                inputTokens: 120,
                outputTokens: 45,
                finishReason: 'stop',
                durationMs: 40,
                status: 'ok',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/api/chat' && method === 'POST') {
        return new Response(
          JSON.stringify({
            hitlRequired: true,
            approvalRequest: {
              approvalId: 'hitl-42',
              calls: [
                {
                  callId: 'c-42',
                  toolName: 'update_inventory',
                  source: 'data-api',
                  providerName: 'WMS API',
                  method: 'PATCH',
                  target: 'https://wms.example/v1/inventory',
                  accessMode: 'write',
                  arguments: { sku: 'SKU-9', qty: 42 },
                },
              ],
            },
            model: 'gpt-4.1',
            providerLabel: 'OpenAI',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/api/chat/hitl-decision' && method === 'POST') {
        return new Response(
          JSON.stringify({
            text: 'Updated inventory safely:\n```json\n{"sku":"SKU-9","qty":42}\n```',
            model: 'gpt-4.1',
            providerLabel: 'OpenAI',
            toolExecutions: [
              {
                id: 'ex-hitl',
                callId: 'c-42',
                source: 'data-api',
                providerName: 'WMS API',
                toolName: 'update_inventory',
                status: 'success',
                durationMs: 32,
                summary: 'HTTP 200',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response('{}', { status: 404 });
    });

    render(<App />);

    await screen.findByLabelText('Integration Assistance Workspace');

    // Open Skills, Memory & Telemetry Governance modal from Settings -> Connections
    fireEvent.click(screen.getByRole('button', { name: /Settings/i }));
    fireEvent.click(screen.getByRole('button', { name: /Skills/i }));
    const govModal = await screen.findByRole('dialog', { name: 'Skills, Memory & Observability' });
    fireEvent.click(within(govModal).getByRole('button', { name: /Save Skill/i }));
    expect(await within(govModal).findByText(/Saved skill "executive-ops-brief"/i)).toBeTruthy();

    fireEvent.click(within(govModal).getByRole('tab', { name: /Memories/i }));
    expect(await within(govModal).findByText(/User prefers concise Markdown inventory summaries/i)).toBeTruthy();

    fireEvent.click(within(govModal).getByRole('tab', { name: /Audit Logs/i }));
    expect(await within(govModal).findByText(/update_inventory/i)).toBeTruthy();

    fireEvent.click(within(govModal).getByRole('tab', { name: /OTel Traces/i }));
    expect(await within(govModal).findByText(/invoke_agent/i)).toBeTruthy();

    fireEvent.click(within(govModal).getByRole('button', { name: 'Close Skills modal' }));
    fireEvent.click(screen.getByRole('button', { name: /Open Full Workspace/i }));

    // Trigger mutating chat turn -> HITL approval modal -> Approve & Execute -> Code block renders
    const composer = screen.getByPlaceholderText(/Message OpenAI/i);
    fireEvent.change(composer, { target: { value: 'Update SKU-9 quantity to 42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    const hitlDialog = await screen.findByRole('dialog', {
      name: 'Human-in-the-Loop Action Approval',
    });
    expect(hitlDialog.textContent).toContain('SKU-9');
    expect(hitlDialog.textContent).toContain('WRITE');

    fireEvent.click(within(hitlDialog).getByRole('button', { name: /Approve & Execute/i }));
    expect(await screen.findByText(/Updated inventory safely/i)).toBeTruthy();
    expect(screen.getByText(/Data API · update_inventory/i)).toBeTruthy();
    expect(document.querySelector('pre code')?.textContent).toContain('"sku":"SKU-9"');
  });

  it('supports dropping .zip MCP bundles, configuring .env credentials on cards, and importing inside APIs to Data APIs', async () => {
    const authedUser = {
      id: 'usr-1',
      tenantId: 'tenant-default',
      username: 'admin',
      email: 'admin@workspace.local',
      name: 'Alex Morgan',
      role: 'Enterprise Architect',
      avatarUrl: '',
      aclRoles: ['admin', 'member'],
      preferences: {
        theme: 'light',
        defaultView: 'workspace',
        autoOpenMini: false,
        systemInstruction: 'Be concise.',
        hitlConfirmMutations: true,
      },
      vaultStatus: {
        encryptedAtRest: true,
        algorithm: 'aes-256-gcm',
        secureFolder: '.secure',
        masterKeySource: 'local-dev-keyfile',
      },
      createdAt: new Date().toISOString(),
    };

    const mockSnapshot = {
      aiProviders: { activeProviderId: null, primarySlot: null, fastSlot: null, providers: [] },
      activeProvider: null,
      dataApis: [] as Array<Record<string, unknown>>,
      mcpServers: [] as Array<Record<string, unknown>>,
      skillsCount: 0,
      mediatorCount: 0,
      ragContext: '',
      connectedCount: 0,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url === '/api/auth/session') {
        return new Response(JSON.stringify({ authenticated: true, user: authedUser }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/workspace/snapshot') {
        return new Response(JSON.stringify(mockSnapshot), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/mcp/ingest' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          files: Array<{ name: string; encoding?: string }>;
        };
        expect(body.files[0]?.name).toBe('sap-enterprise-project-mcp-v1.2.1.zip');
        expect(body.files[0]?.encoding).toBe('base64');
        mockSnapshot.mcpServers = [
          {
            id: 'mcp-zip-sap',
            name: 'sap-enterprise-project-mcp',
            transport: 'stdio',
            target: 'node src/index.js --stdio',
            runtime: 'node-package',
            envKeys: [],
            suggestedEnvKeys: ['SAP_SERVICE_URL', 'SAP_USER', 'SAP_PASSWORD'],
            insideApis: [
              {
                id: 'inside-get_a_enterpriseproject',
                name: 'SAP A_EnterpriseProject (Query)',
                toolName: 'query_a_enterpriseproject',
                description: 'Query SAP Enterprise Projects',
                method: 'GET',
                baseUrl: '{{SAP_SERVICE_URL}}',
                path: '/A_EnterpriseProject',
                requiredEnvKeys: ['SAP_SERVICE_URL', 'SAP_USER', 'SAP_PASSWORD'],
              },
            ],
            connected: false,
            enabled: true,
            tools: [],
          },
        ];
        return new Response(
          JSON.stringify({
            ok: true,
            summary: ['Extracted sap-enterprise-project-mcp-v1.2.1.zip (1 inside API discovered)'],
            boundEnvKeys: [],
            savedScripts: [{ fileName: 'sap-enterprise-project-mcp-v1.2.1.zip', runtime: 'node-package', path: './mcp-servers/mcp-zip-sap' }],
            snapshot: mockSnapshot,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/api/mcp/servers/mcp-zip-sap/import-apis' && method === 'POST') {
        mockSnapshot.dataApis = [
          {
            id: 'dapi-sap-proj',
            name: 'SAP A_EnterpriseProject (Query)',
            toolName: 'query_a_enterpriseproject',
            description: 'Query SAP Enterprise Projects',
            url: 'https://sap.example.test/A_EnterpriseProject',
            method: 'GET',
            accessMode: 'read-only',
            headers: [],
            queryParams: [],
            bodyTemplate: '',
            envSecrets: {},
            enabled: true,
            connected: false,
          },
        ];
        return new Response(
          JSON.stringify({
            ok: true,
            importedCount: 1,
            importedNames: ['SAP A_EnterpriseProject (Query)'],
            snapshot: mockSnapshot,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    render(<App />);
    await screen.findByLabelText('Integration Assistance Workspace');

    fireEvent.click(screen.getByRole('button', { name: /Settings/i }));
    fireEvent.click(screen.getByRole('button', { name: /Plugins/i }));
    const modal = screen.getByRole('dialog', { name: 'Universal Plugins & Integrations' });
    fireEvent.click(within(modal).getByRole('tab', { name: /MCP Servers/i }));

    const dropzone = within(modal).getByRole('button', { name: 'MCP Drag and Drop File Dropzone' });
    const zipFile = new File([new Uint8Array([80, 75, 5, 6])], 'sap-enterprise-project-mcp-v1.2.1.zip', {
      type: 'application/zip',
    });
    Object.defineProperty(zipFile, 'arrayBuffer', {
      value: async () => new Uint8Array([80, 75, 5, 6]).buffer,
    });
    fireEvent.drop(dropzone, { dataTransfer: { files: [zipFile] } });

    expect(
      await within(modal).findByText(/Inside REST \/ OData APIs \(1 discovered\)/i),
    ).toBeTruthy();

    fireEvent.click(within(modal).getByRole('button', { name: /Import Inside APIs to Data APIs/i }));
    expect(
      await within(modal).findByText(/Imported 1 API\(s\) into Data APIs/i),
    ).toBeTruthy();

    fireEvent.click(within(modal).getByRole('button', { name: /Configure \.env/i }));
    expect(
      within(modal).getByLabelText('Configure .env for sap-enterprise-project-mcp'),
    ).toBeTruthy();
  });

  it('uses a single app header without message badges or fallback banners and syncs active model reactively', async () => {
    const authedUser = {
      id: 'usr-1',
      tenantId: 'tenant-default',
      username: 'admin',
      email: 'admin@workspace.local',
      name: 'Alex Morgan',
      role: 'Enterprise Architect',
      avatarUrl: '',
      aclRoles: ['admin', 'member'],
      preferences: {
        theme: 'light',
        defaultView: 'workspace',
        autoOpenMini: false,
        systemInstruction: 'Be concise.',
        hitlConfirmMutations: true,
      },
      vaultStatus: {
        encryptedAtRest: true,
        algorithm: 'aes-256-gcm',
        secureFolder: '.secure',
        masterKeySource: 'local-dev-keyfile',
      },
      createdAt: new Date().toISOString(),
    };

    const mockSnapshot = {
      aiProviders: {
        activeProviderId: 'prov-google',
        primarySlot: {
          providerId: 'prov-google',
          provider: 'google',
          label: 'Google AI',
          model: 'gemini-2.5-flash',
        },
        fastSlot: null,
        providers: [
          {
            id: 'prov-google',
            provider: 'google',
            label: 'Google AI',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            maskedKey: 'AQ.••••test',
            availableModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite'],
            activeModel: 'gemini-2.5-flash',
            fastModel: 'gemini-2.5-flash-lite',
            connected: true,
            enabled: true,
          },
        ],
      },
      activeProvider: {
        id: 'prov-google',
        label: 'Google AI',
        provider: 'google',
        model: 'gemini-2.5-flash',
      },
      dataApis: [],
      mcpServers: [],
      skillsCount: 0,
      mediatorCount: 0,
      ragContext: '',
      connectedCount: 1,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/api/auth/session') {
        return new Response(JSON.stringify({ authenticated: true, user: authedUser }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/workspace/snapshot') {
        return new Response(JSON.stringify(mockSnapshot), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/providers/prov-google' && init?.method === 'PUT') {
        const patch = JSON.parse(String(init.body ?? '{}')) as { activeModel?: string };
        if (patch.activeModel) {
          mockSnapshot.activeProvider.model = patch.activeModel;
          mockSnapshot.aiProviders.primarySlot.model = patch.activeModel;
          mockSnapshot.aiProviders.providers[0]!.activeModel = patch.activeModel;
        }
        return new Response(JSON.stringify({ ok: true, snapshot: mockSnapshot }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/chat' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            text: 'Clean reply without badges or switch banners.',
            model: 'gemini-2.5-flash-lite',
            providerLabel: 'Google AI',
            toolExecutions: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    render(<App />);
    const workspace = await screen.findByLabelText('Integration Assistance Workspace');

    // Single header bar only — no secondary .advisor-header inside workspace
    expect(document.querySelectorAll('header.app-header')).toHaveLength(1);
    expect(workspace.querySelector('header.advisor-header')).toBeNull();

    // Header shows ONLY the model in use for the key -- not the provider's full model catalog.
    const headerModel = screen.getByRole('button', { name: 'Active AI Model' });
    expect(headerModel.textContent).toBe('gemini-2.5-flash');
    expect(within(headerModel).queryAllByRole('option')).toHaveLength(0);
    expect(screen.queryByText('gemini-2.5-pro')).toBeNull();

    // No msg-source-tag or msg-notice-pill in welcome or assistant replies
    expect(document.querySelector('.msg-source-tag')).toBeNull();
    expect(document.querySelector('.msg-notice-pill')).toBeNull();

    const composer = screen.getByPlaceholderText(/Message Google AI/i);
    fireEvent.change(composer, { target: { value: 'hi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    expect(await screen.findByText(/Clean reply without badges or switch banners/i)).toBeTruthy();
    expect(document.querySelector('.msg-source-tag')).toBeNull();
    expect(document.querySelector('.msg-notice-pill')).toBeNull();

    // Header model indicator syncs reactively from response.model
    expect(screen.getByRole('button', { name: 'Active AI Model' }).textContent).toBe(
      'gemini-2.5-flash-lite',
    );
  });
});
