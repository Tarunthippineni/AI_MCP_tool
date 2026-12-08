"""Catalog sync job: OpenAPI specs + enrichment overlay -> catalog.json (and HANA).

Run separately from the server (CF task / Kyma CronJob / CI) whenever specs change:
    python scripts/index_catalog.py specs/ --out specs/catalog.json [--hana]

Flags operations whose description is weak (too short, no "Use when" / "Do NOT use").
Exits non-zero with --strict so CI can block weak catalogs.
"""
import argparse
import json
import sys
from pathlib import Path

import yaml


def schema_for(op: dict) -> dict:
    props, required = {}, []
    for p in op.get("parameters", []):
        s = dict(p.get("schema", {}))
        s["x-in"] = p["in"]
        if p.get("description"):
            s["description"] = p["description"]
        props[p["name"]] = s
        if p.get("required") or p["in"] == "path":
            required.append(p["name"])
    body = op.get("requestBody", {}).get("content", {}).get("application/json", {}).get("schema")
    if body:
        for k, s in body.get("properties", {}).items():
            props[k] = {**s, "x-in": "body"}
        required += body.get("required", [])
    return {"type": "object", "properties": props, "required": sorted(set(required)), "additionalProperties": not bool(body)}


def _example(d: Path, oid: str):
    f = d / "examples" / f"{oid}.json"
    return json.loads(f.read_text()) if f.exists() else None


def weak(summary: str) -> list[str]:
    issues = []
    if len(summary) < 80:
        issues.append("too short")
    if "use when" not in summary.lower():
        issues.append("missing 'Use when'")
    if "do not use" not in summary.lower():
        issues.append("missing 'Do NOT use for'")
    return issues


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("specs_dir")
    ap.add_argument("--out", default="specs/catalog.json")
    ap.add_argument("--strict", action="store_true")
    a = ap.parse_args()

    d = Path(a.specs_dir)
    enr = yaml.safe_load((d / "enrichment.yaml").read_text())
    defaults, ops = enr.get("defaults", {}), enr.get("operations", {})
    entries, problems = [], []

    for spec_file in sorted(d.glob("*.openapi.yaml")):
        spec = yaml.safe_load(spec_file.read_text())
        for path, item in spec["paths"].items():
            for method, op in item.items():
                oid = op.get("operationId")
                if not oid:
                    continue
                o = {**defaults, **ops.get(oid, {})}
                summary = " ".join(o.get("summary", op.get("summary", "")).split())
                access = "read" if method.lower() == "get" else "write"
                for issue in weak(summary):
                    problems.append(f"{oid}: {issue}")
                entries.append({
                    "api_id": oid, "version": o.get("version", "1"), "domain": o.get("domain", "General"),
                    "summary": summary, "examples": o.get("examples", []), "method": method.upper(),
                    "path": path, "backend": o["backend"], "access": access,
                    "risk": o.get("risk", "high" if access == "write" else "low"),
                    "scope": o.get("scope", f"{o.get('domain', 'general').lower()}.{access}"),
                    "parameters": schema_for(op), "deprecated": bool(op.get("deprecated")),
                    "tags": o.get("tags", []),
                    "csrf_path": o.get("csrf_path", ""),
                    "response_fields": o.get("response_fields", []),
                    "post_hint": o.get("post_hint", ""),
                    "example_params": _example(d, oid),
                })

    Path(a.out).write_text(json.dumps(entries, indent=2))
    print(f"wrote {len(entries)} operations -> {a.out}")
    for p in problems:
        print("WEAK:", p)
    if a.strict and problems:
        sys.exit(1)
    # --hana: embed via AI Core and upsert into API_CATALOG (see app/catalog.py HanaCatalog).


if __name__ == "__main__":
    main()
