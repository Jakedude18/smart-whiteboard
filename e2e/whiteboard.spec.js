import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";

function makePdf(pageCount = 2) {
  const objects = [];
  const pageRefs = Array.from({ length: pageCount }, (_, index) => `${3 + index * 2} 0 R`);
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(`<< /Type /Pages /Kids [${pageRefs.join(" ")}] /Count ${pageCount} >>`);

  for (let index = 0; index < pageCount; index += 1) {
    const pageObject = 3 + index * 2;
    const contentObject = pageObject + 1;
    const pageLabel = index + 1;
    const content = `BT /F1 18 Tf 72 700 Td (Demo worksheet page ${pageLabel}) Tj 0 -36 Td (Solve: 2 + 2 = ____) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${3 + pageCount * 2} 0 R >> >> /Contents ${contentObject} 0 R >>`,
    );
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  }
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(new TextEncoder().encode(pdf).length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = new TextEncoder().encode(pdf).length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(pdf);
}

async function loadDemoPdf(page) {
  await page.goto("/");
  await page.locator("#welcome-pdf-input").setInputFiles({
    name: "synthetic-worksheet.pdf",
    mimeType: "application/pdf",
    buffer: makePdf(),
  });
  await expect(page.locator("#sheet-wrap")).toBeVisible();
  await expect(page.locator("#page-total")).toHaveText("2");
  await expect(page.locator("#page-number")).toHaveText("1");
}

test("opens a local PDF and navigates its pages", async ({ page }) => {
  await loadDemoPdf(page);
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.locator("#page-number")).toHaveText("2");
  await expect(page.getByRole("button", { name: "Next page" })).toBeDisabled();
  await page.getByRole("button", { name: "Previous page" }).click();
  await expect(page.locator("#page-number")).toHaveText("1");
});

test("draws, undoes, redoes, and persists ink locally", async ({ page }) => {
  await loadDemoPdf(page);
  await page.getByRole("button", { name: "Red pencil" }).click();
  await expect(page.locator("#color-input")).toHaveValue("#dc4e5e");
  await page.locator("#stroke-size").evaluate((input) => {
    input.value = "11";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.locator("#stroke-size-output")).toHaveText("11 px");
  const ink = page.locator("#ink-canvas");
  const bounds = await ink.boundingBox();
  expect(bounds).not.toBeNull();
  const start = { x: bounds.x + 120, y: bounds.y + 150 };
  const end = { x: bounds.x + 230, y: bounds.y + 210 };

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 8 });
  await page.mouse.up();

  await expect(page.getByRole("button", { name: "Undo" })).toBeEnabled();
  const inkData = await page.evaluate(() => {
    const keys = Object.keys(localStorage).filter((key) =>
      key.startsWith("radius-whiteboard:document:v2:"),
    );
    return keys.length ? localStorage.getItem(keys[0]) : null;
  });
  expect(inkData).not.toBeNull();
  expect(inkData).toContain('"points"');
  const stored = JSON.parse(inkData);
  expect(stored.pages["1"][0]).toMatchObject({
    tool: "pen",
    color: "#dc4e5e",
    size: 11,
  });

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByRole("button", { name: "Undo" })).toBeDisabled();
  await page.getByRole("button", { name: "Redo" }).click();
  await expect(page.getByRole("button", { name: "Undo" })).toBeEnabled();

  await page.reload();
  await page.locator("#welcome-pdf-input").setInputFiles({
    name: "synthetic-worksheet.pdf",
    mimeType: "application/pdf",
    buffer: makePdf(),
  });
  await expect(page.locator("#sheet-wrap")).toBeVisible();
  await expect(page.locator("#page-hint")).toContainText("1 annotation(s)");
});

test("selects annotation tools and downloads a combined page", async ({ page }) => {
  await loadDemoPdf(page);
  await page.getByRole("button", { name: "Rectangle" }).click();
  await expect(page.locator("#active-tool-label")).toHaveText("Rectangle");
  await page.getByRole("button", { name: "Line" }).click();
  await expect(page.locator("#active-tool-label")).toHaveText("Line");
  await page.locator('[data-tool="pen"]').click();

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export page" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toContain("synthetic-worksheet-page-1.png");
});

