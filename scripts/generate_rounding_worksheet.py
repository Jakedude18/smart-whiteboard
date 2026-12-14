import json
import shutil
from pathlib import Path

from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
SOURCE_WORKSHEETS = ROOT.parent / "worksheets"
OUTPUT = ROOT / "public" / "worksheets"
ROUNDING_COORDINATES = [
    (125, 143), (289, 143), (437, 143),
    (125, 244), (289, 244), (437, 244),
    (125, 345), (289, 345), (430, 345),
    (132, 445), (289, 445), (437, 445),
    (125, 546), (282, 546), (437, 546),
    (125, 647), (289, 647), (437, 647),
]
ROUNDING_PROBLEMS = [
    (53, 50), (105, 110), (765, 770),
    (75, 80), (123, 120), (912, 910),
    (19, 20), (133, 130), (84, 80),
    (108, 110), (476, 480), (142, 140),
    (96, 100), (52, 50), (175, 180),
    (22, 20), (101, 100), (405, 410),
]
CHANGE_PROBLEMS = [
    ("How much change from $4.00 for a $2.81 purchase?", "$1.19"),
    ("How much change from $10.00 for a $4.59 purchase?", "$5.41"),
    ("How much change from $7.00 for a $3.14 purchase?", "$3.86"),
    ("How much change from $8.00 for a $5.73 purchase?", "$2.27"),
    ("How much change from $10.00 for a $8.05 purchase?", "$1.95"),
    ("How much change from $5.00 for a $1.68 purchase?", "$3.32"),
    ("How much change from $9.00 for a $6.20 purchase?", "$2.80"),
    ("How much change from $15.00 for a $9.46 purchase?", "$5.54"),
    ("How much change from $3.00 for a $0.37 purchase?", "$2.63"),
    ("How much change from $20.00 for a $7.92 purchase?", "$12.08"),
]
VERTEX_QUADRATIC_QUESTIONS = [
    ("vertex-q01-domain", "Determine the domain of f(x) = x^2 + 14x + 1.", "(-∞, ∞)", (620, 320, 300, 58)),
    ("vertex-q01-range", "Determine the range of f(x) = x^2 + 14x + 1.", "[-48, ∞)", (620, 430, 300, 58)),
    ("vertex-q01-increase", "Determine where f(x) = x^2 + 14x + 1 is increasing.", "(-7, ∞)", (840, 498, 215, 58)),
    ("vertex-q01-decrease", "Determine where f(x) = x^2 + 14x + 1 is decreasing.", "(-∞, -7)", (840, 565, 215, 58)),
    ("vertex-q02-domain", "Determine the domain of f(x) = -4(x - 5)^2 + 7.", "(-∞, ∞)", (620, 886, 300, 58)),
    ("vertex-q02-range", "Determine the range of f(x) = -4(x - 5)^2 + 7.", "(-∞, 7]", (620, 996, 300, 58)),
    ("vertex-q02-increase", "Determine where f(x) = -4(x - 5)^2 + 7 is increasing.", "(-∞, 5)", (840, 1064, 215, 58)),
    ("vertex-q02-decrease", "Determine where f(x) = -4(x - 5)^2 + 7 is decreasing.", "(5, ∞)", (840, 1131, 215, 58)),
]


def answer_box(x, y, width, height, image_width, image_height):
    return {
        "page": 1,
        "x": x / image_width,
        "y": y / image_height,
        "w": width / image_width,
        "h": height / image_height,
    }


def build_rounding_map():
    questions = []
    for index, ((number, rounded), (line_x, line_y)) in enumerate(
        zip(ROUNDING_PROBLEMS, ROUNDING_COORDINATES),
        start=1,
    ):
        questions.append(
            {
                "problem_id": f"rounding-q{index:02d}",
                "prompt": f"Round {number} to the nearest ten.",
                "answer_key": str(rounded),
                "answer_box": answer_box(
                    line_x - 6, line_y - 29, 53, 34, 594, 770
                ),
            }
        )
    return questions


