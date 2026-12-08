"""Sync & Async httpx clients for the self-hosted Gardit Control Plane."""

from __future__ import annotations

import functools
import inspect
from collections.abc import Awaitable, Callable
from typing import Any, Literal, ParamSpec, TypeVar

import httpx

from .errors import FactBindingError, GarditError, StoreUnavailableError, hydrate_remote_error
from .money import MicroMoney

P = ParamSpec("P")
R = TypeVar("R")

ErrorClassification = Literal["deterministic_pre_effect", "ambiguous"]


def default_classify_error(exc: BaseException) -> ErrorClassification:
    """Default fail-safe error classifier: timeouts & unknown errors hold AMBIGUOUS lock."""
    if isinstance(exc, (httpx.TimeoutException, TimeoutError, ConnectionError, OSError)):
        return "ambiguous"
    if isinstance(exc, (FactBindingError, GarditError, ValueError, TypeError)):
        return "deterministic_pre_effect"
    return "ambiguous"


def _serialize_intent(intent: dict[str, Any]) -> dict[str, Any]:
    amt = intent.get("amount")
    if not isinstance(amt, MicroMoney):
        raise FactBindingError(
            "CHECK_01_POSITIVE_BOUNDS",
            "intent['amount'] must be a MicroMoney instance created via usd(), usd_cents(), or amount().",
        )
    out: dict[str, Any] = {
        "action": str(intent["action"]),
        "rail": str(intent.get("rail", "custom")),
        "amount": amt.to_wire(),
        "dimensions": dict(intent.get("dimensions") or {}),
    }
    if intent.get("recipient"):
        out["recipient"] = str(intent["recipient"])
    if intent.get("splits"):
        out["splits"] = [
            {
                "recipient": str(s["recipient"]),
                "amount": s["amount"].to_wire() if isinstance(s["amount"], MicroMoney) else s["amount"],
            }
            for s in intent["splits"]
        ]
    if intent.get("origin"):
        out["origin"] = str(intent["origin"])
    if intent.get("idempotencyKey") or intent.get("idempotency_key"):
        out["idempotencyKey"] = str(intent.get("idempotencyKey") or intent.get("idempotency_key"))
    if intent.get("approvalId") or intent.get("approval_id"):
        out["approvalId"] = str(intent.get("approvalId") or intent.get("approval_id"))
    if intent.get("quotedAtMs") is not None:
        out["quotedAtMs"] = int(intent["quotedAtMs"])
    if intent.get("expiresAtMs") is not None:
        out["expiresAtMs"] = int(intent["expiresAtMs"])
    if intent.get("facts") is not None:
        out["facts"] = intent["facts"]
    return out


def _handle_response(res: httpx.Response, path: str) -> dict[str, Any]:
    try:
        data = res.json() if res.content else {}
    except ValueError as exc:
        raise StoreUnavailableError(
            f"Gardit control plane returned non-JSON HTTP {res.status_code} from {path}."
        ) from exc

    if res.status_code == 202 or res.status_code >= 400:
        raise hydrate_remote_error(res.status_code, data if isinstance(data, dict) else {})
    return data if isinstance(data, dict) else {}


class SyncAuthorizationHandle:
    def __init__(self, client: GarditClient, reservation_id: str, intent_hash: str, intent: dict[str, Any]) -> None:
        self._client = client
        self.reservation_id = reservation_id
        self.intent_hash = intent_hash
        self.intent = intent

    def settle(self, actual: MicroMoney | None = None, external_ref: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"reservationId": self.reservation_id}
        if actual is not None:
            payload["actualAmount"] = actual.to_wire()
        if external_ref is not None:
            payload["externalRef"] = external_ref
        return self._client._post("/v1/settle", payload)["receipt"]

    def release(self, reason: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"reservationId": self.reservation_id}
        if reason is not None:
            payload["reason"] = reason
        return self._client._post("/v1/release", payload)["receipt"]

    def mark_ambiguous(self, reason: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"reservationId": self.reservation_id}
        if reason is not None:
            payload["reason"] = reason
        return self._client._post("/v1/ambiguous", payload)["receipt"]


class AuthorizationHandle:
    def __init__(
        self, client: AsyncGarditClient, reservation_id: str, intent_hash: str, intent: dict[str, Any]
    ) -> None:
        self._client = client
        self.reservation_id = reservation_id
        self.intent_hash = intent_hash
        self.intent = intent

    async def settle(self, actual: MicroMoney | None = None, external_ref: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"reservationId": self.reservation_id}
        if actual is not None:
            payload["actualAmount"] = actual.to_wire()
        if external_ref is not None:
            payload["externalRef"] = external_ref
        data = await self._client._post("/v1/settle", payload)
        return data["receipt"]

    async def release(self, reason: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"reservationId": self.reservation_id}
        if reason is not None:
            payload["reason"] = reason
        data = await self._client._post("/v1/release", payload)
        return data["receipt"]

    async def mark_ambiguous(self, reason: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"reservationId": self.reservation_id}
        if reason is not None:
            payload["reason"] = reason
        data = await self._client._post("/v1/ambiguous", payload)
        return data["receipt"]


