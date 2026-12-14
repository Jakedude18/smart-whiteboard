"""Local persistence for extracted whiteboard answer captures."""
from __future__ import annotations

import base64
import binascii
import json
import os
import re
import tempfile
import uuid
from pathlib import Path
from typing import Any, Dict, List

CAPTURE_DIR = Path(
    os.environ.get(
        "RADIUS_ANSWER_CAPTURE_DIR",
        str(Path(__file__).resolve().parents[1] / "written-answers"),
    )
).expanduser().resolve()
MAX_CAPTURE_BYTES = 28_000_000
MAX_IMAGE_BYTES = 10_000_000
_SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$")
_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_FORMAT = "org.mathnasium.radius.whiteboard.answer-capture"


class CaptureError(ValueError):
    """Raised when an answer capture is malformed or unavailable."""


def _safe_id(value: Any, label: str) -> str:
    if not isinstance(value, str) or not _SAFE_ID.fullmatch(value):
        raise CaptureError(f"{label} must contain only letters, numbers, '_' or '-'.")
    return value


def validate_capture(capture: Any) -> Dict[str, Any]:
    if not isinstance(capture, dict):
        raise CaptureError("The capture must be a JSON object.")
    if capture.get("format") != _FORMAT or capture.get("schema_version") != 2:
        raise CaptureError("Only answer-capture schema version 2 is supported.")
    for field in (
        "worksheet_version",
        "source_pdf",
        "pdf_fingerprint",
        "extracted_at",
    ):
        if not isinstance(capture.get(field), str) or not capture[field]:
            raise CaptureError(f"{field} must be a non-empty string.")
    if len(capture["extracted_at"]) > 80:
        raise CaptureError("extracted_at must be at most 80 characters.")
    if not isinstance(capture.get("page_number"), int) or capture["page_number"] < 1:
        raise CaptureError("page_number must be a positive integer.")

    _safe_id(capture.get("worksheet_id"), "worksheet_id")
    questions = capture.get("questions")
    if not isinstance(questions, list) or not questions:
        raise CaptureError("questions must be a non-empty array.")

    seen_ids = set()
    for question in questions:
        if not isinstance(question, dict):
            raise CaptureError("Each question must be a JSON object.")
        problem_id = _safe_id(question.get("problem_id"), "problem_id")
        if problem_id in seen_ids:
            raise CaptureError(f"Duplicate problem_id: {problem_id}.")
        seen_ids.add(problem_id)
        if not isinstance(question.get("prompt"), str) or not question["prompt"]:
            raise CaptureError(f"{problem_id} must have a non-empty prompt.")
        answer_key = question.get("answer_key")
        if (
            not isinstance(answer_key, dict)
            or not isinstance(answer_key.get("text"), str)
            or not answer_key["text"]
            or not isinstance(answer_key.get("version"), str)
            or not answer_key["version"]
        ):
            raise CaptureError(f"{problem_id} must have a text answer key and version.")
        if not isinstance(question.get("pen_strokes"), list):
            raise CaptureError(f"{problem_id} pen_strokes must be an array.")

        work_image = question.get("student_work_image")
        if (
            not isinstance(work_image, dict)
            or work_image.get("mime_type") != "image/png"
            or not isinstance(work_image.get("data_url"), str)
            or not work_image["data_url"].startswith("data:image/png;base64,")
        ):
            raise CaptureError(f"{problem_id} must include a PNG answer image.")
        encoded_image = work_image["data_url"].split(",", 1)[1]
        try:
            image = base64.b64decode(encoded_image, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise CaptureError(f"{problem_id} image is not valid base64.") from exc
        if not image.startswith(_PNG_SIGNATURE):
            raise CaptureError(f"{problem_id} image does not have a PNG signature.")
        if len(image) > MAX_IMAGE_BYTES:
            raise CaptureError(f"{problem_id} image exceeds {MAX_IMAGE_BYTES} bytes.")
    return capture


def save_capture(capture: Any) -> Dict[str, Any]:
    capture = validate_capture(capture)
    encoded = json.dumps(capture, ensure_ascii=False, indent=2).encode("utf-8")
    if len(encoded) > MAX_CAPTURE_BYTES:
        raise CaptureError(f"The capture exceeds {MAX_CAPTURE_BYTES} bytes.")

    CAPTURE_DIR.mkdir(parents=True, exist_ok=True)
    timestamp = re.sub(r"[^A-Za-z0-9_-]", "", capture["extracted_at"])
    destination = CAPTURE_DIR / (
        f"{capture['worksheet_id']}-{timestamp}-{uuid.uuid4().hex}-answer-capture-v2.json"
    )
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", prefix=".answer-capture-", suffix=".tmp",
            dir=CAPTURE_DIR, delete=False,
        ) as temp_file:
            temp_path = Path(temp_file.name)
            temp_file.write(encoded)
        os.replace(temp_path, destination)
    except OSError:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)
        raise

    return {
        "worksheet_id": capture["worksheet_id"],
        "question_count": len(capture["questions"]),
        "filename": destination.name,
    }


def load_capture(worksheet_id: str) -> Dict[str, Any]:
    worksheet_id = _safe_id(worksheet_id, "worksheet_id")
    if CAPTURE_DIR.exists():
        matching_paths = CAPTURE_DIR.glob(f"{worksheet_id}*-answer-capture-v2.json")
        latest_capture = None
        for path in matching_paths:
            try:
                capture = validate_capture(json.loads(path.read_text(encoding="utf-8")))
            except (OSError, json.JSONDecodeError, CaptureError) as exc:
                raise CaptureError(f"Invalid saved capture '{path.name}': {exc}") from exc
            if (
                capture["worksheet_id"] == worksheet_id
                and (
                    latest_capture is None
                    or capture["extracted_at"] > latest_capture["extracted_at"]
                )
            ):
                latest_capture = capture
        if latest_capture is not None:
            return latest_capture
    raise CaptureError(f"No saved capture for worksheet '{worksheet_id}'.")


def list_captures() -> List[Dict[str, Any]]:
    if not CAPTURE_DIR.exists():
        return []
    captures = []
    for path in CAPTURE_DIR.glob("*-answer-capture-v2.json"):
        try:
            capture = validate_capture(json.loads(path.read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError, CaptureError) as exc:
            raise CaptureError(f"Invalid saved capture '{path.name}': {exc}") from exc
        captures.append(capture)
    return sorted(captures, key=lambda item: item["extracted_at"], reverse=True)


def load_question(worksheet_id: str, problem_id: str) -> Dict[str, Any]:
    _safe_id(problem_id, "problem_id")
    capture = load_capture(worksheet_id)
    for question in capture["questions"]:
        if question["problem_id"] == problem_id:
            return question
    raise CaptureError(
        f"No question '{problem_id}' in worksheet '{worksheet_id}'."
    )
