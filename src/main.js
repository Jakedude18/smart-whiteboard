import * as pdfjsLib from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { parse } from "mathjs/number";
import "./styles.css";

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

const $ = (selector) => document.querySelector(selector);
const elements = {
  pdfInput: $("#pdf-input"),
  welcomeInput: $("#welcome-pdf-input"),
  title: $("#document-title"),
  welcome: $("#welcome-card"),
  sheet: $("#sheet-wrap"),
  stage: $("#stage-scroll"),
  pdfCanvas: $("#pdf-canvas"),
  inkCanvas: $("#ink-canvas"),
  pageNumber: $("#page-number"),
  pageTotal: $("#page-total"),
  previous: $("#previous-page"),
  next: $("#next-page"),
  hint: $("#page-hint"),
  toolLabel: $("#active-tool-label"),
  color: $("#color-input"),
  strokeSize: $("#stroke-size"),
  strokeSizeOutput: $("#stroke-size-output"),
  zoomLabel: $("#zoom-label"),
  undo: $("#undo-button"),
  redo: $("#redo-button"),
  clear: $("#clear-button"),
  export: $("#export-button"),
  download: $("#download-annotations"),
  loadRoundingDemo: $("#load-rounding-demo"),
  loadReasoningDemo: $("#load-reasoning-demo"),
  checkWorkButton: $("#check-work-button"),
  reviewAnswerCaptureButton: $("#review-answer-capture-button"),
  extractionDialog: $("#extraction-dialog"),
  extractionSummary: $("#extraction-summary"),
  extractionResult: $("#extraction-result"),
  extractionResults: $("#extraction-results"),
  extractionDownload: $("#extraction-download"),
  toast: $("#toast"),
  graphButton: $("#graph-button"),
  graphDialog: $("#graph-dialog"),
  graphForm: $("#graph-form"),
  graphExpression: $("#function-expression"),
  graphXMin: $("#graph-x-min"),
  graphXMax: $("#graph-x-max"),
  graphYMin: $("#graph-y-min"),
  graphYMax: $("#graph-y-max"),
  captureDialog: $("#capture-dialog"),
  capturePreview: $("#capture-preview"),
  captureDetails: $("#capture-details"),
};

const toolNames = {
  pen: "Pen",
  highlighter: "Highlighter",
  eraser: "Eraser",
  line: "Line",
  rectangle: "Rectangle",
  graph: "Place graph",
  capture: "Capture area",
};

const allowedGraphOperators = new Set(["+", "-", "*", "/", "^"]);
const allowedGraphFunctions = new Set([
  "sqrt",
  "abs",
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "log",
  "log10",
  "ln",
  "exp",
  "floor",
  "ceil",
  "round",
]);

const state = {
  pdf: null,
  file: null,
  fingerprint: null,
  pageNumber: 1,
  tool: "pen",
  color: "#2447e8",
  size: 5,
  zoom: 1,
  fitScale: 1,
  pages: {},
  worksheetPageCanvases: new Map(),
  history: [],
  historyIndex: -1,
  activeStroke: null,
  renderToken: 0,
  toastTimer: null,
  graphConfig: null,
  graphCache: new Map(),
  capturedWork: null,
  worksheetMapping: null,
  extractedStrokeData: null,
  answerCaptureTimer: null,
  answerCaptureRevision: 0,
  attemptPollTimer: null,
  checkWorkInProgress: false,
  answerGrades: {},
  attemptHistories: {},
  currentQuestionHashes: {},
  answerCaptureStatus: "Write on this mapped worksheet to capture answers automatically.",
  answerCaptureStatusKind: "pending",
};

function showToast(message, kind = "info") {
  elements.toast.textContent = message;
  elements.toast.className = `toast visible${kind === "error" ? " error" : ""}`;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    elements.toast.className = "toast";
  }, 2800);
}

function documentStorageKey(fingerprint) {
  return `radius-whiteboard:document:v2:${fingerprint}`;
}

function legacyDocumentStorageKey(fingerprint) {
  return `radius-whiteboard:v1:${fingerprint}`;
}

function answerCaptureStorageKey(fingerprint) {
  return `radius-whiteboard:answer-capture:v2:${fingerprint}`;
}

function copyPages(pages) {
  return JSON.parse(JSON.stringify(pages));
}

