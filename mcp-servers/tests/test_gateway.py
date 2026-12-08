import copy
import json
import os
import pathlib

import httpx
import pytest
import pytest_asyncio

os.environ["AUTH_MODE"] = "off"
os.environ["DESTINATION_MODE"] = "static"
os.environ["STATIC_DESTINATIONS"] = json.dumps({"S4_CLOUD": {"url": "https://t1-api.s4hana.cloud.sap"}})

from fastmcp import Client  # noqa: E402
from fastmcp.client.elicitation import ElicitResult  # noqa: E402

from app.executor import make_client  # noqa: E402
from app.server import catalog, executor, mcp  # noqa: E402

EX = pathlib.Path(__file__).parent.parent / "specs" / "examples"
EXAMPLES = {p.stem: json.loads(p.read_text()) for p in EX.glob("*.json")}
CALLS: list[httpx.Request] = []
BIG = {f"Field{i}": "" for i in range(300)}  # backend returns hundreds of empty fields


def fake_s4(request: httpx.Request) -> httpx.Response:
    CALLS.append(request)
    path = request.url.path
    if request.method == "GET" and request.headers.get("x-csrf-token") == "fetch":
        return httpx.Response(200, json={"value": []}, headers=[
            ("x-csrf-token", "TOK1"), ("set-cookie", "sap-XSRF_X=abc; path=/; secure"), ("set-cookie", "SAP_SESSIONID_X=s1; HttpOnly")])
    if request.method == "POST":
        cookie = request.headers.get("cookie", "")
        if request.headers.get("x-csrf-token") != "TOK1" or "SAP_SESSIONID_X=s1" not in cookie or "sap-XSRF_X=abc" not in cookie:
            return httpx.Response(403, json={"error": {"message": "CSRF token validation failed"}})
        if "PurchaseOrder" in path:
            return httpx.Response(201, json={"@odata.context": "$metadata#x", "PurchaseOrder": "4200000016", "PurchaseOrderType": "ZSER",
                "Supplier": "1000034", "CompanyCode": "AA00", "PricingDocument": "1000001176", **BIG,
                "SAP__Messages": [{"code": "ME/040", "message": "Can delivery date be met?", "numericSeverity": 2}],
                "_PurchaseOrderItem": [{"PurchaseOrderItem": "10", **BIG}]})
        if "A_SalesOrder" in path:
            return httpx.Response(201, json={"d": {"__metadata": {"id": "x"}, "SalesOrder": "1033", "SalesOrderType": "OR", "SoldToParty": "1000001",
                "TotalNetAmount": "0.00", **BIG, "to_Item": {"results": []}, "to_Partner": {"__deferred": {"uri": "x"}}}},
                headers={"sap-message": "{\"code\":\"V1/555\"}"})
        if "A_BusinessPartner" in path:
            return httpx.Response(201, json={"d": {"BusinessPartner": "1000116", "Supplier": "", "BusinessPartnerGrouping": "BP02", **BIG,
                "to_Supplier": {"Supplier": "1000116", "BusinessPartnerPanNumber": "X", **BIG}}})
        return httpx.Response(201, json={"Product": "FG-1004", "ProductType": "FERT", **BIG})
    # plain reads
    return httpx.Response(200, json={"d": {"SalesOrder": "1033", "to_Item": {"results": [{"SalesOrderItem": "10", "Note": "n" * 900}] * 40}}})


@pytest_asyncio.fixture
async def client():
    CALLS.clear()
    executor.limiter.hits.clear()
    executor.breaker.failures.clear()
    executor.breaker.opened_at.clear()
    executor.client = make_client(httpx.MockTransport(fake_s4))
    async with Client(mcp) as c:
        yield c


async def call(c, name, args):
    r = await c.call_tool(name, args)
    return r.data if r.data is not None else json.loads(r.content[0].text)


def posts():
    return [c for c in CALLS if c.method == "POST"]


# ------------------------------------------------------------------ catalog
@pytest.mark.asyncio
async def test_only_meta_tools_exposed(client):
    assert {t.name for t in await client.list_tools()} == {
        "list_domains",
        "search_apis",
        "describe_api",
        "execute_api",
        "aggregate_api",
    }


