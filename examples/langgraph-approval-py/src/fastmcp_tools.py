"""FastMCP-ready guarded tool demonstrating inspect.signature() and type-hint preservation."""

from __future__ import annotations

import inspect
from typing import Any, get_type_hints

from gardit import AsyncGarditClient, usd_cents


def build_fastmcp_refund_tool(endpoint: str, api_key: str) -> Any:
    client = AsyncGarditClient(endpoint=endpoint, api_key=api_key)

    @client.guard(
        "stripe:refund",
        extract=lambda invoice_id, customer_id, amount_cents: {
            "action": "stripe:refund",
            "rail": "stripe",
            "amount": usd_cents(amount_cents),
            "recipient": customer_id,
            "idempotencyKey": f"fastmcp_refund:{invoice_id}",
            "dimensions": {"user": customer_id, "tool": "stripe:refund"},
        },
    )
    async def refund_invoice(invoice_id: str, customer_id: str, amount_cents: int) -> dict[str, Any]:
        """Issue a bounded, idempotent Stripe refund (FastMCP @mcp.tool compatible)."""
        return {
            "id": f"re_py_mock_{invoice_id}",
            "invoice_id": invoice_id,
            "customer_id": customer_id,
            "amount_cents": amount_cents,
            "status": "succeeded",
        }

    return client, refund_invoice


def verify_schema_introspection(fn: Any) -> dict[str, Any]:
    sig = inspect.signature(fn)
    hints = get_type_hints(fn)
    assert list(sig.parameters.keys()) == ["invoice_id", "customer_id", "amount_cents"]
    assert hints["amount_cents"] is int
    assert "bounded, idempotent" in (fn.__doc__ or "")
    return {"params": list(sig.parameters.keys()), "doc": fn.__doc__}