async function hashDataUrl(dataUrl) {
  const encoded = dataUrl.split(",", 2)[1];
  if (!encoded) throw new Error("The captured answer image is invalid.");
  const binary = atob(encoded);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function saveLocal() {
  if (!state.fingerprint) return;
  try {
    localStorage.setItem(
      documentStorageKey(state.fingerprint),
      JSON.stringify({
        version: 2,
        coordinate_space: "normalized-page-top-left",
        fileName: state.file.name,
        fingerprint: state.fingerprint,
        pageCount: state.pdf.numPages,
        pages: state.pages,
        savedAt: new Date().toISOString(),
      }),
    );
    elements.hint.textContent = "Annotations saved on this device";
  } catch (error) {
    elements.hint.textContent = "Local save failed";
    showToast(`Could not save locally: ${error.message}`, "error");
  }
}

function pushHistory() {
  const snapshot = copyPages(state.pages);
  state.history = state.history.slice(0, state.historyIndex + 1);
  state.history.push(snapshot);
  if (state.history.length > 80) state.history.shift();
  state.historyIndex = state.history.length - 1;
  updateHistoryButtons();
  state.extractedStrokeData = null;
  if (state.fingerprint) {
    localStorage.removeItem(answerCaptureStorageKey(state.fingerprint));
  }
  saveLocal();
  scheduleAnswerCapture();
}

function restoreHistory(index) {
  if (index < 0 || index >= state.history.length) return;
  state.historyIndex = index;
  state.pages = copyPages(state.history[index]);
  state.extractedStrokeData = null;
  if (state.fingerprint) {
    localStorage.removeItem(answerCaptureStorageKey(state.fingerprint));
  }
  redrawInk();
  updateHistoryButtons();
  saveLocal();
  scheduleAnswerCapture();
}

function updateHistoryButtons() {
  elements.undo.disabled =
    !state.pdf || state.historyIndex <= 0 || state.checkWorkInProgress;
  elements.redo.disabled =
    !state.pdf ||
    state.historyIndex >= state.history.length - 1 ||
    state.checkWorkInProgress;
  const count = (state.pages[state.pageNumber] || []).length;
  elements.clear.disabled = !state.pdf || count === 0 || state.checkWorkInProgress;
}

function updatePageControls() {
  elements.pageNumber.textContent = state.pdf ? String(state.pageNumber) : "—";
  elements.pageTotal.textContent = state.pdf ? String(state.pdf.numPages) : "—";
  elements.previous.disabled = !state.pdf || state.pageNumber <= 1;
  elements.next.disabled = !state.pdf || state.pageNumber >= state.pdf.numPages;
  elements.export.disabled = !state.pdf;
  elements.download.disabled = !state.pdf;
  elements.graphButton.disabled = !state.pdf;
  elements.checkWorkButton.disabled =
    !state.pdf || !state.worksheetMapping || state.checkWorkInProgress;
  elements.reviewAnswerCaptureButton.disabled = !state.pdf || !state.worksheetMapping;
  elements.clear.disabled =
    !state.pdf ||
    (state.pages[state.pageNumber] || []).length === 0 ||
    state.checkWorkInProgress;
  elements.hint.textContent = state.pdf
    ? `${(state.pages[state.pageNumber] || []).length} annotation(s) on this page`
    : "Open a PDF to get started";
  updateHistoryButtons();
}

function selectTool(tool) {
  if (!toolNames[tool]) return;
  state.tool = tool;
  document.querySelectorAll("[data-tool]").forEach((button) => {
    button.classList.toggle("active", button.dataset.tool === tool);
  });
  elements.toolLabel.textContent = toolNames[tool];
  elements.inkCanvas.className = `tool-${tool}`;
}

function sizeCanvas(canvas, width, height, dpr) {
  canvas.width = Math.max(1, Math.round(width * dpr));
  canvas.height = Math.max(1, Math.round(height * dpr));
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
}

async function renderPage() {
  if (!state.pdf) return;
  const token = ++state.renderToken;
  const page = await state.pdf.getPage(state.pageNumber);
  const baseViewport = page.getViewport({ scale: 1 });
  const availableWidth = Math.max(260, elements.stage.clientWidth - 64);
  state.fitScale = Math.min(1.4, availableWidth / baseViewport.width);
  const scale = state.fitScale * state.zoom;
  const viewport = page.getViewport({ scale });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  const pdfContext = elements.pdfCanvas.getContext("2d", { alpha: false });
  sizeCanvas(elements.pdfCanvas, viewport.width, viewport.height, dpr);
  sizeCanvas(elements.inkCanvas, viewport.width, viewport.height, dpr);
  elements.sheet.style.width = `${viewport.width}px`;
  elements.sheet.style.height = `${viewport.height}px`;
  await page.render({
    canvasContext: pdfContext,
    viewport,
    transform: dpr === 1 ? null : [dpr, 0, 0, dpr, 0, 0],
  }).promise;

  if (token !== state.renderToken) return;
  redrawInk();
  elements.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
  updatePageControls();
}

function pageStrokes() {
  if (!state.pages[state.pageNumber]) state.pages[state.pageNumber] = [];
  return state.pages[state.pageNumber];
}

function redrawInk() {
  const canvas = elements.inkCanvas;
  const context = canvas.getContext("2d");
  context.clearRect(0, 0, canvas.width, canvas.height);
  for (const stroke of state.pages[state.pageNumber] || []) {
    drawStroke(context, stroke, canvas.width, canvas.height);
  }
  if (state.activeStroke) {
    drawStroke(context, state.activeStroke, canvas.width, canvas.height);
  }
  drawAnswerChecks(context, canvas.width, canvas.height);
  updateHistoryButtons();
}

function drawAnswerChecks(context, width, height) {
  const mapping = state.worksheetMapping;
  const checkedIds = [];
  if (mapping) {
    for (const question of mapping.questions) {
      if (question.answer_box.page !== state.pageNumber) continue;
      const grade = state.answerGrades[question.problem_id];
      if (
        grade?.verdict !== "correct" ||
        grade.work_hash !== state.currentQuestionHashes[question.problem_id]
      ) {
        continue;
      }
      const box = question.answer_box;
      const startX = Math.min(box.x + box.w + 0.012, 0.94) * width;
      const middleY = (box.y + box.h / 2) * height;
      context.save();
      context.strokeStyle = "#16865f";
      context.lineWidth = Math.max(2, width * 0.003);
      context.lineCap = "round";
      context.lineJoin = "round";
      context.beginPath();
      context.moveTo(startX, middleY);
      context.lineTo(startX + width * 0.012, middleY + height * 0.009);
      context.lineTo(startX + width * 0.037, middleY - height * 0.018);
      context.stroke();
      context.restore();
      checkedIds.push(question.problem_id);
    }
  }
  elements.inkCanvas.dataset.correctAnswers = JSON.stringify(checkedIds);
}

function drawStroke(context, stroke, width, height) {
  if (stroke.tool === "graph" || stroke.tool === "graph-preview") {
    drawFunctionGraph(context, stroke, width, height);
    return;
  }
  if (stroke.tool === "capture-preview") {
    const scaleFactor = width / Math.max(1, elements.inkCanvas.clientWidth);
    context.save();
    context.fillStyle = "rgba(70, 88, 232, 0.13)";
    context.strokeStyle = "#4658e8";
    context.lineWidth = 2 * scaleFactor;
    context.setLineDash([6 * scaleFactor, 4 * scaleFactor]);
    context.fillRect(stroke.x * width, stroke.y * height, stroke.w * width, stroke.h * height);
    context.strokeRect(stroke.x * width, stroke.y * height, stroke.w * width, stroke.h * height);
    context.restore();
    return;
  }
  const points = stroke.points || [];
  if (!points.length) return;
  const x = (point) => point.x * width;
  const y = (point) => point.y * height;
  context.save();
  context.globalAlpha = stroke.tool === "highlighter" ? 0.3 : 1;
  context.strokeStyle = stroke.color;
  context.fillStyle = stroke.color;
  context.lineWidth = stroke.size * (width / elements.inkCanvas.clientWidth);
  context.lineCap = "round";
  context.lineJoin = "round";

  if (stroke.tool === "rectangle") {
    const first = points[0];
    const last = points[points.length - 1];
    context.strokeRect(
      x(first),
      y(first),
      x(last) - x(first),
      y(last) - y(first),
    );
  } else if (stroke.tool === "line") {
    context.beginPath();
    context.moveTo(x(points[0]), y(points[0]));
    context.lineTo(x(points[points.length - 1]), y(points[points.length - 1]));
    context.stroke();
  } else if (points.length === 1) {
    context.beginPath();
    context.arc(x(points[0]), y(points[0]), context.lineWidth / 2, 0, Math.PI * 2);
    context.fill();
  } else {
    context.beginPath();
    context.moveTo(x(points[0]), y(points[0]));
    for (let i = 1; i < points.length; i += 1) {
      context.lineTo(x(points[i]), y(points[i]));
    }
    context.stroke();
  }
  context.restore();
}

function validateGraphExpression(expression) {
  if (!expression.trim() || expression.length > 120) {
    throw new Error("Enter a function expression of 1–120 characters.");
  }
  const root = parse(expression);
  function visit(node) {
    if (node.isConstantNode) {
      if (typeof node.value !== "number" || !Number.isFinite(node.value)) {
        throw new Error("Only finite numeric constants are supported.");
      }
      return;
    }
    if (node.isSymbolNode) {
      if (node.name !== "x" && node.name !== "pi" && node.name !== "e") {
        throw new Error(`Unknown symbol "${node.name}". Use x, pi, or e.`);
      }
      return;
    }
    if (node.isParenthesisNode) {
      visit(node.content);
      return;
    }
    if (node.isOperatorNode) {
      if (!allowedGraphOperators.has(node.op)) {
        throw new Error(`The "${node.op}" operator is not supported.`);
      }
      node.args.forEach(visit);
      return;
    }
    if (node.isFunctionNode) {
      if (!node.fn.isSymbolNode || !allowedGraphFunctions.has(node.fn.name)) {
        throw new Error("That function is not supported in the graph expression.");
      }
      node.args.forEach(visit);
      return;
    }
    throw new Error("That expression contains an unsupported construct.");
  }
  visit(root);
  return root.compile();
}

function graphEvaluator(expression) {
  if (!state.graphCache.has(expression)) {
    state.graphCache.set(expression, validateGraphExpression(expression));
  }
  const compiled = state.graphCache.get(expression);
  return (x) => {
    const value = compiled.evaluate({ x, pi: Math.PI, e: Math.E });
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  };
}

function drawFunctionGraph(context, graph, width, height) {
  const x = graph.x * width;
  const y = graph.y * height;
  const graphWidth = graph.w * width;
  const graphHeight = graph.h * height;
  if (graphWidth < 2 || graphHeight < 2) return;
  const scaleFactor = width / Math.max(1, elements.inkCanvas.clientWidth);
  const pixel = Math.max(1, scaleFactor);
  const padding = Math.min(20 * pixel, graphWidth * 0.1, graphHeight * 0.1);
  const left = x + padding;
  const right = x + graphWidth - padding;
  const top = y + padding;
  const bottom = y + graphHeight - padding;
  const innerWidth = right - left;
  const innerHeight = bottom - top;
  const xRange = graph.xMax - graph.xMin;
  const yRange = graph.yMax - graph.yMin;
  const plotX = (value) => left + ((value - graph.xMin) / xRange) * innerWidth;
  const plotY = (value) => top + ((graph.yMax - value) / yRange) * innerHeight;

  context.save();
  context.fillStyle = "rgba(255,255,255,0.94)";
  context.fillRect(x, y, graphWidth, graphHeight);
  context.strokeStyle = "#8c96ad";
  context.lineWidth = 1.2 * pixel;
  context.strokeRect(x, y, graphWidth, graphHeight);
  context.beginPath();
  context.rect(left, top, innerWidth, innerHeight);
  context.clip();

  context.lineWidth = 0.7 * pixel;
  context.strokeStyle = "#dfe4ef";
  context.beginPath();
  for (let i = 0; i <= 10; i += 1) {
    const gx = left + (innerWidth * i) / 10;
    const gy = top + (innerHeight * i) / 10;
    context.moveTo(gx, top);
    context.lineTo(gx, bottom);
    context.moveTo(left, gy);
    context.lineTo(right, gy);
  }
  context.stroke();

  context.strokeStyle = "#68738a";
  context.lineWidth = 1.1 * pixel;
  context.beginPath();
  if (graph.xMin <= 0 && graph.xMax >= 0) {
    context.moveTo(plotX(0), top);
    context.lineTo(plotX(0), bottom);
  }
  if (graph.yMin <= 0 && graph.yMax >= 0) {
    context.moveTo(left, plotY(0));
    context.lineTo(right, plotY(0));
  }
  context.stroke();

  const evaluate = graphEvaluator(graph.expression);
  context.strokeStyle = graph.color;
  context.lineWidth = Math.max(1.8 * pixel, graph.size * 0.48 * pixel);
  context.lineCap = "round";
  context.lineJoin = "round";
  context.beginPath();
  let penDown = false;
  let previousY = null;
  const samples = Math.max(240, Math.min(800, Math.round(innerWidth / pixel)));
  for (let i = 0; i <= samples; i += 1) {
    const xv = graph.xMin + (xRange * i) / samples;
    const yv = evaluate(xv);
    const discontinuity =
      yv === null ||
      yv < graph.yMin - yRange ||
      yv > graph.yMax + yRange ||
      (previousY !== null && Math.abs(yv - previousY) > yRange * 0.45);
    if (discontinuity) {
      penDown = false;
      previousY = yv;
      continue;
    }
    const px = plotX(xv);
    const py = plotY(yv);
    if (penDown) context.lineTo(px, py);
    else context.moveTo(px, py);
    penDown = true;
    previousY = yv;
  }
  context.stroke();
  context.restore();

  context.save();
  context.fillStyle = "#4d566b";
  context.font = `${Math.max(8, 9 * pixel)}px ui-sans-serif, system-ui, sans-serif`;
  context.textBaseline = "top";
  context.fillText(`y = ${graph.expression}`, x + 7 * pixel, y + 5 * pixel, graphWidth - 14 * pixel);
  context.restore();
}

function getPoint(event) {
  const rect = elements.inkCanvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
  };
}

