#!/usr/bin/env python3
"""MCP tools for reading captures and recording answer reviews locally."""
from __future__ import annotations

import base64
import hashlib
import json
import re
from decimal import Decimal, InvalidOperation
from typing import Any, Dict, List

from mcp.server import MCPServer
from mcp.server.mcpserver import Image
from mcp.server.mcpserver.exceptions import ToolError

from answer_attempt_store import append_attempt, list_attempt_histories, load_attempt_history
from answer_capture_store import CaptureError, list_captures, load_capture, load_question

_NUMERIC_ANSWER = re.compile(
    r"^(?:(?:final\s+)?answer\s*[:=]\s*)?\$?\s*"
    r"([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)"
    r"\s*(?:dollars?)?[.!]?$",
    re.IGNORECASE,
)


def _numeric_answer(value: str) -> Decimal | None:
    match = _NUMERIC_ANSWER.fullmatch(value.strip().replace("\u2212", "-"))
    if not match:
        return None
    try:
        return Decimal(match.group(1).replace(",", ""))
    except InvalidOperation:
        return None


mcp = MCPServer(
    "radius-whiteboard-answers",
    version="1.0.0",
    instructions=(
        "Use list_answer_captures to find saved worksheets. "
        "Use get_answer_question for prompt, key, and vector strokes; "
        "use get_answer_image to inspect one handwritten answer crop; "
        "use get_answer_review_bundle to fetch multiple questions and images "
        "together for an instructor-requested review; use record_answer_checks "
        "to save multiple review results in one call; "
        "use get_answer_attempts for persisted timing and grading history. "
        "When an instructor asks to check work, evaluate it using the host model, "
        "then call record_answer_check with the verdict and partial assessment. "
        "The MCP server only records the host model's result locally; it does not "
        "call any model API."
    ),
)


@mcp.tool()
async def list_answer_captures() -> str:
    """List saved worksheets and concise per-question answer summaries."""
    try:
        captures = list_captures()
    except CaptureError as exc:
        raise ToolError(str(exc)) from exc

    latest_by_worksheet = {}
    for capture in captures:
        key = (capture["worksheet_id"], capture["pdf_fingerprint"])
        latest_by_worksheet.setdefault(key, capture)

    summary = [
        {
            "worksheet_id": capture["worksheet_id"],
            "worksheet_version": capture["worksheet_version"],
            "source_pdf": capture["source_pdf"],
            "extracted_at": capture["extracted_at"],
            "questions": [
                {
                    "problem_id": question["problem_id"],
                    "prompt": question["prompt"],
                    "answer_key": question["answer_key"]["text"],
                    "pen_stroke_count": len(question["pen_strokes"]),
                    "has_student_work": bool(question["pen_strokes"]),
                    **_attempt_summary(
                        capture["worksheet_id"],
                        question["problem_id"],
                        capture["pdf_fingerprint"],
                    ),
                }
                for question in capture["questions"]
            ],
        }
        for capture in latest_by_worksheet.values()
    ]
    return json.dumps(summary, ensure_ascii=False)


@mcp.tool()
async def get_answer_question(worksheet_id: str, problem_id: str) -> str:
    """Get one question's prompt, key, and clipped vector pen strokes."""
    try:
        question = load_question(worksheet_id, problem_id)
    except CaptureError as exc:
        raise ToolError(str(exc)) from exc
    result = {
        "worksheet_id": worksheet_id,
        "problem_id": question["problem_id"],
        "prompt": question["prompt"],
        "answer_key": question["answer_key"],
        "pen_strokes": question["pen_strokes"],
        "has_student_work": bool(question["pen_strokes"]),
    }
    return json.dumps(result, ensure_ascii=False)


@mcp.tool(structured_output=False)
async def get_answer_review_bundle(
    worksheet_id: str, problem_ids: List[str]
) -> List[str | Image]:
    """Fetch question text and work images together for a multi-answer review."""
    if not problem_ids or len(problem_ids) != len(set(problem_ids)):
        raise ToolError("Provide one or more distinct problem_ids.")

    try:
        capture = load_capture(worksheet_id)
    except CaptureError as exc:
        raise ToolError(str(exc)) from exc
    questions_by_id = {
        question["problem_id"]: question for question in capture["questions"]
    }
    content: List[str | Image] = []
    for problem_id in problem_ids:
        question = questions_by_id.get(problem_id)
        if question is None:
            raise ToolError(f"No question '{problem_id}' in worksheet '{worksheet_id}'.")
        if not question["pen_strokes"]:
            raise ToolError(f"This question has no captured pen work: {problem_id}.")

        content.append(
            json.dumps(
                {
                    "worksheet_id": worksheet_id,
                    "problem_id": question["problem_id"],
                    "prompt": question["prompt"],
                    "answer_key": question["answer_key"],
                    "has_student_work": True,
                },
                ensure_ascii=False,
            )
        )
        encoded = question["student_work_image"]["data_url"].split(",", 1)[1]
        content.append(Image(data=base64.b64decode(encoded), format="png"))
    return content


