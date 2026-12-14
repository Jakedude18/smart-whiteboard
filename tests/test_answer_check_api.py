import base64
import hashlib
import json
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from http.client import HTTPConnection
from http.server import HTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import answer_check_api as api
import answer_attempt_store as attempts
import answer_capture_store as store


def valid_capture(include_work=False):
    image_bytes = b"\x89PNG\r\n\x1a\nvalid"
    image = base64.b64encode(image_bytes).decode("ascii")
    now = datetime.now(timezone.utc).isoformat()
    return {
        "format": "org.mathnasium.radius.whiteboard.answer-capture",
        "schema_version": 2,
        "worksheet_id": "rounding-worksheet",
        "worksheet_version": "1.0",
        "source_pdf": "rounding.pdf",
        "page_number": 1,
        "pdf_fingerprint": "fingerprint",
        "stroke_coordinate_space": "normalized-answer-box-top-left",
        "image_encoding": "data-url",
        "extracted_at": now,
        "questions": [
            {
                "problem_id": "rounding-q01",
                "prompt": "Round 53 to the nearest ten.",
                "answer_key": {"text": "50", "version": "1.0"},
                "source_region": {},
                "pen_strokes": (
                    [{"stroke_id": "stroke-1", "created_at": now}]
                    if include_work
                    else []
                ),
                "student_work_image": {
                    "mime_type": "image/png",
                    "data_url": f"data:image/png;base64,{image}",
                },
            }
        ],
    }


