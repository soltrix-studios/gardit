# gardit (Python SDK)

Thin sync + async (`httpx`) Python SDK for the self-hosted **Gardit Control Plane** (`ghcr.io/soltrix-studios/gardit` / `@gardit/server`).

- Enforces exact microdollar integer math (`int`, `Decimal`, or `str` only; raw `float` is rejected).
- Preserves function signatures, type annotations, and docstrings (`@functools.wraps`) for **FastMCP** (`@mcp.tool`) and **LangGraph** (`@tool`).
- Mirrors 4-state timeout idempotency (`httpx.TimeoutException` / `ConnectionError` -> `/v1/ambiguous`, never blindly releasing locks).
- Descriptive client-side exceptions carrying `.code`, `.message`, `.hint`, and `.receipt_id`.

## Install

```bash
pip install gardit
```

## Quickstart

```python
from gardit import AsyncGarditClient, GarditClient, usd

client = GarditClient(
    endpoint="http://127.0.0.1:8080",
    api_key="grdt_agent_...",
)

@client.guard(
    "stripe:refund",
    extract=lambda invoice_id, amount_usd: {
        "action": "stripe:refund",
        "rail": "stripe",
        "amount": usd(amount_usd),
        "idempotencyKey": f"refund:{invoice_id}",
        "dimensions": {"tool": "stripe:refund"},
    },
)
def refund_invoice(invoice_id: str, amount_usd: str) -> dict:
    return {"refunded": invoice_id, "amount_usd": amount_usd}
```

## Async Client (`AsyncGarditClient`)

```python
async_client = AsyncGarditClient(
    endpoint="http://127.0.0.1:8080",
    api_key="grdt_agent_...",
)

@async_client.guard(
    "stripe:refund",
    extract=lambda invoice_id, amount_usd: {
        "action": "stripe:refund",
        "rail": "stripe",
        "amount": usd(amount_usd),
        "idempotencyKey": f"refund:{invoice_id}",
    },
)
async def refund_invoice_async(invoice_id: str, amount_usd: str) -> dict:
    return {"refunded": invoice_id, "amount_usd": amount_usd}
```

## Documentation & Examples

- [Control Plane & Python SDK Guide](https://github.com/soltrix-studios/gardit/blob/main/docs/control-plane.md)
- [FastMCP Example](https://github.com/soltrix-studios/gardit/blob/main/packages/sdk-python/examples/fastmcp_refund.py)
- [LangGraph Approval Example](https://github.com/soltrix-studios/gardit/blob/main/packages/sdk-python/examples/langgraph_approval.py)
- [Changelog](https://github.com/soltrix-studios/gardit/blob/main/CHANGELOG.md)

## License

Apache-2.0