def _attempt_summary(worksheet_id: str, problem_id: str, pdf_fingerprint: str) -> dict:
    histories = [
        history
        for history in list_attempt_histories(worksheet_id, pdf_fingerprint)
        if history["problem_id"] == problem_id
    ]
    if not histories:
        return {
            "attempt_count": 0,
            "attempts_to_correct": None,
            "elapsed_to_correct_ms": None,
        }
    history = histories[0]
    return {
        "attempt_count": history["attempt_count"],
        "attempts_to_correct": history["attempts_to_correct"],
        "elapsed_to_correct_ms": history["elapsed_to_correct_ms"],
        "last_verdict": history["attempts"][-1]["verdict"],
    }


@mcp.tool()
async def get_answer_image(worksheet_id: str, problem_id: str) -> Image:
    """Return one answer-box image so the student's handwriting can be viewed."""
    try:
        question = load_question(worksheet_id, problem_id)
    except CaptureError as exc:
        raise ToolError(str(exc)) from exc
    encoded = question["student_work_image"]["data_url"].split(",", 1)[1]
    return Image(data=base64.b64decode(encoded), format="png")


@mcp.tool()
async def get_answer_attempts(worksheet_id: str, problem_id: str) -> str:
    """Get timestamps, correctness, attempts-to-correct, and partial assessments."""
    try:
        history = load_attempt_history(worksheet_id, problem_id)
    except CaptureError as exc:
        raise ToolError(str(exc)) from exc
    return json.dumps(history, ensure_ascii=False)


async def _record_answer_check(
    worksheet_id: str,
    problem_id: str,
    instructor_approved: bool,
    verdict: str,
    confidence: float,
    recognized_answer: str,
    work_shown: bool,
    method: str,
    errors: List[str],
    feedback: str,
    evidence: str,
    partial_assessment: Dict[str, Any],
    capture: Dict[str, Any] | None = None,
) -> str:
    if instructor_approved is not True:
        raise ToolError("Only record a check after the instructor asks to review this work.")
    if verdict not in {"correct", "incorrect", "uncertain"}:
        raise ToolError("verdict must be correct, incorrect, or uncertain.")
    if not 0 <= confidence <= 1:
        raise ToolError("confidence must be between 0 and 1.")
    if not isinstance(partial_assessment, dict):
        raise ToolError("partial_assessment must be a JSON object.")
    try:
        if capture is None:
            capture = load_capture(worksheet_id)
        question = next(
            item for item in capture["questions"] if item["problem_id"] == problem_id
        )
    except (CaptureError, StopIteration) as exc:
        raise ToolError(f"No saved answer for {worksheet_id}/{problem_id}.") from exc
    if not question["pen_strokes"]:
        raise ToolError("This question has no captured pen work to check.")
    answer_key = question["answer_key"]["text"]
    key_value = _numeric_answer(answer_key)
    recognized_value = _numeric_answer(recognized_answer)
    if verdict == "correct" and key_value is not None:
        if recognized_value is None:
            verdict = "uncertain"
            partial_assessment = {
                **partial_assessment,
                "final_answer_matches_key": None,
            }
            feedback = (
                "Could not verify the final numeric answer against the answer key. "
                + feedback
            )
        elif recognized_value != key_value:
            verdict = "incorrect"
            partial_assessment = {
                **partial_assessment,
                "final_answer_matches_key": False,
            }
            mismatch = (
                f"Recognized final answer {recognized_answer!r} does not match "
                f"the answer key {answer_key!r}."
            )
            errors = [*errors, mismatch]
            feedback = mismatch + " " + feedback
            evidence = mismatch + " " + evidence
        else:
            partial_assessment = {
                **partial_assessment,
                "final_answer_matches_key": True,
            }
    stroke_times = [
        stroke.get("created_at")
        for stroke in question["pen_strokes"]
        if isinstance(stroke.get("created_at"), str)
    ]
    answer_started_at = min(stroke_times) if stroke_times else capture["extracted_at"]
    image_data_url = question["student_work_image"]["data_url"]
    student_work = base64.b64decode(image_data_url.split(",", 1)[1], validate=True)
    if confidence < 0.8:
        verdict = "uncertain"
        feedback = "Below the 80% check-mark confidence threshold. " + feedback
    work_hash = hashlib.sha256(student_work).hexdigest()
    try:
        history = append_attempt(
            worksheet_id=capture["worksheet_id"],
            worksheet_version=capture["worksheet_version"],
            pdf_fingerprint=capture["pdf_fingerprint"],
            problem_id=question["problem_id"],
            prompt=question["prompt"],
            answer_key_version=question["answer_key"]["version"],
            attempt_id=f"check-{work_hash[:32]}",
            answer_started_at=answer_started_at,
            student_work=student_work,
            grade={
                "verdict": verdict,
                "confidence": confidence,
                "recognized_answer": recognized_answer,
                "work_shown": work_shown,
                "method": method,
                "errors": errors,
                "feedback": feedback,
                "evidence": evidence,
                "partial_assessment": partial_assessment,
            },
        )
    except CaptureError as exc:
        raise ToolError(str(exc)) from exc
    attempt_id = f"check-{work_hash[:32]}"
    attempt = next(
        entry for entry in history["attempts"] if entry["attempt_id"] == attempt_id
    )
    return json.dumps(
        {
            "attempt": attempt,
            "attempt_count": history["attempt_count"],
            "attempts_to_correct": history["attempts_to_correct"],
            "elapsed_to_correct_ms": history["elapsed_to_correct_ms"],
        },
        ensure_ascii=False,
    )


