import Cropper from "https://unpkg.com/cropperjs@1.6.2/dist/cropper.esm.js";

import {
  renderDevicePixels,
  getProcessingPreset,
  getProcessingPresetOptions,
  OUTPUT_WIDTH,
  OUTPUT_HEIGHT
} from "./epd-render.js";

import { authFetch, AuthError } from "./auth.js";

const fileInput = document.getElementById("fileInput");
const imageToCrop = document.getElementById("imageToCrop");
const deviceCanvas = document.getElementById("deviceCanvas");
const deviceZoom = document.getElementById("deviceZoom");
const previewStatus = document.getElementById("previewStatus");
const uploadBtn = document.getElementById("uploadBtn");

const downloadBtn = document.getElementById("downloadBtn");

const rotateRightBtn = document.getElementById("rotateRightBtn");
const editImageBtn = document.getElementById("editImageBtn");
const controlsPanel = document.getElementById("controlsPanel");
const adjustmentControls = document.getElementById("adjustmentControls");

const progressText = document.getElementById("progressText");

const DEFAULT_CONFIG = {
  "palette": "aitjcizeSpectra6Palette",
  "imageAdjustmentOptions": {
    "toneMapping": {
      "exposure": 0,
      "saturation": 0.05,
      "contrast": 0,
      "strength": 0,
      "shadowBoost": 0,
      "highlightCompress": 0,
      "midpoint": 0.5
    },
    "clarity": {
      "amount": 0
    },
    "dynamicRangeCompression": {
      "mode": "display",
      "strength": 0.85,
      "lowPercentile": 0.01,
      "highPercentile": 0.99
    }
  },
  "canvasDitherOptions": {
    "serpentine": true,
    "errorDiffusionMatrix": "stucki",
    "colorMatching": "rgb",
    "keepWhitesClean": false
  }
};

const config = structuredClone(DEFAULT_CONFIG);

let cropper = null;
let uploadedFiles = [];

function getNestedValue(source, path) {
  return path.split(".").reduce((value, key) => value?.[key], source);
}

function setNestedValue(source, path, value) {
  const keys = path.split(".");
  const lastKey = keys.pop();
  const current = keys.reduce((value, key) => value[key], source);
  current[lastKey] = value;
}

function formatSliderValue(path, value) {
  return path.includes("Percentile") ? value.toFixed(3) : value.toFixed(2);
}

// ----------------------------
// Presets
// ----------------------------
// Copies one of epdoptimize's presets into the controls. Every tone value is
// filled in, so the sliders show exactly what the preset does and can be
// tweaked from there.
function applyPreset(name) {
  if (name === "default") {
    const fresh = structuredClone(DEFAULT_CONFIG);
    config.imageAdjustmentOptions = fresh.imageAdjustmentOptions;
    config.canvasDitherOptions = fresh.canvasDitherOptions;
    return;
  }

  const preset = getProcessingPreset(name);
  if (!preset) return;
  const tone = preset.toneMapping ?? {};
  const range = preset.dynamicRangeCompression ?? { mode: "off" };
  const scurveOnly = tone.mode === "scurve";
  const contrastOnly = tone.mode === "contrast";
  const current = config.imageAdjustmentOptions;

  config.imageAdjustmentOptions = {
    toneMapping: {
      exposure: tone.exposure ?? 0,
      saturation: tone.saturation ?? 0,
      // A preset uses either plain contrast or an S-curve. Zeroing the other
      // one gives the same result without needing a tone "mode".
      contrast: scurveOnly ? 0 : tone.contrast ?? 0,
      strength: contrastOnly ? 0 : tone.strength ?? (scurveOnly ? 0.9 : 0),
      shadowBoost: tone.shadowBoost ?? 0,
      highlightCompress: tone.highlightCompress ?? -1.5,
      midpoint: tone.midpoint ?? 0.5
    },
    clarity: { amount: 0 },
    dynamicRangeCompression: {
      mode: range.mode ?? "display",
      strength: range.strength ?? 1,
      lowPercentile: range.lowPercentile ?? current.dynamicRangeCompression.lowPercentile,
      highPercentile: range.highPercentile ?? current.dynamicRangeCompression.highPercentile
    },
    ...(preset.paperNormalization ? { paperNormalization: structuredClone(preset.paperNormalization) } : {})
  };
  config.canvasDitherOptions = {
    ...config.canvasDitherOptions,
    errorDiffusionMatrix: preset.errorDiffusionMatrix ?? config.canvasDitherOptions.errorDiffusionMatrix,
    colorMatching: preset.colorMatching ?? "rgb"
  };
}

