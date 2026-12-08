import inspect
import json
import typing
from decimal import Decimal

import httpx
import pytest

from gardit import (
    ApprovalExpiredError,
    ApprovalRejectedError,
    ApprovalRequiredError,
    AsyncGarditClient,
    BudgetExceededError,
    GarditClient,
    InvalidMoneyError,
    KillSwitchActiveError,
    amount,
    usd,
    usd_cents,
)


def test_money_rejects_raw_float_and_rounds_ceiling() -> None:
    with pytest.raises(InvalidMoneyError) as exc:
        usd(19.99)  # type: ignore[arg-type]
    assert exc.value.code == "INVALID_MONEY"
    assert "Hint:" in str(exc.value)

    assert usd("19.99").micro_amount == 19_990_000
    assert usd(Decimal("0.0001")).micro_amount == 100
    assert usd_cents(500).micro_amount == 5_000_000
    assert amount(1, currency="ETH", decimals=18).micro_amount == 1


def test_guard_preserves_signature_and_type_hints_for_fastmcp_langgraph() -> None:
    transport = httpx.MockTransport(lambda req: httpx.Response(200, json={"reservationId": "r1", "intentHash": "h1", "intent": {}}))
    client = GarditClient(endpoint="http://localhost:8080", api_key="grdt_agent_x", transport=transport)

    @client.guard("stripe:refund", extract=lambda invoice_id, cents: {"action": "stripe:refund", "rail": "stripe", "amount": usd_cents(cents)})
    def refund(invoice_id: str, cents: int) -> str:
        """Refund docstring."""
        return f"{invoice_id}:{cents}"

    sig = inspect.signature(refund)
    assert list(sig.parameters.keys()) == ["invoice_id", "cents"]
    assert typing.get_type_hints(refund) == {"invoice_id": str, "cents": int, "return": str}
    assert refund.__doc__ == "Refund docstring."


def test_sync_guard_timeout_marks_ambiguous_instead_of_releasing() -> None:
    calls: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req.url.path)
        if req.url.path == "/v1/authorize":
            return httpx.Response(200, json={"reservationId": "res_1", "intentHash": "h1", "intent": {}})
        return httpx.Response(200, json={"receipt": {"receiptId": "rcpt_1"}})

    client = GarditClient(
        endpoint="http://localhost:8080",
        api_key="grdt_agent_x",
        transport=httpx.MockTransport(handler),
    )

    @client.guard("stripe:refund", extract=lambda: {"action": "stripe:refund", "rail": "stripe", "amount": usd("10.00")})
    def timed_out_call() -> None:
        raise httpx.ReadTimeout("upstream Stripe timed out")

    with pytest.raises(httpx.ReadTimeout):
        timed_out_call()

    assert calls == ["/v1/authorize", "/v1/ambiguous"]


@pytest.mark.asyncio
async def test_async_hydrates_descriptive_errors() -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content)
        amt = body["intent"]["amount"]["microAmount"]
        if amt == "50000000":
            return httpx.Response(
                202,
                json={
                    "error": {
                        "code": "APPROVAL_REQUIRED",
                        "message": "Exceeds threshold",
                        "hint": "Approve appr_1",
                        "details": {"approvalId": "appr_1", "intentHash": "ih1", "amountMicro": "50000000", "currency": "USD"},
                    }
                },
            )
        if amt == "1000000":
            return httpx.Response(403, json={"error": {"code": "KILL_SWITCH_ACTIVE", "message": "Halted", "details": {"scope": "global"}}})
        if amt == "2000000":
            return httpx.Response(403, json={"error": {"code": "APPROVAL_REJECTED", "message": "Denied", "details": {"approvalId": "appr_1"}}})
        if amt == "3000000":
            return httpx.Response(410, json={"error": {"code": "APPROVAL_EXPIRED", "message": "Expired", "details": {"approvalId": "appr_1"}}})
        return httpx.Response(429, json={"error": {"code": "BUDGET_EXCEEDED", "message": "Cap hit", "details": {"bucket": "agent=a:day", "remainingMicro": "0"}}})

    async with AsyncGarditClient(endpoint="http://localhost:8080", api_key="grdt_agent_x", transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(ApprovalRequiredError) as appr_exc:
            await client.authorize({"action": "p", "rail": "stripe", "amount": usd("50.00")})
        assert appr_exc.value.approval_id == "appr_1"

        with pytest.raises(KillSwitchActiveError):
            await client.authorize({"action": "p", "rail": "stripe", "amount": usd("1.00")})
        with pytest.raises(ApprovalRejectedError):
            await client.authorize({"action": "p", "rail": "stripe", "amount": usd("2.00")})
        with pytest.raises(ApprovalExpiredError):
            await client.authorize({"action": "p", "rail": "stripe", "amount": usd("3.00")})
        with pytest.raises(BudgetExceededError):
            await client.authorize({"action": "p", "rail": "stripe", "amount": usd("4.00")})
