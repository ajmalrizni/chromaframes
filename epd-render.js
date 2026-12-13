// Turns cropped pixels into the frame's colours. Used by the page itself and
// by preview-worker.js, so both produce exactly the same result.
//
// epdoptimize is pinned so a new release can't change how images look (or
// break the site) without us choosing to upgrade.
import {
  ditherImage,
  ditherCanvas,
  applyImageDataAdjustments,
  replaceColors,
  aitjcizeSpectra6Palette,
  getProcessingPreset,
  getProcessingPresetOptions
} from "https://cdn.jsdelivr.net/npm/epdoptimize@1.4.2/+esm";

export { getProcessingPreset, getProcessingPresetOptions };

export const OUTPUT_WIDTH = 1200;
export const OUTPUT_HEIGHT = 1600;

// epdoptimize only needs getContext("2d") with getImageData/putImageData, so a
// tiny stand-in around ImageData works anywhere, including inside a worker.
function pixelCanvas(imageData) {
  const canvas = {
    width: imageData.width,
    height: imageData.height,
    getContext: () => ({
      getImageData: () => imageData,
      putImageData: (data) => { imageData = data; }
    })
  };
  return { canvas, result: () => imageData };
}

function emptyPixels(width, height) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

// settings: { imageAdjustmentOptions, canvasDitherOptions }
// fast: use the library's quicker range compression (for quick previews).
export function buildDitherOptions(settings, fast = false) {
  const adjustments = structuredClone(settings.imageAdjustmentOptions);
  const range = adjustments.dynamicRangeCompression;
  if (fast && range && typeof range === "object") range.quality = "fast";

  return {
    palette: aitjcizeSpectra6Palette,
    ditheringType: "errorDiffusion",
    errorDiffusionMatrix: settings.canvasDitherOptions.errorDiffusionMatrix || "stucki",
    serpentine: settings.canvasDitherOptions.serpentine ?? true,
    colorMatching: settings.canvasDitherOptions.colorMatching || "rgb",
    ...adjustments
  };
}

// "Keep whites clean": near-white, near-grey areas of the original (paper,
// white backgrounds, bright overcast sky) are set to exactly the panel's white
// after the adjustments, so dithering has no leftover error to scatter as dots.
// "Near white" is measured against the image's own whites, so it also works
// on slightly grey or cream scans.
const WHITE_MAX_CHROMA = 24;   // max - min channel difference counted as neutral
const WHITE_MIN_LUMA = 150;    // images with no whites brighter than this are left alone
const WHITE_TOLERANCE = 12;    // how far below the image's white still counts

const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function findCleanWhitePixels(data) {
  const histogram = new Uint32Array(256);
  const lumas = new Uint8Array(data.length / 4);
  const neutral = new Uint8Array(data.length / 4);
  let neutralCount = 0;

  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const l = Math.round(luma(r, g, b));
    lumas[p] = l;
    if (Math.max(r, g, b) - Math.min(r, g, b) <= WHITE_MAX_CHROMA) {
      neutral[p] = 1;
      histogram[l]++;
      neutralCount++;
    }
  }
  if (neutralCount === 0) return null;

  // the image's own white: the 99th percentile brightness of its neutral pixels
  let seen = 0;
  let imageWhite = 255;
  for (let l = 0; l < 256; l++) {
    seen += histogram[l];
    if (seen >= neutralCount * 0.99) { imageWhite = l; break; }
  }
  if (imageWhite < WHITE_MIN_LUMA) return null;

  const threshold = imageWhite - WHITE_TOLERANCE;
  for (let p = 0; p < neutral.length; p++) {
    if (neutral[p] && lumas[p] < threshold) neutral[p] = 0;
  }
  return neutral;
}

function paletteWhite() {
  let best = null;
  for (const entry of aitjcizeSpectra6Palette) {
    const hex = (entry.color ?? entry).replace("#", "");
    const rgb = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));
    if (!best || luma(...rgb) > luma(...best)) best = rgb;
  }
  return best;
}

// Takes { width, height, data } of the cropped image and returns the same
// shape in the frame's device colours. The input pixels are changed in place.
export async function renderDevicePixels(source, settings, fast = false) {
  const options = buildDitherOptions(settings, fast);
  const dithered = pixelCanvas(emptyPixels(source.width, source.height));

  if (settings.canvasDitherOptions.keepWhitesClean) {
    const whites = findCleanWhitePixels(source.data);
    // Same as ditherImage, split in two so the whites can be fixed in between.
    const adjusted = applyImageDataAdjustments(source, options) ?? source;
    if (whites) {
      const [r, g, b] = paletteWhite();
      const data = adjusted.data;
      for (let p = 0; p < whites.length; p++) {
        if (!whites[p]) continue;
        data[p * 4] = r;
        data[p * 4 + 1] = g;
        data[p * 4 + 2] = b;
      }
    }
    await ditherCanvas(pixelCanvas(adjusted).canvas, dithered.canvas, options);
  } else {
    await ditherImage(pixelCanvas(source).canvas, dithered.canvas, options);
  }

  const device = pixelCanvas(emptyPixels(source.width, source.height));
  replaceColors(dithered.canvas, device.canvas, aitjcizeSpectra6Palette);
  return device.result();
}