@mcp.tool()
async def record_answer_check(
    worksheet_id: str,
    problem_id: str,
    instructor_approved: bool,
    verdict: str,
    confidence: float,
    recognized_answer: str,
    work_shown: bool,
    method: str,
    errors: List[str],
    feedback: str,
    evidence: str,
    partial_assessment: Dict[str, Any],
) -> str:
    """Record one instructor-requested answer check locally."""
    return await _record_answer_check(
        worksheet_id,
        problem_id,
        instructor_approved,
        verdict,
        confidence,
        recognized_answer,
        work_shown,
        method,
        errors,
        feedback,
        evidence,
        partial_assessment,
    )


@mcp.tool()
async def record_answer_checks(
    worksheet_id: str,
    instructor_approved: bool,
    checks: List[Dict[str, Any]],
) -> str:
    """Record multiple instructor-requested answer checks in one operation."""
    if instructor_approved is not True:
        raise ToolError("Only record checks after the instructor asks to review this work.")
    if not checks or len(checks) > 100:
        raise ToolError("Provide between one and 100 answer checks.")

    required_fields = {
        "problem_id",
        "verdict",
        "confidence",
        "recognized_answer",
        "work_shown",
        "method",
        "errors",
        "feedback",
        "evidence",
        "partial_assessment",
    }
    checked_ids = set()
    for check in checks:
        if not isinstance(check, dict) or set(check) != required_fields:
            raise ToolError("Each answer check must include all required assessment fields.")
        if not isinstance(check["problem_id"], str) or check["problem_id"] in checked_ids:
            raise ToolError("Each answer check must have a distinct string problem_id.")
        checked_ids.add(check["problem_id"])
        if not isinstance(check["confidence"], (int, float)) or isinstance(
            check["confidence"], bool
        ):
            raise ToolError("Each answer check confidence must be numeric.")
        if not isinstance(check["recognized_answer"], str) or not isinstance(
            check["work_shown"], bool
        ):
            raise ToolError("Each answer check must include a recognized answer and work_shown boolean.")
        if not isinstance(check["method"], str) or not isinstance(check["errors"], list):
            raise ToolError("Each answer check must include a method and errors array.")
        if not all(isinstance(error, str) for error in check["errors"]):
            raise ToolError("Answer check errors must be strings.")
        if not isinstance(check["feedback"], str) or not isinstance(check["evidence"], str):
            raise ToolError("Each answer check must include feedback and evidence strings.")
        if not isinstance(check["partial_assessment"], dict):
            raise ToolError("Each partial_assessment must be a JSON object.")

    try:
        capture = load_capture(worksheet_id)
    except CaptureError as exc:
        raise ToolError(str(exc)) from exc
    results = []
    for check in checks:
        result = await _record_answer_check(
            worksheet_id=worksheet_id,
            instructor_approved=True,
            capture=capture,
            **check,
        )
        results.append(json.loads(result))
    return json.dumps({"checks": results}, ensure_ascii=False)


if __name__ == "__main__":
    mcp.run(transport="stdio")