// ----------------------------
// Adjustment controls
// ----------------------------
// path is inside config. type: "range" (default), "select" or "checkbox".
// visibleWhen(rangeMode): only shown when it returns true.
const DITHER_PATTERNS = [
  { value: "stucki", label: "Stucki (smooth)" },
  { value: "floydSteinberg", label: "Floyd–Steinberg (sharp)" },
  { value: "atkinson", label: "Atkinson (high contrast)" },
  { value: "jarvis", label: "Jarvis (smoothest)" },
  { value: "sierra3", label: "Sierra" },
  { value: "sierra2", label: "Sierra Lite" },
  { value: "burkes", label: "Burkes" },
];

const controlDefinitions = [
  {
    path: "preset",
    label: "Preset",
    type: "select",
    options: () => [
      { value: "custom", label: "Custom" },
      { value: "default", label: "Site default" },
      ...getProcessingPresetOptions().map(p => ({ value: p.value, label: p.title }))
    ],
    hint: "Sets all the controls at once. You can fine-tune them afterwards.",
  },
  {
    path: "canvasDitherOptions.errorDiffusionMatrix",
    label: "Dither Pattern",
    type: "select",
    options: () => DITHER_PATTERNS,
    hint: "How the dots are spread to mix the 6 inks. Zoom into the preview to compare.",
  },
  { path: "imageAdjustmentOptions.toneMapping.exposure", label: "Exposure", min: -2, max: 2, step: 0.01 },
  { path: "imageAdjustmentOptions.toneMapping.saturation", label: "Saturation", min: -1, max: 1, step: 0.01 },
  { path: "imageAdjustmentOptions.toneMapping.contrast", label: "Contrast", min: -1, max: 1, step: 0.01 },
  { path: "imageAdjustmentOptions.clarity.amount", label: "Clarity", min: -1, max: 1, step: 0.01 },
  { path: "imageAdjustmentOptions.toneMapping.strength", label: "Tone Strength", min: 0, max: 1, step: 0.01 },
  { path: "imageAdjustmentOptions.toneMapping.shadowBoost", label: "Shadow Boost", min: 0, max: 1, step: 0.01 },
  { path: "imageAdjustmentOptions.toneMapping.highlightCompress", label: "Highlight Compress", min: -2, max: 2, step: 0.01 },
  { path: "imageAdjustmentOptions.toneMapping.midpoint", label: "Midpoint", min: 0, max: 1, step: 0.01 },
  {
    path: "imageAdjustmentOptions.dynamicRangeCompression.mode",
    label: "Range Mode",
    type: "select",
    options: () => [
      { value: "off", label: "Off" },
      { value: "display", label: "Display" },
      { value: "auto", label: "Auto (per image)" },
    ],
    hint: "Display treats every image the same. Auto fits each image's own darkest and brightest tones, set by the percentile sliders.",
  },
  { path: "imageAdjustmentOptions.dynamicRangeCompression.strength", label: "Range Strength", min: 0, max: 1, step: 0.01,
    visibleWhen: mode => mode !== "off" },
  // epdoptimize only uses the percentiles in "auto" mode.
  { path: "imageAdjustmentOptions.dynamicRangeCompression.lowPercentile", label: "Low Percentile", min: 0, max: 0.1, step: 0.001,
    visibleWhen: mode => mode === "auto" },
  { path: "imageAdjustmentOptions.dynamicRangeCompression.highPercentile", label: "High Percentile", min: 0.9, max: 1, step: 0.001,
    visibleWhen: mode => mode === "auto" },
  {
    path: "canvasDitherOptions.keepWhitesClean",
    label: "Keep whites clean",
    type: "checkbox",
    hint: "Turns near-white areas (backgrounds, paper, bright sky) into solid panel white instead of speckled dots.",
  },
];

// { definition, card, sync } for every control. sync() redraws it from config.
const controls = [];
let presetValue = "default";

function controlId(definition) {
  return `control-${definition.path}`;
}

function readControl(definition) {
  return definition.path === "preset" ? presetValue : getNestedValue(config, definition.path);
}

// Hides the controls that do nothing in the current Range Mode.
function updateControlVisibility() {
  const mode = config.imageAdjustmentOptions.dynamicRangeCompression.mode;
  for (const { definition, card } of controls) {
    card.hidden = definition.visibleWhen ? !definition.visibleWhen(mode) : false;
  }
}