test("graphs a function in a user-selected region and persists it", async ({ page }) => {
  await loadDemoPdf(page);
  await page.getByRole("button", { name: "Graph function" }).click();
  await page.locator("#function-expression").fill("x^2");
  await page.getByRole("button", { name: "Place graph" }).click();
  await expect(page.locator("#toast")).toContainText("Drag on the worksheet");

  const ink = page.locator("#ink-canvas");
  const bounds = await ink.boundingBox();
  await page.mouse.move(bounds.x + 100, bounds.y + 120);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 360, bounds.y + 400, { steps: 6 });
  await page.mouse.up();

  await expect(page.locator("#page-hint")).toContainText("1 annotation(s)");
  const saved = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((item) =>
      item.startsWith("radius-whiteboard:document:v2:"),
    );
    return JSON.parse(localStorage.getItem(key));
  });
  expect(saved.pages["1"][0]).toMatchObject({
    tool: "graph",
    expression: "x^2",
    xMin: -10,
    xMax: 10,
    yMin: -10,
    yMax: 10,
  });
});

test("rejects unsupported math expressions instead of evaluating them", async ({ page }) => {
  await loadDemoPdf(page);
  await page.getByRole("button", { name: "Graph function" }).click();
  await page.locator("#function-expression").fill("x = 2");
  await page.getByRole("button", { name: "Place graph" }).click();
  await expect(page.locator("#toast")).toHaveClass(/error/);
  await expect(page.locator("#graph-dialog")).toBeVisible();
});

test("captures and downloads a worksheet region without making a model request", async ({ page }) => {
  const gradingRequests = [];
  page.on("request", (request) => {
    if (/\/api\/grade(?:-mapped)?$/.test(new URL(request.url()).pathname)) {
      gradingRequests.push(request.url());
    }
  });
  await loadDemoPdf(page);
  const ink = page.locator("#ink-canvas");
  const bounds = await ink.boundingBox();
  await page.locator('[data-tool="capture"]').click();
  await page.mouse.move(bounds.x + 90, bounds.y + 100);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 320, bounds.y + 270, { steps: 5 });
  await page.mouse.up();

  await expect(page.locator("#capture-dialog")).toBeVisible();
  await expect(page.locator("#capture-preview")).toHaveAttribute("src", /^data:image\/png/);
  await expect(page.getByRole("button", { name: "Check answer" })).toHaveCount(0);
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download crop" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/work\.png$/);
  expect(gradingRequests).toEqual([]);
});

