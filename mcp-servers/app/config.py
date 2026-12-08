"""Runtime configuration. On BTP, values come from service bindings (VCAP_SERVICES)
and environment variables; nothing secret is stored in code."""
import json
import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parent.parent / ".env")


def _vcap() -> dict:
    try:
        return json.loads(os.getenv("VCAP_SERVICES", "{}"))
    except json.JSONDecodeError:
        return {}


def binding(label: str) -> dict:
    """Return the credentials of the first service binding with the given label."""
    items = _vcap().get(label, [])
    return items[0]["credentials"] if items else {}


@dataclass
class Settings:
    auth_mode: str = os.getenv("AUTH_MODE", "off")  # off | jwt  (use jwt on BTP)
    catalog_backend: str = os.getenv("CATALOG_BACKEND", "local")  # local | hana
    catalog_path: str = os.getenv("CATALOG_PATH", "specs/catalog.json")
    port: int = int(os.getenv("PORT", "8080"))
    max_response_items: int = int(os.getenv("MAX_RESPONSE_ITEMS", "50"))
    max_response_chars: int = int(os.getenv("MAX_RESPONSE_CHARS", "8000"))
    rate_limit_per_min: int = int(os.getenv("RATE_LIMIT_PER_MIN", "60"))
    confirm_mode: str = os.getenv("CONFIRM_MODE", "token")  # token | elicit (needs modern-protocol client)
    request_state_key: str = os.getenv("REQUEST_STATE_KEY", "")  # >=32 bytes, same on all replicas
    confirm_ttl_s: int = int(os.getenv("CONFIRM_TTL_S", "300"))
    confirm_secret: str = os.getenv("CONFIRM_SECRET", "dev-only-change-me")
    # Destination resolution: "static" (local dev, from env/JSON) or "btp"
    destination_mode: str = os.getenv("DESTINATION_MODE", "static")
    static_destinations: dict = field(
        default_factory=lambda: json.loads(os.getenv("STATIC_DESTINATIONS", "{}"))
    )


settings = Settings()
