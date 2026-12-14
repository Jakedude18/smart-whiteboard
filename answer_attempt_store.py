"""Local persistence for instructor-requested answer checks."""
from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional

from answer_capture_store import CAPTURE_DIR, CaptureError

ATTEMPT_DIR = CAPTURE_DIR / "attempt-history"
_SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$")


def _validate_id(value: Any, label: str) -> str:
    if not isinstance(value, str) or not _SAFE_ID.fullmatch(value):
        raise CaptureError(f"{label} must contain only letters, numbers, '_' or '-'.")
    return value


def _timestamp(value: Any, label: str) -> datetime:
    if not isinstance(value, str):
        raise CaptureError(f"{label} must be an ISO 8601 timestamp.")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise CaptureError(f"{label} must be an ISO 8601 timestamp.") from exc
    if parsed.tzinfo is None:
        raise CaptureError(f"{label} must include a timezone.")
    return parsed.astimezone(timezone.utc)


def _history_path(worksheet_id: str, problem_id: str, pdf_fingerprint: str) -> Path:
    key = hashlib.sha256(
        f"{worksheet_id}:{pdf_fingerprint}".encode("utf-8")
    ).hexdigest()
    return ATTEMPT_DIR / f"{key}-{problem_id}.json"


def _write_history(path: Path, history: Dict[str, Any]) -> None:
    encoded = json.dumps(history, ensure_ascii=False, indent=2).encode("utf-8")
    temp_path: Optional[Path] = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            prefix=".attempt-history-",
            suffix=".tmp",
            dir=ATTEMPT_DIR,
            delete=False,
        ) as temp_file:
            temp_path = Path(temp_file.name)
            temp_file.write(encoded)
        os.replace(temp_path, path)
    except OSError:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)
        raise