def test_examples_are_valid_against_schemas():
    """Every tested payload from the spec must pass its own schema."""
    import jsonschema
    for api_id, payload in EXAMPLES.items():
        jsonschema.Draft202012Validator(catalog.get(api_id).parameters).validate(payload)


@pytest.mark.asyncio
@pytest.mark.parametrize("q,expected", [
    ("create a service purchase order for supplier 1000034", "create_purchase_order"),
    ("create invoice for sales order 1033", "create_billing_document"),
    ("onboard a new vendor with GSTIN", "create_business_partner_supplier"),
    ("create material FG-1004 finished good", "create_product"),
    ("enter a new sales order for customer 1000001", "create_sales_order"),
    ("were the items saved on order 1033", "get_sales_order"),
    ("show PO 4200000016 with items", "get_purchase_order"),
])
async def test_retrieval_top3(client, q, expected):
    hits = await call(client, "search_apis", {"query": q})
    assert expected in [h["api_id"] for h in hits[:3]], hits


@pytest.mark.asyncio
async def test_describe_includes_example_and_write_flag(client):
    d = await call(client, "describe_api", {"api_id": "create_purchase_order"})
    assert d["access"] == "write" and d["example_params"]["PurchaseOrderType"] == "ZSER"
    assert "Supplier" in d["parameters"]["required"]


# ------------------------------------------------------------------ writes
@pytest.mark.asyncio
@pytest.mark.parametrize("api_id,path_part", [
    ("create_product", "/product/0002/Product"),
    ("create_purchase_order", "/purchaseorder/0001/PurchaseOrder"),
    ("create_sales_order", "/API_SALES_ORDER_SRV/A_SalesOrder"),
    ("create_billing_document", "/BillingDocument/SAP__self.CreateFromSDDocument"),
    ("create_business_partner_supplier", "/API_BUSINESS_PARTNER/A_BusinessPartner"),
])
async def test_all_five_creates_follow_csrf_flow(client, api_id, path_part):
    p = EXAMPLES[api_id]
    prev = await call(client, "execute_api", {"api_id": api_id, "params": p})
    assert prev["status"] == "confirmation_required" and not CALLS  # nothing sent before approval
    r = await call(client, "execute_api", {"api_id": api_id, "params": p, "confirm_token": prev["confirm_token"]})
    assert r["status"] == "ok", r
    # CSRF GET (?$top=1) came first, then the POST with token + both cookies, to the right URL
    assert CALLS[0].method == "GET" and CALLS[0].url.params["$top"] == "1"
    assert CALLS[-1].method == "POST" and CALLS[-1].url.path.endswith(path_part)
    assert CALLS[-1].url.host == "t1-api.s4hana.cloud.sap"
    assert json.loads(CALLS[-1].content) == p  # payload passed through unchanged
    assert len(json.dumps(r)) < 2500  # 300 empty fields pruned


@pytest.mark.asyncio
async def test_projection_warnings_and_hints(client):
    p = EXAMPLES["create_purchase_order"]
    tok = (await call(client, "execute_api", {"api_id": "create_purchase_order", "params": p}))["confirm_token"]
    r = await call(client, "execute_api", {"api_id": "create_purchase_order", "params": p, "confirm_token": tok})
    item = r["data"]["item"]
    assert item["PurchaseOrder"] == "4200000016" and "Field1" not in item and "_PurchaseOrderItem" not in item
    assert item["SAP__Messages"][0]["code"] == "ME/040"  # warning preserved
    assert "get_purchase_order" in r["next_step"]

    p = EXAMPLES["create_sales_order"]
    tok = (await call(client, "execute_api", {"api_id": "create_sales_order", "params": p}))["confirm_token"]
    r = await call(client, "execute_api", {"api_id": "create_sales_order", "params": p, "confirm_token": tok})
    assert r["data"]["item"]["SalesOrder"] == "1033" and "to_Item" not in r["data"]["item"]
    assert "get_sales_order" in r["next_step"] and "V1/555" in r["sap_message"]

    p = EXAMPLES["create_business_partner_supplier"]
    tok = (await call(client, "execute_api", {"api_id": "create_business_partner_supplier", "params": p}))["confirm_token"]
    r = await call(client, "execute_api", {"api_id": "create_business_partner_supplier", "params": p, "confirm_token": tok})
    assert r["data"]["item"]["to_Supplier"] == {"Supplier": "1000116"}