function distanceToSegment(point, start, end) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (dx === 0 && dy === 0) return Math.hypot(point.x - start.x, point.y - start.y);
  const t = Math.max(
    0,
    Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy)),
  );
  return Math.hypot(point.x - (start.x + t * dx), point.y - (start.y + t * dy));
}

function eraseAt(point) {
  const rect = elements.inkCanvas.getBoundingClientRect();
  const threshold = 12 / Math.max(rect.width, rect.height);
  const strokes = pageStrokes();
  const kept = strokes.filter((stroke) => {
    if (stroke.tool === "graph") {
      return !(
        point.x >= stroke.x - threshold &&
        point.x <= stroke.x + stroke.w + threshold &&
        point.y >= stroke.y - threshold &&
        point.y <= stroke.y + stroke.h + threshold
      );
    }
    const points = stroke.points || [];
    if (points.length === 1) {
      return Math.hypot(points[0].x - point.x, points[0].y - point.y) > threshold;
    }
    for (let i = 1; i < points.length; i += 1) {
      if (distanceToSegment(point, points[i - 1], points[i]) <= threshold) return false;
    }
    return true;
  });
  if (kept.length !== strokes.length) {
    state.pages[state.pageNumber] = kept;
    redrawInk();
    pushHistory();
  }
}

function handlePointerDown(event) {
  if (!state.pdf || state.checkWorkInProgress) return;
  if (event.button !== undefined && event.button !== 0) return;
  event.preventDefault();
  elements.inkCanvas.setPointerCapture(event.pointerId);
  const point = getPoint(event);
  if (state.tool === "eraser") {
    eraseAt(point);
    state.activeStroke = { tool: "eraser" };
    return;
  }
  if (state.tool === "graph") {
    if (!state.graphConfig) {
      showToast("Choose a function to graph first.", "error");
      return;
    }
    state.activeStroke = {
      ...state.graphConfig,
      tool: "graph-preview",
      color: state.color,
      size: state.size,
      start: point,
      x: point.x,
      y: point.y,
      w: 0,
      h: 0,
    };
    redrawInk();
    return;
  }
  if (state.tool === "capture") {
    state.activeStroke = {
      tool: "capture-preview",
      start: point,
      x: point.x,
      y: point.y,
      w: 0,
      h: 0,
    };
    redrawInk();
    return;
  }
  state.activeStroke = {
    tool: state.tool,
    color: state.color,
    size: state.size,
    points: [point],
  };
  redrawInk();
}

