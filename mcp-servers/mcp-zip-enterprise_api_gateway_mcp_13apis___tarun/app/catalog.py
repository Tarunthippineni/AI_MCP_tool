"""API catalog with hybrid retrieval (vector + keyword).

Two backends behind one interface:
  * LocalCatalog  - JSON file, BM25 + hashed bag-of-words "embedding". Zero dependencies
                    on external services; used for dev, CI eval and as a fallback.
  * HanaCatalog   - SAP HANA Cloud Vector Engine (REAL_VECTOR + COSINE_SIMILARITY) with
                    embeddings from SAP AI Core / GenAI Hub. Needs `hdbcli`.

Both fuse the vector and keyword rankings with Reciprocal Rank Fusion (RRF).
"""
from __future__ import annotations

import hashlib
import json
import math
import re
from dataclasses import dataclass, field
from pathlib import Path

from rank_bm25 import BM25Okapi

from .config import binding, settings

_TOKEN = re.compile(r"[A-Za-z0-9_]+")


def tokenize(text: str) -> list[str]:
    return [t.lower() for t in _TOKEN.findall(text)]


@dataclass
class ApiEntry:
    api_id: str
    version: str
    domain: str
    summary: str          # "use when ... / do NOT use for ..."
    examples: list[str]
    method: str
    path: str
    backend: str          # destination name
    access: str           # "read" | "write"
    risk: str             # low | medium | high
    scope: str            # required scope, e.g. "finance.read"
    parameters: dict      # JSON schema of params (path/query/body merged)
    deprecated: bool = False
    tags: list[str] = field(default_factory=list)
    csrf_path: str = ""                      # GET ...?$top=1 target for the x-csrf-token fetch (writes)
    response_fields: list[str] = field(default_factory=list)  # key fields to return (dotted paths ok)
    post_hint: str = ""                      # next-step advice appended to successful results
    example_params: dict | None = None       # a tested, valid params payload

    @property
    def search_text(self) -> str:
        return " ".join([self.api_id, self.domain, self.summary, " ".join(self.examples), " ".join(self.tags)])

    def brief(self, score: float | None = None) -> dict:
        d = {"api_id": self.api_id, "domain": self.domain, "summary": self.summary, "access": self.access}
        if self.deprecated:
            d["deprecated"] = True
        if score is not None:
            d["score"] = round(score, 4)
        return d


# ---------------------------------------------------------------- embeddings
DIM = 256


def hash_embed(text: str) -> list[float]:
    """Deterministic hashed bag-of-words vector. A stand-in for a real embedding model
    so the pipeline runs offline; swap for AI Core embeddings in production."""
    v = [0.0] * DIM
    for tok in tokenize(text):
        h = int(hashlib.md5(tok.encode()).hexdigest(), 16)
        v[h % DIM] += 1.0 if (h >> 8) & 1 else -1.0
    n = math.sqrt(sum(x * x for x in v)) or 1.0
    return [x / n for x in v]


def cosine(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b))


def rrf(rankings: list[list[str]], k: int = 60) -> dict[str, float]:
    scores: dict[str, float] = {}
    for ranking in rankings:
        for pos, key in enumerate(ranking):
            scores[key] = scores.get(key, 0.0) + 1.0 / (k + pos + 1)
    return scores