def build_change_map(image_width, image_height):
    open_answer_regions = [
        (96, 110, 82, 32),
        (96, 190, 82, 32),
        (96, 269, 82, 32),
        (96, 349, 82, 32),
    ]
    table_answer_regions = [
        (374, 463, 130, 35),
        (374, 501, 130, 35),
        (374, 539, 130, 35),
        (374, 577, 130, 35),
        (374, 615, 130, 35),
        (374, 653, 130, 35),
    ]
    questions = []
    for index, (prompt, answer) in enumerate(CHANGE_PROBLEMS):
        x, y, width, height = (
            open_answer_regions[index]
            if index < 4
            else table_answer_regions[index - 4]
        )
        questions.append(
            {
                "problem_id": f"change-q{index + 1:02d}",
                "prompt": prompt,
                "answer_key": answer,
                "answer_box": answer_box(x, y, width, height, image_width, image_height),
            }
        )
    return questions


def build_vertex_quadratic_map(image_width, image_height):
    return [
        {
            "problem_id": problem_id,
            "prompt": prompt,
            "answer_key": answer,
            "answer_box": answer_box(*region, image_width, image_height),
        }
        for problem_id, prompt, answer, region in VERTEX_QUADRATIC_QUESTIONS
    ]


def generate_vertex_quadratic_assets():
    vertex_quadratic_pdf = SOURCE_WORKSHEETS / "vertex_of_quadratic.pdf"
    if not vertex_quadratic_pdf.is_file():
        raise FileNotFoundError(f"Example worksheet not found: {vertex_quadratic_pdf}")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(vertex_quadratic_pdf, OUTPUT / "vertex_of_quadratic.pdf")
    (OUTPUT / "vertex_of_quadratic.v1.json").write_text(
        json.dumps(
            {
                "worksheet_id": "vertex-quadratic-worksheet",
                "version": "1.0",
                "title": "The Vertex of a Quadratic Practice",
                "source_pdf": "vertex_of_quadratic.pdf",
                "page_count": 1,
                "questions": build_vertex_quadratic_map(1184, 1534),
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )


def main():
    rounding_pdf = SOURCE_WORKSHEETS / "rounding.pdf"
    change_image = SOURCE_WORKSHEETS / "change.png"
    if not rounding_pdf.is_file():
        raise FileNotFoundError(f"Example worksheet not found: {rounding_pdf}")
    if not change_image.is_file():
        raise FileNotFoundError(f"Example worksheet not found: {change_image}")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(rounding_pdf, OUTPUT / "rounding.pdf")
    shutil.copyfile(change_image, OUTPUT / "change.png")
    with Image.open(change_image) as image:
        image_width, image_height = image.size
        image.convert("RGB").save(OUTPUT / "change.pdf", "PDF", resolution=72.0)

    (OUTPUT / "rounding.v1.json").write_text(
        json.dumps(
            {
                "worksheet_id": "rounding-worksheet",
                "version": "1.0",
                "title": "Rounding to the Nearest Ten",
                "source_pdf": "rounding.pdf",
                "page_count": 1,
                "questions": build_rounding_map(),
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    (OUTPUT / "change.v1.json").write_text(
        json.dumps(
            {
                "worksheet_id": "change-worksheet",
                "version": "1.0",
                "title": "Making Change from Multiples of One Dollar",
                "source_image": "change.png",
                "page_count": 1,
                "questions": build_change_map(image_width, image_height),
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    generate_vertex_quadratic_assets()
    print(f"Copied {rounding_pdf} to {OUTPUT / 'rounding.pdf'}")
    print(f"Converted {change_image} to {OUTPUT / 'change.pdf'}")
    print(f"Wrote worksheet maps in {OUTPUT}")


if __name__ == "__main__":
    main()
