"""Response shaping: unwrap OData envelopes, project key fields, prune empties, cap size.

Backend responses are UNTRUSTED (prompt-injection vector). Long strings are truncated and
the payload is marked as data so the model does not treat it as instructions.
S/4HANA create responses carry hundreds of empty fields; empties, OData metadata and
deferred links are dropped. Non-empty SAP__Messages (warnings) are always kept.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import re

from .config import settings

MAX_STR = 300
_ODATA_DATE_RE = re.compile(r"^/Date\((-?\d+)(?:[+-]\d{4})?\)/$")


def format_odata_date(value: str) -> str:
    """Convert SAP OData V2 `/Date(1772582400000)/` strings to `YYYY-MM-DD`."""
    m = _ODATA_DATE_RE.match(value.strip())
    if not m:
        return value
    ms = int(m.group(1))
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).strftime("%Y-%m-%d")


def _empty(v) -> bool:
    return v is None or v == "" or v == [] or v == {}


def _clean(v):
    if isinstance(v, str):
        v = format_odata_date(v.replace("\x00", ""))
        return v if len(v) <= MAX_STR else v[:MAX_STR] + "…[truncated]"
    if isinstance(v, dict):
        out = {}
        for k, x in v.items():
            if str(k).startswith(("__", "@odata")):  # __metadata, __deferred, @odata.*
                continue
            x = _clean(x)
            if not _empty(x):
                out[k] = x
        return out
    if isinstance(v, list):
        return [_clean(x) for x in v]
    return v


def _project(d: dict, fields: list[str]) -> dict:
    out: dict = {}
    for f in fields:
        parts, src = f.split("."), d
        for p in parts:
            if isinstance(src, dict) and p in src:
                src = src[p]
            else:
                break
        else:
            tgt = out
            for p in parts[:-1]:
                tgt = tgt.setdefault(p, {})
            tgt[parts[-1]] = src
    if d.get("SAP__Messages"):
        out["SAP__Messages"] = d["SAP__Messages"]
    return out


def shape(
    payload,
    fields: list[str] | None = None,
    unbounded: bool = False,
    *,
    max_items: int | None = None,
    preserve_items: bool = False,
) -> dict:
    """Unwrap OData V2 (d.results / d) or V4 (value / entity) envelopes and apply limits + projection."""
    next_link = None
    total_count = None
    if isinstance(payload, dict):
        if "d" in payload and isinstance(payload["d"], dict):  # OData V2
            payload = payload["d"]
        next_link = payload.get("__next") or payload.get("@odata.nextLink")
        raw_count = payload.get("@odata.count") if "@odata.count" in payload else payload.get("__count")
        if raw_count is not None:
            total_count = int(raw_count) if isinstance(raw_count, str) and raw_count.isdigit() else raw_count
        if "results" in payload:
            payload = payload["results"]
        elif "value" in payload and isinstance(payload["value"], list):  # OData V4
            payload = payload["value"]

    out: dict = {"untrusted_data": True}
    if total_count is not None:
        out["total_count"] = total_count
    if isinstance(payload, list):
        total = len(payload)
        item_cap = None if unbounded else (max_items if max_items is not None else settings.max_response_items)
        items = payload if item_cap is None else payload[:item_cap]
        if fields:
            items = [_project(i, fields) if isinstance(i, dict) else i for i in items]
        out["items"] = _clean(items)
        out["returned"], out["total_in_page"] = len(items), total
        has_more = (
            total > len(items)
            or bool(next_link)
            or (isinstance(total_count, int) and total_count > len(items))
        )
        if unbounded:
            out["truncated"] = False
        elif has_more:
            out["truncated"] = True
            out["hint"] = "Result truncated. Narrow the filter, pass $top/$skip, or set fetch_all=True."
            if next_link:
                out["next_cursor"] = next_link
        else:
            out["truncated"] = False
    else:
        if fields and isinstance(payload, dict):
            payload = _project(payload, fields)
        out["item"] = _clean(payload)

    if not unbounded and not preserve_items and len(json.dumps(out, default=str)) > settings.max_response_chars:
        while len(json.dumps(out, default=str)) > settings.max_response_chars and _shrink(out):
            pass
        if "items" in out:
            out["returned"] = len(out["items"])
        out["truncated"] = True
        out["hint"] = "Result truncated to fit size cap. Narrow the filter or use a smaller $expand."
    return out


def _shrink(root) -> bool:
    """Halve the longest list anywhere in the structure (nested expands included).
    Returns False when nothing can shrink any more."""
    best, stack = None, [root]
    while stack:
        cur = stack.pop()
        kids = cur.values() if isinstance(cur, dict) else cur if isinstance(cur, list) else ()
        if isinstance(cur, list) and len(cur) > 1 and (best is None or len(cur) > len(best)):
            best = cur
        stack.extend(k for k in kids if isinstance(k, (dict, list)))
    if best is None:
        return False
    del best[max(1, len(best) // 2):]
    return True