class TestLocalAnswerCaptureApi(unittest.TestCase):
    def setUp(self):
        self.server = HTTPServer(("127.0.0.1", 0), api.LocalAnswerCaptureHandler)
        self.thread = threading.Thread(target=self.server.serve_forever)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def request(self, method, path, body=None, headers=None):
        connection = HTTPConnection("127.0.0.1", self.server.server_port)
        encoded = json.dumps(body) if body is not None else None
        request_headers = {"Content-Type": "application/json"} if body is not None else {}
        request_headers.update(headers or {})
        connection.request(method, path, body=encoded, headers=request_headers)
        response = connection.getresponse()
        payload = json.loads(response.read()) if response.status != 204 else None
        connection.close()
        return response.status, payload

    def test_health_reports_explicit_copilot_checks_and_no_vertex_calls(self):
        status, health = self.request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(health["on_demand_copilot_checks_enabled"])
        self.assertTrue(health["persistent_copilot_acp_enabled"])
        self.assertFalse(health["vertex_calls_enabled"])

        for path in ("/api/grade", "/api/grade-mapped"):
            status, payload = self.request("POST", path, {})
            self.assertEqual(status, 404)
            self.assertEqual(payload["error"], "Not found.")

    def test_copilot_check_requires_explicit_same_origin_request_and_uses_only_radius_tools(self):
        capture = valid_capture(include_work=True)
        work_bytes = base64.b64decode(
            capture["questions"][0]["student_work_image"]["data_url"].split(",", 1)[1]
        )
        history = {
            "problem_id": "rounding-q01",
            "attempts": [
                {
                    "verdict": "correct",
                    "student_work_sha256": hashlib.sha256(work_bytes).hexdigest(),
                }
            ],
        }
        request_body = {
            "worksheet_id": "rounding-worksheet",
            "instructor_approved": True,
        }
        client = unittest.mock.Mock()
        with patch.object(api, "load_capture", return_value=capture):
            with patch.object(api, "_get_copilot_client", return_value=client):
                with patch.object(api, "list_attempt_histories", return_value=[history]):
                    status, payload = self.request(
                        "POST",
                        "/api/check-work",
                        {**request_body, "instructor_approved": False},
                        {"Origin": "http://127.0.0.1:5173"},
                    )
                    self.assertEqual(status, 400)
                    client.run_prompt.assert_not_called()

                    status, payload = self.request(
                        "POST",
                        "/api/check-work",
                        request_body,
                        {"Origin": "http://127.0.0.1:5173"},
                    )

        self.assertEqual(status, 200)
        self.assertEqual(payload["status"], "complete")
        self.assertEqual(payload["checked"], 1)
        self.assertEqual(payload["verdict_counts"]["correct"], 1)
        prompt = client.run_prompt.call_args.args[0]
        self.assertIn("rounding-worksheet", prompt)
        self.assertIn("record_answer_checks exactly once", prompt)
        self.assertIn("answer key", prompt)
        self.assertIn("recognized_answer", prompt)

    def test_persistent_acp_process_reuses_runtime_and_closes_each_fresh_session(self):
        fake_server = """
import json
import sys
session_number = 0
for line in sys.stdin:
    request = json.loads(line)
    method = request["method"]
    if method == "initialize":
        result = {"protocolVersion": 1}
    elif method == "session/new":
        session_number += 1
        result = {"sessionId": f"test-session-{session_number}"}
    elif method == "session/prompt":
        result = {"stopReason": "end_turn"}
    elif method == "session/close":
        result = {}
    else:
        result = {}
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
"""
        client = api.CopilotACPClient(
            [sys.executable, "-u", "-c", fake_server], ROOT
        )
        try:
            process_id = client._process.pid
            client.run_prompt("first answer check")
            client.run_prompt("second answer check")
            self.assertEqual(client._process.pid, process_id)
        finally:
            client.close()

    def test_persistent_acp_command_limits_tools_and_uses_local_radius_mcp(self):
        with patch.object(api.shutil, "which", side_effect=["/usr/bin/copilot", "/usr/bin/uv"]):
            command = api._copilot_client_command()

        self.assertIn("--acp", command)
        self.assertNotIn("--allow-all-tools", command)
        self.assertEqual(command.count("--allow-tool"), 2)
        self.assertEqual(
            command[command.index("--available-tools") + 1 : command.index("--allow-tool")],
            [
                "radius-answers-get_answer_review_bundle",
                "radius-answers-record_answer_checks",
            ],
        )
        config = json.loads(command[command.index("--additional-mcp-config") + 1])
        self.assertEqual(
            config["mcpServers"]["radius-answers"]["args"][-1],
            str(ROOT / "answer_mcp_server.py"),
        )

    def test_copilot_check_rejects_cross_origin_and_missing_instructor_approval(self):
        with patch.object(api, "check_work_with_copilot") as check:
            status, _ = self.request(
                "POST",
                "/api/check-work",
                {"worksheet_id": "rounding-worksheet", "instructor_approved": True},
            )
            self.assertEqual(status, 403)

            status, _ = self.request(
                "POST",
                "/api/check-work",
                {"worksheet_id": "rounding-worksheet", "instructor_approved": False},
                {"Origin": "http://127.0.0.1:5173"},
            )
            self.assertEqual(status, 400)
            check.assert_not_called()

    def test_capture_endpoint_saves_to_local_answer_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(store, "CAPTURE_DIR", Path(directory)):
                status, payload = self.request("POST", "/api/captures", valid_capture())

            self.assertEqual(status, 201)
            self.assertTrue(payload["saved"])
            self.assertEqual(payload["worksheet_id"], "rounding-worksheet")
            self.assertTrue(payload["filename"].endswith("-answer-capture-v2.json"))

    def test_attempt_endpoint_returns_mcp_recorded_history(self):
        grade = {
            "verdict": "correct",
            "confidence": 0.99,
            "recognized_answer": "50",
            "work_shown": True,
            "method": "Rounded to the nearest ten.",
            "errors": [],
            "feedback": "Correct.",
            "evidence": "The written answer is 50.",
            "partial_assessment": {"rounding": "correct"},
        }
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(attempts, "ATTEMPT_DIR", Path(directory)):
                attempts.append_attempt(
                    worksheet_id="rounding-worksheet",
                    worksheet_version="1.0",
                    pdf_fingerprint="fingerprint",
                    problem_id="rounding-q01",
                    prompt="Round 53 to the nearest ten.",
                    answer_key_version="1.0",
                    attempt_id="check-test-answer",
                    answer_started_at=datetime.now(timezone.utc).isoformat(),
                    student_work=b"test image",
                    grade=grade,
                )
                status, payload = self.request(
                    "GET",
                    "/api/attempts?worksheet_id=rounding-worksheet"
                    "&pdf_fingerprint=fingerprint",
                )

        self.assertEqual(status, 200)
        history = payload["attempt_histories"][0]
        self.assertEqual(history["attempt_count"], 1)
        self.assertEqual(history["attempts"][0]["verdict"], "correct")
        self.assertEqual(
            history["attempts"][0]["partial_assessment"]["rounding"],
            "correct",
        )


if __name__ == "__main__":
    unittest.main()