test("automatically syncs mapped answer strokes without grading them", async ({ page }) => {
  await page.goto("/");
  let apiRequestCount = 0;
  let savedCaptureRequest;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/")) apiRequestCount += 1;
  });
  await page.route("**/api/captures", async (route) => {
    savedCaptureRequest = route.request().postDataJSON();
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        saved: true,
        worksheet_id: "rounding-worksheet",
        question_count: 18,
        filename: "rounding-worksheet-capture-answer-capture-v2.json",
      }),
    });
  });
  await page.getByRole("button", { name: "Load rounding.pdf" }).click();
  await expect(page.locator("#sheet-wrap")).toBeVisible();
  await expect(page.locator("#document-title")).toHaveText("rounding.pdf");
  await expect(page.locator("#review-answer-capture-button")).toBeEnabled();
  await expect(page.getByRole("button", { name: "Extract pen strokes" })).toHaveCount(0);

  const mapping = await page.evaluate(() =>
    fetch("/worksheets/rounding.v1.json").then((response) => response.json()),
  );
  const ink = page.locator("#ink-canvas");
  const bounds = await ink.boundingBox();
  const firstBox = mapping.questions[0].answer_box;
  const firstY = bounds.y + (firstBox.y + firstBox.h / 2) * bounds.height;
  const firstLeft = bounds.x + firstBox.x * bounds.width;
  const firstRight = bounds.x + (firstBox.x + firstBox.w) * bounds.width;
  await page.mouse.move(firstLeft - 4, firstY);
  await page.mouse.down();
  await page.mouse.move(firstRight + 4, firstY, { steps: 3 });
  await page.mouse.up();

  await page.locator('[data-tool="highlighter"]').click();
  await page.mouse.move(firstLeft + 5, firstY - 2);
  await page.mouse.down();
  await page.mouse.move(firstLeft + 12, firstY - 2, { steps: 2 });
  await page.mouse.up();

  const secondBox = mapping.questions[1].answer_box;
  const secondX = bounds.x + (secondBox.x + secondBox.w / 2) * bounds.width;
  const secondY = bounds.y + (secondBox.y + secondBox.h / 2) * bounds.height;
  await page.locator('[data-tool="pen"]').click();
  await page.mouse.move(secondX - 4, secondY);
  await page.mouse.down();
  await page.mouse.move(secondX + 4, secondY, { steps: 2 });
  await page.mouse.up();

  await expect.poll(() => savedCaptureRequest?.questions?.[1]?.pen_strokes?.length || 0).toBe(1);
  await page.locator("#review-answer-capture-button").click();
  await expect(page.locator("#extraction-dialog")).toBeVisible();
  await expect(page.locator("#extraction-results tbody tr").nth(0).locator("td").nth(2)).toHaveText("1");
  await expect(page.locator("#extraction-results tbody tr").nth(1).locator("td").nth(2)).toHaveText("1");
  await expect(page.locator("#extraction-results tbody tr").nth(2).locator("td").nth(2)).toHaveText("0");
  await expect(page.locator("#extraction-result")).toContainText("automatically saved to written-answers");
  expect(apiRequestCount).toBeGreaterThan(0);
  expect(savedCaptureRequest).toMatchObject({
    worksheet_id: "rounding-worksheet",
    schema_version: 2,
    questions: expect.any(Array),
  });

  const savedCapture = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((item) =>
      item.startsWith("radius-whiteboard:answer-capture:v2:"),
    );
    return JSON.parse(localStorage.getItem(key));
  });
  expect(savedCapture).toMatchObject({
    format: "org.mathnasium.radius.whiteboard.answer-capture",
    schema_version: 2,
    stroke_coordinate_space: "normalized-answer-box-top-left",
  });
  expect(savedCapture.questions[0].student_work_image.data_url).toMatch(/^data:image\/png;base64,/);
  expect(savedCapture.questions[0].pen_strokes[0]).toMatchObject({
    coordinate_space: "normalized-answer-box-top-left",
    width_px: 5,
  });
  for (const segment of savedCapture.questions[0].pen_strokes[0].path_segments) {
    for (const point of segment.points) {
      expect(point.x).toBeGreaterThanOrEqual(0);
      expect(point.x).toBeLessThanOrEqual(1);
      expect(point.y).toBeGreaterThanOrEqual(0);
      expect(point.y).toBeLessThanOrEqual(1);
    }
  }

  const downloadPromise = page.waitForEvent("download");
  await page.locator("#extraction-download").click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("rounding-worksheet-answer-capture-v2.json");
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const exported = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  expect(exported.worksheet_id).toBe("rounding-worksheet");
  expect(exported.questions).toHaveLength(18);
  expect(exported.questions[0].pen_strokes).toHaveLength(1);
  expect(exported.questions[0].pen_strokes[0].path_segments).toHaveLength(1);
  expect(exported.questions[0].pen_strokes[0].path_segments[0].points[0].x).toBeLessThan(0.01);
  expect(exported.questions[0].pen_strokes[0].path_segments[0].points.at(-1).x).toBeGreaterThan(0.99);
  expect(exported.questions[1].pen_strokes[0].path_segments[0].points.length).toBeGreaterThanOrEqual(2);

  await expect(page.locator("#extraction-results tbody tr").first().getByRole("button")).toHaveCount(0);
  await page.locator("#extraction-close-results").click();
  const requestsBeforeUndo = apiRequestCount;
  await page.locator("#undo-button").click();
  await expect.poll(() => apiRequestCount).toBeGreaterThan(requestsBeforeUndo);
  await expect.poll(() => savedCaptureRequest?.questions?.[1]?.pen_strokes?.length ?? -1).toBe(0);
});