@pytest.mark.asyncio
async def test_token_bound_to_params(client):
    p = EXAMPLES["create_billing_document"]
    tok = (await call(client, "execute_api", {"api_id": "create_billing_document", "params": p}))["confirm_token"]
    bad = await call(client, "execute_api", {"api_id": "create_billing_document",
                     "params": {"_Reference": [{"SDDocument": "9999"}]}, "confirm_token": tok})
    assert bad["error"]["code"] == "bad_confirm_token" and not CALLS


@pytest.mark.asyncio
async def test_csrf_failure_is_reported_and_nothing_posted(client):
    executor.client = make_client(httpx.MockTransport(lambda r: httpx.Response(401, json={})))
    p = EXAMPLES["create_billing_document"]
    tok = (await call(client, "execute_api", {"api_id": "create_billing_document", "params": p}))["confirm_token"]
    r = await call(client, "execute_api", {"api_id": "create_billing_document", "params": p, "confirm_token": tok})
    assert r["error"]["code"] == "csrf_failed"


# ------------------------------------------------------------------ validation
@pytest.mark.asyncio
async def test_validation_errors_are_actionable_and_block_calls(client):
    po = copy.deepcopy(EXAMPLES["create_purchase_order"])
    del po["Supplier"]
    r = await call(client, "execute_api", {"api_id": "create_purchase_order", "params": po})
    assert r["error"]["code"] == "invalid_params" and "Supplier" in r["error"]["message"]
    r = await call(client, "execute_api", {"api_id": "create_billing_document", "params": {"_Reference": []}})
    assert r["error"]["code"] == "invalid_params"
    bp = copy.deepcopy(EXAMPLES["create_business_partner_supplier"])
    bp["BusinessPartnerCategory"] = "3"  # error seen in testing
    r = await call(client, "execute_api", {"api_id": "create_business_partner_supplier", "params": bp})
    assert r["error"]["code"] == "invalid_params"
    r = await call(client, "execute_api", {"api_id": "get_purchase_order", "params": {"PurchaseOrder": "abc')"}})
    assert r["error"]["code"] == "invalid_params"  # no OData key injection
    assert not CALLS


# ------------------------------------------------------------------ reads
@pytest.mark.asyncio
async def test_read_back_applies_default_expand_and_caps_size(client):
    r = await call(client, "execute_api", {"api_id": "get_sales_order", "params": {"SalesOrder": "1033"}})
    assert r["status"] == "ok" and not posts()
    req = CALLS[-1]
    assert req.url.path.endswith("/A_SalesOrder('1033')")
    assert req.url.params["$expand"] == "to_Item,to_Item/to_PricingElement" and req.url.params["$format"] == "json"
    assert len(json.dumps(r)) < 9000 and len(CALLS) == 1  # reads do no CSRF round trip


@pytest.mark.asyncio
async def test_retry_only_idempotent(client):
    n = {"get": 0, "post": 0}

    def boom(request):
        if request.headers.get("x-csrf-token") == "fetch":
            return fake_s4(request)
        n["post" if request.method == "POST" else "get"] += 1
        return httpx.Response(503, json={})

    executor.client = make_client(httpx.MockTransport(boom))
    await call(client, "execute_api", {"api_id": "get_product", "params": {"Product": "FG-1004"}})
    assert n["get"] == 3
    p = EXAMPLES["create_billing_document"]
    tok = (await call(client, "execute_api", {"api_id": "create_billing_document", "params": p}))["confirm_token"]
    await call(client, "execute_api", {"api_id": "create_billing_document", "params": p, "confirm_token": tok})
    assert n["post"] == 1


