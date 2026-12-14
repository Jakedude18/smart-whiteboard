import base64
import json
import os
import select
import subprocess
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def capture_data():
    image = base64.b64encode(b"\x89PNG\r\n\x1a\nvalid").decode("ascii")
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
                "pen_strokes": [{"stroke_id": "stroke-1", "created_at": now}],
                "student_work_image": {
                    "mime_type": "image/png",
                    "data_url": f"data:image/png;base64,{image}",
                },
            }
        ],
    }


class TestAnswerMcpServer(unittest.TestCase):
    def test_mcp_reads_answers_and_records_a_host_model_verdict_locally(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "rounding-worksheet-answer-capture-v2.json"
            latest_capture = capture_data()
            path.write_text(json.dumps(latest_capture), encoding="utf-8")
            old_capture = capture_data()
            old_capture["extracted_at"] = "2026-12-13T16:00:00.000Z"
            old_capture["questions"][0]["pen_strokes"] = []
            old_path = Path(directory) / "rounding-worksheet-old-answer-capture-v2.json"
            old_path.write_text(json.dumps(old_capture), encoding="utf-8")
            env = os.environ.copy()
            env["RADIUS_ANSWER_CAPTURE_DIR"] = directory
            process = subprocess.Popen(
                [
                    "uv",
                    "run",
                    "--project",
                    str(ROOT),
                    "python",
                    str(ROOT / "answer_mcp_server.py"),
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            )
            self.assertIsNotNone(process.stdin)
            self.assertIsNotNone(process.stdout)

            def request(message):
                process.stdin.write(json.dumps(message) + "\n")
                process.stdin.flush()
                ready, _, _ = select.select([process.stdout], [], [], 15)
                self.assertTrue(ready, "MCP server did not respond in time.")
                return json.loads(process.stdout.readline())

            request(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": {},
                        "clientInfo": {"name": "answer-mcp-test", "version": "1.0.0"},
                    },
                }
            )
            process.stdin.write(
                json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"})
                + "\n"
            )
            process.stdin.flush()
            tools = request({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
            listed = request(
                {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {"name": "list_answer_captures", "arguments": {}},
                }
            )
            image_result = request(
                {
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "tools/call",
                    "params": {
                        "name": "get_answer_image",
                        "arguments": {
                            "worksheet_id": "rounding-worksheet",
                            "problem_id": "rounding-q01",
                        },
                    },
                }
            )
            review_bundle = request(
                {
                    "jsonrpc": "2.0",
                    "id": 8,
                    "method": "tools/call",
                    "params": {
                        "name": "get_answer_review_bundle",
                        "arguments": {
                            "worksheet_id": "rounding-worksheet",
                            "problem_ids": ["rounding-q01"],
                        },
                    },
                }
            )
            rejected_check = request(
                {
                    "jsonrpc": "2.0",
                    "id": 5,
                    "method": "tools/call",
                    "params": {
                        "name": "record_answer_check",
                        "arguments": {
                            "worksheet_id": "rounding-worksheet",
                            "problem_id": "rounding-q01",
                            "instructor_approved": False,
                            "verdict": "correct",
                            "confidence": 0.99,
                            "recognized_answer": "50",
                            "work_shown": True,
                            "method": "Rounded to the nearest ten.",
                            "errors": [],
                            "feedback": "Correct.",
                            "evidence": "The answer is 50.",
                            "partial_assessment": {},
                        },
                    },
                }
            )
            recorded = request(
                {
                    "jsonrpc": "2.0",
                    "id": 6,
                    "method": "tools/call",
                    "params": {
                        "name": "record_answer_check",
                        "arguments": {
                            "worksheet_id": "rounding-worksheet",
                            "problem_id": "rounding-q01",
                            "instructor_approved": True,
                            "verdict": "correct",
                            "confidence": 0.99,
                            "recognized_answer": "50",
                            "work_shown": True,
                            "method": "Rounded to the nearest ten.",
                            "errors": [],
                            "feedback": "Correct.",
                            "evidence": "The answer matches the key.",
                            "partial_assessment": {"rounding": "correct"},
                        },
                    },
                }
            )
            rechecked = request(
                {
                    "jsonrpc": "2.0",
                    "id": 9,
                    "method": "tools/call",
                    "params": {
                        "name": "record_answer_checks",
                        "arguments": {
                            "worksheet_id": "rounding-worksheet",
                            "instructor_approved": True,
                            "checks": [
                                {
                                    "problem_id": "rounding-q01",
                                    "verdict": "correct",
                                    "confidence": 0.99,
                                    "recognized_answer": "49",
                                    "work_shown": True,
                                    "method": "Rounded to the nearest ten.",
                                    "errors": [],
                                    "feedback": "Correct.",
                                    "evidence": "The answer looks right.",
                                    "partial_assessment": {"rounding": "correct"},
                                }
                            ],
                        },
                    },
                }
            )
            history = request(
                {
                    "jsonrpc": "2.0",
                    "id": 7,
                    "method": "tools/call",
                    "params": {
                        "name": "get_answer_attempts",
                        "arguments": {
                            "worksheet_id": "rounding-worksheet",
                            "problem_id": "rounding-q01",
                        },
                    },
                }
            )
            process.stdin.close()
            return_code = process.wait(timeout=15)
            error_output = process.stderr.read()
            process.stdout.close()
            process.stderr.close()
            self.assertEqual(return_code, 0, error_output)

        self.assertEqual(
            {tool["name"] for tool in tools["result"]["tools"]},
            {
                "list_answer_captures",
                "get_answer_question",
                "get_answer_image",
                "get_answer_review_bundle",
                "get_answer_attempts",
                "record_answer_check",
                "record_answer_checks",
            },
        )
        capture_list = json.loads(listed["result"]["content"][0]["text"])
        self.assertEqual(len(capture_list), 1)
        self.assertEqual(capture_list[0]["questions"][0]["answer_key"], "50")
        self.assertEqual(capture_list[0]["questions"][0]["attempt_count"], 0)
        image = image_result["result"]["content"][0]
        self.assertEqual(image["type"], "image")
        self.assertEqual(image["mimeType"], "image/png")
        self.assertEqual(base64.b64decode(image["data"]), b"\x89PNG\r\n\x1a\nvalid")
        bundle_content = review_bundle["result"]["content"]
        self.assertEqual(bundle_content[0]["type"], "text", bundle_content[0])
        self.assertIn("problem_id", bundle_content[0]["text"], bundle_content[0]["text"])
        bundle_question = json.loads(bundle_content[0]["text"])
        self.assertEqual(bundle_question["problem_id"], "rounding-q01")
        self.assertEqual(bundle_question["answer_key"]["text"], "50")
        self.assertEqual(bundle_content[1]["type"], "image")
        self.assertEqual(base64.b64decode(bundle_content[1]["data"]), b"\x89PNG\r\n\x1a\nvalid")
        self.assertTrue(rejected_check["result"]["isError"])
        self.assertIn("instructor asks", rejected_check["result"]["content"][0]["text"])
        self.assertFalse(recorded["result"].get("isError", False))
        recorded_attempt = json.loads(recorded["result"]["content"][0]["text"])
        self.assertEqual(recorded_attempt["attempt"]["verdict"], "correct")
        self.assertFalse(rechecked["result"].get("isError", False))
        rechecked_result = json.loads(rechecked["result"]["content"][0]["text"])
        rechecked_attempt = rechecked_result["checks"][0]
        self.assertEqual(rechecked_attempt["attempt"]["verdict"], "incorrect")
        self.assertIn("answer key '50'", rechecked_attempt["attempt"]["feedback"])
        history_data = json.loads(history["result"]["content"][0]["text"])
        self.assertEqual(history_data["attempt_count"], 1)
        self.assertEqual(history_data["attempts_to_correct"], None)
        self.assertEqual(history_data["attempts"][0]["verdict"], "incorrect", history_data)
        self.assertEqual(
            history_data["attempts"][0]["partial_assessment"]["final_answer_matches_key"],
            False,
        )


if __name__ == "__main__":
    unittest.main()