function syncControls() {
  for (const control of controls) control.sync();
  updateControlVisibility();
}

function onControlChanged(definition, value) {
  if (definition.path === "preset") {
    if (value === "custom") return;
    applyPreset(value);
    presetValue = value;
  } else {
    setNestedValue(config, definition.path, value);
    presetValue = "custom";
  }
  syncControls();
  requestPreview();
}

function addLabelAndHint(card, definition, input) {
  const label = document.createElement("label");
  label.className = "slider-label";
  label.htmlFor = input.id;
  label.textContent = definition.label;

  if (definition.type === "checkbox") {
    label.prepend(input, " ");
    label.classList.add("control-checkbox");
    card.append(label);
  } else {
    card.append(label, input);
  }

  if (definition.hint) {
    const hint = document.createElement("p");
    hint.className = "control-hint";
    hint.textContent = definition.hint;
    card.append(hint);
  }
}

function createSelect(definition, card) {
  const select = document.createElement("select");
  select.id = controlId(definition);
  select.className = "control-select";
  for (const option of definition.options()) {
    select.add(new Option(option.label, option.value));
  }
  select.addEventListener("change", () => onControlChanged(definition, select.value));
  addLabelAndHint(card, definition, select);
  return () => { select.value = readControl(definition); };
}

function createCheckbox(definition, card) {
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.id = controlId(definition);
  checkbox.addEventListener("change", () => onControlChanged(definition, checkbox.checked));
  addLabelAndHint(card, definition, checkbox);
  return () => { checkbox.checked = Boolean(readControl(definition)); };
}

function createSlider(definition, card) {
  const header = document.createElement("div");
  header.className = "slider-header";

  const input = document.createElement("input");
  input.type = "range";
  input.id = controlId(definition);
  input.min = definition.min;
  input.max = definition.max;
  input.step = definition.step;

  const label = document.createElement("label");
  label.className = "slider-label";
  label.htmlFor = input.id;
  label.textContent = definition.label;

  const valueLabel = document.createElement("span");
  valueLabel.className = "slider-value";

  header.append(label, valueLabel);
  card.append(header, input);

  input.addEventListener("input", () => onControlChanged(definition, Number(input.value)));
  return () => {
    const value = readControl(definition);
    input.value = value;
    valueLabel.textContent = formatSliderValue(definition.path, value);
  };
}

function createAdjustmentControls() {
  if (!adjustmentControls) return;

  adjustmentControls.innerHTML = "";
  controls.length = 0;

  for (const definition of controlDefinitions) {
    const card = document.createElement("div");
    card.className = "slider-card";
    adjustmentControls.appendChild(card);

    const create = { select: createSelect, checkbox: createCheckbox }[definition.type] ?? createSlider;
    controls.push({ definition, card, sync: create(definition, card) });
  }

  syncControls();
}

// ----------------------------
// Load image into Cropper
// ----------------------------
const fileNameDisplay = document.getElementById("fileName");

createAdjustmentControls();

if (editImageBtn && controlsPanel) {
  editImageBtn.addEventListener("click", () => {
    controlsPanel.classList.toggle("is-hidden");
    editImageBtn.textContent = controlsPanel.classList.contains("is-hidden")
      ? "Edit Image"
      : "Hide Controls";
  });
}

fileInput.addEventListener("change", () => {
  uploadedFiles = Array.from(fileInput.files);

  if (uploadedFiles.length === 0) {
    document.body.classList.remove("has-image");
    imageToCrop.src = "";
    fileNameDisplay.textContent = "No file chosen";
    return;
  }

  fileNameDisplay.textContent =
    uploadedFiles.length === 1
      ? uploadedFiles[0].name
      : `${uploadedFiles.length} files selected`;

  const reader = new FileReader();

  reader.onload = e => {
    imageToCrop.src = e.target.result;
    document.body.classList.add("has-image");
  };

  reader.readAsDataURL(uploadedFiles[0]);
});

// ----------------------------
// Initialize Cropper with LIVE preview
// ----------------------------
imageToCrop.onload = () => {
  if (cropper) cropper.destroy();

  cropper = new Cropper(imageToCrop, {
    aspectRatio: 3 / 4,
    viewMode: 0,
    autoCropArea: 1,
    responsive: true,
    background: false,
    preview: ".img-preview",
    // Fires when the cropper is ready and continuously while the crop moves.
    crop: () => requestPreview({ cropChanged: true }),
  });
};