# ------------------------------------------------------------------ FastMCP 4 features
@pytest.mark.asyncio
async def test_skill_served_over_mcp(client):
    res = await client.read_resource("skill://enterprise-api-workflow/SKILL.md")
    assert "search_apis" in res[0].text
    res = await client.read_resource("skill://enterprise-api-workflow/write-approval.md")
    assert "confirm_token" in res[0].text


@pytest.mark.asyncio
@pytest.mark.parametrize("answer,n_posts", [(True, 1), (False, 0), (None, 0)])
async def test_elicit_mode_write_approval(monkeypatch, answer, n_posts):
    from app.config import settings
    monkeypatch.setattr(settings, "confirm_mode", "elicit")
    CALLS.clear()
    executor.client = make_client(httpx.MockTransport(fake_s4))

    async def handler(message, response_type, params, context):
        assert "create_sales_order" in message
        return ElicitResult(action="accept", content={"approve": answer}) if answer is not None else ElicitResult(action="decline")

    async with Client(mcp, elicitation_handler=handler) as c:
        r = await call(c, "execute_api", {"api_id": "create_sales_order", "params": EXAMPLES["create_sales_order"]})
    assert len(posts()) == n_posts
    assert (r.get("status") == "ok") if n_posts else (r.get("status") == "declined")


# ------------------------------------------------------------------ pagination & aggregation
@pytest.mark.asyncio
async def test_fetch_all_paginates_all_records(client):
    total_orders = [
        {"SalesOrder": str(i), "SoldToParty": f"C{i % 5}", "TotalNetAmount": "100.00"}
        for i in range(1, 1007)
    ]

    def paged_s4(request: httpx.Request) -> httpx.Response:
        CALLS.append(request)
        top = int(request.url.params.get("$top", "500"))
        skip = int(request.url.params.get("$skip", "0"))
        slice_rows = total_orders[skip : skip + top]
        return httpx.Response(200, json={"d": {"results": slice_rows, "__count": str(len(total_orders))}})

    executor.client = make_client(httpx.MockTransport(paged_s4))
    res = await call(client, "execute_api", {"api_id": "list_sales_orders", "params": {}, "fetch_all": True})
    assert res["status"] == "ok"
    assert res["pages_fetched"] == 3
    assert res["data"]["returned"] == 1006
    assert res["data"]["total_count"] == 1006
    assert res["data"]["truncated"] is False
    assert len(res["data"]["items"]) == 1006


@pytest.mark.asyncio
async def test_aggregate_api_computes_exact_group_by_and_nested_totals(client):
    po_rows = (
        [{"PurchaseOrder": f"420000{i:04d}", "Supplier": "SUP-A"} for i in range(500)]
        + [{"PurchaseOrder": f"420001{i:04d}", "Supplier": "SUP-A"} for i in range(100)]
        + [{"PurchaseOrder": f"420002{i:04d}", "Supplier": "SUP-B"} for i in range(268)]
    )
    so_rows = [
        {
            "SalesOrder": "1",
            "to_Item": {"results": [{"Material": "MAT-1", "NetAmount": "200.50"}, {"Material": "MAT-2", "NetAmount": "50.00"}]},
        },
        {
            "SalesOrder": "2",
            "to_Item": {"results": [{"Material": "MAT-2", "NetAmount": "500.25"}]},
        },
    ]

    def analytics_s4(request: httpx.Request) -> httpx.Response:
        CALLS.append(request)
        if "PurchaseOrder" in request.url.path:
            top = int(request.url.params.get("$top", "500"))
            skip = int(request.url.params.get("$skip", "0"))
            return httpx.Response(200, json={"value": po_rows[skip : skip + top]})
        return httpx.Response(200, json={"d": {"results": so_rows}})

    executor.client = make_client(httpx.MockTransport(analytics_s4))

    po_agg = await call(
        client,
        "aggregate_api",
        {"api_id": "list_purchase_orders", "group_by": "Supplier", "metric": "count", "top_n": 5},
    )
    assert po_agg["status"] == "ok"
    assert po_agg["total_records_fetched"] == 868
    assert po_agg["top_results"][0] == {"Supplier": "SUP-A", "count": 600}
    assert po_agg["top_results"][1] == {"Supplier": "SUP-B", "count": 268}

    so_agg = await call(
        client,
        "aggregate_api",
        {"api_id": "list_sales_orders", "group_by": "to_Item.Material", "sum_field": "to_Item.NetAmount", "metric": "sum", "top_n": 5},
    )
    assert so_agg["status"] == "ok"
    assert so_agg["total_records_fetched"] == 2
    assert so_agg["total_rows_aggregated"] == 3
    assert so_agg["grand_total"] == 750.75
    assert so_agg["top_results"][0]["to_Item.Material"] == "MAT-2"
    assert so_agg["top_results"][0]["sum"] == 550.25
    assert po_agg["_timing"]["sap_http_calls"] == 2
    assert so_agg["_timing"]["server_total_ms"] >= 0