function handlePointerMove(event) {
  if (!state.activeStroke || !state.pdf) return;
  event.preventDefault();
  const point = getPoint(event);
  if (state.tool === "eraser") {
    eraseAt(point);
    return;
  }
  if (state.activeStroke.tool === "graph-preview") {
    const start = state.activeStroke.start;
    state.activeStroke.x = Math.min(start.x, point.x);
    state.activeStroke.y = Math.min(start.y, point.y);
    state.activeStroke.w = Math.abs(point.x - start.x);
    state.activeStroke.h = Math.abs(point.y - start.y);
    redrawInk();
    return;
  }
  if (state.activeStroke.tool === "capture-preview") {
    const start = state.activeStroke.start;
    state.activeStroke.x = Math.min(start.x, point.x);
    state.activeStroke.y = Math.min(start.y, point.y);
    state.activeStroke.w = Math.abs(point.x - start.x);
    state.activeStroke.h = Math.abs(point.y - start.y);
    redrawInk();
    return;
  }
  const points = state.activeStroke.points;
  if (state.tool === "line" || state.tool === "rectangle") {
    if (points.length === 1) points.push(point);
    else points[1] = point;
  } else {
    points.push(point);
  }
  redrawInk();
}

function handlePointerUp(event) {
  if (!state.activeStroke) return;
  const completed = state.activeStroke;
  state.activeStroke = null;
  if (completed.tool === "graph-preview") {
    if (completed.w >= 0.08 && completed.h >= 0.08) {
      pageStrokes().push({ ...completed, tool: "graph", start: undefined });
      pushHistory();
      state.graphConfig = null;
      selectTool("pen");
      showToast("Function graph placed on the page.");
    } else {
      showToast("Drag a larger rectangle to place the graph.");
    }
  } else if (completed.tool === "capture-preview") {
    if (completed.w >= 0.02 && completed.h >= 0.02) {
      state.capturedWork = cropCurrentPage(completed);
      selectTool("pen");
      elements.capturePreview.src = state.capturedWork.dataUrl;
      elements.captureDetails.textContent =
        `Page ${state.pageNumber} of ${state.pdf.numPages} · ${Math.round(completed.w * 100)}% × ${Math.round(completed.h * 100)}% of page`;
      elements.captureDialog.showModal();
    } else {
      showToast("Drag across the work you want to capture.");
    }
  } else if (completed.tool !== "eraser") {
    pageStrokes().push(
      completed.tool === "pen"
        ? { ...completed, created_at: new Date().toISOString() }
        : completed,
    );
    pushHistory();
  }
  redrawInk();
  if (elements.inkCanvas.hasPointerCapture(event.pointerId)) {
    elements.inkCanvas.releasePointerCapture(event.pointerId);
  }
  updatePageControls();
}

async function openPdf(file, worksheetMapping = null) {
  if (!file) return;
  flushScheduledAnswerCapture();
  clearTimeout(state.answerCaptureTimer);
  state.answerCaptureTimer = null;
  clearInterval(state.attemptPollTimer);
  state.attemptPollTimer = null;
  state.answerCaptureRevision += 1;
  if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
    showToast("Choose a PDF file to open.", "error");
    return;
  }
  elements.hint.textContent = "Opening PDF…";
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const loadingTask = pdfjsLib.getDocument({ data: bytes });
    const pdf = await loadingTask.promise;
    state.pdf = pdf;
    state.file = file;
    state.worksheetPageCanvases = new Map();
    state.worksheetMapping = worksheetMapping;
    state.fingerprint =
      (pdf.fingerprints && pdf.fingerprints[0]) ||
      `${file.name}:${file.size}:${file.lastModified}`;
    state.answerGrades = {};
    state.attemptHistories = {};
    state.currentQuestionHashes = {};
    state.pageNumber = 1;
    state.zoom = 1;
    state.activeStroke = null;

    const saved =
      localStorage.getItem(documentStorageKey(state.fingerprint)) ||
      localStorage.getItem(legacyDocumentStorageKey(state.fingerprint));
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        state.pages =
          [1, 2].includes(parsed.version) && parsed.pageCount === pdf.numPages
            ? parsed.pages || {}
            : {};
        showToast(
          Object.keys(state.pages).length
            ? "Restored this PDF’s annotations from this device."
            : "Opened PDF. Previous annotation data did not match this page count.",
        );
      } catch {
        state.pages = {};
        showToast("Saved annotations were unreadable; opened a clean board.", "error");
      }
    } else {
      state.pages = {};
    }
    state.history = [copyPages(state.pages)];
    state.historyIndex = 0;
    state.extractedStrokeData = null;
    state.answerCaptureStatus =
      "Write on this mapped worksheet to capture answers automatically.";
    state.answerCaptureStatusKind = "pending";
    const savedCapture = localStorage.getItem(
      answerCaptureStorageKey(state.fingerprint),
    );
    if (worksheetMapping && savedCapture) {
      try {
        const parsedCapture = JSON.parse(savedCapture);
        if (
          parsedCapture.format === "org.mathnasium.radius.whiteboard.answer-capture" &&
          parsedCapture.schema_version === 2 &&
          parsedCapture.worksheet_id === worksheetMapping.worksheet_id &&
          parsedCapture.pdf_fingerprint === state.fingerprint
        ) {
          state.extractedStrokeData = parsedCapture;
          state.answerCaptureStatus =
            "Loaded a saved answer capture. New edits are captured automatically.";
          state.answerCaptureStatusKind = "info";
        } else {
          localStorage.removeItem(answerCaptureStorageKey(state.fingerprint));
        }
      } catch {
        localStorage.removeItem(answerCaptureStorageKey(state.fingerprint));
        showToast("Saved answer capture was unreadable; removed the invalid local copy.", "error");
      }
    }
    elements.title.textContent = file.name;
    elements.welcome.classList.add("hidden");
    elements.sheet.classList.remove("hidden");
    await renderPage();
    updatePageControls();
    if (worksheetMapping) {
      startAttemptPolling();
      void syncAttemptHistories();
    }
    if (
      worksheetMapping?.questions.some(
        (question) => (state.pages[question.answer_box.page] || []).length > 0,
      )
    ) {
      const revision = ++state.answerCaptureRevision;
      void saveAnswerCapture(revision);
    }
  } catch (error) {
    state.pdf = null;
    elements.hint.textContent = "Could not open PDF";
    showToast(`Could not open PDF: ${error.message}`, "error");
  } finally {
    elements.pdfInput.value = "";
    elements.welcomeInput.value = "";
  }
}