// ----------------------------
// Live device preview
// ----------------------------
// After every crop or slider change:
//   1. A quick preview at half size (600x800) with faster range compression.
//      While you keep dragging, renders for outdated settings are skipped.
//   2. Once things settle, a sharp full-size (1200x1600) preview, exactly what
//      gets uploaded. A newer change cancels a sharp render in progress.
// Rendering happens in preview-worker.js so the page stays responsive.

const QUICK_SCALE = 0.5;
const FULL_PREVIEW_DELAY_MS = 350;

class CancelledError extends Error {}

function copyPixels({ width, height, data }) {
  return { width, height, data: new Uint8ClampedArray(data) };
}

// Runs renders in a worker. If the worker can't start, renders on the page.
class PreviewRenderer {
  constructor() {
    this.worker = null;
    this.broken = typeof Worker === "undefined";
    this.nextId = 1;
    this.pending = new Map();
  }

  start() {
    if (this.broken) return null;
    if (this.worker) return this.worker;
    try {
      this.worker = new Worker(new URL("./preview-worker.js", import.meta.url), { type: "module" });
    } catch (err) {
      console.warn("Preview worker unavailable, rendering on the page instead.", err);
      this.broken = true;
      return null;
    }
    this.worker.addEventListener("message", ({ data }) => {
      const job = this.pending.get(data.id);
      if (!job) return;
      this.pending.delete(data.id);
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data.pixels);
    });
    this.worker.addEventListener("error", (event) => {
      // Usually means the worker couldn't load. Finish its jobs on the page.
      console.warn("Preview worker failed, rendering on the page instead.", event.message);
      this.broken = true;
      const jobs = [...this.pending.values()];
      this.pending.clear();
      this.worker?.terminate();
      this.worker = null;
      for (const job of jobs) job.retry();
    });
    return this.worker;
  }

  // Abandons any render in progress (by restarting the worker).
  cancel() {
    if (this.pending.size === 0) return;
    this.worker?.terminate();
    this.worker = null;
    for (const job of this.pending.values()) job.reject(new CancelledError());
    this.pending.clear();
  }

  render(pixels, settings, fast) {
    const onPage = () => renderDevicePixels(copyPixels(pixels), settings, fast);
    const worker = this.start();
    if (!worker) return onPage();

    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const retry = () => onPage().then(resolve, reject);
      this.pending.set(id, { resolve, reject, retry });
      worker.postMessage({ id, pixels, settings, fast }); // copies the pixels
    });
  }
}

const quickRenderer = new PreviewRenderer();
const fullRenderer = new PreviewRenderer();
// Uploads and ZIP downloads use their own worker so preview changes never cancel them.
const exportRenderer = new PreviewRenderer();

function currentSettings() {
  return structuredClone({
    imageAdjustmentOptions: config.imageAdjustmentOptions,
    canvasDitherOptions: config.canvasDitherOptions
  });
}

// The cropped pixels only change when the crop does, not when a slider moves.
let cropVersion = 0;
const cropCache = { version: -1, quick: null, full: null };

function getCropPixels(quick) {
  if (!cropper) return null;
  if (cropCache.version !== cropVersion) {
    cropCache.version = cropVersion;
    cropCache.quick = null;
    cropCache.full = null;
  }

  const slot = quick ? "quick" : "full";
  if (!cropCache[slot]) {
    const scale = quick ? QUICK_SCALE : 1;
    const width = Math.round(OUTPUT_WIDTH * scale);
    const height = Math.round(OUTPUT_HEIGHT * scale);
    const canvas = cropper.getCroppedCanvas({
      width,
      height,
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high"
    });
    if (!canvas || !canvas.width) return null;
    const { data } = canvas.getContext("2d").getImageData(0, 0, width, height);
    cropCache[slot] = { width, height, data };
  }
  return cropCache[slot];
}

let previewVersion = 0; // goes up on every crop or slider change
let shown = { version: -1, full: false }; // what deviceCanvas shows now
let quickRunning = false;
let fullTimer = null;
const quickCanvas = document.createElement("canvas");

function setPreviewStatus(text) {
  if (previewStatus) previewStatus.textContent = text;
}

