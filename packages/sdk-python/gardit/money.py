"""Exact integer micro-unit (`10^-6`) money arithmetic. Raw floats are strictly rejected."""

from __future__ import annotations

import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation

from .errors import InvalidMoneyError

MICRO_DECIMALS = 6
MICRO_SCALE = 1_000_000
MAX_SAFE_REDIS_MICRO = 9_007_199_254_740_991

_CURRENCY_RE = re.compile(r"^[A-Z0-9._-]{2,16}$")
_DECIMAL_RE = re.compile(r"^\d+(\.\d+)?$")


@dataclass(frozen=True, slots=True)
class MicroMoney:
    micro_amount: int
    currency: str

    def __post_init__(self) -> None:
        if isinstance(self.micro_amount, bool) or not isinstance(self.micro_amount, int):
            raise InvalidMoneyError(f"micro_amount must be an integer (got {type(self.micro_amount).__name__}).")
        if self.micro_amount < 0:
            raise InvalidMoneyError(f"micro_amount must be non-negative (got {self.micro_amount}).")
        if self.micro_amount > MAX_SAFE_REDIS_MICRO:
            raise InvalidMoneyError(
                f"micro_amount ({self.micro_amount}) exceeds safe Redis Lua 53-bit integer ceiling ({MAX_SAFE_REDIS_MICRO})."
            )
        norm = self.currency.strip().upper()
        if not _CURRENCY_RE.match(norm):
            raise InvalidMoneyError(f'Invalid currency code: "{self.currency}".')
        object.__setattr__(self, "currency", norm)

    @property
    def formatted(self) -> str:
        whole = self.micro_amount // MICRO_SCALE
        frac = self.micro_amount % MICRO_SCALE
        return f"{whole}.{frac:06d}"

    def to_wire(self) -> dict[str, str]:
        return {
            "microAmount": str(self.micro_amount),
            "formatted": self.formatted,
            "currency": self.currency,
        }


def _parse_decimal(value: int | Decimal | str, currency: str) -> MicroMoney:
    if isinstance(value, float):
        raise InvalidMoneyError(
            f"Raw Python float ({value!r}) is rejected to prevent binary floating-point drift.",
            hint='Pass a string like usd("19.99"), Decimal("19.99"), or integer cents via usd_cents(1999).',
        )
    if isinstance(value, bool):
        raise InvalidMoneyError("Boolean is not a valid monetary amount.")
    if isinstance(value, int):
        if value < 0:
            raise InvalidMoneyError(f"Monetary value must be non-negative (got {value}).")
        return MicroMoney(value * MICRO_SCALE, currency)

    if isinstance(value, Decimal):
        if not value.is_finite() or value < 0:
            raise InvalidMoneyError(f"Decimal monetary value must be finite and non-negative (got {value!r}).")
        raw = format(value, "f")
    elif isinstance(value, str):
        raw = value.strip()
        if "e" in raw.lower():
            raise InvalidMoneyError(f'Scientific notation is forbidden in monetary string: "{value}".')
        try:
            Decimal(raw)
        except InvalidOperation as exc:
            raise InvalidMoneyError(f'Invalid decimal monetary string: "{value}".') from exc
    else:
        raise InvalidMoneyError(f"Unsupported monetary value type: {type(value).__name__}.")

    if not _DECIMAL_RE.match(raw):
        raise InvalidMoneyError(f'Invalid non-negative decimal monetary value: "{raw}".')

    parts = raw.split(".", 1)
    whole_part = int(parts[0])
    frac_str = parts[1] if len(parts) > 1 else ""

    if len(frac_str) <= MICRO_DECIMALS:
        frac_micro = int(frac_str.ljust(MICRO_DECIMALS, "0"))
    else:
        head = frac_str[:MICRO_DECIMALS]
        tail = frac_str[MICRO_DECIMALS:]
        frac_micro = int(head)
        if any(ch != "0" for ch in tail):
            frac_micro += 1  # Ceiling rounding

    return MicroMoney(whole_part * MICRO_SCALE + frac_micro, currency)


def usd(dollars: int | Decimal | str) -> MicroMoney:
    """Construct USD MicroMoney from str, Decimal, or whole-dollar int (rejects float)."""
    return _parse_decimal(dollars, "USD")


def usd_cents(cents: int) -> MicroMoney:
    """Construct USD MicroMoney from exact integer cents (1 cent = 10,000 micro-units)."""
    if isinstance(cents, bool) or not isinstance(cents, int):
        raise InvalidMoneyError(
            f"usd_cents requires an integer (got {type(cents).__name__}).",
            hint="Pass integer cents like usd_cents(1999) for $19.99.",
        )
    if cents < 0:
        raise InvalidMoneyError(f"usd_cents must be non-negative (got {cents}).")
    return MicroMoney(cents * 10_000, "USD")


def amount(atomic: int | str, *, currency: str, decimals: int) -> MicroMoney:
    """Scale atomic integer units to 10^-6 micro-units using ceiling rounding for decimals > 6."""
    if decimals < 0 or decimals > 36:
        raise InvalidMoneyError(f"decimals must be between 0 and 36 (got {decimals}).")
    if isinstance(atomic, float) or isinstance(atomic, bool):
        raise InvalidMoneyError("atomic amount must be int or digit string (never float).")
    val = int(atomic) if isinstance(atomic, str) else atomic
    if val < 0:
        raise InvalidMoneyError(f"atomic amount must be non-negative (got {val}).")

    if decimals == MICRO_DECIMALS:
        micro = val
    elif decimals < MICRO_DECIMALS:
        micro = val * (10 ** (MICRO_DECIMALS - decimals))
    else:
        factor = 10 ** (decimals - MICRO_DECIMALS)
        micro = 0 if val == 0 else (val + factor - 1) // factor
    return MicroMoney(micro, currency)
