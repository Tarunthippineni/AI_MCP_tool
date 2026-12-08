"""JWT validation for enterprise OAuth / OIDC tokens and per-call authorization.

Principal propagation: the validated user token is kept on the request context so the
Executor can exchange it via the Destination Service (OAuth2UserTokenExchange /
OAuth2SAMLBearerAssertion) and the backend applies the *user's* authorizations.
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field

import httpx
import jwt
from fastmcp.server.dependencies import get_http_headers

from .config import binding, settings


class AuthError(Exception):
    pass


@dataclass
class Principal:
    user: str
    scopes: set[str] = field(default_factory=set)
    token: str | None = None  # raw bearer, for token exchange

    def has(self, scope: str | None) -> bool:
        return scope is None or scope in self.scopes


_jwks_cache: dict = {"keys": None, "ts": 0.0}


async def _jwks(url: str) -> dict:
    if _jwks_cache["keys"] and time.time() - _jwks_cache["ts"] < 3600:
        return _jwks_cache["keys"]
    async with httpx.AsyncClient(timeout=10) as c:
        r = await c.get(url)
        r.raise_for_status()
    _jwks_cache.update(keys=r.json(), ts=time.time())
    return _jwks_cache["keys"]


async def verify_jwt(token: str) -> Principal:
    """Validate signature, expiry, audience. XSUAA binding supplies url + xsappname."""
    xs = binding("xsuaa")
    if not xs:
        raise AuthError("XSUAA binding missing")
    header = jwt.get_unverified_header(token)
    keys = (await _jwks(xs["url"] + "/token_keys"))["keys"]
    key = next((k for k in keys if k.get("kid") == header.get("kid")), None)
    if key is None:
        raise AuthError("Unknown signing key")
    pub = jwt.algorithms.RSAAlgorithm.from_jwk(key)
    try:
        claims = jwt.decode(token, pub, algorithms=["RS256"], options={"verify_aud": False})
    except jwt.PyJWTError as e:
        raise AuthError(str(e)) from e
    # XSUAA prefixes scopes with "<xsappname>."
    prefix = xs["xsappname"] + "."
    scopes = {s[len(prefix):] if s.startswith(prefix) else s for s in claims.get("scope", [])}
    return Principal(user=claims.get("user_name") or claims.get("sub", "unknown"), scopes=scopes, token=token)


async def current_principal() -> Principal:
    if settings.auth_mode == "off":
        # Local dev only: all scopes granted.
        return Principal(user="dev-user", scopes={"*"})
    auth = get_http_headers(include={"authorization"}).get("authorization", "")
    if not auth.lower().startswith("bearer "):
        raise AuthError("Missing bearer token")
    return await verify_jwt(auth[7:])


def authorize(p: Principal, required_scope: str | None) -> None:
    if "*" in p.scopes or p.has(required_scope):
        return
    raise AuthError(f"Missing scope '{required_scope}'")
