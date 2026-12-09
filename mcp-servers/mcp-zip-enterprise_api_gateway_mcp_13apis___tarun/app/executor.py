"""Executor: validate -> authorize -> (confirm for writes) -> call backend -> shape.

Covers: schema validation, scopes, two-step write confirmation, destination lookup with
principal propagation, retries on idempotent calls only, per-backend circuit breaker,
per-user rate limiting, idempotency keys, audit logging.
"""
from __future__ import annotations

import asyncio
from decimal import Decimal, InvalidOperation
import hashlib
import hmac
import json
import logging
import time
import uuid
from collections import defaultdict, deque

from http.cookiejar import DefaultCookiePolicy

import httpx
import jsonschema

from .auth import AuthError, Principal, authorize
from .catalog import ApiEntry
from .config import binding, settings
from .shaper import _clean, _project, shape

log = logging.getLogger("gateway")
audit = logging.getLogger("gateway.audit")


# ------------------------------------------------------------------ helpers
def make_client(transport=None) -> httpx.AsyncClient:
    """Shared client that NEVER stores cookies: S/4 CSRF cookies are per user and per call and are
    passed explicitly, so they cannot leak between users."""
    c = httpx.AsyncClient(follow_redirects=False, transport=transport)
    c.cookies.jar.set_policy(DefaultCookiePolicy(allowed_domains=[]))
    return c


class CircuitBreaker:
    def __init__(self, threshold: int = 5, reset_s: int = 30):
        self.threshold, self.reset_s = threshold, reset_s
        self.failures: dict[str, int] = defaultdict(int)
        self.opened_at: dict[str, float] = {}

    def allow(self, key: str) -> bool:
        t = self.opened_at.get(key)
        if t is None:
            return True
        if time.time() - t > self.reset_s:  # half-open
            del self.opened_at[key]
            self.failures[key] = self.threshold - 1
            return True
        return False

    def ok(self, key: str) -> None:
        self.failures[key] = 0

    def fail(self, key: str) -> None:
        self.failures[key] += 1
        if self.failures[key] >= self.threshold:
            self.opened_at[key] = time.time()


class RateLimiter:
    def __init__(self, per_min: int):
        self.per_min, self.hits = per_min, defaultdict(deque)

    def check(self, key: str) -> bool:
        now, q = time.time(), self.hits[key]
        while q and now - q[0] > 60:
            q.popleft()
        if len(q) >= self.per_min:
            return False
        q.append(now)
        return True


def _params_hash(params: dict) -> str:
    return hashlib.sha256(json.dumps(params, sort_keys=True, default=str).encode()).hexdigest()[:16]


def make_confirm_token(user: str, api_id: str, params: dict) -> str:
    """Stateless HMAC token binding user + api + exact params + expiry. Keeps the server
    horizontally scalable (no in-memory session state)."""
    exp = int(time.time()) + settings.confirm_ttl_s
    msg = f"{user}|{api_id}|{_params_hash(params)}|{exp}"
    sig = hmac.new(settings.confirm_secret.encode(), msg.encode(), hashlib.sha256).hexdigest()
    return f"{exp}.{sig}"


