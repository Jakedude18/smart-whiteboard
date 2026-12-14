import base64
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import answer_capture_store as store


def valid_capture():
    image = base64.b64encode(b"\x89PNG\r\n\x1a\nvalid").decode("ascii")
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
        "extracted_at": "2026-12-13T15:00:00.000Z",
        "questions": [
            {
                "problem_id": "rounding-q01",
                "prompt": "Round 53 to the nearest ten.",
                "answer_key": {"text": "50", "version": "1.0"},
                "source_region": {},
                "pen_strokes": [],
                "student_work_image": {
                    "mime_type": "image/png",
                    "data_url": f"data:image/png;base64,{image}",
                },
            }
        ],
    }


class TestAnswerCaptureStore(unittest.TestCase):
    def test_saves_and_reads_capture_without_manual_export(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(store, "CAPTURE_DIR", Path(directory)):
                saved = store.save_capture(valid_capture())
                self.assertEqual(saved["worksheet_id"], "rounding-worksheet")
                self.assertEqual(saved["question_count"], 1)
                self.assertEqual(
                    store.load_question("rounding-worksheet", "rounding-q01")[
                        "answer_key"
                    ]["text"],
                    "50",
                )
                self.assertEqual(len(store.list_captures()), 1)
                store.save_capture(valid_capture())
                self.assertEqual(len(store.list_captures()), 2)

    def test_rejects_unsafe_ids_and_invalid_answer_images(self):
        capture = valid_capture()
        capture["worksheet_id"] = "../outside"
        with self.assertRaisesRegex(store.CaptureError, "worksheet_id"):
            store.validate_capture(capture)

        capture = valid_capture()
        capture["questions"][0]["student_work_image"]["data_url"] = (
            "data:image/png;base64,bm90LWFuLWltYWdl"
        )
        with self.assertRaisesRegex(store.CaptureError, "PNG signature"):
            store.validate_capture(capture)

    def test_rejects_duplicate_problem_ids(self):
        capture = valid_capture()
        capture["questions"].append(dict(capture["questions"][0]))
        with self.assertRaisesRegex(store.CaptureError, "Duplicate problem_id"):
            store.validate_capture(capture)


if __name__ == "__main__":
    unittest.main()
