from __future__ import annotations

import hashlib
import json
import math
import os
from datetime import UTC, date, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any


class AnalysisError(ValueError):
    """An input or readiness error safe to show to the owner."""

    def __init__(self, message: str, code: str = "validation_error"):
        super().__init__(message)
        self.code = code


def canonical_json(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def checksum(value: Any) -> str:
    return hashlib.sha256(canonical_json(value)).hexdigest()


def file_checksum(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write_json(path: Path, value: Any) -> None:
    path.write_bytes(canonical_json(value) + b"\n")


def numeric(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (str, int, float, Decimal)):
        raise AnalysisError(f"{label} skal være et tal.")
    try:
        number = float(value)
    except (ValueError, OverflowError):
        raise AnalysisError(f"{label} skal være et tal.") from None
    if not math.isfinite(number):
        raise AnalysisError(f"{label} skal være et endeligt tal.")
    return number


def precise(value: Any, label: str) -> Decimal:
    if isinstance(value, bool) or not isinstance(value, (str, int, float, Decimal)):
        raise AnalysisError(f"{label} skal være et beløb.")
    try:
        number = Decimal(str(value))
    except InvalidOperation:
        raise AnalysisError(f"{label} skal være et beløb.") from None
    if not number.is_finite() or abs(number) > 10**15:
        raise AnalysisError(f"{label} skal være et endeligt beløb inden for de tilladte grænser.")
    return number


def integer(value: Any, label: str, minimum: int, maximum: int) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        raise AnalysisError(f"{label} skal være et heltal mellem {minimum} og {maximum}.")
    return value


def probability(value: Any, label: str) -> float:
    number = numeric(value, label)
    if not 0 < number < 1:
        raise AnalysisError(f"{label} skal ligge strengt mellem 0 og 1.")
    return number


def iso_date(value: Any, label: str) -> date:
    if not isinstance(value, str):
        raise AnalysisError(f"{label} kræver en dato i formatet ÅÅÅÅ-MM-DD.")
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        raise AnalysisError(f"{label} kræver en dato i formatet ÅÅÅÅ-MM-DD.") from None
    if parsed.isoformat() != value:
        raise AnalysisError(f"{label} kræver en dato i formatet ÅÅÅÅ-MM-DD.")
    return parsed


def utc_time(value: Any, label: str) -> datetime:
    if not isinstance(value, str):
        raise AnalysisError(f"{label} kræver et ISO-tidspunkt med tidszone.")
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        raise AnalysisError(f"{label} kræver et ISO-tidspunkt med tidszone.") from None
    if parsed.utcoffset() is None:
        raise AnalysisError(f"{label} kræver et ISO-tidspunkt med tidszone.")
    return parsed.astimezone(UTC)


def code_version() -> str:
    return os.environ.get("APP_CODE_VERSION", "growth-analytics/1.0.0")