def check_confirm_token(token: str, user: str, api_id: str, params: dict) -> bool:
    try:
        exp_s, sig = token.split(".", 1)
        if int(exp_s) < time.time():
            return False
    except ValueError:
        return False
    msg = f"{user}|{api_id}|{_params_hash(params)}|{exp_s}"
    good = hmac.new(settings.confirm_secret.encode(), msg.encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(sig, good)


def _err(code: str, message: str, **extra) -> dict:
    return {"error": {"code": code, "message": message, **extra}}


# ------------------------------------------------------------------ destinations
async def resolve_destination(name: str, principal: Principal) -> tuple[str, dict]:
    """Return (base_url, headers). `static` mode is for local dev. `btp` mode calls the
    Destination Service 'find destination' API with the user's JWT in X-user-token so
    OAuth2UserTokenExchange / SAMLBearerAssertion destinations propagate the principal."""
    if settings.destination_mode == "static":
        d = settings.static_destinations.get(name)
        if not d:
            raise LookupError(f"Destination '{name}' not configured")
        headers = dict(d.get("headers", {}))
        if d.get("basic_user"):  # password comes from an env var, never from the config itself
            import base64, os
            cred = f"{d['basic_user']}:{os.environ[d['basic_password_env']]}".encode()
            headers["Authorization"] = "Basic " + base64.b64encode(cred).decode()
        return d["url"], headers

    dest = binding("destination")
    async with httpx.AsyncClient(timeout=10) as c:
        tok = await c.post(
            dest["url"] + "/oauth/token",
            data={"grant_type": "client_credentials"},
            auth=(dest["clientid"], dest["clientsecret"]),
        )
        tok.raise_for_status()
        h = {"Authorization": "Bearer " + tok.json()["access_token"]}
        if principal.token:
            h["X-user-token"] = principal.token
        r = await c.get(f"{dest['uri']}/destination-configuration/v1/destinations/{name}", headers=h)
        r.raise_for_status()
    cfg = r.json()
    headers = {t["http_header"]["key"]: t["http_header"]["value"] for t in cfg.get("authTokens", []) if "http_header" in t}
    return cfg["destinationConfiguration"]["URL"], headers
    # NB: for on-prem (ProxyType=OnPremise) route via the connectivity proxy with the
    # Connectivity service binding; omitted here, see README.


MAX_FETCH_PAGES = 200
DEFAULT_PAGE_SIZE = 500
MAX_EXPLICIT_TOP = 1000


def _parse_positive_int(value: object) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        parsed = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def _is_collection_payload(payload: object) -> bool:
    if isinstance(payload, list):
        return True
    if isinstance(payload, dict):
        body = payload["d"] if isinstance(payload.get("d"), dict) else payload
        return "results" in body or "value" in body
    return False


def _collection_data(
    items: list[dict],
    *,
    total_count: int | str | None = None,
    truncated: bool = False,
    hint: str | None = None,
) -> dict:
    """Build a uniform collection `data` envelope for paginated / multi-page responses."""
    data: dict = {
        "untrusted_data": True,
        "items": items,
        "returned": len(items),
        "total_in_page": len(items),
        "truncated": truncated,
    }
    if total_count is not None:
        data["total_count"] = total_count
    if hint:
        data["hint"] = hint
    return data


def _resolve_next_url(base: str, path: str, next_link: str) -> str | None:
    """Resolve an OData __next / @odata.nextLink safely without leaking credentials off-host."""
    link = str(next_link).strip()
    if not link:
        return None
    if link.startswith(("http://", "https://")):
        base_u, link_u = httpx.URL(base), httpx.URL(link)
        if base_u.scheme != link_u.scheme or base_u.netloc != link_u.netloc:
            return None
        return link
    if link.startswith("?"):
        return base.rstrip("/") + path + link
    if link.startswith("/"):
        base_u = httpx.URL(base)
        return f"{base_u.scheme}://{base_u.netloc.decode() if isinstance(base_u.netloc, bytes) else base_u.netloc}{link}"
    return str(httpx.URL(base.rstrip("/") + path).join(link))


def _unwrap_collection_page(payload: object) -> tuple[list, str | None, int | str | None]:
    """Extract (rows, next_link, total_count) from one OData V2 or V4 response page."""
    if not isinstance(payload, dict):
        return (payload if isinstance(payload, list) else []), None, None
    body = payload["d"] if isinstance(payload.get("d"), dict) else payload
    next_link = body.get("__next") or body.get("@odata.nextLink")
    raw_count = body.get("@odata.count") if "@odata.count" in body else body.get("__count")
    total_count = int(raw_count) if isinstance(raw_count, str) and raw_count.isdigit() else raw_count
    rows = body.get("results") if "results" in body else body.get("value")
    if not isinstance(rows, list):
        rows = []
    return rows, next_link, total_count


def _iter_path_values(node: object, parts: list[str]) -> list[object]:
    """Traverse a dotted path across nested dicts/lists and OData V2 `results` wrappers."""
    if not parts:
        return [node]
    if isinstance(node, dict) and "results" in node and isinstance(node["results"], list):
        node = node["results"]
    if isinstance(node, list):
        out: list[object] = []
        for item in node:
            out.extend(_iter_path_values(item, parts))
        return out
    if isinstance(node, dict) and parts[0] in node:
        return _iter_path_values(node[parts[0]], parts[1:])
    return []


def _to_decimal(val: object) -> Decimal | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, Decimal):
        return val
    try:
        return Decimal(str(val).strip())
    except (InvalidOperation, ValueError):
        return None


