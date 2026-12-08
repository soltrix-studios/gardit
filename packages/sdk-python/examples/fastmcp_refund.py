"""FastMCP example showing @mcp.tool signature preservation with @gardit.guard."""

from gardit import AsyncGarditClient, usd_cents

gardit = AsyncGarditClient(
    endpoint="http://127.0.0.1:8080",
    api_key="grdt_agent_replace_me",
)


# @mcp.tool
@gardit.guard(
    "stripe:refund",
    extract=lambda invoice_id, customer_id, amount_cents: {
        "action": "stripe:refund",
        "rail": "stripe",
        "amount": usd_cents(amount_cents),
        "recipient": customer_id,
        "idempotencyKey": f"refund:{invoice_id}",
        "dimensions": {"user": customer_id},
    },
)
async def refund_invoice(invoice_id: str, customer_id: str, amount_cents: int) -> dict:
    """Issue a bounded, idempotent Stripe invoice refund."""
    return {"refunded": amount_cents, "invoice_id": invoice_id, "customer_id": customer_id}
