"""Descriptive client-side exceptions for the Gardit Python SDK."""

from __future__ import annotations

from typing import Any


class GarditError(Exception):
    """Base exception for all Gardit policy, budget, approval, and store denials."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        hint: str = "Check your Gardit policy configuration and audit receipts for details.",
        details: dict[str, Any] | None = None,
        receipt: dict[str, Any] | None = None,
    ) -> None:
        self.code = code
        self.message = message
        self.hint = hint
        self.details = details or {}
        self.receipt = receipt
        self.receipt_id: str | None = receipt.get("receiptId") if isinstance(receipt, dict) else None
        super().__init__(self.format())

    def format(self) -> str:
        return f"[GARDIT:{self.code}] {self.message}\n  Hint: {self.hint}"


class InvalidMoneyError(GarditError):
    def __init__(
        self,
        message: str,
        *,
        hint: str = 'Pass str ("19.99"), Decimal("19.99"), or integer cents via usd_cents(1999). Raw float is rejected to avoid binary precision drift.',
    ) -> None:
        super().__init__("INVALID_MONEY", message, hint=hint)


class FactBindingError(GarditError):
    def __init__(self, check_id: str, message: str, **kwargs: Any) -> None:
        self.check_id = check_id
        super().__init__("FACT_BINDING_FAILED", message, **kwargs)


class BudgetExceededError(GarditError):
    def __init__(self, bucket: str, remaining_micro: str, message: str, **kwargs: Any) -> None:
        self.bucket = bucket
        self.remaining_micro = remaining_micro
        super().__init__("BUDGET_EXCEEDED", message, **kwargs)


class VelocityExceededError(GarditError):
    def __init__(self, bucket: str, message: str, **kwargs: Any) -> None:
        self.bucket = bucket
        super().__init__("VELOCITY_EXCEEDED", message, **kwargs)


class KillSwitchActiveError(GarditError):
    def __init__(self, scope: str, reason: str | None, message: str, **kwargs: Any) -> None:
        self.scope = scope
        self.reason = reason
        super().__init__("KILL_SWITCH_ACTIVE", message, **kwargs)


class GarditConflictError(GarditError):
    pass


class GarditReplayError(GarditError):
    def __init__(self, original_receipt_id: str, message: str, **kwargs: Any) -> None:
        self.original_receipt_id = original_receipt_id
        super().__init__("IDEMPOTENCY_REPLAY", message, **kwargs)


class AmbiguousStateError(GarditError):
    def __init__(self, idempotency_key: str, message: str, **kwargs: Any) -> None:
        self.idempotency_key = idempotency_key
        super().__init__("IDEMPOTENCY_AMBIGUOUS", message, **kwargs)


class ApprovalRequiredError(GarditError):
    """Non-blocking human approval pause carrying approval_id and intent_hash."""

    def __init__(
        self,
        *,
        approval_id: str,
        intent_hash: str,
        amount_micro: str,
        currency: str,
        message: str,
        amount_formatted: str | None = None,
        expires_at_iso: str | None = None,
        **kwargs: Any,
    ) -> None:
        self.approval_id = approval_id
        self.intent_hash = intent_hash
        self.amount_micro = amount_micro
        self.amount_formatted = amount_formatted or amount_micro
        self.currency = currency
        self.expires_at_iso = expires_at_iso
        super().__init__("APPROVAL_REQUIRED", message, **kwargs)


class ApprovalRejectedError(GarditError):
    def __init__(self, approval_id: str, reason: str | None, message: str, **kwargs: Any) -> None:
        self.approval_id = approval_id
        self.reason = reason
        super().__init__("APPROVAL_REJECTED", message, **kwargs)


class ApprovalExpiredError(GarditError):
    def __init__(self, approval_id: str, expired_at_iso: str | None, message: str, **kwargs: Any) -> None:
        self.approval_id = approval_id
        self.expired_at_iso = expired_at_iso
        super().__init__("APPROVAL_EXPIRED", message, **kwargs)


class AuthError(GarditError):
    pass


class StoreUnavailableError(GarditError):
    pass


def hydrate_remote_error(status_code: int, payload: dict[str, Any]) -> GarditError:
    err = payload.get("error") if isinstance(payload.get("error"), dict) else {}
    code = str(err.get("code") or f"HTTP_{status_code}")
    message = str(err.get("message") or f"Gardit control plane rejected request with HTTP {status_code}.")
    hint = str(err.get("hint") or "Check your Gardit policy configuration and audit receipts for details.")
    details = err.get("details") if isinstance(err.get("details"), dict) else {}
    receipt = err.get("receipt") if isinstance(err.get("receipt"), dict) else None

    if code == "KILL_SWITCH_ACTIVE":
        return KillSwitchActiveError(
            str(details.get("scope", "global")),
            details.get("reason"),
            message,
            hint=hint,
            details=details,
            receipt=receipt,
        )
    if code == "BUDGET_EXCEEDED":
        return BudgetExceededError(
            str(details.get("bucket", "unknown")),
            str(details.get("remainingMicro", "0")),
            message,
            hint=hint,
            details=details,
            receipt=receipt,
        )
    if code == "VELOCITY_EXCEEDED":
        return VelocityExceededError(
            str(details.get("bucket", "unknown")),
            message,
            hint=hint,
            details=details,
            receipt=receipt,
        )
    if code == "FACT_BINDING_FAILED":
        return FactBindingError(
            str(details.get("checkId", "CHECK_REMOTE")),
            message,
            hint=hint,
            details=details,
            receipt=receipt,
        )
    if code == "APPROVAL_REQUIRED":
        return ApprovalRequiredError(
            approval_id=str(details.get("approvalId") or details.get("challengeId") or ""),
            intent_hash=str(details.get("intentHash") or ""),
            amount_micro=str(details.get("amountMicro") or "0"),
            amount_formatted=details.get("amountFormatted"),
            currency=str(details.get("currency") or "USD"),
            expires_at_iso=details.get("expiresAtIso"),
            message=message,
            hint=hint,
            details=details,
            receipt=receipt,
        )
    if code == "APPROVAL_REJECTED":
        return ApprovalRejectedError(
            str(details.get("approvalId", "unknown")),
            details.get("reason"),
            message,
            hint=hint,
            details=details,
            receipt=receipt,
        )
    if code == "APPROVAL_EXPIRED":
        return ApprovalExpiredError(
            str(details.get("approvalId", "unknown")),
            details.get("expiredAtIso"),
            message,
            hint=hint,
            details=details,
            receipt=receipt,
        )
    if code in ("IDEMPOTENCY_IN_FLIGHT", "IDEMPOTENCY_CONFLICT"):
        return GarditConflictError(code, message, hint=hint, details=details, receipt=receipt)
    if code == "IDEMPOTENCY_REPLAY":
        return GarditReplayError(
            str(details.get("originalReceiptId", "unknown")),
            message,
            hint=hint,
            details=details,
            receipt=receipt,
        )
    if code == "IDEMPOTENCY_AMBIGUOUS":
        return AmbiguousStateError(
            str(details.get("idempotencyKey", "unknown")),
            message,
            hint=hint,
            details=details,
            receipt=receipt,
        )
    if code in ("AUTH_INVALID_KEY", "AUTH_INSUFFICIENT_SCOPE", "AUTH_AGENT_MISMATCH"):
        return AuthError(code, message, hint=hint, details=details, receipt=receipt)
    if code == "STORE_UNAVAILABLE":
        return StoreUnavailableError(message, hint=hint, details=details, receipt=receipt)

    return GarditError(code, message, hint=hint, details=details, receipt=receipt)
