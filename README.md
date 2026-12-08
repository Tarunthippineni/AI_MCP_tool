# Universal AI Chat & Enterprise MCP/API Testing Workspace

A standalone, provider-agnostic AI chat and enterprise testing web application for connecting to any enterprise application and testing MCP servers and REST/OData APIs with an LLM. Features an Apple Frosted Matte Glass full-screen workspace, movable floating mini window, encrypted local credential vault (`./.secure/`), dynamic **Data APIs** execution across all HTTP methods, and a multi-**MCP Server** manager with drag-and-drop file ingestion.

---

## Core Modules

1. **Authentication & AES-256-GCM Vault (`server/securityVault.ts`, `server/authManager.ts`)**
   - Protected session cookie + Bearer token auth with Email/Username + Password login, Registration, and Local PIN quick-unlock.
   - All user credentials, sessions, AI keys, and `.env` secret files are stored encrypted / isolated inside `./.secure/` (excluded in `.gitignore`).
2. **Profile Management & Full-Screen Settings (`src/components/SettingsView.tsx`)**
   - Full-screen (`100vw × 100vh`) chat workspace layout (`AiChatWorkspace`).
   - User profile view with real-time inline editing, theme/landing preferences, PIN & password security controls, and vault encryption status.
3. **Provider-Agnostic AI Integration (`server/aiProviders.ts`)**
   - Supports **OpenAI, Anthropic, Google AI, Groq, Mistral, OpenRouter, and Custom OpenAI-compatible endpoints**.
   - Key-prefix auto-detection (`sk-ant-`, `sk-`, `AIza`, `gsk_`, `sk-or-`) and live `/models` validation & discovery.
4. **Dynamic "Data APIs" Manager (`server/dataApiManager.ts`)**
   - Unlimited REST endpoints across `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, and `OPTIONS`, with custom headers, query params, JSON body templates, and `.env` secret binding (`./.secure/data-apis.env`).
5. **Multi-MCP Server Hub with Drag-and-Drop (`server/mcpManager.ts`)**
   - Drop `.json` configs (`mcp.json`, `claude_desktop_config.json`), source scripts (`.py`, `.ts`, `.js`, `.mjs`, `.java`), and `.env` secret files directly into the UI.
   - Saves server scripts safely in `./mcp-servers/`, auto-detects runtimes (`python`, `uv`, `node`, `npx tsx`, `java`), binds secrets inside `./.secure/`, and toggles discovered MCP tools individually.

---

## Running Locally

```bash
pnpm install
pnpm dev:full
```

- Frontend dev server: `http://localhost:5174`
- Encrypted backend API server: `http://localhost:3005`
- Default demo login: `admin@workspace.local` / `admin1234` (PIN: `1234`)
