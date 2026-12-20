import { parentPort } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { portraitFormat } from './actor-portraits.mjs';
import { widths, packFrames } from './card-variants.mjs';
import { defaultOptions } from './vendor/jsquash/webp/meta.js';

// No module loader, URL or filename is derived from a request. All codecs
// are bundled, and all pixel work happens off the server's event loop.
const wasm = name => readFile(new URL('./vendor/jsquash/' + name + '.wasm', import.meta.url));
const instantiate = async (factory, name) => factory.default({ wasmBinary: await wasm(name), printErr() {} });
const encoder = await instantiate(await import('./vendor/jsquash/webp/codec/enc/webp_enc.js'), 'webp/codec/enc/webp_enc');
let jpeg, png, webp;
async function decode(bytes) {
  const { extension, width, height } = portraitFormat(bytes);
  if (width * height > 16_000_000 || Math.min(width, height) < 24) return null;
  if (extension === 'jpg') {
    jpeg ??= await instantiate(await import('./vendor/jsquash/jpeg/codec/dec/mozjpeg_dec.js'), 'jpeg/codec/dec/mozjpeg_dec');
    return jpeg.decode(bytes, true);
  }
  if (extension === 'webp') {
    webp ??= await instantiate(await import('./vendor/jsquash/webp/codec/dec/webp_dec.js'), 'webp/codec/dec/webp_dec');
    return webp.decode(bytes);
  }
  if (extension === 'png' && !bytes.includes('acTL')) {
    if (!png) {
      png = await import('./vendor/jsquash/png/codec/pkg/squoosh_png.js');
      await png.default(await wasm('png/codec/pkg/squoosh_png_bg'));
    }
    return png.decode(bytes);
  }
}

// Area filter for a centered 3:2 crop. Weight fractional pixels,
// particularly around lettering when the source is only a little larger.
function resize(src, width) {
  const height = width / 3 * 2, { data, width: sw, height: sh } = src;
  const scale = Math.min(sw / width, sh / height);
  const left = (sw - width * scale) / 2, top = (sh - height * scale) / 2;
  const out = new Uint8ClampedArray(width * height * 4);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const y0 = top + y * scale, y1 = Math.min(sh, top + (y + 1) * scale);
    for (let x = 0; x < width; x++) {
      const x0 = left + x * scale, x1 = Math.min(sw, left + (x+1) * scale);
      let r = 0, g = 0, b = 0, a = 0;
      for (let v = Math.floor(y0); v < y1; v++) {
        const wy = Math.min(y1, v + 1) - Math.max(y0, v);
        for (let u = Math.floor(x0); u < x1; u++) {
          const i = (v * sw + u) * 4;
          const alpha = data[i+3] * wy * (Math.min(x1, u + 1) - Math.max(x0, u));
          r += data[i] * alpha; g += data[i+1] * alpha; b += data[i+2] * alpha; a += alpha;
        }
      }
      out[p++] = r / (a || 1); out[p++] = g / (a || 1); out[p++] = b / (a || 1);
      out[p++] = a / (scale * scale);
    }
  }
  return { data: out, width, height };
}

async function generate(input) {
  let src = await decode(Buffer.from(input.buffer, input.byteOffset, input.length));
  if (!src?.data || src.width * src.height * 4 !== src.data.length) return null;
  const max = Math.floor(Math.min(src.width / 3, src.height / 2)) * 3;
  if (max < 36) return null;
  const frames = Array(widths.length).fill(null);
  for (let i = widths.length - 1; i >= 0; i--) {
    if (i > 1 && max < widths[i-1] * 1.15) continue;
    src = resize(src, Math.min(max, widths[i]));
    const frame = encoder.encode(src.data, src.width, src.height, {
      ...defaultOptions, quality: i === 0 ? 38 : 72, method: 2, alpha_quality: 85,
    });
    if (!frame) return null;
    frames[i] = Buffer.from(frame);
  }
  return packFrames(frames);
}
parentPort.on('message', async input => {
  try { parentPort.postMessage(await generate(input)); }
  catch { parentPort.postMessage(null); }
});
parentPort.postMessage('ready');
