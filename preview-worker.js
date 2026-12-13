// Renders device previews off the main thread, so sliders stay smooth while
// the image is being dithered.
import { renderDevicePixels } from "./epd-render.js";

self.addEventListener("message", async ({ data }) => {
  const { id, pixels, settings, fast } = data;
  try {
    const result = await renderDevicePixels(pixels, settings, fast);
    const out = { width: result.width, height: result.height, data: result.data };
    self.postMessage({ id, pixels: out }, [out.data.buffer]);
  } catch (err) {
    self.postMessage({ id, error: err?.message || String(err) });
  }
});