function drawPreview(pixels, version, full) {
  if (version < shown.version) return;

  const ctx = deviceCanvas.getContext("2d");
  const imageData = new ImageData(pixels.data, pixels.width, pixels.height);
  if (pixels.width === deviceCanvas.width && pixels.height === deviceCanvas.height) {
    ctx.putImageData(imageData, 0, 0);
  } else {
    quickCanvas.width = pixels.width;
    quickCanvas.height = pixels.height;
    quickCanvas.getContext("2d").putImageData(imageData, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(quickCanvas, 0, 0, deviceCanvas.width, deviceCanvas.height);
  }

  shown = { version, full };
  setPreviewStatus(full ? "Full quality · hover to zoom" : "Quick preview · sharpening…");
}

function requestPreview({ cropChanged = false } = {}) {
  if (!cropper) return;
  if (cropChanged) cropVersion++;
  previewVersion++;

  clearTimeout(fullTimer);
  fullRenderer.cancel(); // its settings are out of date now
  setPreviewStatus("Updating…");
  void runQuickPreviews();
}

// Keeps rendering quick previews until one matches the latest settings.
async function runQuickPreviews() {
  if (quickRunning) return; // the running loop will pick up the new settings
  quickRunning = true;
  try {
    while (shown.version !== previewVersion) {
      const version = previewVersion;
      const pixels = getCropPixels(true);
      if (!pixels) return;
      const result = await quickRenderer.render(pixels, currentSettings(), true);
      drawPreview(result, version, false);
    }
  } catch (err) {
    console.error(err);
    setPreviewStatus("Preview failed");
    return;
  } finally {
    quickRunning = false;
  }

  if (!shown.full) {
    fullTimer = setTimeout(() => {
      renderFullPreview().catch(err => {
        if (!(err instanceof CancelledError)) console.error(err);
      });
    }, FULL_PREVIEW_DELAY_MS);
  }
}

async function renderFullPreview() {
  const version = previewVersion;
  if (shown.version === version && shown.full) return;
  const pixels = getCropPixels(false);
  if (!pixels) return;
  const result = await fullRenderer.render(pixels, currentSettings(), false);
  if (version === previewVersion) drawPreview(result, version, true);
}

// Full-quality pixels for the current crop and settings, for uploading.
// Reuses the sharp preview when it's already up to date.
async function getFullQualityPixels() {
  if (!cropper) return null;
  if (shown.full && shown.version === previewVersion) {
    return deviceCanvas.getContext("2d").getImageData(0, 0, deviceCanvas.width, deviceCanvas.height);
  }
  const pixels = getCropPixels(false);
  if (!pixels) return null;
  return exportRenderer.render(pixels, currentSettings(), false);
}

// ----------------------------
// Hover to zoom the device preview
// ----------------------------
// Zooms so one preview pixel is one screen pixel, centred on the mouse.
if (deviceZoom) {
  const zoomTo = (event) => {
    if (event.pointerType && event.pointerType !== "mouse") return;
    const rect = deviceZoom.getBoundingClientRect();
    const scale = Math.max(2, deviceCanvas.width / rect.width);
    const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    deviceCanvas.style.transformOrigin = `${x * 100}% ${y * 100}%`;
    deviceCanvas.style.transform = `scale(${scale})`;
    deviceZoom.classList.add("is-zoomed");
  };
  deviceZoom.addEventListener("pointerenter", zoomTo);
  deviceZoom.addEventListener("pointermove", zoomTo);
  deviceZoom.addEventListener("pointerleave", () => {
    deviceCanvas.style.transform = "";
    deviceZoom.classList.remove("is-zoomed");
  });
}

// ----------------------------
// Batch processing helper
// ----------------------------
async function processImageFile(file, cropTemplate) {
  const img = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = reject;
      image.src = e.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });

  const cropCanvas = document.createElement("canvas");
  cropCanvas.width = OUTPUT_WIDTH;
  cropCanvas.height = OUTPUT_HEIGHT;
  const cropCtx = cropCanvas.getContext("2d");
  cropCtx.drawImage(
    img,
    cropTemplate.x,
    cropTemplate.y,
    cropTemplate.width,
    cropTemplate.height,
    0,
    0,
    OUTPUT_WIDTH,
    OUTPUT_HEIGHT
  );

  const { data } = cropCtx.getImageData(0, 0, OUTPUT_WIDTH, OUTPUT_HEIGHT);
  return exportRenderer.render(
    { width: OUTPUT_WIDTH, height: OUTPUT_HEIGHT, data },
    currentSettings(),
    false
  );
}

