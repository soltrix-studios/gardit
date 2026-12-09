"""LangGraph 1.2.x interrupt() + Command(resume=...) & FastMCP refund demo against gardit-server."""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
import time
from typing import Any, TypedDict

import httpx
from gardit import (
    ApprovalRequiredError,
    FactBindingError,
    GarditClient,
    GarditReplayError,
    KillSwitchActiveError,
    usd_cents,
)

try:
    from fastmcp_tools import build_fastmcp_refund_tool, verify_schema_introspection
    from webhook_verify import WebhookListener, start_webhook_listener
except ImportError:  # pragma: no cover
    from .fastmcp_tools import build_fastmcp_refund_tool, verify_schema_introspection  # type: ignore[no-redef]
    from .webhook_verify import WebhookListener, start_webhook_listener  # type: ignore[no-redef]


class RefundState(TypedDict, total=False):
    invoice_id: str
    customer_id: str
    amount_cents: int
    approval_id: str | None
    status: str
    receipt_id: str


def wait_for_server_health(endpoint: str) -> None:
    res = httpx.get(f"{endpoint}/healthz", timeout=5.0)
    if not res.is_success:
        raise RuntimeError(f"Gardit server unhealthy at {endpoint}/healthz ({res.status_code})")


def approve_or_poll(
    endpoint: str,
    approval_id: str,
    *,
    agent_key: str,
    admin_key: str,
    auto_approve: bool,
) -> None:
    if auto_approve:
        res = httpx.post(
            f"{endpoint}/v1/approvals/{approval_id}/approve",
            headers={"authorization": f"Bearer {admin_key}", "content-type": "application/json"},
            json={"reason": "Approved by LangGraph Python --auto-approve"},
            timeout=10.0,
        )
        res.raise_for_status()
        print(f"   [Auto-Approve] Admin approved {approval_id} via POST /v1/approvals/:id/approve.")
        return

    pw = os.environ.get("GARDIT_ADMIN_PASSWORD", "gardit-dev-admin")
    print(f"   Waiting for approval of {approval_id}...")
    print(f"   Open {endpoint} (password: {pw}) -> Approval Queue -> Approve")
    print(
        f'   Or approve via curl:\n     curl -X POST {endpoint}/v1/approvals/{approval_id}/approve -H "Authorization: Bearer {admin_key}" -H "Content-Type: application/json" -d "{{}}"',
    )

    deadline = time.monotonic() + 180.0
    while time.monotonic() < deadline:
        res = httpx.get(
            f"{endpoint}/v1/approvals/{approval_id}",
            headers={"authorization": f"Bearer {agent_key}"},
            timeout=5.0,
        )
        if res.is_success:
            status = res.json().get("approval", {}).get("status")
            if status == "APPROVED":
                print(f"   [Approved] Detected approval {approval_id}; resuming LangGraph execution.")
                return
            if status == "REJECTED":
                raise RuntimeError(f"Approval {approval_id} was rejected by operator.")
        time.sleep(1.0)
    raise TimeoutError(f"Timed out waiting for approval {approval_id}.")


def toggle_agent_kill_switch(endpoint: str, admin_key: str, active: bool) -> None:
    res = httpx.post(
        f"{endpoint}/v1/kill-switches",
        headers={"authorization": f"Bearer {admin_key}", "content-type": "application/json"},
        json={
            "scope": "agent:langgraph-refund-agent",
            "active": active,
            "reason": "LangGraph Python Step 3 kill switch drill" if active else "Demo cleanup",
        },
        timeout=10.0,
    )
    res.raise_for_status()