async function loadWorksheetDemo(button, pdfAsset, mappingAsset, expectedId) {
  button.disabled = true;
  try {
    const [pdfResponse, mappingResponse] = await Promise.all([
      fetch(`/worksheets/${pdfAsset}`),
      fetch(`/worksheets/${mappingAsset}`),
    ]);
    if (!pdfResponse.ok || !mappingResponse.ok) {
      throw new Error("The built-in worksheet could not be loaded.");
    }
    const mapping = await mappingResponse.json();
    if (
      mapping.worksheet_id !== expectedId ||
      typeof mapping.version !== "string" ||
      !Array.isArray(mapping.questions) ||
      mapping.questions.length === 0 ||
      !mapping.questions.every((question) => {
        const box = question.answer_box;
        return (
          Number.isInteger(box?.page) &&
          [box.x, box.y, box.w, box.h].every(
            (value) => Number.isFinite(value) && value >= 0 && value <= 1,
          )
        );
      })
    ) {
      throw new Error("The built-in worksheet mapping is invalid.");
    }
    const pdf = await pdfResponse.blob();
    await openPdf(
      new File([pdf], pdfAsset, { type: "application/pdf" }),
      mapping,
    );
    if (state.worksheetMapping) showToast(`${mapping.source_pdf || mapping.source_image} loaded locally.`);
  } catch (error) {
    showToast(`Could not load the worksheet demo: ${error.message}`, "error");
  } finally {
    button.disabled = false;
  }
}

function loadRoundingDemo() {
  return loadWorksheetDemo(
    elements.loadRoundingDemo,
    "rounding.pdf",
    "rounding.v1.json",
    "rounding-worksheet",
  );
}

function loadReasoningDemo() {
  return loadWorksheetDemo(
    elements.loadReasoningDemo,
    "Reasoning_in_groups.pdf",
    "reasoning_in_groups.v1.json",
    "reasoning-in-groups-worksheet",
  );
}

function changePage(delta) {
  if (!state.pdf) return;
  const next = Math.max(1, Math.min(state.pdf.numPages, state.pageNumber + delta));
  if (next === state.pageNumber) return;
  flushScheduledAnswerCapture();
  state.pageNumber = next;
  renderPage().catch((error) => showToast(error.message, "error"));
}

function exportCurrentPage() {
  if (!state.pdf) return;
  const result = document.createElement("canvas");
  result.width = elements.pdfCanvas.width;
  result.height = elements.pdfCanvas.height;
  const context = result.getContext("2d");
  context.drawImage(elements.pdfCanvas, 0, 0);
  context.drawImage(elements.inkCanvas, 0, 0);
  const link = document.createElement("a");
  link.download = `${state.file.name.replace(/\.pdf$/i, "")}-page-${state.pageNumber}.png`;
  link.href = result.toDataURL("image/png");
  link.click();
}