def _extract_aggregation_rows(
    items: list[dict], group_fields: list[str], sum_field: str | None
) -> list[tuple[tuple[object, ...], Decimal | None]]:
    """Expand parent entities into (group_tuple, metric_decimal) rows for Python aggregation."""
    # Check if group_fields and sum_field share a nested list prefix (e.g. to_Item.Material & to_Item.NetAmount).
    nested_prefixes = {f.split(".", 1)[0] for f in [*group_fields, *([sum_field] if sum_field else [])] if "." in f}
    shared_prefix = next(iter(nested_prefixes)) if len(nested_prefixes) == 1 else None

    rows: list[tuple[tuple[object, ...], Decimal | None]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        if shared_prefix and shared_prefix in item:
            sub = item[shared_prefix]
            if isinstance(sub, dict) and isinstance(sub.get("results"), list):
                sub = sub["results"]
            if isinstance(sub, list):
                for child in sub:
                    if not isinstance(child, dict):
                        continue
                    g_vals = []
                    for gf in group_fields:
                        if gf.startswith(shared_prefix + "."):
                            vals = _iter_path_values(child, gf.split(".")[1:])
                        else:
                            vals = _iter_path_values(item, gf.split("."))
                        g_vals.append(vals[0] if vals else None)
                    m_val = None
                    if sum_field:
                        m_list = (
                            _iter_path_values(child, sum_field.split(".")[1:])
                            if sum_field.startswith(shared_prefix + ".")
                            else _iter_path_values(item, sum_field.split("."))
                        )
                        m_val = _to_decimal(m_list[0]) if m_list else None
                    rows.append((tuple(g_vals), m_val))
                continue

        g_vals = []
        for gf in group_fields:
            vals = _iter_path_values(item, gf.split("."))
            g_vals.append(vals[0] if vals else None)
        if sum_field:
            m_list = _iter_path_values(item, sum_field.split("."))
            if len(m_list) > 1:
                for mv in m_list:
                    rows.append((tuple(g_vals), _to_decimal(mv)))
            else:
                rows.append((tuple(g_vals), _to_decimal(m_list[0]) if m_list else None))
        else:
            rows.append((tuple(g_vals), None))
    return rows


class _TimingTracker:
    """Measure BTP destination lookup, SAP HTTP calls, and server processing durations."""

    def __init__(self) -> None:
        self.t0 = time.perf_counter()
        self.btp_dest_ms: float = 0.0
        self.sap_api_ms: float = 0.0
        self.sap_http_calls: int = 0

    def attach(self, out: dict) -> dict:
        server_total_ms = round((time.perf_counter() - self.t0) * 1000.0, 2)
        btp_ms = round(self.btp_dest_ms, 2)
        sap_ms = round(self.sap_api_ms, 2)
        proc_ms = round(max(0.0, server_total_ms - btp_ms - sap_ms), 2)
        out["_timing"] = {
            "btp_dest_ms": btp_ms,
            "sap_api_ms": sap_ms,
            "sap_http_calls": self.sap_http_calls,
            "mcp_proc_ms": proc_ms,
            "server_total_ms": server_total_ms,
        }
        return out


# ------------------------------------------------------------------ executor
class Executor:
    def __init__(self, catalog):
        self.catalog = catalog
        self.breaker = CircuitBreaker()
        self.limiter = RateLimiter(settings.rate_limit_per_min)
        self.client = make_client()

    async def _preflight(
        self, api_id: str, principal: Principal, *, read_only: bool = False, timer: _TimingTracker | None = None
    ) -> tuple[ApiEntry | None, str | None, dict | None, dict | None]:
        """Validate API existence, read-only requirement, scope, rate limit, breaker, and destination."""
        e: ApiEntry | None = self.catalog.get(api_id)
        if not e:
            return None, None, None, _err("unknown_api", f"Unknown api_id '{api_id}'. Use search_apis first.")
        if read_only and e.access != "read":
            return None, None, None, _err("invalid_params", f"'{api_id}' is a write API; only read (GET) APIs are allowed.")
        try:
            authorize(principal, e.scope)
        except AuthError as ex:
            return None, None, None, _err("forbidden", str(ex))
        if not self.limiter.check(f"{principal.user}:{e.backend}"):
            return None, None, None, _err("rate_limited", "Too many calls; retry in a minute.")
        if not self.breaker.allow(e.backend):
            return None, None, None, _err("backend_unavailable", f"Backend '{e.backend}' is temporarily failing; retry later.")
        t_dest = time.perf_counter()
        try:
            base, headers = await resolve_destination(e.backend, principal)
        except Exception as ex:  # noqa: BLE001
            if timer:
                timer.btp_dest_ms += (time.perf_counter() - t_dest) * 1000.0
            return None, None, None, _err("destination_error", f"Cannot resolve destination '{e.backend}': {ex}")
        if timer:
            timer.btp_dest_ms += (time.perf_counter() - t_dest) * 1000.0
        return e, base, headers, None

    async def _send_with_retry(
        self,
        backend: str,
        method: str,
        url: str,
        *,
        params: dict | None,
        json_body: dict | None,
        headers: dict,
        timeout: float = 15.0,
        timer: _TimingTracker | None = None,
    ) -> tuple[httpx.Response | None, dict | None]:
        idempotent = method.upper() in ("GET", "HEAD", "OPTIONS")
        attempts = 3 if idempotent else 1
        last: Exception | None = None
        for n in range(attempts):
            t_req = time.perf_counter()
            if timer:
                timer.sap_http_calls += 1
            try:
                r = await self.client.request(
                    method.upper(), url, params=params, json=json_body, headers=headers, timeout=timeout
                )
                if timer:
                    timer.sap_api_ms += (time.perf_counter() - t_req) * 1000.0
                if r.status_code >= 500 and idempotent and n < attempts - 1:
                    await asyncio.sleep(0.2 * 2 ** n)
                    continue
                break
            except httpx.TransportError as ex:
                if timer:
                    timer.sap_api_ms += (time.perf_counter() - t_req) * 1000.0
                last = ex
                if n < attempts - 1:
                    await asyncio.sleep(0.2 * 2 ** n)
        else:
            self.breaker.fail(backend)
            return None, _err("backend_unreachable", f"{type(last).__name__} calling {backend}")

        if r.status_code >= 500:
            self.breaker.fail(backend)
        else:
            self.breaker.ok(backend)
        return r, None

    async def _fetch_all_pages(
        self,
        e: ApiEntry,
        base: str,
        path: str,
        query: dict,
        headers: dict,
        *,
        page_size: int = DEFAULT_PAGE_SIZE,
        max_items: int | None = None,
        fields: list[str] | None = None,
        timer: _TimingTracker | None = None,
        initial_items: list[dict] | None = None,
        initial_skip: int = 0,
        initial_next_url: str | None = None,
        initial_total_count: int | str | None = None,
        initial_pages: int = 0,
    ) -> tuple[list[dict], int, int | str | None, dict | None]:
        """Loop through OData pages using $top/$skip and @odata.nextLink/__next."""
        all_items: list[dict] = list(initial_items or [])
        pages = initial_pages
        total_count: int | str | None = initial_total_count
        skip = initial_skip if initial_items is not None else (_parse_positive_int(query.get("$skip")) or 0)
        base_query = {k: v for k, v in query.items() if k != "$top"}
        seen_next_urls: set[str] = set()

        def _next_page_top() -> int:
            if max_items is None:
                return page_size
            return max(1, min(page_size, max(0, max_items - len(all_items))))

        if initial_next_url:
            next_url = initial_next_url
            page_params: dict | None = None
            seen_next_urls.add(initial_next_url)
        else:
            next_url = base.rstrip("/") + path
            page_params = {**base_query, "$top": _next_page_top()}
            if skip > 0:
                page_params["$skip"] = skip

        for _ in range(MAX_FETCH_PAGES):
            if max_items is not None and len(all_items) >= max_items:
                break
            expected_req = _next_page_top()
            r, net_err = await self._send_with_retry(
                e.backend, "GET", next_url, params=page_params, json_body=None, headers=headers, timeout=30.0, timer=timer
            )
            if net_err:
                return all_items, pages, total_count, net_err
            assert r is not None
            if r.status_code >= 400:
                return (
                    all_items,
                    pages,
                    total_count,
                    _err(
                        "backend_error",
                        f"HTTP {r.status_code}",
                        detail=shape(_safe_json(r)),
                        hint="Check parameters against describe_api; fix and retry if appropriate.",
                    ),
                )

            pages += 1
            rows, next_link, page_count = _unwrap_collection_page(_safe_json(r))
            if pages == 1 and page_count is not None:
                total_count = page_count

            for row in rows:
                if max_items is not None and len(all_items) >= max_items:
                    break
                if fields and isinstance(row, dict):
                    row = _project(row, fields)
                all_items.append(_clean(row))

            if max_items is not None and len(all_items) >= max_items:
                break

            resolved_next = _resolve_next_url(base, path, next_link) if next_link else None
            if resolved_next and resolved_next not in seen_next_urls:
                seen_next_urls.add(resolved_next)
                next_url = resolved_next
                page_params = None
            elif len(rows) > 0 and (
                len(rows) >= expected_req
                or (isinstance(total_count, int) and len(all_items) < total_count)
            ):
                skip += len(rows)
                next_url = base.rstrip("/") + path
                page_params = {**base_query, "$top": _next_page_top(), "$skip": skip}
            else:
                break

        return all_items, pages, total_count, None

    async def run(
        self,
        api_id: str,
        params: dict,
        principal: Principal,
        confirm_token: str | None = None,
        approved: bool = False,
        fetch_all: bool = False,
    ) -> dict:
        """`approved=True` means the user already approved via native elicitation (FastMCP 4
        multi-round flow); otherwise writes use the stateless HMAC confirm_token."""
        timer = _TimingTracker()
        e: ApiEntry | None = self.catalog.get(api_id)
        if not e:
            return timer.attach(_err("unknown_api", f"Unknown api_id '{api_id}'. Use search_apis first."))
        if fetch_all and e.access != "read":
            return timer.attach(_err("invalid_params", "fetch_all=True is only supported on read (GET) APIs."))

        try:
            authorize(principal, e.scope)
        except AuthError as ex:
            return timer.attach(_err("forbidden", str(ex)))

        if not self.limiter.check(f"{principal.user}:{e.backend}"):
            return timer.attach(_err("rate_limited", "Too many calls; retry in a minute."))

        # --- schema validation (LLM input is untrusted)
        validator = jsonschema.Draft202012Validator(e.parameters)
        problems = [f"{'/'.join(map(str, x.path)) or '(root)'}: {x.message}" for x in validator.iter_errors(params)]
        if problems:
            return timer.attach(_err("invalid_params", "; ".join(problems[:5]),
                                     hint="Call describe_api for the schema.", schema=e.parameters))

        # --- write confirmation
        if e.access == "write" and not approved:
            if not confirm_token:
                return timer.attach({
                    "status": "confirmation_required",
                    "preview": {"api_id": api_id, "method": e.method, "risk": e.risk, "params": params},
                    "confirm_token": make_confirm_token(principal.user, api_id, params),
                    "message": "Show this to the user and obtain approval, then call execute_api again "
                               "with the same params and this confirm_token.",
                })
            if not check_confirm_token(confirm_token, principal.user, api_id, params):
                return timer.attach(_err("bad_confirm_token", "Token expired, or params/API changed since the preview."))

        if not self.breaker.allow(e.backend):
            return timer.attach(_err("backend_unavailable", f"Backend '{e.backend}' is temporarily failing; retry later."))

        corr = uuid.uuid4().hex[:12]
        t_dest = time.perf_counter()
        try:
            base, headers = await resolve_destination(e.backend, principal)
        except Exception as ex:  # noqa: BLE001
            timer.btp_dest_ms += (time.perf_counter() - t_dest) * 1000.0
            return timer.attach(_err("destination_error", f"Cannot resolve destination '{e.backend}': {ex}"))
        timer.btp_dest_ms += (time.perf_counter() - t_dest) * 1000.0

        path = e.path
        query, body = {}, None
        props = e.parameters.get("properties", {})
        has_body = any(p.get("x-in") == "body" for p in props.values())
        # schema defaults for query params (e.g. a default $expand for read-backs)
        params = {**{k: p["default"] for k, p in props.items() if "default" in p and k not in params}, **params}
        for k, v in params.items():
            # unknown keys on body APIs are extra entity fields (the schema stays open there)
            loc = props[k].get("x-in", "query") if k in props else ("body" if has_body else "query")
            if loc == "path":
                path = path.replace("{" + k + "}", httpx.URL(f"/{v}").path.lstrip("/"))
            elif loc == "body":
                body = (body or {}) | {k: v}
            else:
                query[k] = v
        headers = {**headers, "Accept": "application/json", "X-Correlation-ID": corr}
        if e.access == "write":
            headers["Idempotency-Key"] = _params_hash({"u": principal.user, "a": api_id, "p": params, "t": confirm_token or "elicit"})

        if fetch_all:
            all_items, pages, total_count, page_err = await self._fetch_all_pages(
                e, base, path, query, headers, page_size=DEFAULT_PAGE_SIZE, fields=e.response_fields or None, timer=timer
            )
            if page_err:
                return timer.attach(page_err)
            log.info(json.dumps({"corr": corr, "user": principal.user, "api": api_id, "fetch_all": True,
                                 "pages": pages, "returned": len(all_items)}))
            data = _collection_data(all_items, total_count=total_count, truncated=False)
            return timer.attach({"status": "ok", "http_status": 200, "fetch_all": True, "pages_fetched": pages, "data": data})

        requested_top = _parse_positive_int(query.get("$top")) if e.access == "read" else None
        target_top = min(requested_top, MAX_EXPLICIT_TOP) if requested_top is not None else None
        if target_top is not None and target_top > DEFAULT_PAGE_SIZE:
            all_items, pages, total_count, page_err = await self._fetch_all_pages(
                e,
                base,
                path,
                query,
                headers,
                page_size=DEFAULT_PAGE_SIZE,
                max_items=target_top,
                fields=e.response_fields or None,
                timer=timer,
            )
            if page_err:
                return timer.attach(page_err)
            has_more = (requested_top > MAX_EXPLICIT_TOP) or (
                isinstance(total_count, int) and len(all_items) < total_count
            )
            hint = (
                f"Requested $top={requested_top} exceeds explicit page limit ({MAX_EXPLICIT_TOP}). "
                "Pass fetch_all=True to retrieve the full dataset."
                if requested_top > MAX_EXPLICIT_TOP
                else None
            )
            data = _collection_data(all_items, total_count=total_count, truncated=bool(has_more), hint=hint)
            return timer.attach({"status": "ok", "http_status": 200, "pages_fetched": pages, "data": data})

        if e.csrf_path:  # S/4HANA Cloud: fetch CSRF token + session cookies on the same service first
            t_csrf = time.perf_counter()
            timer.sap_http_calls += 1
            try:
                r0 = await self.client.request("GET", base.rstrip("/") + e.csrf_path, params={"$top": 1},
                                               headers={**headers, "x-csrf-token": "fetch"}, timeout=15)
                timer.sap_api_ms += (time.perf_counter() - t_csrf) * 1000.0
            except httpx.TransportError as ex:
                timer.sap_api_ms += (time.perf_counter() - t_csrf) * 1000.0
                self.breaker.fail(e.backend)
                return timer.attach(_err("backend_unreachable", f"{type(ex).__name__} fetching CSRF token from {e.backend}"))
            token = r0.headers.get("x-csrf-token")
            if r0.status_code >= 400 or not token:
                if r0.status_code >= 500:
                    self.breaker.fail(e.backend)
                return timer.attach(_err("csrf_failed", f"Could not obtain CSRF token (HTTP {r0.status_code}). Check destination "
                                         "credentials and that the communication arrangement covers this API."))
            headers["x-csrf-token"] = token
            cookie = "; ".join(c.split(";", 1)[0] for c in r0.headers.get_list("set-cookie"))
            if cookie:
                headers["Cookie"] = cookie

        r, net_err = await self._send_with_retry(
            e.backend, e.method.upper(), base.rstrip("/") + path, params=query, json_body=body, headers=headers, timer=timer
        )
        if net_err:
            return timer.attach(net_err)
        assert r is not None

        if e.access == "write":
            audit.info(json.dumps({"corr": corr, "user": principal.user, "api": api_id,
                                   "params_hash": _params_hash(params), "status": r.status_code}))
        log.info(json.dumps({"corr": corr, "user": principal.user, "api": api_id, "status": r.status_code}))

        if r.status_code >= 400:
            return timer.attach(_err("backend_error", f"HTTP {r.status_code}", detail=shape(_safe_json(r)),
                                     hint="Check parameters against describe_api; fix and retry if appropriate."))

        raw_json = _safe_json(r)
        is_collection = _is_collection_payload(raw_json)
        if is_collection and target_top is not None:
            page1_rows, next_link, page1_total = _unwrap_collection_page(raw_json)
            resolved_next = _resolve_next_url(base, path, next_link) if next_link else None
            needs_more = len(page1_rows) < target_top and len(page1_rows) > 0 and (
                resolved_next is not None
                or (isinstance(page1_total, int) and len(page1_rows) < min(page1_total, target_top))
            )
            if needs_more:
                fields = e.response_fields or None
                init_items = [
                    _clean(_project(row, fields)) if (fields and isinstance(row, dict)) else _clean(row)
                    for row in page1_rows[:target_top]
                ]
                init_skip = (_parse_positive_int(query.get("$skip")) or 0) + len(page1_rows)
                all_items, pages, total_count, page_err = await self._fetch_all_pages(
                    e,
                    base,
                    path,
                    query,
                    headers,
                    page_size=DEFAULT_PAGE_SIZE,
                    max_items=target_top,
                    fields=fields,
                    timer=timer,
                    initial_items=init_items,
                    initial_skip=init_skip,
                    initial_next_url=resolved_next,
                    initial_total_count=page1_total,
                    initial_pages=1,
                )
                if page_err:
                    return timer.attach(page_err)
                has_more = isinstance(total_count, int) and len(all_items) < total_count
                data = _collection_data(all_items, total_count=total_count, truncated=bool(has_more))
                return timer.attach({"status": "ok", "http_status": r.status_code, "pages_fetched": pages, "data": data})

        out = {
            "status": "ok",
            "http_status": r.status_code,
            "data": shape(
                raw_json,
                e.response_fields or None,
                max_items=target_top,
                preserve_items=is_collection,
            ),
        }
        if msg := r.headers.get("sap-message"):  # V2 services return warnings here
            out["sap_message"] = msg[:1000]
        if e.post_hint:
            out["next_step"] = e.post_hint
        return timer.attach(out)

    async def aggregate(
        self,
        api_id: str,
        principal: Principal,
        *,
        group_by: str | None = None,
        sum_field: str | None = None,
        metric: str = "sum",
        top_n: int = 10,
        order: str = "desc",
        filter: str | None = None,
        select: str | None = None,
        expand: str | None = None,
    ) -> dict:
        """Fetch all pages of a read collection API using minimal $select and compute exact Python aggregations."""
        timer = _TimingTracker()
        e, base, headers, err = await self._preflight(api_id, principal, read_only=True, timer=timer)
        if err:
            return timer.attach(err)
        assert e is not None and base is not None and headers is not None

        group_fields = [g.strip() for g in (group_by or "").split(",") if g.strip()]
        sum_col = sum_field.strip() if sum_field and sum_field.strip() else None

        metric_norm = (metric or ("sum" if sum_col else "count")).strip().lower()
        if metric_norm not in {"sum", "count", "avg", "min", "max"}:
            return timer.attach(_err("invalid_params", f"Unsupported metric '{metric}'. Use one of: sum, count, avg, min, max."))
        if metric_norm != "count" and not sum_col:
            metric_norm = "count"

        order_norm = "asc" if str(order).strip().lower() == "asc" else "desc"
        limit = max(1, min(int(top_n), 100))

        corr = uuid.uuid4().hex[:12]
        headers = {**headers, "Accept": "application/json", "X-Correlation-ID": corr}
        query: dict[str, object] = {}
        if filter:
            query["$filter"] = filter

        # Infer $expand automatically if dotted fields reference a nested navigation property (e.g. to_Item.Material).
        effective_expand = expand.strip() if expand and expand.strip() else None
        if not effective_expand:
            prefixes = sorted({f.split(".", 1)[0] for f in [*group_fields, *([sum_col] if sum_col else [])] if "." in f})
            if prefixes:
                effective_expand = ",".join(prefixes)
        if effective_expand:
            query["$expand"] = effective_expand

        if select and select.strip():
            query["$select"] = select.strip()
        elif not effective_expand:
            needed = list(dict.fromkeys([f for f in [*group_fields, *([sum_col] if sum_col else [])] if "." not in f]))
            if needed:
                query["$select"] = ",".join(needed)

        all_items, pages, total_count, page_err = await self._fetch_all_pages(
            e, base, e.path, query, headers, page_size=DEFAULT_PAGE_SIZE, timer=timer
        )
        if page_err:
            return timer.attach(page_err)

        agg_rows = _extract_aggregation_rows(all_items, group_fields, sum_col)
        buckets: dict[tuple[object, ...], dict[str, object]] = {}
        grand_total = Decimal("0")

        for g_tuple, m_val in agg_rows:
            entry = buckets.get(g_tuple)
            if entry is None:
                entry = {"count": 0, "sum": Decimal("0"), "min": None, "max": None, "numeric_count": 0}
                buckets[g_tuple] = entry
            entry["count"] = int(entry["count"]) + 1
            if m_val is not None:
                entry["sum"] = entry["sum"] + m_val  # type: ignore[operator]
                entry["numeric_count"] = int(entry["numeric_count"]) + 1
                entry["min"] = m_val if entry["min"] is None else min(entry["min"], m_val)  # type: ignore[type-var]
                entry["max"] = m_val if entry["max"] is None else max(entry["max"], m_val)  # type: ignore[type-var]
                grand_total += m_val

        formatted_groups: list[dict] = []
        for g_tuple, stats in buckets.items():
            row_out: dict[str, object] = {}
            if len(group_fields) == 1:
                row_out[group_fields[0]] = g_tuple[0]
            elif len(group_fields) > 1:
                for gf, gv in zip(group_fields, g_tuple):
                    row_out[gf] = gv
            row_out["count"] = stats["count"]
            if sum_col:
                num_n = int(stats["numeric_count"])
                total_dec: Decimal = stats["sum"]  # type: ignore[assignment]
                row_out["sum"] = float(round(total_dec, 4))
                row_out["avg"] = float(round(total_dec / num_n, 4)) if num_n else 0.0
                row_out["min"] = float(stats["min"]) if stats["min"] is not None else None
                row_out["max"] = float(stats["max"]) if stats["max"] is not None else None
            formatted_groups.append(row_out)

        formatted_groups.sort(
            key=lambda r: (r.get(metric_norm) is None, r.get(metric_norm) or 0),
            reverse=(order_norm == "desc"),
        )
        log.info(json.dumps({"corr": corr, "user": principal.user, "api": api_id, "aggregate": True,
                             "records": len(all_items), "groups": len(formatted_groups)}))

        out: dict = {
            "status": "ok",
            "api_id": api_id,
            "total_records_fetched": len(all_items),
            "total_rows_aggregated": len(agg_rows),
            "pages_fetched": pages,
            "group_by": group_fields,
            "sum_field": sum_col,
            "metric": metric_norm,
            "order": order_norm,
            "distinct_groups": len(formatted_groups),
            "top_results": formatted_groups[:limit],
        }
        if total_count is not None:
            out["total_count"] = total_count
        if sum_col:
            out["grand_total"] = float(round(grand_total, 4))
        return timer.attach(out)


def _safe_json(r: httpx.Response):
    try:
        return r.json()
    except ValueError:
        return {"text": r.text[:2000]}
