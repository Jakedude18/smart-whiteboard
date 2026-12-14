#!/usr/bin/env python3
"""Loopback-only API for local answer captures and Copilot review orchestration."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import queue
import re
import shutil
import signal
import sys
import subprocess
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
from answer_attempt_store import list_attempt_histories  # noqa: E402
from answer_capture_store import CaptureError, load_capture, save_capture  # noqa: E402

HOST = "127.0.0.1"
PORT = int(os.getenv("ANSWER_CHECK_API_PORT", "8765"))
MAX_REQUEST_BYTES = 28_000_000
ALLOWED_ORIGINS = {
    "http://127.0.0.1:5173",
    "http://localhost:5173",
}
_SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$")
_CHECK_LOCK = threading.Lock()
_CHECK_TIMEOUT_SECONDS = 240
_ACP_START_TIMEOUT_SECONDS = 30
_MCP_CHECK_TOOLS = (
    "get_answer_review_bundle",
    "record_answer_checks",
)
_COPILOT_CLIENT_LOCK = threading.Lock()
_COPILOT_CLIENT = None


class CheckWorkError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class CopilotACPClient:
    def __init__(self, command: list[str], cwd: Path):
        self.cwd = cwd
        self._responses: queue.Queue[Any] = queue.Queue()
        self._stderr_lines = deque(maxlen=30)
        self._request_id = 0
        try:
            self._process = subprocess.Popen(
                command,
                cwd=cwd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
            )
        except OSError as exc:
            raise CheckWorkError(503, "Could not start the persistent Copilot ACP process.") from exc

        self._stdout_reader = threading.Thread(target=self._read_stdout, daemon=True)
        self._stderr_reader = threading.Thread(target=self._read_stderr, daemon=True)
        self._stdout_reader.start()
        self._stderr_reader.start()
        try:
            initialized = self._request(
                "initialize",
                {
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "_meta": {"github.com/copilot": {"interactive": False}}
                    },
                    "clientInfo": {
                        "name": "radius-local-whiteboard",
                        "version": "1.0.0",
                    },
                },
                _ACP_START_TIMEOUT_SECONDS,
            )
            if initialized.get("protocolVersion") != 1:
                raise CheckWorkError(502, "Copilot ACP returned an unsupported protocol version.")
        except Exception:
            self.close()
            raise

    def _read_stdout(self) -> None:
        try:
            for line in self._process.stdout:
                try:
                    self._responses.put(json.loads(line))
                except json.JSONDecodeError:
                    self._responses.put({"_protocol_error": line[:1000]})
        finally:
            self._responses.put(None)

    def _read_stderr(self) -> None:
        for line in self._process.stderr:
            self._stderr_lines.append(line.rstrip())

    def _diagnostic(self) -> str:
        details = "\n".join(self._stderr_lines)
        return f" {details}" if details else ""

    def _request(
        self, method: str, params: Dict[str, Any], timeout: float
    ) -> Dict[str, Any]:
        if self._process.poll() is not None:
            raise CheckWorkError(
                502,
                f"The persistent Copilot ACP process exited.{self._diagnostic()}",
            )
        self._request_id += 1
        request_id = self._request_id
        request = {
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
            "params": params,
        }
        try:
            self._process.stdin.write(json.dumps(request) + "\n")
            self._process.stdin.flush()
        except (BrokenPipeError, OSError) as exc:
            raise CheckWorkError(
                502,
                f"Could not send {method} to Copilot ACP.{self._diagnostic()}",
            ) from exc

        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise CheckWorkError(
                    504,
                    f"Copilot ACP timed out during {method}.{self._diagnostic()}",
                )
            try:
                message = self._responses.get(timeout=remaining)
            except queue.Empty as exc:
                raise CheckWorkError(
                    504,
                    f"Copilot ACP timed out during {method}.{self._diagnostic()}",
                ) from exc
            if message is None:
                raise CheckWorkError(
                    502,
                    f"Copilot ACP closed its output during {method}.{self._diagnostic()}",
                )
            if "_protocol_error" in message:
                raise CheckWorkError(
                    502,
                    f"Copilot ACP returned invalid JSON during {method}.",
                )
            if message.get("id") != request_id:
                continue
            if "error" in message:
                error = message["error"]
                raise CheckWorkError(
                    502,
                    f"Copilot ACP {method} failed: {error.get('message', 'unknown error')}",
                )
            result = message.get("result")
            if not isinstance(result, dict):
                raise CheckWorkError(
                    502, f"Copilot ACP returned an invalid result for {method}."
                )
            return result

    def run_prompt(self, prompt: str) -> None:
        session_id = None
        try:
            session = self._request(
                "session/new",
                {"cwd": str(self.cwd), "mcpServers": []},
                _ACP_START_TIMEOUT_SECONDS,
            )
            session_id = session.get("sessionId")
            if not isinstance(session_id, str) or not session_id:
                raise CheckWorkError(502, "Copilot ACP did not create an answer-review session.")
            result = self._request(
                "session/prompt",
                {
                    "sessionId": session_id,
                    "prompt": [{"type": "text", "text": prompt}],
                },
                _CHECK_TIMEOUT_SECONDS,
            )
            if result.get("stopReason") in {"refusal", "cancelled", "error"}:
                raise CheckWorkError(
                    502,
                    f"Copilot ACP ended the answer check with {result['stopReason']}.",
                )
        finally:
            if session_id:
                self._request("session/close", {"sessionId": session_id}, 10)

    def is_running(self) -> bool:
        return self._process.poll() is None

    def close(self) -> None:
        if self._process.poll() is None:
            try:
                self._process.stdin.close()
            except OSError:
                pass
            try:
                self._process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self._process.terminate()
                try:
                    self._process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    self._process.kill()
                    self._process.wait(timeout=2)
        self._stdout_reader.join(timeout=1)
        self._stderr_reader.join(timeout=1)
        self._process.stdout.close()
        self._process.stderr.close()


def _copilot_client_command() -> list[str]:
    copilot = shutil.which("copilot")
    uv = shutil.which("uv")
    if copilot is None:
        raise CheckWorkError(
            503,
            "Copilot CLI is not on the API process PATH. Restart the API from a shell where `copilot` is available.",
        )
    if uv is None:
        raise CheckWorkError(
            503, "uv is not on the API process PATH, so the Radius answer MCP server cannot start."
        )

    project_dir = Path(__file__).resolve().parent
    mcp_config = {
        "mcpServers": {
            "radius-answers": {
                "type": "local",
                "command": uv,
                "args": [
                    "run",
                    "--project",
                    str(project_dir),
                    "python",
                    str(project_dir / "answer_mcp_server.py"),
                ],
                "cwd": str(project_dir),
            }
        }
    }
    command = [
        copilot,
        "--acp",
        "--additional-mcp-config",
        json.dumps(mcp_config),
        "--available-tools",
        *(f"radius-answers-{tool_name}" for tool_name in _MCP_CHECK_TOOLS),
    ]
    for tool_name in _MCP_CHECK_TOOLS:
        command.extend(["--allow-tool", f"radius-answers({tool_name})"])
    return command


def _get_copilot_client() -> CopilotACPClient:
    global _COPILOT_CLIENT
    with _COPILOT_CLIENT_LOCK:
        if _COPILOT_CLIENT is not None and _COPILOT_CLIENT.is_running():
            return _COPILOT_CLIENT
        if _COPILOT_CLIENT is not None:
            _COPILOT_CLIENT.close()
            _COPILOT_CLIENT = None
        _COPILOT_CLIENT = CopilotACPClient(
            _copilot_client_command(), Path(__file__).resolve().parent
        )
        return _COPILOT_CLIENT


def _discard_copilot_client(client: CopilotACPClient) -> None:
    global _COPILOT_CLIENT
    with _COPILOT_CLIENT_LOCK:
        if _COPILOT_CLIENT is client:
            client.close()
            _COPILOT_CLIENT = None


def _warm_copilot_client() -> None:
    try:
        _get_copilot_client()
    except CheckWorkError as exc:
        print(f"Persistent Copilot session is not ready: {exc}", file=sys.stderr)


def _copilot_check_prompt(worksheet_id: str, problem_ids: list[str]) -> str:
    questions = ", ".join(problem_ids)
    return (
        "An instructor clicked Check work with Copilot in the local Radius "
        "whiteboard. This click explicitly authorizes checking and recording "
        f"the captured answers for worksheet_id={worksheet_id}. "
        f"Review only these questions with captured pen work: {questions}. "
        "Use the radius-answers MCP tools: call get_answer_review_bundle once "
        "with this worksheet_id and exactly these problem_ids. It returns each "
        "question's prompt, answer key, and image together. Compare each "
        "student's final answer to that question's answer key; correct work or "
        "method does not make a mismatched final answer correct. Put only the "
        "transcribed final answer in recognized_answer. After checking all "
        "questions, call record_answer_checks exactly once with worksheet_id, "
        "instructor_approved=true, and a checks array with one assessment per "
        "question. Each assessment needs problem_id, verdict, confidence from "
        "0 to 1, recognized_answer, work_shown, method, errors, feedback, "
        "evidence, and partial_assessment. If work is unreadable or ambiguous, "
        "use uncertain. Do not check questions "
        "without work, do not invent evidence, and do not use any other tools "
        "or grading service."
    )


def check_work_with_copilot(worksheet_id: str) -> Dict[str, Any]:
    if not _CHECK_LOCK.acquire(blocking=False):
        raise CheckWorkError(409, "A Copilot answer check is already running.")
    try:
        try:
            capture = load_capture(worksheet_id)
        except CaptureError as exc:
            raise CheckWorkError(404, str(exc)) from exc

        questions = [
            question
            for question in capture["questions"]
            if question["pen_strokes"]
        ]
        if not questions:
            raise CheckWorkError(409, "Write in a mapped answer area before checking work.")

        try:
            client = _get_copilot_client()
            client.run_prompt(
                _copilot_check_prompt(
                    worksheet_id,
                    [question["problem_id"] for question in questions],
                )
            )
        except CheckWorkError as exc:
            if exc.status in {502, 504} and "client" in locals():
                _discard_copilot_client(client)
            raise
        except Exception as exc:
            if "client" in locals():
                _discard_copilot_client(client)
            raise CheckWorkError(
                502, "The persistent Copilot answer-check session failed."
            ) from exc

        try:
            histories = list_attempt_histories(
                capture["worksheet_id"], capture["pdf_fingerprint"]
            )
        except CaptureError as exc:
            raise CheckWorkError(500, str(exc)) from exc
        history_by_problem = {
            history["problem_id"]: history for history in histories
        }
        verdict_counts = {"correct": 0, "incorrect": 0, "uncertain": 0}
        checked = 0
        for question in questions:
            encoded = question["student_work_image"]["data_url"].split(",", 1)[1]
            work_hash = hashlib.sha256(
                base64.b64decode(encoded, validate=True)
            ).hexdigest()
            history = history_by_problem.get(question["problem_id"])
            latest = history["attempts"][-1] if history and history["attempts"] else None
            if latest and latest["student_work_sha256"] == work_hash:
                checked += 1
                verdict_counts[latest["verdict"]] += 1
        return {
            "status": "complete" if checked == len(questions) else "partial",
            "checked": checked,
            "total": len(questions),
            "verdict_counts": verdict_counts,
        }
    finally:
        _CHECK_LOCK.release()


class LocalAnswerCaptureHandler(BaseHTTPRequestHandler):
    server_version = "LocalAnswerCapture/1.0"

    def log_message(self, fmt: str, *args: Any) -> None:
        # Request bodies contain student work and are never logged.
        super().log_message(fmt, *args)

    def _send_json(self, status: int, payload: Dict[str, Any]) -> None:
        encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Cache-Control", "no-store")
        origin = self.headers.get("Origin")
        if origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.end_headers()
        self.wfile.write(encoded)

    def _read_json_body(self) -> Any:
        if self.headers.get_content_type() != "application/json":
            raise ValueError("Content-Type must be application/json.")
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError as exc:
            raise ValueError("Invalid Content-Length.") from exc
        if length <= 0 or length > MAX_REQUEST_BYTES:
            raise ValueError("Request body is empty or too large.")
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError("Request body must be valid UTF-8 JSON.") from exc

    def do_OPTIONS(self) -> None:
        origin = self.headers.get("Origin")
        if origin not in ALLOWED_ORIGINS:
            self._send_json(403, {"error": "Origin not allowed."})
            return
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "300")
        self.end_headers()

    def do_GET(self) -> None:
        parsed = urlsplit(self.path)
        if parsed.path == "/api/health":
            self._send_json(
                200,
                {
                    "service": "local-answer-capture",
                    "on_demand_copilot_checks_enabled": True,
                    "persistent_copilot_acp_enabled": True,
                    "persistent_copilot_acp_ready": bool(
                        _COPILOT_CLIENT and _COPILOT_CLIENT.is_running()
                    ),
                    "vertex_calls_enabled": False,
                },
            )
            return
        if parsed.path != "/api/attempts":
            self._send_json(404, {"error": "Not found."})
            return
        query = parse_qs(parsed.query)
        worksheet_id = query.get("worksheet_id", [""])[0]
        pdf_fingerprint = query.get("pdf_fingerprint", [""])[0]
        if not _SAFE_ID.fullmatch(worksheet_id):
            self._send_json(400, {"error": "Valid worksheet_id is required."})
            return
        if not pdf_fingerprint or len(pdf_fingerprint) > 300:
            self._send_json(400, {"error": "Valid pdf_fingerprint is required."})
            return
        try:
            histories = list_attempt_histories(worksheet_id, pdf_fingerprint)
        except CaptureError as exc:
            self._send_json(400, {"error": str(exc)})
            return
        self._send_json(200, {"attempt_histories": histories})

    def do_POST(self) -> None:
        if self.path == "/api/check-work":
            origin = self.headers.get("Origin")
            if origin not in ALLOWED_ORIGINS:
                self._send_json(403, {"error": "Origin not allowed."})
                return
            try:
                body = self._read_json_body()
                if not isinstance(body, dict):
                    raise ValueError("Request body must be a JSON object.")
                if body.get("instructor_approved") is not True:
                    self._send_json(
                        400,
                        {"error": "Click Check work with Copilot to authorize this review."},
                    )
                    return
                worksheet_id = body.get("worksheet_id")
                if not isinstance(worksheet_id, str) or not _SAFE_ID.fullmatch(worksheet_id):
                    self._send_json(400, {"error": "Valid worksheet_id is required."})
                    return
                result = check_work_with_copilot(worksheet_id)
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
                return
            except CheckWorkError as exc:
                self._send_json(exc.status, {"error": str(exc)})
                return
            self._send_json(200, result)
            return

        if self.path != "/api/captures":
            self._send_json(404, {"error": "Not found."})
            return
        origin = self.headers.get("Origin")
        if origin and origin not in ALLOWED_ORIGINS:
            self._send_json(403, {"error": "Origin not allowed."})
            return
        try:
            capture = self._read_json_body()
            saved = save_capture(capture)
        except CaptureError as exc:
            self._send_json(400, {"error": str(exc)})
            return
        except ValueError as exc:
            self._send_json(400, {"error": str(exc)})
            return
        except OSError:
            self._send_json(500, {"error": "Could not save the answer capture locally."})
            return
        self._send_json(201, {"saved": True, **saved})


if __name__ == "__main__":
    print(f"Local answer capture API listening on http://{HOST}:{PORT}")
    print("Captures and attempt histories stay local; checks use the signed-in Copilot CLI.")
    server = ThreadingHTTPServer((HOST, PORT), LocalAnswerCaptureHandler)
    warm_thread = threading.Thread(target=_warm_copilot_client, daemon=True)
    warm_thread.start()
    signal.signal(
        signal.SIGTERM,
        lambda _signum, _frame: threading.Thread(
            target=server.shutdown, daemon=True
        ).start(),
    )
    try:
        server.serve_forever()
    finally:
        server.server_close()
        warm_thread.join(timeout=_ACP_START_TIMEOUT_SECONDS)
        if _COPILOT_CLIENT is not None:
            _COPILOT_CLIENT.close()