function downloadAnnotations() {
  if (!state.pdf) return;
  const payload = {
    schemaVersion: 1,
    fileName: state.file.name,
    fingerprint: state.fingerprint,
    pageCount: state.pdf.numPages,
    pages: state.pages,
    exportedAt: new Date().toISOString(),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${state.file.name.replace(/\.pdf$/i, "")}-annotations.json`;
  link.click();
  URL.revokeObjectURL(url);
}

function cropCurrentPage(selection, outputScale = 1) {
  const sourceWidth = elements.pdfCanvas.width;
  const sourceHeight = elements.pdfCanvas.height;
  const left = Math.max(0, Math.floor(selection.x * sourceWidth));
  const top = Math.max(0, Math.floor(selection.y * sourceHeight));
  const right = Math.min(sourceWidth, Math.ceil((selection.x + selection.w) * sourceWidth));
  const bottom = Math.min(sourceHeight, Math.ceil((selection.y + selection.h) * sourceHeight));
  const crop = document.createElement("canvas");
  crop.width = Math.max(1, Math.round((right - left) * outputScale));
  crop.height = Math.max(1, Math.round((bottom - top) * outputScale));
  const context = crop.getContext("2d");
  context.drawImage(
    elements.pdfCanvas,
    left,
    top,
    right - left,
    bottom - top,
    0,
    0,
    crop.width,
    crop.height,
  );
  context.drawImage(
    elements.inkCanvas,
    left,
    top,
    right - left,
    bottom - top,
    0,
    0,
    crop.width,
    crop.height,
  );
  return {
    dataUrl: crop.toDataURL("image/png"),
    fileName: `${state.file.name.replace(/\.pdf$/i, "")}-page-${state.pageNumber}-work.png`,
    pageNumber: state.pageNumber,
  };
}

async function getWorksheetPageCanvas(pageNumber) {
  const cached = state.worksheetPageCanvases.get(pageNumber);
  if (cached) return cached;

  const rendering = (async () => {
    const page = await state.pdf.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1.4 });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(viewport.width * dpr));
    canvas.height = Math.max(1, Math.round(viewport.height * dpr));
    await page.render({
      canvasContext: canvas.getContext("2d", { alpha: false }),
      viewport,
      transform: dpr === 1 ? null : [dpr, 0, 0, dpr, 0, 0],
    }).promise;
    return canvas;
  })();
  state.worksheetPageCanvases.set(pageNumber, rendering);
  try {
    return await rendering;
  } catch (error) {
    state.worksheetPageCanvases.delete(pageNumber);
    throw error;
  }
}

function cropWorksheetQuestion(pageNumber, selection, pageCanvas) {
  const sourceWidth = pageCanvas.width;
  const sourceHeight = pageCanvas.height;
  const left = Math.max(0, Math.floor(selection.x * sourceWidth));
  const top = Math.max(0, Math.floor(selection.y * sourceHeight));
  const right = Math.min(sourceWidth, Math.ceil((selection.x + selection.w) * sourceWidth));
  const bottom = Math.min(sourceHeight, Math.ceil((selection.y + selection.h) * sourceHeight));
  const cropWidth = Math.max(1, right - left);
  const cropHeight = Math.max(1, bottom - top);
  const crop = document.createElement("canvas");
  crop.width = Math.max(1, Math.round(cropWidth * 4));
  crop.height = Math.max(1, Math.round(cropHeight * 4));
  const context = crop.getContext("2d");
  context.drawImage(
    pageCanvas,
    left,
    top,
    cropWidth,
    cropHeight,
    0,
    0,
    crop.width,
    crop.height,
  );

  const inkCanvas = document.createElement("canvas");
  inkCanvas.width = sourceWidth;
  inkCanvas.height = sourceHeight;
  const inkContext = inkCanvas.getContext("2d");
  for (const stroke of state.pages[pageNumber] || []) {
    if (stroke.tool === "pen" && Array.isArray(stroke.points)) {
      drawStroke(inkContext, stroke, sourceWidth, sourceHeight);
    }
  }
  context.drawImage(
    inkCanvas,
    left,
    top,
    cropWidth,
    cropHeight,
    0,
    0,
    crop.width,
    crop.height,
  );
  return crop.toDataURL("image/png");
}

function showExtractionResult(message, kind = "info") {
  elements.extractionResult.textContent = message;
  elements.extractionResult.className = `result-panel ${kind}`;
}

function clipSegmentToBox(start, end, box) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  let t0 = 0;
  let t1 = 1;
  const edges = [
    [-dx, start.x - box.x],
    [dx, box.x + box.w - start.x],
    [-dy, start.y - box.y],
    [dy, box.y + box.h - start.y],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return null;
      continue;
    }
    const ratio = q / p;
    if (p < 0) t0 = Math.max(t0, ratio);
    else t1 = Math.min(t1, ratio);
    if (t0 > t1) return null;
  }
  const pointAt = (t) => ({
    x: start.x + t * dx,
    y: start.y + t * dy,
  });
  return { start: pointAt(t0), end: pointAt(t1), t0, t1 };
}

function clipPenStrokeToBox(points, box) {
  if (!points.length) return [];
  const toLocal = (point) => ({
    x: Math.max(0, Math.min(1, (point.x - box.x) / box.w)),
    y: Math.max(0, Math.min(1, (point.y - box.y) / box.h)),
  });
  if (points.length === 1) {
    const [point] = points;
    return point.x >= box.x && point.x <= box.x + box.w &&
      point.y >= box.y && point.y <= box.y + box.h
      ? [[toLocal(point)]]
      : [];
  }

  const segments = [];
  let current = null;
  for (let index = 1; index < points.length; index += 1) {
    const clipped = clipSegmentToBox(points[index - 1], points[index], box);
    if (!clipped) {
      current = null;
      continue;
    }
    const start = toLocal(clipped.start);
    const end = toLocal(clipped.end);
    const last = current && current[current.length - 1];
    if (!last || Math.hypot(last.x - start.x, last.y - start.y) > 1e-7) {
      current = [start];
      segments.push(current);
    }
    if (Math.hypot(start.x - end.x, start.y - end.y) > 1e-7) current.push(end);
    if (clipped.t1 < 1 - 1e-7) current = null;
  }
  return segments;
}

async function extractMappedPenStrokes(mapping) {
  const questions = [];
  for (const question of mapping.questions) {
    const pageNumber = question.answer_box.page;
    const pageStrokes = state.pages[pageNumber] || [];
    const strokes = [];
    pageStrokes.forEach((stroke, strokeIndex) => {
      if (stroke.tool !== "pen" || !Array.isArray(stroke.points)) return;
      const segments = clipPenStrokeToBox(stroke.points, question.answer_box);
      if (!segments.length) return;
      strokes.push({
        stroke_id: `page-${pageNumber}-stroke-${strokeIndex + 1}`,
        color: stroke.color,
        width_px: stroke.size,
        coordinate_space: "normalized-answer-box-top-left",
        path_segments: segments.map((points) => ({ points })),
        ...(typeof stroke.created_at === "string"
          ? { created_at: stroke.created_at }
          : {}),
      });
    });
    questions.push({
      problem_id: question.problem_id,
      prompt: question.prompt,
      answer_key: {
        text: question.answer_key,
        version: mapping.version,
      },
      source_region: {
        page_number: pageNumber,
        rect: { ...question.answer_box },
        coordinate_space: "normalized-page-top-left",
      },
      pen_strokes: strokes,
      student_work_image: {
        mime_type: "image/png",
        data_url: cropWorksheetQuestion(
          pageNumber,
          question.answer_box,
          await getWorksheetPageCanvas(pageNumber),
        ),
      },
    });
  }
  return {
    format: "org.mathnasium.radius.whiteboard.answer-capture",
    schema_version: 2,
    worksheet_id: mapping.worksheet_id,
    worksheet_version: mapping.version,
    source_pdf: state.file.name,
    page_number: state.pageNumber,
    pdf_fingerprint: state.fingerprint,
    stroke_coordinate_space: "normalized-answer-box-top-left",
    image_encoding: "data-url",
    extracted_at: new Date().toISOString(),
    questions,
  };
}

function renderExtractionResults(extracted) {
  const table = document.createElement("table");
  table.className = "extraction-table";
  const header = document.createElement("tr");
  for (const label of [
    "Question",
    "Vector preview",
    "Pen strokes",
    "Key",
    "Attempts",
    "Time to correct",
  ]) {
    const cell = document.createElement("th");
    cell.textContent = label;
    header.append(cell);
  }
  const head = document.createElement("thead");
  head.append(header);
  table.append(head);
  const body = document.createElement("tbody");
  for (const question of extracted.questions) {
    const row = document.createElement("tr");
    const label = document.createElement("td");
    label.textContent = `${question.problem_id}\n${question.prompt}`;
    row.append(label);

    const previewCell = document.createElement("td");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 100 40");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", `Extracted pen marks for ${question.problem_id}`);
    for (const stroke of question.pen_strokes) {
      const color = /^#[0-9a-f]{6}$/i.test(stroke.color) ? stroke.color : "#2447e8";
      for (const segment of stroke.path_segments) {
        const points = segment.points;
        if (points.length === 1) {
          const point = points[0];
          const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
          dot.setAttribute("cx", String(point.x * 100));
          dot.setAttribute("cy", String(point.y * 40));
          dot.setAttribute("r", "1.5");
          dot.setAttribute("fill", color);
          svg.append(dot);
          continue;
        }
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        const [first, ...rest] = points;
        path.setAttribute(
          "d",
          `M ${first.x * 100} ${first.y * 40} ${rest.map((point) => `L ${point.x * 100} ${point.y * 40}`).join(" ")}`,
        );
        path.setAttribute("fill", "none");
        path.setAttribute("stroke", color);
        path.setAttribute("stroke-width", "2");
        path.setAttribute("stroke-linecap", "round");
        path.setAttribute("stroke-linejoin", "round");
        svg.append(path);
      }
    }
    previewCell.append(svg);
    row.append(previewCell);

    const strokeCount = document.createElement("td");
    strokeCount.textContent = String(question.pen_strokes.length);
    row.append(strokeCount);
    const key = document.createElement("td");
    key.textContent = question.answer_key.text;
    row.append(key);
    const history = state.attemptHistories[question.problem_id];
    const attempts = document.createElement("td");
    attempts.textContent = history ? String(history.attempt_count) : "—";
    row.append(attempts);
    const elapsed = document.createElement("td");
    elapsed.textContent =
      typeof history?.elapsed_to_correct_ms === "number"
        ? `${(history.elapsed_to_correct_ms / 1000).toFixed(1)} s`
        : "—";
    row.append(elapsed);
    body.append(row);
  }
  table.append(body);
  elements.extractionResults.replaceChildren(table);
  elements.extractionResults.classList.remove("hidden");
}

function setAnswerCaptureStatus(message, kind = "pending") {
  state.answerCaptureStatus = message;
  state.answerCaptureStatusKind = kind;
  if (elements.extractionDialog.open) {
    showExtractionResult(message, kind);
  }
}

function flushScheduledAnswerCapture() {
  if (state.answerCaptureTimer === null) return;
  clearTimeout(state.answerCaptureTimer);
  state.answerCaptureTimer = null;
  void saveAnswerCapture(state.answerCaptureRevision);
}

function refreshCaptureReview(extracted) {
  const strokeCount = extracted.questions.reduce(
    (count, question) => count + question.pen_strokes.length,
    0,
  );
  elements.extractionSummary.textContent =
    `${state.worksheetMapping.title} · ${extracted.questions.length} mapped boxes · ${strokeCount} pen strokes`;
  elements.extractionResults.replaceChildren();
  renderExtractionResults(extracted);
  elements.extractionDownload.disabled = false;
}

function scheduleAnswerCapture() {
  const mapping = state.worksheetMapping;
  if (!state.pdf || !mapping?.questions?.length) return;
  if (!mapping.questions.some((question) => question.answer_box.page === state.pageNumber)) {
    return;
  }
  clearTimeout(state.answerCaptureTimer);
  const revision = ++state.answerCaptureRevision;
  setAnswerCaptureStatus("Writing detected. Saving the answer capture after a short pause…");
  state.answerCaptureTimer = setTimeout(() => {
    state.answerCaptureTimer = null;
    void saveAnswerCapture(revision);
  }, 700);
}

async function syncAttemptHistories() {
  if (!state.worksheetMapping || !state.fingerprint) return;
  const query = new URLSearchParams({
    worksheet_id: state.worksheetMapping.worksheet_id,
    pdf_fingerprint: state.fingerprint,
  });
  try {
    const response = await fetch(`/api/attempts?${query}`);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload.error || `Attempt history service returned HTTP ${response.status}.`);
    }
    const histories = Array.isArray(payload.attempt_histories)
      ? payload.attempt_histories
      : [];
    state.attemptHistories = Object.fromEntries(
      histories.map((history) => [history.problem_id, history]),
    );
    for (const question of state.worksheetMapping.questions) {
      const history = state.attemptHistories[question.problem_id];
      const latest = history?.attempts?.at(-1);
      const currentHash = state.currentQuestionHashes[question.problem_id];
      if (
        latest?.verdict === "correct" &&
        currentHash &&
        latest.student_work_sha256 === currentHash
      ) {
        state.answerGrades[question.problem_id] = {
          verdict: "correct",
          work_hash: currentHash,
        };
      } else {
        delete state.answerGrades[question.problem_id];
      }
    }
    redrawInk();
    if (elements.extractionDialog.open && state.extractedStrokeData) {
      refreshCaptureReview(state.extractedStrokeData);
    }
  } catch (error) {
    if (elements.extractionDialog.open) {
      setAnswerCaptureStatus(`Could not sync grading history: ${error.message}`, "error");
    }
  }
}

function startAttemptPolling() {
  if (state.attemptPollTimer !== null) return;
  state.attemptPollTimer = setInterval(() => {
    void syncAttemptHistories();
  }, 4000);
}

async function saveAnswerCapture(revision) {
  if (revision !== state.answerCaptureRevision || !state.worksheetMapping) return false;
  try {
    const extracted = await extractMappedPenStrokes(state.worksheetMapping);
    const strokeCount = extracted.questions.reduce(
      (count, question) => count + question.pen_strokes.length,
      0,
    );
    state.currentQuestionHashes = {};
    for (const question of extracted.questions) {
      if (!question.pen_strokes.length) {
        delete state.answerGrades[question.problem_id];
        continue;
      }
      state.currentQuestionHashes[question.problem_id] = await hashDataUrl(
        question.student_work_image.data_url,
      );
      if (
        state.answerGrades[question.problem_id]?.work_hash !==
        state.currentQuestionHashes[question.problem_id]
      ) {
        delete state.answerGrades[question.problem_id];
      }
    }
    redrawInk();
    state.extractedStrokeData = extracted;
    localStorage.setItem(
      answerCaptureStorageKey(state.fingerprint),
      JSON.stringify(extracted),
    );
    if (elements.extractionDialog.open) refreshCaptureReview(extracted);
    try {
      const response = await fetch("/api/captures", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(extracted),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.error || `Local capture service returned HTTP ${response.status}.`);
      }
      if (revision !== state.answerCaptureRevision) return false;
      const message =
        `${strokeCount} pen strokes automatically saved to written-answers/${payload.filename}.`;
      setAnswerCaptureStatus(message, "correct");
      showToast("Answer capture saved for MCP.", "info");
      startAttemptPolling();
      await syncAttemptHistories();
      return true;
    } catch (error) {
      if (revision !== state.answerCaptureRevision) return false;
      setAnswerCaptureStatus(
        `Capture remains in browser storage, but could not sync to written-answers: ${error.message} Start the local API to sync it.`,
        "error",
      );
      showToast("Answer capture could not sync to the local API.", "error");
      return false;
    }
  } catch (error) {
    if (revision === state.answerCaptureRevision) {
      setAnswerCaptureStatus(`Could not create an answer capture: ${error.message}`, "error");
      showToast("Could not create an answer capture.", "error");
    }
    return false;
  }
}

async function checkWorkWithCopilot() {
  if (!state.pdf || !state.worksheetMapping) {
    showToast("Load a mapped worksheet before checking work.", "error");
    return;
  }
  const worksheetId = state.worksheetMapping.worksheet_id;
  state.checkWorkInProgress = true;
  elements.checkWorkButton.textContent = "Saving work…";
  updatePageControls();
  if (state.answerCaptureTimer !== null) {
    clearTimeout(state.answerCaptureTimer);
    state.answerCaptureTimer = null;
  }
  try {
    const saved = await saveAnswerCapture(state.answerCaptureRevision);
    if (!saved) throw new Error("Could not sync the latest answer capture.");
    const questionsWithWork =
      state.extractedStrokeData?.questions.filter((question) => question.pen_strokes.length) || [];
    if (questionsWithWork.length === 0) {
      showToast("Write in a mapped answer area before checking work.", "error");
      return;
    }

    elements.checkWorkButton.textContent = "Checking with Copilot…";
    const response = await fetch("/api/check-work", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        worksheet_id: worksheetId,
        instructor_approved: true,
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload.error || `Copilot review failed (HTTP ${response.status}).`);
    }
    await syncAttemptHistories();
    const verdictCounts = payload.verdict_counts || {};
    const verdictSummary = ["correct", "incorrect", "uncertain"]
      .filter((verdict) => verdictCounts[verdict])
      .map((verdict) => `${verdictCounts[verdict]} ${verdict}`)
      .join(", ");
    const message = `Copilot checked ${payload.checked} of ${payload.total} answers${verdictSummary ? `: ${verdictSummary}` : ""}.`;
    setAnswerCaptureStatus(message, payload.status === "complete" ? "correct" : "error");
    showToast(message, payload.status === "complete" ? "info" : "error");
  } catch (error) {
    await syncAttemptHistories();
    showToast(error.message, "error");
    setAnswerCaptureStatus(`Copilot review failed: ${error.message}`, "error");
  } finally {
    state.checkWorkInProgress = false;
    elements.checkWorkButton.textContent = "Check work with Copilot";
    updatePageControls();
  }
}

function openCaptureReviewDialog() {
  if (!state.pdf || !state.worksheetMapping) {
    showToast("Load a mapped worksheet to review captured answers.", "error");
    return;
  }
  if (state.extractedStrokeData) {
    refreshCaptureReview(state.extractedStrokeData);
  } else {
    elements.extractionSummary.textContent =
      `${state.worksheetMapping.title} · ${state.worksheetMapping.questions.length} mapped boxes`;
    elements.extractionResults.replaceChildren();
    elements.extractionResults.classList.add("hidden");
    elements.extractionDownload.disabled = true;
    state.answerCaptureStatus =
      "No answer capture yet. Write on the worksheet; answers save automatically after a short pause.";
    state.answerCaptureStatusKind = "pending";
  }
  elements.extractionDialog.showModal();
  showExtractionResult(state.answerCaptureStatus, state.answerCaptureStatusKind);
  void syncAttemptHistories();
}

function downloadExtractedStrokes() {
  if (!state.extractedStrokeData) return;
  const blob = new Blob([JSON.stringify(state.extractedStrokeData, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${state.extractedStrokeData.worksheet_id}-answer-capture-v2.json`;
  link.click();
  URL.revokeObjectURL(url);
}

function openGraphDialog() {
  if (!state.pdf) return;
  elements.graphDialog.showModal();
  elements.graphExpression.focus();
  elements.graphExpression.select();
}

function submitGraphForm(event) {
  event.preventDefault();
  const expression = elements.graphExpression.value.trim();
  const bounds = {
    xMin: Number(elements.graphXMin.value),
    xMax: Number(elements.graphXMax.value),
    yMin: Number(elements.graphYMin.value),
    yMax: Number(elements.graphYMax.value),
  };
  if (
    !Object.values(bounds).every(Number.isFinite) ||
    bounds.xMin >= bounds.xMax ||
    bounds.yMin >= bounds.yMax
  ) {
    showToast("Each minimum must be less than its maximum.", "error");
    return;
  }
  try {
    validateGraphExpression(expression);
    state.graphConfig = { expression, ...bounds };
    elements.graphDialog.close();
    selectTool("graph");
    showToast("Drag on the worksheet to place the coordinate plane.");
  } catch (error) {
    showToast(error.message, "error");
    elements.graphExpression.focus();
  }
}

document.querySelectorAll("[data-tool]").forEach((button) => {
  button.addEventListener("click", () => selectTool(button.dataset.tool));
});
elements.pdfInput.addEventListener("change", (event) => openPdf(event.target.files[0]));
elements.welcomeInput.addEventListener("change", (event) => openPdf(event.target.files[0]));
elements.loadRoundingDemo.addEventListener("click", loadRoundingDemo);
elements.loadReasoningDemo.addEventListener("click", loadReasoningDemo);
elements.checkWorkButton.addEventListener("click", checkWorkWithCopilot);
elements.reviewAnswerCaptureButton.addEventListener("click", openCaptureReviewDialog);
elements.previous.addEventListener("click", () => changePage(-1));
elements.next.addEventListener("click", () => changePage(1));
elements.color.addEventListener("input", (event) => {
  state.color = event.target.value;
  document.querySelectorAll(".color-swatch").forEach((button) => {
    button.classList.toggle("active", button.dataset.color.toLowerCase() === state.color.toLowerCase());
  });
});
document.querySelectorAll(".color-swatch").forEach((button) => {
  button.addEventListener("click", () => {
    state.color = button.dataset.color;
    elements.color.value = state.color;
    document.querySelectorAll(".color-swatch").forEach((swatch) => {
      swatch.classList.toggle("active", swatch === button);
    });
  });
});
elements.strokeSize.addEventListener("input", (event) => {
  state.size = Number(event.target.value);
  elements.strokeSizeOutput.value = `${state.size} px`;
  elements.strokeSizeOutput.textContent = `${state.size} px`;
});
elements.undo.addEventListener("click", () => restoreHistory(state.historyIndex - 1));
elements.redo.addEventListener("click", () => restoreHistory(state.historyIndex + 1));
elements.clear.addEventListener("click", () => {
  if (!state.pdf || !(state.pages[state.pageNumber] || []).length) return;
  state.pages[state.pageNumber] = [];
  pushHistory();
  redrawInk();
  updatePageControls();
  showToast("Cleared annotations from this page.");
});
elements.export.addEventListener("click", exportCurrentPage);
elements.download.addEventListener("click", downloadAnnotations);
elements.graphButton.addEventListener("click", openGraphDialog);
elements.graphForm.addEventListener("submit", submitGraphForm);
$("#graph-cancel").addEventListener("click", () => elements.graphDialog.close());
$("#graph-close").addEventListener("click", () => elements.graphDialog.close());
$("#capture-close").addEventListener("click", () => elements.captureDialog.close());
elements.extractionDownload.addEventListener("click", downloadExtractedStrokes);
$("#extraction-close").addEventListener("click", () => elements.extractionDialog.close());
$("#extraction-cancel").addEventListener("click", () => elements.extractionDialog.close());
$("#extraction-close-results").addEventListener("click", () => elements.extractionDialog.close());
$("#download-capture").addEventListener("click", () => {
  if (!state.capturedWork) return;
  const link = document.createElement("a");
  link.href = state.capturedWork.dataUrl;
  link.download = state.capturedWork.fileName;
  link.click();
});
$("#zoom-in").addEventListener("click", () => {
  state.zoom = Math.min(2.5, state.zoom + 0.15);
  renderPage().catch((error) => showToast(error.message, "error"));
});
$("#zoom-out").addEventListener("click", () => {
  state.zoom = Math.max(0.55, state.zoom - 0.15);
  renderPage().catch((error) => showToast(error.message, "error"));
});
$("#fit-button").addEventListener("click", () => {
  state.zoom = 1;
  renderPage().catch((error) => showToast(error.message, "error"));
});
elements.inkCanvas.addEventListener("pointerdown", handlePointerDown);
elements.inkCanvas.addEventListener("pointermove", handlePointerMove);
elements.inkCanvas.addEventListener("pointerup", handlePointerUp);
elements.inkCanvas.addEventListener("pointercancel", handlePointerUp);
window.addEventListener("resize", () => {
  if (state.pdf) renderPage().catch((error) => showToast(error.message, "error"));
});
window.addEventListener("keydown", (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
    event.preventDefault();
    restoreHistory(state.historyIndex + (event.shiftKey ? 1 : -1));
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
    event.preventDefault();
    restoreHistory(state.historyIndex + 1);
    return;
  }
  const shortcuts = { p: "pen", h: "highlighter", e: "eraser", l: "line", r: "rectangle" };
  const tool = shortcuts[event.key.toLowerCase()];
  if (tool) selectTool(tool);
});

selectTool("pen");
updatePageControls();