# ---------------------------------------------------------------- local backend
class LocalCatalog:
    def __init__(self, path: str | None = None):
        self.path = Path(path or settings.catalog_path)
        self.entries: dict[str, ApiEntry] = {}
        self._load()

    def _load(self) -> None:
        raw = json.loads(self.path.read_text()) if self.path.exists() else []
        self.entries = {e["api_id"]: ApiEntry(**e) for e in raw}
        self._ids = list(self.entries)
        self._bm25 = BM25Okapi([tokenize(self.entries[i].search_text) for i in self._ids]) if self._ids else None
        self._vecs = {i: hash_embed(self.entries[i].search_text) for i in self._ids}

    async def search(self, query: str, domain: str | None = None, top_k: int = 5) -> list[dict]:
        if not self._ids:
            return []
        ids = [i for i in self._ids if not domain or self.entries[i].domain.lower() == domain.lower()]
        if not ids:
            return []
        q_tokens = tokenize(query)
        bm = self._bm25.get_scores(q_tokens)
        kw_rank = [i for i, s in sorted(zip(self._ids, bm), key=lambda x: -x[1]) if i in ids and s > 0]
        qv = hash_embed(query)
        vec_rank = [i for i in sorted(ids, key=lambda i: -cosine(qv, self._vecs[i]))]
        fused = rrf([kw_rank, vec_rank])
        # Hard boost: exact api_id mention
        for i in ids:
            if i.lower() in query.lower():
                fused[i] = fused.get(i, 0) + 1.0
        best = sorted(fused.items(), key=lambda x: -x[1])[:top_k]
        return [self.entries[i].brief(s) for i, s in best]

    def get(self, api_id: str) -> ApiEntry | None:
        return self.entries.get(api_id)

    def describe(self, api_id: str) -> dict:
        e = self.get(api_id)
        if not e:
            near = [h["api_id"] for h in self._near(api_id)]
            return {"error": f"Unknown api_id '{api_id}'.", "did_you_mean": near}
        out = {
            "api_id": e.api_id, "version": e.version, "domain": e.domain, "summary": e.summary,
            "access": e.access, "risk": e.risk, "parameters": e.parameters,
            "example_phrasings": e.examples,
            **({"example_params": e.example_params} if e.example_params else {}),
            "how_to_call": "execute_api(api_id, params)"
            + (" - write: first call without confirm_token to get a preview + token, then repeat with confirm_token."
               if e.access == "write" else ""),
        }
        if e.deprecated:
            out["warning"] = "This API is deprecated."
        return out

    def _near(self, api_id: str) -> list[dict]:
        toks = tokenize(api_id)
        return [self.entries[i].brief() for i in self._ids if any(t in i.lower() for t in toks)][:3]

    def domains(self) -> list[dict]:
        out: dict[str, int] = {}
        for e in self.entries.values():
            out[e.domain] = out.get(e.domain, 0) + 1
        return [{"domain": d, "api_count": n} for d, n in sorted(out.items())]


# ---------------------------------------------------------------- HANA backend
class HanaCatalog(LocalCatalog):
    """HANA Cloud Vector Engine backend.

    Table (created by scripts/index_catalog.py):
        API_CATALOG(API_ID NVARCHAR(200) PK, DOMAIN, SEARCH_TEXT NCLOB, DOC NCLOB,
                    EMBEDDING REAL_VECTOR(<dim>))
    Vector search runs in HANA; keyword search uses the CONTAINS fuzzy/full-text predicate
    (or BM25 locally over a cached copy). `embed()` should call AI Core / GenAI Hub.
    """

    def __init__(self):
        from hdbcli import dbapi  # imported lazily: optional dependency

        c = binding("hana")
        self.conn = dbapi.connect(address=c["host"], port=int(c["port"]), user=c["user"],
                                  password=c["password"], encrypt=True, sslValidateCertificate=True)
        super().__init__()  # local copy used for describe() and BM25 leg

    async def embed(self, text: str) -> list[float]:  # pragma: no cover - needs AI Core
        raise NotImplementedError("Call the AI Core embedding deployment here")

    async def search(self, query, domain=None, top_k=5):  # pragma: no cover - needs HANA
        qv = await self.embed(query)
        sql = (
            "SELECT TOP ? API_ID FROM API_CATALOG "
            + ("WHERE DOMAIN = ? " if domain else "")
            + "ORDER BY COSINE_SIMILARITY(EMBEDDING, TO_REAL_VECTOR(?)) DESC"
        )
        args = [top_k * 3] + ([domain] if domain else []) + [json.dumps(qv)]
        cur = self.conn.cursor()
        cur.execute(sql, args)
        vec_rank = [r[0] for r in cur.fetchall()]
        q_tokens = tokenize(query)
        bm = self._bm25.get_scores(q_tokens)
        kw_rank = [i for i, s in sorted(zip(self._ids, bm), key=lambda x: -x[1]) if s > 0]
        fused = rrf([vec_rank, kw_rank])
        best = sorted(fused.items(), key=lambda x: -x[1])[:top_k]
        return [self.entries[i].brief(s) for i, s in best if i in self.entries]


def Catalog():
    return HanaCatalog() if settings.catalog_backend == "hana" else LocalCatalog()