def run_approval_flow_with_langgraph_or_fallback(
    client: GarditClient,
    *,
    endpoint: str,
    agent_key: str,
    admin_key: str,
    invoice_id: str,
    customer_id: str,
    amount_cents: int,
    auto_approve: bool,
    webhook_listener: WebhookListener | None,
) -> dict[str, Any]:
    try:
        from langgraph.checkpoint.memory import MemorySaver  # type: ignore[import-not-found]
        from langgraph.graph import END, START, StateGraph  # type: ignore[import-not-found]
        from langgraph.types import Command, interrupt  # type: ignore[import-not-found]

        use_real_langgraph = True
    except ImportError:
        use_real_langgraph = False

    if use_real_langgraph:
        def refund_node(state: RefundState) -> dict[str, Any]:
            approval_id = state.get("approval_id")
            while True:
                try:
                    handle = client.authorize(
                        {
                            "action": "stripe:refund",
                            "rail": "stripe",
                            "amount": usd_cents(state["amount_cents"]),
                            "recipient": state["customer_id"],
                            "idempotencyKey": f"lg_refund:{state['invoice_id']}",
                            **({"approvalId": approval_id} if approval_id else {}),
                            "dimensions": {"user": state["customer_id"]},
                        }
                    )
                    receipt = handle.settle(external_ref=f"re_lg_{state['invoice_id']}")
                    return {"status": "refunded", "receipt_id": receipt["receiptId"]}
                except ApprovalRequiredError as pause:
                    if webhook_listener is not None:
                        ev = webhook_listener.wait_for_event("approval.created", timeout=5.0)
                        print(f"   [Webhook Verified] approval.created delivery={ev.delivery_id}")
                    approve_or_poll(
                        endpoint,
                        pause.approval_id,
                        agent_key=agent_key,
                        admin_key=admin_key,
                        auto_approve=auto_approve,
                    )
                    resumed = interrupt(
                        {
                            "approval_id": pause.approval_id,
                            "intent_hash": pause.intent_hash,
                            "amount": f"{pause.amount_formatted} {pause.currency}",
                        }
                    )
                    approval_id = resumed["approval_id"]

        builder = StateGraph(RefundState)
        builder.add_node("refund", refund_node)
        builder.add_edge(START, "refund")
        builder.add_edge("refund", END)
        graph = builder.compile(checkpointer=MemorySaver())

        config = {"configurable": {"thread_id": f"lg_{invoice_id}"}}
        out = graph.invoke(
            {"invoice_id": invoice_id, "customer_id": customer_id, "amount_cents": amount_cents},
            config=config,
        )
        while "__interrupt__" in out:
            payload = out["__interrupt__"][0].value
            out = graph.invoke(Command(resume={"approval_id": payload["approval_id"]}), config=config)
        return {"engine": "langgraph", **out}

    # Zero-dependency equivalent pause/resume fallback when langgraph is not installed
    approval_id: str | None = None
    while True:
        try:
            handle = client.authorize(
                {
                    "action": "stripe:refund",
                    "rail": "stripe",
                    "amount": usd_cents(amount_cents),
                    "recipient": customer_id,
                    "idempotencyKey": f"lg_refund:{invoice_id}",
                    **({"approvalId": approval_id} if approval_id else {}),
                    "dimensions": {"user": customer_id},
                }
            )
            receipt = handle.settle(external_ref=f"re_lg_{invoice_id}")
            return {"engine": "builtin_interrupt_loop", "status": "refunded", "receipt_id": receipt["receiptId"]}
        except ApprovalRequiredError as pause:
            print(f"   PAUSED ({pause.code}): approval_id={pause.approval_id} | intent_hash={pause.intent_hash}")
            if webhook_listener is not None:
                ev = webhook_listener.wait_for_event("approval.created", timeout=5.0)
                print(f"   [Webhook Verified] approval.created delivery={ev.delivery_id}")
            approve_or_poll(
                endpoint,
                pause.approval_id,
                agent_key=agent_key,
                admin_key=admin_key,
                auto_approve=auto_approve,
            )
            approval_id = pause.approval_id


async def run_fastmcp_step(endpoint: str, agent_key: str, run_id: int) -> None:
    mcp_client, refund_tool = build_fastmcp_refund_tool(endpoint, agent_key)
    try:
        meta = verify_schema_introspection(refund_tool)
        print(f"   PASS: FastMCP signature preserved -> params={meta['params']}")

        inv = f"inv_py_small_{run_id}"
        res = await refund_tool(inv, "cus_alice_py", 2500)
        print(f"   PASS: $25.00 refund succeeded -> id={res['id']}")

        replay_blocked = False
        try:
            await refund_tool(inv, "cus_alice_py", 2500)
        except GarditReplayError as exc:
            replay_blocked = True
            print(f"   PASS: Duplicate retry blocked ({exc.code}) -> original_receipt_id={exc.original_receipt_id}")
        if not replay_blocked:
            raise RuntimeError("Expected FastMCP duplicate retry to raise GarditReplayError")
    finally:
        await mcp_client.aclose()


