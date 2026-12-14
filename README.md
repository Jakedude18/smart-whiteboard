# Local PDF whiteboard

A browser-based whiteboard for trying worksheet PDFs locally. It supports pen,
highlighter, eraser, line, and rectangle tools; page navigation; zoom;
undo/redo; local annotation recovery; PNG page export; JSON annotation export;
safe function graphing; and selected-region capture.

The PDF is rendered in the browser and is never uploaded. Annotations are saved
in this browser's local storage under the PDF's document fingerprint. Clearing
browser site data removes them.

## Local model-ready answer captures

The bundled worksheets have versioned answer maps in
`public/worksheets/rounding.v1.json`, `public/worksheets/change.v1.json`, and
`public/worksheets/vertex_of_quadratic.v1.json`, and
`public/worksheets/reasoning_in_groups.v1.json`. They cover 18 answer boxes in
`worksheets/rounding.pdf`, 10 in `worksheets/change.png`, 8 in
`worksheets/vertex_of_quadratic.pdf`, and 4 in `worksheets/Reasoning_in_groups.pdf`.

After you pause writing on a mapped worksheet, the board creates a version 2
`org.mathnasium.radius.whiteboard.answer-capture` bundle. Each question includes
its stable ID, prompt, answer key and version, clipped vector pen paths in
`normalized-answer-box-top-left` coordinates, and a high-resolution PNG of the
answer box composited with the student's marks. The JSON contract is defined in
`schemas/answer-capture-v2.schema.json`.

Captures are stored in browser localStorage at
`radius-whiteboard:answer-capture:v2:<pdf-fingerprint>` and, when the local API
is running, in `written-answers/` on this device. The API saves captures and
serves attempt history. It has no Gemini or Vertex endpoint; Copilot is
launched only when the instructor clicks **Check work with Copilot**.

## Instructor-prompted MCP answer review

The local MCP server exposes tools for listing captures, reading individual
questions/images, retrieving attempt history, and recording verdicts. For
**Check work with Copilot**, a one-shot Copilot CLI prompt fetches all checked
questions and their images in one bundled MCP call, then records verdicts and
partial assessments together in one batch. Numeric final answers are checked
against the saved answer key before a correct verdict can be recorded. Only the
bundled-read and batch-recording `radius-answers` MCP tools are available to
that run. No Gemini, Vertex AI, or ADC is used.

No chat prompt is needed for routine answer checking. Use the button after the
student has finished; it checks every mapped question with captured pen work
across all mapped PDF pages, regardless of the currently displayed page.
Copilot CLI must be installed, logged in, and available on the API process PATH.
The API starts its own local Radius MCP
server for answer checks, so it does not depend on MCP registration in another
Copilot session.

The local API keeps one Copilot ACP process and the Radius MCP connection open
between checks, while starting and closing a fresh review session for each
button click. This avoids repeatedly booting the CLI without carrying prior
student answers into the next review. Model inference still takes time.

The whiteboard polls local attempt history and draws a green check beside an
answer only when the latest recorded verdict matches the current answer image
and confidence is at least 80%. Lower-confidence checks are recorded as
uncertain. Attempts, timestamps, elapsed time to the first correct answer, and
partial assessments are stored in `written-answers/attempt-history/` using
`schemas/answer-attempt-history-v1.schema.json`. These are review aids, not
official grades.

### Run the whiteboard and local API

Requires Node.js/npm, Python 3.11+, and `uv`:

```bash
cd local-whiteboard
npm install
npm run api
```

In another terminal:

```bash
cd local-whiteboard
npm run dev
```

Open the localhost URL printed by Vite (by default
`http://127.0.0.1:5173`). Click **Open PDF** or **Choose a PDF**, then select a
worksheet from disk. Or select **Load rounding.pdf** or
**Load Reasoning in Groups.pdf** to open a built-in worksheet. The Change
and Vertex of a Quadratic worksheet files remain available under
`public/worksheets/` but their quick-load buttons are temporarily hidden.

On a mapped worksheet, click **Check work with Copilot** to assess all answer
areas containing pen strokes. The board saves the latest capture first, starts
Copilot CLI through the local API, and refreshes check marks and attempt history
when the review finishes. This is instructor-triggered, not automatic.

### Register the MCP server with Copilot CLI

From `local-whiteboard`, configure the project and replace an earlier
`radius-answers` registration:

```bash
uv sync
copilot mcp remove radius-answers
copilot mcp add radius-answers -- uv run --project "/absolute/path/to/Radius V2/local-whiteboard" python "/absolute/path/to/Radius V2/local-whiteboard/answer_mcp_server.py"
```

Replace the example paths with this workspace's absolute path. Then reload MCP
servers in Copilot CLI. The local API must be running for captures to be
available to MCP; if it is stopped while you write, the browser copy remains
available and the app reports that local syncing failed.

MCP is a tool interface, not a model. The connected Copilot model performs the
review when the button is clicked; this setup does not make model inference
offline or automatic.

## Use the board

- **Pen / Highlighter:** draw freehand. Choose a quick color or custom color;
  set pencil thickness with the slider (1–16 px).
- **Eraser:** remove a stroke by dragging across it.
- **Line / Rectangle:** drag from one corner/end to the other.
- **Graph function:** enter a function such as `x^2` or `sin(x)`, set the axis
  bounds, then drag to place its coordinate plane. It supports `x`, `pi`, `e`,
  basic arithmetic, powers, and common trigonometric/math functions.
- **Capture area:** drag a crop around work and download it locally.
- **Check work with Copilot:** run an instructor-triggered MCP review for
  mapped answer areas that contain pen strokes.
- **Review answers:** see mapped answer captures, answer keys, attempt counts,
  elapsed time, and any check marks recorded through MCP.
- **Undo / Redo:** toolbar buttons or Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z.
- **Pages:** use the arrows below the canvas.
- **Zoom:** use +/- or Fit.
- **Export page:** download the current rendered PDF page with its ink as PNG.
- **Save annotations:** download an annotation JSON file. The PDF itself is
  not included in that export.

Annotations use normalized page coordinates, so their geometry is stable when
you zoom or resize. The JSON is not yet a VCP format and cannot be imported
into VCP.

## Checks

```bash
npm run build
npm run test:e2e
uv run --project . python -m unittest discover -s tests -p 'test_*.py'
```

The browser tests cover PDF opening, drawing, graphing, capture, automatic
vector-stroke capture, and check-mark placement from an instructor-triggered
MCP review. Python tests cover local API persistence, MCP tools, and attempt
metrics. They mock Copilot CLI; tests do not send work to a model.

## Current boundaries

- This is a local interaction prototype, not a multi-user/collaborative board.
- Only the four bundled worksheet examples currently have answer-box maps.
- Attempt history is keyed to the worksheet PDF and question; there is no
  student identity, roster, session summary, or official grade writeback.
- No pen-pressure simulation, text boxes, selection/move tool, or imported VCP
  strokes yet.
- Image export is a flattened PNG of one page. It does not alter the source PDF.