test("captures and checks mapped answers across PDF pages", async ({ page }) => {
  await page.goto("/");
  await page.route("**/worksheets/rounding.pdf", async (route) => {
    await route.fulfill({
      contentType: "application/pdf",
      body: makePdf(2),
    });
  });
  await page.route("**/worksheets/rounding.v1.json", async (route) => {
    const response = await route.fetch();
    const mapping = await response.json();
    mapping.page_count = 2;
    mapping.questions = mapping.questions.slice(0, 2);
    mapping.questions[1].answer_box.page = 2;
    await route.fulfill({ json: mapping });
  });

  let savedCaptureRequest;
  let checkedRequest;
  await page.route("**/api/captures", async (route) => {
    savedCaptureRequest = route.request().postDataJSON();
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        saved: true,
        worksheet_id: "rounding-worksheet",
        question_count: 2,
        filename: "rounding-worksheet-capture.json",
      }),
    });
  });
  await page.route("**/api/attempts**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ attempt_histories: [] }),
    });
  });
  await page.route("**/api/check-work", async (route) => {
    checkedRequest = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        status: "complete",
        checked: 2,
        total: 2,
        verdict_counts: { correct: 2, incorrect: 0, uncertain: 0 },
      }),
    });
  });

  await page.getByRole("button", { name: "Load rounding.pdf" }).click();
  await expect(page.locator("#page-total")).toHaveText("2");
  const mapping = await page.evaluate(() =>
    fetch("/worksheets/rounding.v1.json").then((response) => response.json()),
  );
  const ink = page.locator("#ink-canvas");
  const firstBounds = await ink.boundingBox();
  const firstBox = mapping.questions[0].answer_box;
  const firstX = firstBounds.x + (firstBox.x + firstBox.w / 2) * firstBounds.width;
  const firstY = firstBounds.y + (firstBox.y + firstBox.h / 2) * firstBounds.height;
  await page.mouse.move(firstX - 5, firstY);
  await page.mouse.down();
  await page.mouse.move(firstX + 5, firstY, { steps: 2 });
  await page.mouse.up();

  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.locator("#page-number")).toHaveText("2");
  const secondBounds = await ink.boundingBox();
  const secondBox = mapping.questions[1].answer_box;
  const secondX = secondBounds.x + (secondBox.x + secondBox.w / 2) * secondBounds.width;
  const secondY = secondBounds.y + (secondBox.y + secondBox.h / 2) * secondBounds.height;
  await page.mouse.move(secondX - 5, secondY);
  await page.mouse.down();
  await page.mouse.move(secondX + 5, secondY, { steps: 2 });
  await page.mouse.up();
  await expect.poll(() => savedCaptureRequest?.questions?.[1]?.pen_strokes?.length || 0).toBe(1);
  expect(savedCaptureRequest.questions[0].source_region.page_number).toBe(1);
  expect(savedCaptureRequest.questions[1].source_region.page_number).toBe(2);
  expect(savedCaptureRequest.questions[0].pen_strokes).toHaveLength(1);

  await page.getByRole("button", { name: "Check work with Copilot" }).click();
  await expect(page.locator("#toast")).toContainText("Copilot checked 2 of 2 answers");
  expect(checkedRequest).toEqual({
    worksheet_id: "rounding-worksheet",
    instructor_approved: true,
  });
});

test("Check work with Copilot records a local MCP verdict without typing", async ({ page }) => {
  await page.goto("/");
  let savedCaptureRequest;
  let recordedHistory = null;
  let reviewVerdict = "correct";
  const checkWorkRequests = [];
  const gradingRequests = [];
  page.on("request", (request) => {
    if (/\/api\/grade(?:-mapped)?$/.test(new URL(request.url()).pathname)) {
      gradingRequests.push(request.url());
    }
  });
  await page.route("**/api/attempts**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        attempt_histories: recordedHistory ? [recordedHistory] : [],
      }),
    });
  });
  await page.route("**/api/captures", async (route) => {
    savedCaptureRequest = route.request().postDataJSON();
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        saved: true,
        worksheet_id: "rounding-worksheet",
        question_count: 18,
        filename: "rounding-worksheet-capture-answer-capture-v2.json",
      }),
    });
  });
  await page.route("**/api/check-work", async (route) => {
    checkWorkRequests.push(route.request().postDataJSON());
    const workHash = createHash("sha256")
      .update(
        Buffer.from(
          savedCaptureRequest.questions[0].student_work_image.data_url.split(",")[1],
          "base64",
        ),
      )
      .digest("hex");
    recordedHistory = {
      problem_id: "rounding-q01",
      attempt_count: 1,
      attempts_to_correct: 1,
      elapsed_to_correct_ms: 2500,
      attempts: [
        {
          attempt_number: 1,
          verdict: reviewVerdict,
          student_work_sha256: workHash,
          attempted_at: new Date().toISOString(),
        },
      ],
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        status: "complete",
        checked: 1,
        total: 1,
        verdict_counts: {
          correct: Number(reviewVerdict === "correct"),
          incorrect: Number(reviewVerdict === "incorrect"),
          uncertain: Number(reviewVerdict === "uncertain"),
        },
      }),
    });
  });
  await page.getByRole("button", { name: "Load rounding.pdf" }).click();
  await expect(page.locator("#sheet-wrap")).toBeVisible();
  await expect(page.locator("#document-title")).toHaveText("rounding.pdf");

  const mapping = await page.evaluate(() =>
    fetch("/worksheets/rounding.v1.json").then((response) => response.json()),
  );
  expect(mapping.questions).toHaveLength(18);
  expect(mapping.questions[0].answer_key).toBe("50");

  const ink = page.locator("#ink-canvas");
  const bounds = await ink.boundingBox();
  const box = mapping.questions[0].answer_box;
  const x = bounds.x + (box.x + box.w / 2) * bounds.width;
  const y = bounds.y + (box.y + box.h / 2) * bounds.height;
  await page.mouse.move(x - 5, y);
  await page.mouse.down();
  await page.mouse.move(x + 5, y, { steps: 2 });
  await page.mouse.up();

  await expect.poll(() => savedCaptureRequest?.questions?.[0]?.pen_strokes?.length || 0).toBe(1);
  expect(savedCaptureRequest.worksheet_id).toBe("rounding-worksheet");
  expect(savedCaptureRequest.questions).toHaveLength(18);
  expect(savedCaptureRequest.questions.slice(1).every((question) => question.pen_strokes.length === 0)).toBe(true);
  await page.getByRole("button", { name: "Check work with Copilot" }).click();
  await expect(page.locator("#toast")).toContainText("Copilot checked 1 of 1 answers");
  expect(checkWorkRequests).toEqual([
    {
      worksheet_id: "rounding-worksheet",
      instructor_approved: true,
    },
  ]);
  await expect
    .poll(() =>
      ink.evaluate((canvas) => JSON.parse(canvas.dataset.correctAnswers || "[]")),
    )
    .toContain("rounding-q01");
  reviewVerdict = "incorrect";
  await page.getByRole("button", { name: "Check work with Copilot" }).click();
  await expect(page.locator("#toast")).toContainText("1 incorrect");
  await expect
    .poll(() =>
      ink.evaluate((canvas) => JSON.parse(canvas.dataset.correctAnswers || "[]")),
    )
    .not.toContain("rounding-q01");
  await page.locator("#review-answer-capture-button").click();
  await expect(page.locator("#extraction-results tbody tr")).toHaveCount(18);
  await expect(page.locator("#extraction-results tbody tr").nth(1).locator("td").nth(3)).toHaveText("110");
  await expect(page.locator("#extraction-results tbody tr").nth(0).locator("td").nth(4)).toHaveText("1");
  await expect(page.locator("#extraction-results tbody tr").nth(0).locator("td").nth(5)).toHaveText("2.5 s");
  expect(gradingRequests).toEqual([]);
});

