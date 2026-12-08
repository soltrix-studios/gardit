# gardit (Python SDK)

Thin sync + async (`httpx`) Python SDK for the self-hosted **Gardit Control Plane** (`gardit-server`).

- Enforces exact microdollar integer math (`int`, `Decimal`, or `str` only — raw `float` is rejected).
- Preserves function signatures, type annotations, and docstrings (`@functools.wraps`) for **FastMCP** (`@mcp.tool`) and **LangGraph** (`@tool`).
- Mirrors 4-state timeout idempotency (`httpx.TimeoutException` / `ConnectionError` -> `/v1/ambiguous`, never blindly releasing locks).
- Descriptive client-side exceptions carrying `.code`, `.message`, `.hint`, and `.receipt_id`.