class GarditClient:
    """Synchronous httpx client for gardit-server."""

    def __init__(
        self,
        *,
        endpoint: str,
        api_key: str,
        timeout: float = 10.0,
        classify_error: Callable[[BaseException], ErrorClassification] = default_classify_error,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self.endpoint = endpoint.rstrip("/")
        self._classify_error = classify_error
        self._http = httpx.Client(
            base_url=self.endpoint,
            timeout=timeout,
            headers={"authorization": f"Bearer {api_key}", "content-type": "application/json"},
            transport=transport,
        )

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> GarditClient:
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    def _post(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        try:
            res = self._http.post(path, json=payload)
        except httpx.HTTPError as exc:
            raise StoreUnavailableError(
                f"Failed to reach Gardit control plane at {self.endpoint}{path} (fail-closed): {exc}",
                hint="Verify gardit-server is running and reachable from this agent service.",
            ) from exc
        return _handle_response(res, path)

    def authorize(self, intent: dict[str, Any]) -> SyncAuthorizationHandle:
        data = self._post("/v1/authorize", {"intent": _serialize_intent(intent)})
        return SyncAuthorizationHandle(self, data["reservationId"], data["intentHash"], data["intent"])

    def guard(
        self,
        action: str,
        *,
        extract: Callable[..., dict[str, Any]],
        actual_amount: Callable[[Any], MicroMoney | None] | None = None,
        external_ref: Callable[[Any], str | None] | None = None,
    ) -> Callable[[Callable[P, R]], Callable[P, R]]:
        """Decorator preserving signature/type hints via @functools.wraps for FastMCP & LangGraph."""

        def decorator(fn: Callable[P, R]) -> Callable[P, R]:
            if inspect.iscoroutinefunction(fn):
                raise TypeError("Use AsyncGarditClient.guard() for async functions.")

            @functools.wraps(fn)
            def wrapper(*args: P.args, **kwargs: P.kwargs) -> R:
                intent = dict(extract(*args, **kwargs))
                intent.setdefault("action", action)
                handle = self.authorize(intent)
                try:
                    result = fn(*args, **kwargs)
                    actual = actual_amount(result) if actual_amount else None
                    ext = external_ref(result) if external_ref else None
                    handle.settle(actual=actual, external_ref=ext)
                    return result
                except BaseException as exc:
                    if self._classify_error(exc) == "deterministic_pre_effect":
                        handle.release(str(exc))
                    else:
                        handle.mark_ambiguous(str(exc))
                    raise

            return wrapper

        return decorator


class AsyncGarditClient:
    """Asynchronous httpx client for gardit-server (FastMCP / LangGraph async)."""

    def __init__(
        self,
        *,
        endpoint: str,
        api_key: str,
        timeout: float = 10.0,
        classify_error: Callable[[BaseException], ErrorClassification] = default_classify_error,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.endpoint = endpoint.rstrip("/")
        self._classify_error = classify_error
        self._http = httpx.AsyncClient(
            base_url=self.endpoint,
            timeout=timeout,
            headers={"authorization": f"Bearer {api_key}", "content-type": "application/json"},
            transport=transport,
        )

    async def aclose(self) -> None:
        await self._http.aclose()

    async def __aenter__(self) -> AsyncGarditClient:
        return self

    async def __aexit__(self, *args: object) -> None:
        await self.aclose()

    async def _post(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        try:
            res = await self._http.post(path, json=payload)
        except httpx.HTTPError as exc:
            raise StoreUnavailableError(
                f"Failed to reach Gardit control plane at {self.endpoint}{path} (fail-closed): {exc}",
                hint="Verify gardit-server is running and reachable from this agent service.",
            ) from exc
        return _handle_response(res, path)

    async def authorize(self, intent: dict[str, Any]) -> AuthorizationHandle:
        data = await self._post("/v1/authorize", {"intent": _serialize_intent(intent)})
        return AuthorizationHandle(self, data["reservationId"], data["intentHash"], data["intent"])

    def guard(
        self,
        action: str,
        *,
        extract: Callable[..., dict[str, Any] | Awaitable[dict[str, Any]]],
        actual_amount: Callable[[Any], MicroMoney | None] | None = None,
        external_ref: Callable[[Any], str | None] | None = None,
    ) -> Callable[[Callable[P, R]], Callable[P, R]]:
        """Decorator preserving signature/type hints via @functools.wraps; supports sync & async fns."""

        def decorator(fn: Callable[P, R]) -> Callable[P, R]:
            is_coro = inspect.iscoroutinefunction(fn)

            @functools.wraps(fn)
            async def async_wrapper(*args: P.args, **kwargs: P.kwargs) -> Any:
                raw_intent = extract(*args, **kwargs)
                intent = dict(await raw_intent if inspect.isawaitable(raw_intent) else raw_intent)
                intent.setdefault("action", action)
                handle = await self.authorize(intent)
                try:
                    result = await fn(*args, **kwargs) if is_coro else fn(*args, **kwargs)
                    actual = actual_amount(result) if actual_amount else None
                    ext = external_ref(result) if external_ref else None
                    await handle.settle(actual=actual, external_ref=ext)
                    return result
                except BaseException as exc:
                    if self._classify_error(exc) == "deterministic_pre_effect":
                        await handle.release(str(exc))
                    else:
                        await handle.mark_ambiguous(str(exc))
                    raise

            return async_wrapper  # type: ignore[return-value]

        return decorator