test("hides the Change and Vertex of a Quadratic quick-load buttons", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Load change.png" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Load vertex_of_quadratic.pdf" })).toHaveCount(0);
});

test("loads Reasoning in Groups and captures its four mapped answer areas", async ({ page }) => {
  await page.goto("/");
  let savedCaptureRequest;
  await page.route("**/api/attempts**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ attempt_histories: [] }),
    });
  });
  await page.route("**/api/captures", async (route) => {
    savedCaptureRequest = route.request().postDataJSON();
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        saved: true,
        worksheet_id: "reasoning-in-groups-worksheet",
        question_count: 4,
        filename: "reasoning-in-groups-worksheet-capture-answer-capture-v2.json",
      }),
    });
  });
  await page.getByRole("button", { name: "Load Reasoning in Groups.pdf" }).click();
  await expect(page.locator("#sheet-wrap")).toBeVisible();
  await expect(page.locator("#document-title")).toHaveText("Reasoning_in_groups.pdf");

  const mapping = await page.evaluate(() =>
    fetch("/worksheets/reasoning_in_groups.v1.json").then((response) => response.json()),
  );
  expect(mapping.questions).toHaveLength(4);
  expect(mapping.questions.map((question) => question.answer_key)).toEqual([
    "6 cookies (2 groups of 3)",
    "4 milk cartons (12 cookies make 4 groups of 3)",
    "9 cookies (3 groups of 3)",
    "5 milk cartons (15 cookies make 5 groups of 3)",
  ]);

  const bounds = await page.locator("#ink-canvas").boundingBox();
  const box = mapping.questions[0].answer_box;
  const x = bounds.x + (box.x + box.w / 2) * bounds.width;
  const y = bounds.y + (box.y + box.h / 2) * bounds.height;
  await page.mouse.move(x - 5, y);
  await page.mouse.down();
  await page.mouse.move(x + 5, y, { steps: 2 });
  await page.mouse.up();

  await expect.poll(() => savedCaptureRequest?.questions?.[0]?.pen_strokes?.length || 0).toBe(1);
  expect(savedCaptureRequest.worksheet_id).toBe("reasoning-in-groups-worksheet");
  expect(savedCaptureRequest.questions).toHaveLength(4);
  expect(savedCaptureRequest.questions[0].answer_key.text).toBe("6 cookies (2 groups of 3)");
  expect(savedCaptureRequest.questions.slice(1).every((question) => question.pen_strokes.length === 0)).toBe(true);
});
