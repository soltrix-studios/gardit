"""LangGraph 1.2.x human-in-the-loop approval example using interrupt() + Command(resume=...)."""

from gardit import ApprovalRequiredError, GarditClient, usd_cents
from langgraph.types import interrupt  # type: ignore[import-not-found]

gardit = GarditClient(
    endpoint="http://127.0.0.1:8080",
    api_key="grdt_agent_replace_me",
)


def refund_node(state: dict) -> dict:
    invoice_id: str = state["invoice_id"]
    customer_id: str = state["customer_id"]
    amount_cents: int = state["amount_cents"]
    approval_id: str | None = state.get("approval_id")

    while True:
        try:
            handle = gardit.authorize(
                {
                    "action": "stripe:refund",
                    "rail": "stripe",
                    "amount": usd_cents(amount_cents),
                    "recipient": customer_id,
                    "idempotencyKey": f"refund:{invoice_id}",
                    **({"approvalId": approval_id} if approval_id else {}),
                    "dimensions": {"user": customer_id},
                }
            )
            try:
                # Call Stripe refund API here
                receipt = handle.settle(external_ref=f"re_{invoice_id}")
                return {"status": "refunded", "receipt_id": receipt["receiptId"]}
            except BaseException as exc:
                # Timeout or network error -> AMBIGUOUS lock held automatically via client.guard()
                handle.mark_ambiguous(str(exc))
                raise
        except ApprovalRequiredError as pause:
            # Matches LangGraph 1.2.x interrupt() -> Command(resume={"approval_id": pause.approval_id})
            resumed = interrupt(
                {
                    "approval_id": pause.approval_id,
                    "intent_hash": pause.intent_hash,
                    "amount": f"{pause.amount_formatted} {pause.currency}",
                    "hint": pause.hint,
                }
            )
            approval_id = resumed["approval_id"]