def main() -> int:
    parser = argparse.ArgumentParser(description="Gardit Python LangGraph + FastMCP Run & Break Demo")
    parser.add_argument("--auto-approve", action="store_true", help="Automatically approve pending $120 hold via Admin API")
    parser.add_argument("--webhook-port", type=int, default=0, help="Listen for & verify signed Gardit webhooks on 127.0.0.1:<port>")
    args = parser.parse_args()

    endpoint = os.environ.get("GARDIT_ENDPOINT", "http://127.0.0.1:8080").rstrip("/")
    agent_key = os.environ.get("GARDIT_AGENT_KEY", "grdt_agent_example_lg_0001")
    admin_key = os.environ.get("GARDIT_ADMIN_KEY", "grdt_admin_example_lg_0001")
    webhook_secret = os.environ.get("GARDIT_WEBHOOK_SECRET", "whsec_example_langgraph_secret")

    wait_for_server_health(endpoint)
    run_id = int(time.time() * 1000)

    webhook_listener: WebhookListener | None = None
    if args.webhook_port > 0:
        webhook_listener = start_webhook_listener(webhook_secret, port=args.webhook_port)
        print(f"Listening for signed Gardit webhooks on http://127.0.0.1:{webhook_listener.port}/webhook")

    try:
        print(f"\n=== Gardit Python LangGraph + FastMCP Demo ({endpoint}) ===\n")

        print("1) FastMCP @client.guard Introspection + $25.00 Auto-Pass + Replay Guard")
        asyncio.run(run_fastmcp_step(endpoint, agent_key, run_id))

        with GarditClient(endpoint=endpoint, api_key=agent_key) as client:
            print("\n2) LangGraph Pause-on-202 ($120.00 hold) + Signed Webhook + Resume")
            resumed = run_approval_flow_with_langgraph_or_fallback(
                client,
                endpoint=endpoint,
                agent_key=agent_key,
                admin_key=admin_key,
                invoice_id=f"inv_py_hold_{run_id}",
                customer_id="cus_bob_py",
                amount_cents=12000,
                auto_approve=args.auto_approve,
                webhook_listener=webhook_listener,
            )
            if webhook_listener is not None:
                ev_dec = webhook_listener.wait_for_event("approval.decided", timeout=5.0)
                print(f"   [Webhook Verified] approval.decided delivery={ev_dec.delivery_id}")
            print(f"   PASS: Resumed ({resumed['engine']}) -> status={resumed['status']} | receipt_id={resumed['receipt_id']}")

            print("\n3) Policy Break: $250.00 Ceiling Block + Emergency Kill Switch Block")
            ceiling_blocked = False
            try:
                client.authorize(
                    {
                        "action": "stripe:refund",
                        "rail": "stripe",
                        "amount": usd_cents(25000),
                        "recipient": "cus_carol_py",
                        "idempotencyKey": f"lg_over_{run_id}",
                        "dimensions": {"user": "cus_carol_py"},
                    }
                )
            except FactBindingError as exc:
                ceiling_blocked = True
                print(f"   PASS: $250.00 blocked ({exc.code}) -> {exc.message}")
            if not ceiling_blocked:
                raise RuntimeError("Expected $250.00 refund to fail CHECK_03_PER_ACTION_CEILING")

            toggle_agent_kill_switch(endpoint, admin_key, True)
            try:
                if webhook_listener is not None:
                    ev_ks = webhook_listener.wait_for_event("kill_switch.triggered", timeout=5.0)
                    print(f"   [Webhook Verified] kill_switch.triggered delivery={ev_ks.delivery_id}")

                kill_blocked = False
                try:
                    client.authorize(
                        {
                            "action": "stripe:refund",
                            "rail": "stripe",
                            "amount": usd_cents(1000),
                            "recipient": "cus_dave_py",
                            "idempotencyKey": f"lg_killed_{run_id}",
                            "dimensions": {"user": "cus_dave_py"},
                        }
                    )
                except KillSwitchActiveError as exc:
                    kill_blocked = True
                    print(f"   PASS: $10.00 blocked by Emergency Kill Switch ({exc.code})")
                if not kill_blocked:
                    raise RuntimeError("Expected KillSwitchActiveError while kill switch active")
            finally:
                toggle_agent_kill_switch(endpoint, admin_key, False)

        print("\nALL 3 PYTHON LANGGRAPH + FASTMCP + WEBHOOK STEPS PASSED!\n")
        return 0
    finally:
        if webhook_listener is not None:
            webhook_listener.close()


if __name__ == "__main__":
    sys.exit(main())