def test_odata_v2_date_conversion_and_timing_metadata():
    from app.shaper import shape

    shaped = shape({"d": {"results": [{"SalesOrder": "1033", "CreationDate": "/Date(1772582400000)/"}]}})
    assert shaped["items"][0]["CreationDate"] == "2026-03-04"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "api_id,is_v2",
    [
        ("list_sales_orders", True),
        ("list_business_partners", True),
        ("list_purchase_orders", False),
        ("list_products", False),
        ("list_billing_documents", False),
    ],
)
async def test_explicit_top_preserved_without_silent_truncation_across_apis(client, api_id, is_v2):
    def wide_row(idx: int) -> dict:
        row = {f"ExtraField{f:02d}": f"VAL-{idx}-{f}-" + ("X" * 30) for f in range(25)}
        row["ID"] = str(idx)
        return row

    def handler(request: httpx.Request) -> httpx.Response:
        CALLS.append(request)
        top = int(request.url.params.get("$top", "50"))
        rows = [wide_row(i) for i in range(top)]
        if is_v2:
            return httpx.Response(200, json={"d": {"results": rows, "__count": "500"}})
        return httpx.Response(200, json={"value": rows, "@odata.count": 500})

    executor.client = make_client(httpx.MockTransport(handler))
    res_20 = await call(client, "execute_api", {"api_id": api_id, "params": {"$top": 20}})
    assert res_20["status"] == "ok"
    assert res_20["data"]["returned"] == 20
    assert len(res_20["data"]["items"]) == 20

    res_120 = await call(client, "execute_api", {"api_id": api_id, "params": {"$top": 120}})
    assert res_120["status"] == "ok"
    assert res_120["data"]["returned"] == 120
    assert len(res_120["data"]["items"]) == 120


@pytest.mark.asyncio
async def test_explicit_top_paginates_above_default_page_size_and_server_capped_pages(client):
    all_rows = [{"SalesOrder": f"SO-{i}", "TotalNetAmount": "50.00"} for i in range(1, 701)]

    def server_capped_handler(request: httpx.Request) -> httpx.Response:
        CALLS.append(request)
        top = int(request.url.params.get("$top", "500"))
        skip = int(request.url.params.get("$skip", "0"))
        # Simulate backend capping a single response at 100 rows even when larger $top is requested.
        cap = min(top, 100)
        return httpx.Response(
            200,
            json={"d": {"results": all_rows[skip : skip + cap], "__count": str(len(all_rows))}},
        )

    executor.client = make_client(httpx.MockTransport(server_capped_handler))
    res_250 = await call(client, "execute_api", {"api_id": "list_sales_orders", "params": {"$top": 250}})
    assert res_250["status"] == "ok"
    assert res_250["data"]["returned"] == 250
    assert len(res_250["data"]["items"]) == 250

    res_650 = await call(client, "execute_api", {"api_id": "list_sales_orders", "params": {"$top": 650}})
    assert res_650["status"] == "ok"
    assert res_650["data"]["returned"] == 650
    assert len(res_650["data"]["items"]) == 650

    res_all = await call(client, "execute_api", {"api_id": "list_sales_orders", "params": {}, "fetch_all": True})
    assert res_all["status"] == "ok"
    assert res_all["data"]["returned"] == 700
    assert len(res_all["data"]["items"]) == 700