// ----------------------------
// BMP Export
// ----------------------------
// pixels: { width, height, data } (RGBA)
function pixelsToBMP({ width, height, data }) {
  const rowSize = Math.ceil((24 * width) / 32) * 4;
  const pixelDataSize = rowSize * height;
  const fileSize = 54 + pixelDataSize;

  const buffer = new ArrayBuffer(fileSize);
  const dv = new DataView(buffer);
  let p = 0;

  const u16 = v => { dv.setUint16(p, v, true); p += 2; };
  const u32 = v => { dv.setUint32(p, v, true); p += 4; };

  dv.setUint8(p++, 0x42);
  dv.setUint8(p++, 0x4D);
  u32(fileSize);
  u32(0);
  u32(54);

  u32(40);
  u32(width);
  u32(height);
  u16(1);
  u16(24);
  u32(0);
  u32(pixelDataSize);
  u32(2835);
  u32(2835);
  u32(0);
  u32(0);

  for (let y = height - 1; y >= 0; y--) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      dv.setUint8(p++, data[i + 2]);
      dv.setUint8(p++, data[i + 1]);
      dv.setUint8(p++, data[i]);
    }
    p += rowSize - width * 3;
  }

  return new Blob([buffer], { type: "image/bmp" });
}

// ----------------------------
// Upload
// ----------------------------
rotateRightBtn.addEventListener("click", () => {
  // rotate the underlying image data 90 degrees clockwise so cropping uses portrait orientation
  if (!imageToCrop.src) return;

  const img = new Image();
  img.onload = () => {
    const { naturalWidth: w, naturalHeight: h } = img;
    const canvas = document.createElement("canvas");
    canvas.width = h;
    canvas.height = w;
    const ctx = canvas.getContext("2d");

    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate((90 * Math.PI) / 180);
    ctx.drawImage(img, -w / 2, -h / 2);

    imageToCrop.src = canvas.toDataURL();
  };
  img.src = imageToCrop.src;
});

uploadBtn.textContent = "Upload To Frame";

uploadBtn.addEventListener("click", async () => {
  if (!cropper) {
    alert("Please select and crop an image first.");
    return;
  }

  uploadBtn.disabled = true;
  uploadBtn.textContent = "Uploading...";

  try {
    const pixels = await getFullQualityPixels();
    if (!pixels) throw new Error("Nothing to upload yet");

    const bmpBlob = pixelsToBMP(pixels);

    const UPLOAD_ENDPOINT =
      "https://dakkqppdipyhvam5k7hzyowupi0huiow.lambda-url.eu-north-1.on.aws/";

    const res = await authFetch(UPLOAD_ENDPOINT);
    if (!res.ok) {
      throw new Error(`Upload URL request failed (${res.status})`);
    }
    const { uploadUrl } = await res.json();

    // Presigned S3 URL: plain fetch, no passphrase header.

    const put = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "image/bmp" },
      body: bmpBlob
    });

    if (!put.ok) {
      throw new Error("Upload failed");
    }

    alert("Image uploaded!");

  } catch (err) {
    console.error(err);
    alert(err instanceof AuthError ? err.message : "Upload failed");
  } finally {
    uploadBtn.disabled = false;
    uploadBtn.textContent = "Upload To Frame";
  }
});

downloadBtn.addEventListener("click", async () => {
  if (!cropper || uploadedFiles.length === 0) {
    alert("Please select images first.");
    return;
  }

  const cropTemplate = cropper.getData(true);
  const zip = new JSZip();

  downloadBtn.disabled = true;
  downloadBtn.textContent = "Processing...";

  try {
    for (let i = 0; i < uploadedFiles.length; i++) {
      const file = uploadedFiles[i];

      const processedPixels = await processImageFile(
        file,
        cropTemplate
      );

      const bmpBlob = pixelsToBMP(processedPixels);

      const filename = file.name.replace(/\.[^/.]+$/, "");
      zip.file(`${filename}.bmp`, bmpBlob);

      downloadBtn.textContent = `Processing ${i + 1}/${uploadedFiles.length}`;
    }

    const zipBlob = await zip.generateAsync({ type: "blob" });

    const link = document.createElement("a");
    link.href = URL.createObjectURL(zipBlob);
    link.download = "processed-images.zip";
    link.click();

    URL.revokeObjectURL(link.href);

  } catch (err) {
    console.error(err);
    alert("An error occurred while processing images.");
  } finally {
    downloadBtn.disabled = false;
    downloadBtn.textContent = "Download BMPs (ZIP)";
  }
});