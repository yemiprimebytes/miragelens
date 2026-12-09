/* Mirage Lens — client */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const PALETTE = [
    "#8b5cf6", "#34d399", "#fbbf24", "#38bdf8", "#fb7185", "#f472b6",
    "#a3e635", "#fb923c", "#22d3ee", "#facc15", "#c084fc", "#4ade80",
    "#f87171", "#60a5fa", "#fbbf24", "#34d399",
  ];

  const SCHEMAS = {
    "Desk check": {
      desk: { enum: ["clean", "disaster", "a bit messy"] },
      mugs: { type: "integer", minimum: 0, maximum: 10 },
      laptop_open: { enum: ["yes", "no"] },
    },
    "Safety check": {
      helmet: { enum: ["yes", "no"] },
      safety_vest: { enum: ["yes", "no"] },
      people: { type: "integer", minimum: 0, maximum: 20 },
    },
    "Delivery check": {
      contents: { enum: ["electronics", "clothing", "food", "documents", "other"] },
      damaged: { enum: ["yes", "no"] },
      label_readable: { enum: ["yes", "no"] },
    },
    Custom: {
      subject: { enum: ["person", "animal", "object", "scene"] },
      count: { type: "integer", minimum: 0, maximum: 10 },
      note: { type: "string", maxLength: 60 },
    },
  };

  const stage = $("stage");
  const canvas = $("canvas");
  const ctx = canvas.getContext("2d");
  const fileInput = $("file-input");
  const empty = $("empty");
  const looking = $("looking");
  const toastEl = $("toast");
  const cameraBtn = $("camera-btn");
  const downloadBtn = $("download-btn");
  const formBlock = $("form-block");
  const extractPanel = $("extract-panel");
  const schemaSelect = $("schema-select");
  const schemaJson = $("schema-json");
  const schemaError = $("schema-error");
  const formFields = $("form-fields");
  const objectsEl = $("objects");
  const ocrEl = $("ocr");
  const sceneEl = $("scene");
  const relationsEl = $("relations");
  const reasoningEl = $("reasoning");

  const capture = document.createElement("canvas");
  const captureCtx = capture.getContext("2d");

  const state = {
    mode: "describe",
    source: null,
    image: null,
    imageDataUrl: null,
    video: null,
    stream: null,
    renderFrame: 0,
    cameraRun: 0,
    busy: false,
    pending: false,
    result: null,
    formResult: null,
    hadInference: false,
    inferenceMs: null,
    roundTripMs: null,
    avgMs: null,
    resolution: null,
    timings: [],
    selected: -1,
    hovered: -1,
    hoveredText: -1,
    view: { x: 0, y: 0, w: 0, h: 0, sw: 0, sh: 0, mirror: false },
    conf: 0.3,
    lang: "en",
    masks: "on",
    box: "xyxy",
    schemaName: "Desk check",
    customText: JSON.stringify(SCHEMAS.Custom, null, 2),
  };

  let dpr = 1;
  let toastTimer = 0;
  let lookingTimer = 0;
  let statusErrorShown = false;

  /* ------------------------------------------------------------- utilities */

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function placeholder(text = "—") {
    return el("span", "placeholder", text);
  }

  function toast(message, sticky = false) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastEl.hidden = true;
    }, sticky ? 10000 : 4500);
  }

  function showLooking(on) {
    clearTimeout(lookingTimer);
    if (on) {
      looking.hidden = false;
    } else {
      lookingTimer = window.setTimeout(() => {
        if (!state.stream) looking.hidden = true;
      }, 120);
    }
  }

  function hexToRgb(hex) {
    const value = hex.replace("#", "");
    return {
      r: parseInt(value.slice(0, 2), 16),
      g: parseInt(value.slice(2, 4), 16),
      b: parseInt(value.slice(4, 6), 16),
    };
  }

  function alpha(hex, a) {
    const { r, g, b } = hexToRgb(hex);
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }

  function inkFor() {
    return "#150f28";
  }

  function valueText(value) {
    if (value == null) return "—";
    if (Array.isArray(value)) return value.join(", ");
    if (typeof value === "object") {
      return Object.entries(value)
        .map(([key, val]) => `${key}: ${valueText(val)}`)
        .join(", ");
    }
    return String(value);
  }

  function descriptionText(object) {
    const description = object && object.description;
    if (!description) return "";
    if (typeof description === "string") return description;
    if (Array.isArray(description)) return description.join(", ");
    return Object.values(description)
      .filter((value) => value != null && value !== "")
      .map(valueText)
      .join(", ");
  }

  function scoreText(object) {
    return typeof object.score === "number" ? object.score.toFixed(2) : "";
  }

  function roundRect(x, y, width, height, radius) {
    const r = Math.min(radius, height / 2, width / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + width, y, x + width, y + height, r);
    ctx.arcTo(x + width, y + height, x, y + height, r);
    ctx.arcTo(x, y + height, x, y, r);
    ctx.arcTo(x, y, x + width, y, r);
    ctx.closePath();
  }

  /* ---------------------------------------------------------------- drawing */

  function resizeCanvas() {
    const rect = stage.getBoundingClientRect();
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(rect.width * dpr));
    const height = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    draw();
  }

  function mediaSize() {
    if (state.source === "camera" && state.video && state.video.videoWidth) {
      return { width: state.video.videoWidth, height: state.video.videoHeight };
    }
    if (state.source === "image" && state.image && state.image.naturalWidth) {
      return { width: state.image.naturalWidth, height: state.image.naturalHeight };
    }
    return null;
  }

  function screenX(nx) {
    const v = state.view;
    return v.mirror ? v.x + v.w - (nx / 1000) * v.w : v.x + (nx / 1000) * v.w;
  }

  function screenY(ny) {
    const v = state.view;
    return v.y + (ny / 1000) * v.h;
  }

  function draw() {
    const rect = canvas.getBoundingClientRect();
    const width = rect.width;
    const height = rect.height;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const source =
      state.source === "camera"
        ? state.video
        : state.source === "image"
          ? state.image
          : null;
    const size = mediaSize();
    if (!source || !size || !width || !height) return;

    const scale = Math.min(width / size.width, height / size.height);
    const w = size.width * scale;
    const h = size.height * scale;
    const x = (width - w) / 2;
    const y = (height - h) / 2;
    Object.assign(state.view, {
      x,
      y,
      w,
      h,
      sw: size.width,
      sh: size.height,
      mirror: state.source === "camera",
    });

    ctx.save();
    if (state.view.mirror) {
      ctx.translate(x + w, y);
      ctx.scale(-1, 1);
      ctx.drawImage(source, 0, 0, w, h);
    } else {
      ctx.drawImage(source, x, y, w, h);
    }
    ctx.restore();

    if (
      state.mode === "describe" &&
      state.result &&
      state.mode === "describe"
    ) {
      drawOverlays();
    }
  }

  function drawOverlays() {
    const objects = Array.isArray(state.result.objects) ? state.result.objects : [];
    const texts = Array.isArray(state.result.text) ? state.result.text : [];

    // Mask fills and outlines.
    objects.forEach((object, index) => {
      if (!Array.isArray(object.mask) || object.mask.length < 6) return;
      const color = PALETTE[index % PALETTE.length];
      const selected = index === state.selected;
      const hovered = index === state.hovered;
      ctx.beginPath();
      for (let i = 0; i < object.mask.length; i += 2) {
        const px = screenX(object.mask[i]);
        const py = screenY(object.mask[i + 1]);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fillStyle = alpha(color, selected ? 0.34 : hovered ? 0.24 : 0.15);
      ctx.fill();
      ctx.globalAlpha = selected ? 1 : 0.92;
      ctx.strokeStyle = color;
      ctx.lineWidth = selected ? 3 : 2;
      ctx.stroke();
      ctx.globalAlpha = 1;
    });

    // Boxes.
    objects.forEach((object, index) => {
      if (!Array.isArray(object.bbox) || object.bbox.length < 4) return;
      const color = PALETTE[index % PALETTE.length];
      const selected = index === state.selected;
      let x1 = screenX(object.bbox[0]);
      let x2 = screenX(object.bbox[2]);
      if (x2 < x1) [x1, x2] = [x2, x1];
      const y1 = screenY(object.bbox[1]);
      const y2 = screenY(object.bbox[3]);
      ctx.globalAlpha = selected ? 1 : 0.9;
      ctx.strokeStyle = color;
      ctx.lineWidth = selected ? 2.6 : 1.6;
      ctx.strokeRect(
        Math.round(x1) + 0.5,
        Math.round(y1) + 0.5,
        Math.max(1, Math.round(x2 - x1) - 1),
        Math.max(1, Math.round(y2 - y1) - 1),
      );
      ctx.globalAlpha = 1;
    });

    // OCR boxes.
    texts.forEach((text, index) => {
      if (!Array.isArray(text.bbox) || text.bbox.length < 4) return;
      let x1 = screenX(text.bbox[0]);
      let x2 = screenX(text.bbox[2]);
      if (x2 < x1) [x1, x2] = [x2, x1];
      const y1 = screenY(text.bbox[1]);
      const y2 = screenY(text.bbox[3]);
      const hovered = index === state.hoveredText;
      if (hovered) {
        ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
        ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
      }
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = hovered ? "rgba(255,255,255,0.98)" : "rgba(255,255,255,0.82)";
      ctx.lineWidth = hovered ? 2 : 1.3;
      ctx.strokeRect(x1, y1, Math.max(1, x2 - x1), Math.max(1, y2 - y1));
      ctx.restore();
    });

    // Labels on top.
    ctx.font =
      '650 13px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif';
    ctx.textBaseline = "middle";
    objects.forEach((object, index) => {
      if (!Array.isArray(object.bbox) || object.bbox.length < 4) return;
      const color = PALETTE[index % PALETTE.length];
      const selected = index === state.selected;
      let x1 = screenX(object.bbox[0]);
      let x2 = screenX(object.bbox[2]);
      if (x2 < x1) [x1, x2] = [x2, x1];
      const y1 = screenY(object.bbox[1]);
      const text = `${object.name || "object"} ${scoreText(object)}`.trim();
      const padX = 8;
      const pillH = 23;
      const pillW = Math.min(
        ctx.measureText(text).width + padX * 2,
        state.view.w - 4,
      );
      let px = x1 - 1;
      if (px + pillW > state.view.x + state.view.w - 1) {
        px = state.view.x + state.view.w - pillW - 1;
      }
      px = Math.max(state.view.x + 1, px);
      let py = y1 - pillH + 1;
      if (py < state.view.y + 1) py = y1 + 2;
      if (py + pillH > state.view.y + state.view.h - 1) {
        py = state.view.y + state.view.h - pillH - 1;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      roundRect(px, py, pillW, pillH, 5);
      ctx.fillStyle = color;
      ctx.globalAlpha = selected ? 1 : 0.97;
      ctx.fill();
      ctx.globalAlpha = 1;
      if (selected) {
        ctx.strokeStyle = "rgba(255,255,255,0.78)";
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.fillStyle = inkFor(color);
      ctx.fillText(text, px + padX, py + pillH / 2 + 0.5, pillW - padX * 2);
    });
  }

  function cameraFrame() {
    if (!state.stream) {
      state.renderFrame = 0;
      return;
    }
    draw();
    state.renderFrame = requestAnimationFrame(cameraFrame);
  }

  function startRendering() {
    if (!state.renderFrame) {
      state.renderFrame = requestAnimationFrame(cameraFrame);
    }
  }

  /* ----------------------------------------------------------- request logic */

  function hasMedia() {
    return (
      (state.source === "camera" && state.video) ||
      (state.source === "image" && state.image)
    );
  }

  function currentOptions() {
    const options = {
      sections: [
        "scene",
        "objects",
        "regions",
        "text",
        "relations",
        "events",
        "reasoning",
      ],
      conf: Number(state.conf),
      text_conf: Number(state.conf),
      max_objects: 40,
      fields: ["bbox", "score", "description", "position"],
    };
    if (state.masks === "on") {
      options.fields.push("mask");
      options.mask_format = "polygons";
    }
    return options;
  }

  function readSchema() {
    let form;
    try {
      form = JSON.parse(schemaJson.value);
    } catch (error) {
      schemaError.textContent = `Invalid JSON: ${error.message}`;
      schemaError.hidden = false;
      return null;
    }
    if (!form || typeof form !== "object" || Array.isArray(form)) {
      schemaError.textContent = "The schema must be a JSON object of fields.";
      schemaError.hidden = false;
      return null;
    }
    if (!Object.keys(form).length) {
      schemaError.textContent = "Add at least one field to the schema.";
      schemaError.hidden = false;
      return null;
    }
    schemaError.hidden = true;
    return form;
  }

  function prepareImage(image) {
    const max = 1600;
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    const scale = Math.min(1, max / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    const off = document.createElement("canvas");
    off.width = w;
    off.height = h;
    const offCtx = off.getContext("2d");
    offCtx.fillStyle = "#050507";
    offCtx.fillRect(0, 0, w, h);
    offCtx.drawImage(image, 0, 0, w, h);
    state.imageDataUrl = off.toDataURL("image/jpeg", 0.92);
    state.resolution = { w: width, h: height };
  }

  function cameraImage() {
    const video = state.video;
    const width = Math.min(640, video.videoWidth || 640);
    const height = Math.max(1, Math.round((video.videoHeight / video.videoWidth) * width));
    capture.width = width;
    capture.height = height;
    captureCtx.drawImage(video, 0, 0, width, height);
    return {
      image: capture.toDataURL("image/jpeg", 0.86),
      width,
      height,
    };
  }

  async function analyze() {
    if (!hasMedia()) return;
    if (state.busy) {
      state.pending = true;
      return;
    }

    let image;
    let width;
    let height;
    if (state.source === "camera") {
      try {
        ({ image, width, height } = cameraImage());
      } catch (error) {
        return;
      }
    } else {
      if (!state.imageDataUrl) prepareImage(state.image);
      image = state.imageDataUrl;
      width = state.image.naturalWidth;
      height = state.image.naturalHeight;
    }

    const mode = state.mode;
    const sourceAtStart = state.source;
    let form = null;
    if (mode === "extract") {
      form = readSchema();
      if (!form) {
        showLooking(false);
        return;
      }
    }

    state.busy = true;
    showLooking(true);
    const started = performance.now();

    try {
      const endpoint = mode === "extract" ? "/api/extract" : "/api/describe";
      const body =
        mode === "extract"
          ? { image, language: state.lang, form }
          : { image, language: state.lang, options: currentOptions() };

      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || !data.ok) {
        throw new Error((data && data.error) || `HTTP ${response.status}`);
      }
      if (
        state.mode !== mode ||
        state.source !== sourceAtStart ||
        (sourceAtStart === "camera" && !state.stream)
      ) {
        return;
      }

      state.roundTripMs = performance.now() - started;
      state.inferenceMs = data.inference_ms;
      state.resolution =
        state.source === "camera" ? { w: width, h: height } : { w: width, h: height };
      state.timings.push(data.inference_ms);
      if (state.timings.length > 24) state.timings.shift();
      state.avgMs =
        state.timings.reduce((sum, value) => sum + value, 0) /
        state.timings.length;
      state.hadInference = true;
      downloadBtn.hidden = false;
      state.selected = -1;
      state.hovered = -1;
      state.hoveredText = -1;

      if (mode === "describe") {
        state.result = data.result || {};
        state.formResult = null;
      } else {
        state.formResult = data.result || {};
        state.result = null;
      }
      renderAll();
      draw();
      const box = $("ms-box");
      box.animate(
        [
          { borderColor: "#8d74ff", boxShadow: "0 0 0 0 rgba(124,92,255,.35)" },
          { borderColor: "#5a49a8", boxShadow: "0 0 0 7px rgba(124,92,255,0)" },
        ],
        { duration: 420, easing: "ease-out" },
      );
    } catch (error) {
      toast(error.message || "Inference failed");
    } finally {
      state.busy = false;
      if (!state.stream) showLooking(false);
      if (state.pending) {
        state.pending = false;
        setTimeout(analyze, 0);
      }
    }
  }

  function rerun() {
    if (!hasMedia()) return;
    if (state.stream) return; // the next camera pass picks up the new settings
    analyze();
  }

  function downloadAnnotated() {
    if (!hasMedia() || !state.hadInference) {
      toast("No annotated image to download");
      return;
    }
    draw();

    const objects = (state.mode === "describe" && state.result && Array.isArray(state.result.objects))
      ? state.result.objects
      : [];
    const texts = (state.mode === "describe" && state.result && Array.isArray(state.result.text))
      ? state.result.text
      : [];

    if (objects.length === 0 && texts.length === 0) {
      // No legends needed, just export the canvas as-is
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, -5);
      const mode = state.mode === "extract" ? "extract" : "describe";
      const filename = `mirage-${mode}-${timestamp}.png`;
      canvas.toBlob((blob) => {
        if (!blob) {
          toast("Failed to create image");
          return;
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
        toast(`Saved ${filename}`);
      }, "image/png");
      return;
    }

    // Create export canvas with extra space for legends
    const exportCanvas = document.createElement("canvas");
    const exportCtx = exportCanvas.getContext("2d");
    const padding = 16;
    const legendWidth = 380;
    const sectionGap = 16;
    const itemHeight = 26;
    const titleHeight = 30;

    // Calculate legend height
    const objVisible = objects.length > 0;
    const txtVisible = texts.length > 0;
    const objItems = objVisible ? Math.min(objects.length, 20) : 0;
    const txtItems = txtVisible ? Math.min(texts.length, 20) : 0;
    const objHeight = objVisible ? (titleHeight + objItems * itemHeight + 10) : 0;
    const txtHeight = txtVisible ? (titleHeight + txtItems * itemHeight + 10) : 0;
    const legendHeight = objHeight + txtHeight + (objVisible && txtVisible ? sectionGap : 0) + padding * 2;

    exportCanvas.width = canvas.width + legendWidth + padding;
    exportCanvas.height = Math.max(canvas.height, legendHeight);

    // Fill background
    exportCtx.fillStyle = "#030305";
    exportCtx.fillRect(0, 0, exportCanvas.width, exportCanvas.height);

    // Draw main canvas content
    exportCtx.drawImage(canvas, 0, 0);

    // Legend panel background
    const legendX = canvas.width + padding;
    let legendY = padding;

    // Draw panel background
    exportCtx.fillStyle = "rgba(11, 11, 16, 0.95)";
    exportCtx.fillRect(legendX, legendY, legendWidth, legendHeight - padding * 2);

    // Panel border
    exportCtx.strokeStyle = "#2a2a34";
    exportCtx.lineWidth = 1;
    exportCtx.strokeRect(legendX + 0.5, legendY + 0.5, legendWidth - 1, legendHeight - padding * 2 - 1);

    // Helper: draw legend section
    function drawLegendSection(title, items, getColor, getLabel, getSubLabel, getScore, maxItems = 20) {
      if (items.length === 0) return 0;

      const visibleItems = Math.min(items.length, maxItems);
      const sectionHeight = titleHeight + visibleItems * itemHeight + 10;

      // Title
      exportCtx.font = '600 13px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif';
      exportCtx.fillStyle = "#ececf2";
      exportCtx.textBaseline = "top";
      exportCtx.fillText(title, legendX + 12, legendY + 10);

      // Items
      exportCtx.font = '400 12px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif';
      exportCtx.textBaseline = "middle";

      for (let i = 0; i < visibleItems; i++) {
        const item = items[i];
        const y = legendY + titleHeight + i * itemHeight + 4;
        const color = getColor(i, item);

        // Color indicator
        exportCtx.beginPath();
        exportCtx.roundRect(legendX + 12, y + 1, 14, 14, 3);
        exportCtx.fillStyle = color;
        exportCtx.globalAlpha = 0.35;
        exportCtx.fill();
        exportCtx.globalAlpha = 1;
        exportCtx.strokeStyle = color;
        exportCtx.lineWidth = 2;
        exportCtx.stroke();

        // Main label
        exportCtx.fillStyle = "#d9d9e3";
        exportCtx.fillText(getLabel(i, item), legendX + 36, y + 8);

        // Sub-label (description, score, etc.)
        const sub = getSubLabel(i, item);
        if (sub) {
          exportCtx.font = '400 11px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif';
          exportCtx.fillStyle = "#8d8d9a";
          exportCtx.fillText(sub, legendX + 36, y + 8);
          exportCtx.font = '400 12px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif';
        }

        // Score
        const score = getScore(i, item);
        if (score) {
          exportCtx.fillStyle = "#8c8c99";
          exportCtx.font = '400 11px ui-monospace, SFMono-Regular, Menlo, monospace';
          exportCtx.textAlign = "right";
          exportCtx.fillText(score, legendX + legendWidth - 12, y + 8);
          exportCtx.textAlign = "left";
          exportCtx.font = '400 12px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif';
        }
      }

      // Truncation notice
      if (items.length > maxItems) {
        const y = legendY + titleHeight + visibleItems * itemHeight + 4;
        exportCtx.fillStyle = "#62626e";
        exportCtx.font = '400 11px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif';
        exportCtx.fillText(`+ ${items.length - maxItems} more…`, legendX + 12, y + 8);
      }

      return sectionHeight;
    }

    // Draw OBJECTS legend
    if (objVisible) {
      const selectedIdx = state.selected;
      const boxFormat = state.box;

      drawLegendSection(
        "OBJECTS",
        objects,
        (i) => PALETTE[i % PALETTE.length],
        (i, obj) => obj.name || "object",
        (i, obj) => {
          const desc = descriptionText(obj);
          const parts = [];
          if (desc) parts.push(desc);
          if (i === selectedIdx && Array.isArray(obj.bbox) && obj.bbox.length >= 4) {
            const [x1, y1, x2, y2] = obj.bbox;
            const vals = boxFormat === "xywh"
              ? [x1, y1, Math.round(x2 - x1), Math.round(y2 - y1)]
              : [Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2)];
            parts.push(`box: ${vals.join(", ")}`);
          }
          return parts.join("  •  ");
        },
        (i, obj) => typeof obj.score === "number" ? obj.score.toFixed(2) : ""
      );
      legendY += objHeight + (txtVisible ? sectionGap : 0);
    }

    // Draw TEXT (OCR) legend
    if (txtVisible) {
      drawLegendSection(
        "TEXT (OCR)",
        texts,
        (i) => PALETTE[(i + 100) % PALETTE.length],
        (i, item) => {
          const text = item.string || "";
          return text.length > 42 ? text.slice(0, 42) + "…" : text;
        },
        (i, item) => "",
        (i, item) => typeof item.score === "number" ? `(${item.score.toFixed(2)})` : ""
      );
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, -5);
    const mode = state.mode === "extract" ? "extract" : "describe";
    const filename = `mirage-${mode}-${timestamp}.png`;

    exportCanvas.toBlob((blob) => {
      if (!blob) {
        toast("Failed to create image");
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      toast(`Saved ${filename}`);
    }, "image/png");
  }

  /* --------------------------------------------------------------- rendering */

  function renderInference() {
    $("inference-ms").textContent =
      state.inferenceMs == null ? "—" : String(Math.round(state.inferenceMs));
    const resolution = state.resolution;
    $("inference-meta").textContent = `round trip ${
      state.roundTripMs == null ? "—" : `${Math.round(state.roundTripMs)} ms`
    } · ${resolution ? `${resolution.w}×${resolution.h}` : "—"}`;
    $("inference-avg").textContent = `avg ${
      state.avgMs == null ? "—" : `${Math.round(state.avgMs)} ms`
    }`;
  }

  function renderForm() {
    formBlock.hidden = state.mode !== "extract";
    if (state.mode !== "extract") return;
    formFields.replaceChildren();
    const form = state.formResult && state.formResult.form;
    if (!form || typeof form !== "object" || !Object.keys(form).length) {
      formFields.append(placeholder());
      return;
    }

    for (const [name, field] of Object.entries(form)) {
      const wrapper = el("div", "form-field");
      wrapper.append(el("div", "form-name", name));

      let entries = null;
      if (field && typeof field === "object" && field.probabilities) {
        entries = Object.entries(field.probabilities);
      } else if (field && typeof field === "object" && field.probability != null) {
        entries = [[field.value, field.probability]];
      } else if (field && typeof field === "object" && field.value != null) {
        entries = [[field.value, 1]];
      }

      if (entries && entries.length) {
        entries.sort((a, b) => Number(b[1]) - Number(a[1]));
        for (const [key, probability] of entries) {
          const p = Math.max(0, Math.min(1, Number(probability) || 0));
          const row = el("div", "form-row");
          const label = key === "-" || key == null ? "–" : String(key);
          const labelEl = el("span", "form-row-label", label);
          labelEl.title = label;
          const track = el("div", "form-row-track");
          const bar = el("div", "form-row-bar");
          bar.style.width = `${p > 0 ? Math.max(1.2, p * 100) : 0}%`;
          track.append(bar);
          row.append(labelEl, track, el("span", "form-row-pct", `${Math.round(p * 100)}%`));
          wrapper.append(row);
        }
      } else {
        const row = el("div", "form-row");
        row.append(
          el("span", "form-row-label", valueText(field && field.value)),
          el("span", "form-row-pct", "—"),
        );
        wrapper.append(row);
      }
      formFields.append(wrapper);
    }
  }

  function renderScene() {
    sceneEl.replaceChildren();
    const scene = state.mode === "describe" && state.result ? state.result.scene : null;
    const entries =
      scene && typeof scene === "object" ? Object.entries(scene).filter(([, v]) => v != null && v !== "") : [];
    if (!entries.length) {
      sceneEl.append(placeholder());
      return;
    }
    for (const [key, value] of entries) {
      const chip = el("span", "chip");
      chip.append(el("span", "chip-key", key));
      const valueEl = el("span", "chip-value", valueText(value));
      valueEl.title = valueText(value);
      chip.append(valueEl);
      sceneEl.append(chip);
    }
  }

  function renderObjects() {
    objectsEl.replaceChildren();
    const objects =
      state.mode === "describe" && state.result && Array.isArray(state.result.objects)
        ? state.result.objects
        : [];

    if (!objects.length) {
      objectsEl.append(
        placeholder(
          state.hadInference ? "nothing above the confidence threshold" : "—",
        ),
      );
      return;
    }

    objects.forEach((object, index) => {
      const row = el("div", "obj-row");
      if (index === state.selected) row.classList.add("is-selected");
      row.title = `${object.name || "object"} — click to highlight`;

      const dot = el("span", "obj-dot");
      dot.style.background = PALETTE[index % PALETTE.length];
      row.append(dot, el("span", "obj-name", object.name || "object"));

      const description = descriptionText(object);
      if (description) {
        const desc = el("span", "obj-desc", description);
        desc.title = description;
        row.append(desc);
      }

      const score = scoreText(object);
      if (score) row.append(el("span", "obj-score", score));

      if (index === state.selected && Array.isArray(object.bbox) && object.bbox.length >= 4) {
        const [x1, y1, x2, y2] = object.bbox;
        const values =
          state.box === "xywh"
            ? [x1, y1, x2 - x1, y2 - y1]
            : [x1, y1, x2, y2];
        row.append(
          el(
            "span",
            "obj-coords",
            `box: ${values.map((value) => Math.round(value)).join(", ")}`,
          ),
        );
      }

      row.addEventListener("click", () => {
        state.selected = state.selected === index ? -1 : index;
        renderObjects();
        draw();
      });
      row.addEventListener("mouseenter", () => {
        state.hovered = index;
        draw();
      });
      row.addEventListener("mouseleave", () => {
        if (state.hovered === index) {
          state.hovered = -1;
          draw();
        }
      });
      objectsEl.append(row);
    });
  }

  function renderText() {
    ocrEl.replaceChildren();
    const texts =
      state.mode === "describe" && state.result && Array.isArray(state.result.text)
        ? state.result.text
        : [];
    if (!texts.length) {
      ocrEl.append(placeholder());
      return;
    }
    texts.forEach((item, index) => {
      const row = el("div", "ocr-row");
      const text = el("span", "ocr-text", item.string || "");
      text.title = item.string || "";
      row.append(text);
      if (typeof item.score === "number") {
        row.append(el("span", "ocr-score", item.score.toFixed(2)));
      }
      row.addEventListener("mouseenter", () => {
        state.hoveredText = index;
        draw();
      });
      row.addEventListener("mouseleave", () => {
        if (state.hoveredText === index) {
          state.hoveredText = -1;
          draw();
        }
      });
      ocrEl.append(row);
    });
  }

  function renderRelations() {
    relationsEl.replaceChildren();
    if (state.mode !== "describe" || !state.result) {
      relationsEl.append(placeholder());
      return;
    }

    const relations = Array.isArray(state.result.relations) ? state.result.relations : [];
    const events = Array.isArray(state.result.events) ? state.result.events : [];
    const regions = Array.isArray(state.result.regions) ? state.result.regions : [];
    let count = 0;

    for (const relation of relations) {
      if (!relation || typeof relation !== "object") continue;
      if (relation.subject != null && relation.predicate != null) {
        relationsEl.append(
          el(
            "div",
            "rel-line",
            `subject: ${relation.subject}, predicate: ${relation.predicate}, object: ${relation.object ?? "—"}`,
          ),
        );
        count += 1;
      }
    }

    for (const event of events) {
      if (!event || typeof event !== "object") continue;
      if (event.subject != null && event.predicate != null) {
        relationsEl.append(
          el(
            "div",
            "rel-line",
            `subject: ${event.subject}, predicate: ${event.predicate}, object: ${event.object ?? "—"}`,
          ),
        );
      } else {
        relationsEl.append(
          el(
            "div",
            "rel-line",
            Object.entries(event)
              .map(([key, value]) => `${key}: ${valueText(value)}`)
              .join(", "),
          ),
        );
      }
      count += 1;
    }

    for (const region of regions) {
      if (!region || typeof region !== "object") continue;
      const parts = [];
      if (region.id != null) parts.push(`id: ${region.id}`);
      if (region.name != null) parts.push(`name: ${region.name}`);
      if (region.position != null) parts.push(`position: ${region.position}`);
      if (region.description != null) {
        parts.push(`description: ${valueText(region.description)}`);
      }
      relationsEl.append(el("div", "region-line", parts.join(", ")));
      count += 1;
    }

    if (!count) relationsEl.append(placeholder());
  }

  function renderReasoning() {
    reasoningEl.replaceChildren();
    const reasoning =
      state.mode === "describe" && state.result ? state.result.reasoning : null;
    if (!reasoning) {
      reasoningEl.append(placeholder());
      return;
    }
    reasoningEl.append(el("span", "", String(reasoning)));
  }

  function renderAll() {
    renderInference();
    renderForm();
    renderScene();
    renderObjects();
    renderText();
    renderRelations();
    renderReasoning();
  }

  /* ------------------------------------------------------------- interaction */

  function canvasPoint(event) {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function hitObject(event) {
    if (state.mode !== "describe" || !state.result) return -1;
    const point = canvasPoint(event);
    const view = state.view;
    if (
      point.x < view.x ||
      point.x > view.x + view.w ||
      point.y < view.y ||
      point.y > view.y + view.h
    ) {
      return -1;
    }
    let nx = ((point.x - view.x) / view.w) * 1000;
    if (view.mirror) nx = 1000 - nx;
    const ny = ((point.y - view.y) / view.h) * 1000;
    const objects = Array.isArray(state.result.objects) ? state.result.objects : [];
    for (let index = objects.length - 1; index >= 0; index -= 1) {
      const bbox = objects[index].bbox;
      if (
        Array.isArray(bbox) &&
        bbox.length >= 4 &&
        nx >= bbox[0] &&
        nx <= bbox[2] &&
        ny >= bbox[1] &&
        ny <= bbox[3]
      ) {
        return index;
      }
    }
    return -1;
  }

  function onCanvasMove(event) {
    if (state.mode !== "describe") {
      canvas.style.cursor = "default";
      return;
    }
    const hit = hitObject(event);
    canvas.style.cursor = hit >= 0 ? "pointer" : "default";
    if (hit !== state.hovered) {
      state.hovered = hit;
      draw();
    }
  }

  function onCanvasClick(event) {
    if (state.mode !== "describe") return;
    const hit = hitObject(event);
    state.selected = hit;
    renderObjects();
    draw();
  }

  function setMode(mode) {
    if (state.mode === mode) return;
    state.mode = mode;
    $("tab-describe").classList.toggle("is-active", mode === "describe");
    $("tab-extract").classList.toggle("is-active", mode === "extract");
    $("tab-describe").setAttribute("aria-selected", String(mode === "describe"));
    $("tab-extract").setAttribute("aria-selected", String(mode === "extract"));
    extractPanel.hidden = mode !== "extract";
    state.selected = -1;
    state.hovered = -1;
    state.hoveredText = -1;
    if (mode === "describe") state.formResult = null;
    else state.result = null;
    renderAll();
    draw();
    if (hasMedia() && !state.stream) analyze();
  }

  async function loadFile(file) {
    if (!file || !file.type.startsWith("image/")) {
      toast("Choose an image file.");
      return;
    }
    if (state.stream) stopCamera(false);
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      state.image = image;
      state.source = "image";
      state.imageDataUrl = null;
      state.result = null;
      state.formResult = null;
      state.hadInference = false;
      downloadBtn.hidden = true;
      state.selected = -1;
      state.hovered = -1;
      state.hoveredText = -1;
      state.inferenceMs = null;
      state.roundTripMs = null;
      state.avgMs = null;
      state.timings = [];
      prepareImage(image);
      empty.hidden = true;
      renderAll();
      resizeCanvas();
      analyze();
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      toast("That image could not be opened.");
    };
    image.src = url;
  }

  async function startCamera() {
    if (state.stream) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast("This browser does not expose a camera API.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: "user",
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
      });
      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      state.stream = stream;
      state.video = video;
      await new Promise((resolve) => {
        if (video.readyState >= 2) resolve();
        else video.onloadedmetadata = () => resolve();
      });
      await video.play();
      state.source = "camera";
      state.imageDataUrl = null;
      state.result = null;
      state.formResult = null;
      state.hadInference = false;
      downloadBtn.hidden = true;
      state.selected = -1;
      state.hovered = -1;
      state.hoveredText = -1;
      state.inferenceMs = null;
      state.roundTripMs = null;
      state.avgMs = null;
      state.timings = [];
      empty.hidden = true;
      cameraBtn.textContent = "Stop camera";
      cameraBtn.classList.remove("btn-dark");
      cameraBtn.classList.add("btn-danger");
      showLooking(true);
      startRendering();
      const run = ++state.cameraRun;
      cameraLoop(run);
      renderAll();
    } catch (error) {
      toast(`Camera unavailable: ${error.message || error.name}`);
    }
  }

  async function cameraLoop(run) {
    while (state.stream && run === state.cameraRun) {
      await analyze();
      if (!state.stream || run !== state.cameraRun) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  function stopCamera(resumeImage = true) {
    state.cameraRun += 1;
    if (state.stream) {
      for (const track of state.stream.getTracks()) track.stop();
    }
    state.stream = null;
    state.video = null;
    state.source = state.image && resumeImage ? "image" : null;
    cameraBtn.textContent = "Live camera";
    cameraBtn.classList.remove("btn-danger");
    cameraBtn.classList.add("btn-dark");
    showLooking(false);
    if (state.renderFrame) {
      cancelAnimationFrame(state.renderFrame);
      state.renderFrame = 0;
    }
    state.result = null;
    state.formResult = null;
    state.hadInference = false;
    downloadBtn.hidden = true;
    state.selected = -1;
    state.hovered = -1;
    state.hoveredText = -1;
    if (state.source === "image") {
      empty.hidden = true;
      renderAll();
      draw();
      analyze();
    } else {
      empty.hidden = false;
      renderAll();
      draw();
    }
  }

  /* ---------------------------------------------------------------- schema UI */

  function presetSource(name) {
    if (name === "Custom") return state.customText;
    return JSON.stringify(SCHEMAS[name], null, 2);
  }

  function applySchema(name) {
    state.schemaName = name;
    schemaSelect.value = name;
    schemaJson.value = presetSource(name);
    schemaError.hidden = true;
  }

  function initSchemas() {
    applySchema(state.schemaName);
  }

  function markCustom() {
    if (schemaSelect.value !== "Custom") {
      schemaSelect.value = "Custom";
      state.schemaName = "Custom";
    }
    state.customText = schemaJson.value;
  }

  /* ------------------------------------------------------------------ status */

  async function refreshStatus() {
    try {
      const response = await fetch("/api/status", { cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json();
      if (!data.ok) return;
      $("machine-text").textContent = `${data.machine} · ${data.vcpu} vCPU · ${Number(
        data.rss_mb,
      ).toFixed(1)} MB RSS`;
      $("model-pill").textContent = `${data.model} · ${data.params} params · ${data.size_mb} MB`;
      if (data.state === "error" && !statusErrorShown) {
        statusErrorShown = true;
        toast(`Mirage could not load: ${data.error}`, true);
      }
    } catch {
      /* the server is probably still starting */
    }
  }

  /* ------------------------------------------------------------------ wiring */

  function setupSettings() {
    const stored = (() => {
      try {
        return JSON.parse(localStorage.getItem("mirage-lens-settings") || "{}");
      } catch {
        return {};
      }
    })();

    if (typeof stored.conf === "number") state.conf = stored.conf;
    if (typeof stored.lang === "string" && ["en", "de", "fr", "es", "it", "nl", "pl"].includes(stored.lang)) {
      state.lang = stored.lang;
    }
    if (stored.masks === "on" || stored.masks === "off") state.masks = stored.masks;
    if (stored.box === "xyxy" || stored.box === "xywh") state.box = stored.box;
    if (typeof stored.schemaName === "string" && stored.schemaName in SCHEMAS) {
      state.schemaName = stored.schemaName;
    }
    if (typeof stored.customSchema === "string" && stored.customSchema.trim()) {
      state.customText = stored.customSchema;
    }

    $("conf").value = state.conf.toFixed(2);
    $("conf-value").textContent = state.conf.toFixed(2);
    $("lang").value = state.lang;
    $("masks").value = state.masks;
    $("box").value = state.box;
    updateRange();

    $("conf").addEventListener("input", (event) => {
      state.conf = Number(event.target.value);
      $("conf-value").textContent = state.conf.toFixed(2);
      updateRange();
      saveSettings();
    });
    $("conf").addEventListener("change", rerun);
    $("lang").addEventListener("change", (event) => {
      state.lang = event.target.value;
      saveSettings();
      rerun();
    });
    $("masks").addEventListener("change", (event) => {
      state.masks = event.target.value;
      saveSettings();
      rerun();
    });
    $("box").addEventListener("change", (event) => {
      state.box = event.target.value;
      saveSettings();
      renderObjects();
    });
  }

  function updateRange() {
    $("conf").style.setProperty("--pct", `${state.conf * 100}%`);
  }

  function saveSettings() {
    try {
      localStorage.setItem(
        "mirage-lens-settings",
        JSON.stringify({
          conf: state.conf,
          lang: state.lang,
          masks: state.masks,
          box: state.box,
          schemaName: schemaSelect.value,
          customSchema: state.customText,
        }),
      );
    } catch {
      /* private mode */
    }
  }

  function bindEvents() {
    $("tab-describe").addEventListener("click", () => setMode("describe"));
    $("tab-extract").addEventListener("click", () => setMode("extract"));
    $("upload-btn").addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = "";
      if (file) loadFile(file);
    });
    cameraBtn.addEventListener("click", () => {
      if (state.stream) stopCamera();
      else startCamera();
    });
    downloadBtn.addEventListener("click", downloadAnnotated);

    canvas.addEventListener("mousemove", onCanvasMove);
    canvas.addEventListener("mouseleave", () => {
      if (state.hovered !== -1) {
        state.hovered = -1;
        draw();
      }
      canvas.style.cursor = "default";
    });
    canvas.addEventListener("click", onCanvasClick);

    stage.addEventListener("dragover", (event) => {
      event.preventDefault();
      stage.classList.add("dragging");
    });
    stage.addEventListener("dragleave", (event) => {
      if (!stage.contains(event.relatedTarget)) stage.classList.remove("dragging");
    });
    stage.addEventListener("drop", (event) => {
      event.preventDefault();
      stage.classList.remove("dragging");
      const file = event.dataTransfer && event.dataTransfer.files[0];
      if (file) loadFile(file);
    });
    document.addEventListener("paste", (event) => {
      const items = event.clipboardData && event.clipboardData.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            loadFile(file);
            break;
          }
        }
      }
    });

    schemaSelect.addEventListener("change", () => {
      applySchema(schemaSelect.value);
      saveSettings();
    });
    schemaJson.addEventListener("input", () => {
      markCustom();
      schemaError.hidden = true;
      saveSettings();
    });
    $("run-extract").addEventListener("click", () => {
      const form = readSchema();
      if (!form) return;
      if (!hasMedia()) {
        toast("Upload a photo or start the camera first.");
        return;
      }
      if (state.mode !== "extract") setMode("extract");
      else analyze();
    });

    const observer = new ResizeObserver(resizeCanvas);
    observer.observe(stage);
    window.addEventListener("resize", resizeCanvas);
  }

  /* -------------------------------------------------------------------- init */

  setupSettings();
  initSchemas();
  bindEvents();
  renderAll();
  resizeCanvas();
  refreshStatus();
  setInterval(refreshStatus, 5000);
})();
