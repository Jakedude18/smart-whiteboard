import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import answer_attempt_store as attempts


class TestAnswerAttemptStore(unittest.TestCase):
    def test_records_attempt_count_and_elapsed_time_to_first_correct_answer(self):
        started_at = (datetime.now(timezone.utc) - timedelta(seconds=8)).isoformat()
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(attempts, "ATTEMPT_DIR", Path(directory)):
                incorrect = attempts.append_attempt(
                    worksheet_id="quadratic",
                    worksheet_version="1.0",
                    pdf_fingerprint="fingerprint",
                    problem_id="q1",
                    prompt="Find the range.",
                    answer_key_version="1.0",
                    attempt_id="attempt-1",
                    answer_started_at=started_at,
                    student_work=b"first answer",
                    grade={
                        "verdict": "incorrect",
                        "confidence": 0.94,
                        "recognized_answer": "(-48, infinity)",
                        "work_shown": True,
                        "method": "Read the vertex.",
                        "errors": ["The endpoint should be included."],
                        "partial_assessment": {"endpoint_included": False},
                    },
                )
                correct = attempts.append_attempt(
                    worksheet_id="quadratic",
                    worksheet_version="1.0",
                    pdf_fingerprint="fingerprint",
                    problem_id="q1",
                    prompt="Find the range.",
                    answer_key_version="1.0",
                    attempt_id="attempt-2",
                    answer_started_at=started_at,
                    student_work=b"corrected answer",
                    grade={
                        "verdict": "correct",
                        "confidence": 0.99,
                        "recognized_answer": "[-48, infinity)",
                        "work_shown": True,
                        "method": "Read the vertex.",
                        "errors": [],
                        "partial_assessment": {"endpoint_included": True},
                    },
                )
                loaded = attempts.load_attempt_history(
                    "quadratic", "q1", "fingerprint"
                )

        self.assertEqual(incorrect["attempt_count"], 1)
        self.assertEqual(correct["attempt_count"], 2)
        self.assertEqual(correct["attempts_to_correct"], 2)
        self.assertGreater(correct["elapsed_to_correct_ms"], 0)
        self.assertEqual(correct["attempts"][0]["verdict"], "incorrect")
        self.assertEqual(correct["attempts"][1]["errors"], [])
        self.assertEqual(
            loaded["attempts"][1]["partial_assessment"]["endpoint_included"],
            True,
        )
        self.assertEqual(len(loaded["attempts"][1]["student_work_sha256"]), 64)

    def test_retries_with_same_attempt_id_are_idempotent(self):
        started_at = datetime.now(timezone.utc).isoformat()
        grade = {"verdict": "correct", "confidence": 0.9}
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(attempts, "ATTEMPT_DIR", Path(directory)):
                first = attempts.append_attempt(
                    worksheet_id="quadratic",
                    worksheet_version="1.0",
                    pdf_fingerprint="fingerprint",
                    problem_id="q1",
                    prompt="Find the range.",
                    answer_key_version="1.0",
                    attempt_id="same-attempt",
                    answer_started_at=started_at,
                    student_work=b"work",
                    grade=grade,
                )
                duplicate = attempts.append_attempt(
                    worksheet_id="quadratic",
                    worksheet_version="1.0",
                    pdf_fingerprint="fingerprint",
                    problem_id="q1",
                    prompt="Find the range.",
                    answer_key_version="1.0",
                    attempt_id="same-attempt",
                    answer_started_at=started_at,
                    student_work=b"work",
                    grade=grade,
                )

        self.assertEqual(first["attempt_count"], 1)
        self.assertEqual(duplicate["attempt_count"], 1)
        self.assertEqual(len(duplicate["attempts"]), 1)

    def test_rechecking_same_work_replaces_verdict_without_counting_a_new_attempt(self):
        started_at = datetime.now(timezone.utc).isoformat()
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(attempts, "ATTEMPT_DIR", Path(directory)):
                correct = attempts.append_attempt(
                    worksheet_id="quadratic",
                    worksheet_version="1.0",
                    pdf_fingerprint="fingerprint",
                    problem_id="q1",
                    prompt="Find the range.",
                    answer_key_version="1.0",
                    attempt_id="check-same-work",
                    answer_started_at=started_at,
                    student_work=b"same work",
                    grade={
                        "verdict": "correct",
                        "confidence": 0.9,
                        "recognized_answer": "(-48, infinity)",
                    },
                )
                corrected_review = attempts.append_attempt(
                    worksheet_id="quadratic",
                    worksheet_version="1.0",
                    pdf_fingerprint="fingerprint",
                    problem_id="q1",
                    prompt="Find the range.",
                    answer_key_version="1.0",
                    attempt_id="check-same-work",
                    answer_started_at=started_at,
                    student_work=b"same work",
                    grade={
                        "verdict": "incorrect",
                        "confidence": 0.97,
                        "recognized_answer": "(-48, infinity)",
                        "errors": ["The endpoint should be included."],
                    },
                )

        self.assertEqual(correct["attempt_count"], 1)
        self.assertEqual(corrected_review["attempt_count"], 1)
        self.assertEqual(len(corrected_review["attempts"]), 1)
        self.assertEqual(corrected_review["attempts"][0]["verdict"], "incorrect")
        self.assertEqual(corrected_review["attempts"][0]["confidence"], 0.97)
        self.assertEqual(corrected_review["attempts_to_correct"], None)
        self.assertEqual(corrected_review["first_correct_at"], None)
        self.assertEqual(
            corrected_review["attempts"][0]["errors"],
            ["The endpoint should be included."],
        )


if __name__ == "__main__":
    unittest.main()