def append_attempt(
    *,
    worksheet_id: str,
    worksheet_version: str,
    pdf_fingerprint: str,
    problem_id: str,
    prompt: str,
    answer_key_version: str,
    attempt_id: str,
    answer_started_at: str,
    student_work: bytes,
    grade: Dict[str, Any],
) -> Dict[str, Any]:
    worksheet_id = _validate_id(worksheet_id, "worksheet_id")
    problem_id = _validate_id(problem_id, "problem_id")
    attempt_id = _validate_id(attempt_id, "attempt_id")
    if not isinstance(pdf_fingerprint, str) or not pdf_fingerprint or len(pdf_fingerprint) > 300:
        raise CaptureError("pdf_fingerprint must be a non-empty string of at most 300 characters.")
    for label, value in (
        ("worksheet_version", worksheet_version),
        ("prompt", prompt),
        ("answer_key_version", answer_key_version),
    ):
        if not isinstance(value, str) or not value.strip() or len(value) > 3000:
            raise CaptureError(f"{label} must be a non-empty string of at most 3000 characters.")
    started_at = _timestamp(answer_started_at, "answer_started_at")
    verdict = grade.get("verdict")
    confidence = grade.get("confidence")
    if verdict not in {"correct", "incorrect", "uncertain"}:
        raise CaptureError("grade verdict must be correct, incorrect, or uncertain.")
    if not isinstance(confidence, (int, float)) or not 0 <= confidence <= 1:
        raise CaptureError("grade confidence must be between 0 and 1.")

    path = _history_path(worksheet_id, problem_id, pdf_fingerprint)
    ATTEMPT_DIR.mkdir(parents=True, exist_ok=True)
    if path.exists():
        try:
            history = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise CaptureError(f"Could not read attempt history for {problem_id}.") from exc
    else:
        history = {
            "format": "org.mathnasium.radius.whiteboard.answer-attempt-history",
            "schema_version": 1,
            "worksheet_id": worksheet_id,
            "worksheet_version": worksheet_version,
            "pdf_fingerprint": pdf_fingerprint,
            "problem_id": problem_id,
            "prompt": prompt,
            "answer_key_version": answer_key_version,
            "first_attempt_at": started_at.isoformat(),
            "attempt_count": 0,
            "attempts_to_correct": None,
            "first_correct_at": None,
            "elapsed_to_correct_ms": None,
            "attempts": [],
        }

    now = datetime.now(timezone.utc)
    if started_at > now:
        raise CaptureError("answer_started_at cannot be in the future.")
    if started_at < _timestamp(history["first_attempt_at"], "first_attempt_at"):
        history["first_attempt_at"] = started_at.isoformat()
    elapsed_ms = max(0, int((now - started_at).total_seconds() * 1000))
    attempt_number = history["attempt_count"] + 1
    partial_assessment = grade.get("partial_assessment")
    if not isinstance(partial_assessment, dict):
        partial_assessment = {}
    if len(json.dumps(partial_assessment, ensure_ascii=False)) > 5000:
        raise CaptureError("partial_assessment must be at most 5000 characters.")
    student_work_sha256 = hashlib.sha256(student_work).hexdigest()
    attempt = {
        "attempt_id": attempt_id,
        "attempt_number": attempt_number,
        "attempted_at": now.isoformat(),
        "answer_started_at": started_at.isoformat(),
        "elapsed_ms": elapsed_ms,
        "verdict": verdict,
        "confidence": float(confidence),
        "recognized_answer": str(grade.get("recognized_answer", ""))[:1000],
        "work_shown": bool(grade.get("work_shown", False)),
        "method": str(grade.get("method", ""))[:1000],
        "errors": [
            str(error)[:500]
            for error in grade.get("errors", [])
            if isinstance(error, str)
        ][:20],
        "partial_assessment": partial_assessment,
        "feedback": str(grade.get("feedback", ""))[:2000],
        "evidence": str(grade.get("evidence", ""))[:2000],
        "student_work_sha256": student_work_sha256,
    }

    for existing in history["attempts"]:
        if existing["attempt_id"] != attempt_id:
            continue
        if existing["student_work_sha256"] != student_work_sha256:
            raise CaptureError("attempt_id was already used for different student work.")
        for field in (
            "verdict",
            "confidence",
            "recognized_answer",
            "work_shown",
            "method",
            "errors",
            "partial_assessment",
            "feedback",
            "evidence",
        ):
            existing[field] = attempt[field]
        correct_attempts = [
            item for item in history["attempts"] if item["verdict"] == "correct"
        ]
        first_correct = min(
            correct_attempts,
            key=lambda item: _timestamp(item["attempted_at"], "attempted_at"),
            default=None,
        )
        history["first_correct_at"] = (
            first_correct["attempted_at"] if first_correct else None
        )
        history["attempts_to_correct"] = (
            first_correct["attempt_number"] if first_correct else None
        )
        history["elapsed_to_correct_ms"] = (
            first_correct["elapsed_ms"] if first_correct else None
        )
        _write_history(path, history)
        return history

    history["attempts"].append(attempt)
    history["attempt_count"] = attempt_number
    correct_attempts = [
        item for item in history["attempts"] if item["verdict"] == "correct"
    ]
    first_correct = min(
        correct_attempts,
        key=lambda item: _timestamp(item["attempted_at"], "attempted_at"),
        default=None,
    )
    history["first_correct_at"] = (
        first_correct["attempted_at"] if first_correct else None
    )
    history["attempts_to_correct"] = (
        first_correct["attempt_number"] if first_correct else None
    )
    history["elapsed_to_correct_ms"] = (
        first_correct["elapsed_ms"] if first_correct else None
    )
    _write_history(path, history)
    return history


def load_attempt_history(
    worksheet_id: str,
    problem_id: str,
    pdf_fingerprint: Optional[str] = None,
) -> Dict[str, Any]:
    worksheet_id = _validate_id(worksheet_id, "worksheet_id")
    problem_id = _validate_id(problem_id, "problem_id")
    if pdf_fingerprint is not None:
        path = _history_path(worksheet_id, problem_id, pdf_fingerprint)
        if not path.is_file():
            raise CaptureError(f"No attempt history for question '{problem_id}'.")
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise CaptureError(f"Could not read attempt history for {problem_id}.") from exc
    matches = [
        history
        for history in list_attempt_histories(worksheet_id)
        if history["problem_id"] == problem_id
    ]
    if not matches:
        raise CaptureError(f"No attempt history for question '{problem_id}'.")
    return max(
        matches,
        key=lambda history: history["attempts"][-1]["attempted_at"],
    )


def list_attempt_histories(
    worksheet_id: str,
    pdf_fingerprint: Optional[str] = None,
) -> list[Dict[str, Any]]:
    worksheet_id = _validate_id(worksheet_id, "worksheet_id")
    if not ATTEMPT_DIR.exists():
        return []
    histories = []
    for path in ATTEMPT_DIR.glob("*.json"):
        try:
            history = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise CaptureError(f"Could not read attempt history '{path.name}'.") from exc
        if (
            history.get("worksheet_id") == worksheet_id
            and (
                pdf_fingerprint is None
                or history.get("pdf_fingerprint") == pdf_fingerprint
            )
        ):
            histories.append(history)
    return sorted(
        histories,
        key=lambda history: history["attempts"][-1]["attempted_at"],
        reverse=True,
    )
