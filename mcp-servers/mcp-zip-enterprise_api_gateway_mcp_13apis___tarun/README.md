# enterprise-api-gateway (MCP server for SAP BTP)

Exposes a large API estate through 4 meta-tools instead of 100+ tools:
`list_domains`, `search_apis`, `describe_api`, `execute_api`.

## Layout
- `app/server.py` FastMCP server, stateless Streamable HTTP, `/health`, `/ready`
- `app/auth.py` XSUAA JWT validation, scopes, principal object (token kept for exchange)
- `app/catalog.py` hybrid retrieval (BM25 + vector, RRF). `LocalCatalog` and `HanaCatalog`
- `app/executor.py` validation, scopes, write confirmation (HMAC token), Destination lookup, retry/breaker/rate limit, audit
- `app/shaper.py` OData unwrap, size caps, pagination hint, untrusted-data fencing
- `scripts/index_catalog.py` OpenAPI + `specs/enrichment.yaml` -> `catalog.json`; lints weak descriptions (`--strict` for CI)
- `manifest.yml`, `xs-security.json`, `Dockerfile` for Cloud Foundry / Kyma

## Run locally
    pip install -r requirements.txt
    python scripts/index_catalog.py specs/ --strict
    export S4_PASSWORD='<communication user password>'   # never commit; on BTP use the Destination instead
    AUTH_MODE=off DESTINATION_MODE=static \
      STATIC_DESTINATIONS='{"S4_CLOUD":{"url":"https://<tenant>-api.s4hana.cloud.sap","basic_user":"<comm user>","basic_password_env":"S4_PASSWORD"}}' \
      python -m app.server          # http://localhost:8080/mcp
    pytest

## FastMCP 4.2 features used
- **Skills over MCP** (`app/skills.py`): `skill://enterprise-api-workflow/SKILL.md` + `write-approval.md` served to every client from the server.
- **Annotated dependency**: `CurrentUser = Annotated[Principal, Depends(current_principal)]` injected into all tools.
- **Native write approval**: `CONFIRM_MODE=elicit` returns `InputRequiredResult` and resumes with the user's answer; default `token` (stateless HMAC) works with any client. Set the same `REQUEST_STATE_KEY` (>=32 bytes) on all replicas.
- `cache_ttl`/`cache_scope="private"` freshness hint; sessionless protocol, so no sticky sessions behind the CF/Kyma router.
- Not used yet: `require_roles`/scope step-up on `AuthMiddleware` (would replace parts of `auth.py`), `UserSession`, background tasks.

## S/4HANA Cloud APIs in the catalog (from "SAP S/4HANA Cloud - API Specification")
| api_id | Service | Notes |
|---|---|---|
| create_product / get_product | API_PRODUCT 0002 (V4) | product ID must be new |
| create_purchase_order / get_purchase_order | API_PURCHASEORDER_2 0001 (V4) | unit on schedule line, GL for category K, future delivery date |
| create_sales_order / get_sales_order | API_SALES_ORDER_SRV (V2) | create can return empty items and 0.00, verify before billing |
| create_billing_document | API_BILLINGDOCUMENT 0001 (V4) | bound action CreateFromSDDocument |
| create_business_partner_supplier | API_BUSINESS_PARTNER (V2) | category 2, grouping BP02, no bank block unless bank key exists |

Each create has a tested example payload (`describe_api` returns it as `example_params`), and the "errors met during testing"
table is folded into the descriptions so the model avoids those mistakes. The three `get_*` read-backs come from the doc's verify URLs.

**CSRF:** S/4 POSTs need `x-csrf-token` plus the session cookies from a prior `GET <service>?$top=1`. The executor does this
per call (`csrf_path` in `specs/enrichment.yaml`) and passes cookies explicitly; the shared HTTP client never stores cookies, so
sessions cannot leak between users.

**BTP setup:** create HTTP destination `S4_CLOUD` -> `https://<tenant>-api.s4hana.cloud.sap`. The doc uses one Basic user, so start with
BasicAuthentication; for per-user authorizations and audit (instead of every document showing the same communication user)
move it to OAuth2SAMLBearerAssertion. The communication arrangement must cover all five services. Scopes:
`masterdata|procurement|sales .read|.write` (see `xs-security.json`).

## Adding APIs
1. Drop the OpenAPI file in `specs/*.openapi.yaml`.
2. Add curated entries in `specs/enrichment.yaml` (summary with "Use when" / "Do NOT use for", examples, scope, backend destination).
3. Run the indexer; fix `WEAK:` lines; redeploy or re-index.

## Deploy (CF)
    cf create-service xsuaa application gateway-xsuaa -c xs-security.json
    cf create-service destination lite gateway-destination
    cf create-service connectivity lite gateway-connectivity
    cf set-env enterprise-api-gateway CONFIRM_SECRET "<random 32+ bytes>"
    cf push

## Status: what is real vs. still to wire
Implemented and tested locally (mock backend): meta-tools, hybrid search, schema validation,
two-step write confirmation bound to user+params, retries on GET only, circuit breaker,
rate limit, idempotency key, response shaping, audit log.

Needs your BTP tenant to finish and verify (not testable from here):
- `HanaCatalog.embed()` -> call your AI Core / GenAI Hub embedding deployment; `--hana` upsert in the indexer
  (the local fallback uses a hashed bag-of-words stand-in, not a real embedding model)
- Destination Service call in `resolve_destination` (token exchange headers) and Cloud Connector proxy routing for on-prem
- XSUAA JWT path in `auth.py` (audience check, IAS variant) and MCP client OAuth discovery
- OpenTelemetry + SAP Cloud Logging wiring, Credential Store for `CONFIRM_SECRET`
- Replace the sample specs; build the 100-200 phrase eval set (`tests/` has a 4-case starter)
