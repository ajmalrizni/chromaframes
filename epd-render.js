// Turns cropped pixels into the frame's colours. Used by the page itself and
// by preview-worker.js, so both produce exactly the same result.
//
// epdoptimize is pinned so a new release can't change how images look (or
// break the site) without us choosing to upgrade.
import {
  ditherImage,
  replaceColors,
  aitjcizeSpectra6Palette
} from "https://cdn.jsdelivr.net/npm/epdoptimize@1.4.2/+esm";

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
    ...adjustments
  };
}

// Takes { width, height, data } of the cropped image and returns the same
// shape in the frame's device colours. The input pixels are changed in place.
export async function renderDevicePixels(source, settings, fast = false) {
  const input = pixelCanvas(source);
  const dithered = pixelCanvas(emptyPixels(source.width, source.height));
  await ditherImage(input.canvas, dithered.canvas, buildDitherOptions(settings, fast));

  const device = pixelCanvas(emptyPixels(source.width, source.height));
  replaceColors(dithered.canvas, device.canvas, aitjcizeSpectra6Palette);
  return device.result();
}
