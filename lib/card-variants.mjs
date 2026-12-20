import { portraitFormat } from './actor-portraits.mjs';

// Keep a single, versioned cache entry for all sizes of one source. A zero
// length slot means the original was too small to need another resolution.
export const widths = [24, 288, 480, 768];
const signature = 'MCW1', header = 4 + widths.length * 4;
export function packFrames(frames) {
  const index = Buffer.alloc(header);
  index.write(signature);
  frames.forEach((frame,i) => index.writeUInt32LE(frame?.length || 0, 4 + i * 4));
  return Buffer.concat([index, ...frames.filter(Boolean)]);
}
export function isPack(buffer) {
  return buffer?.length >= header && buffer.toString('ascii', 0, 4) === signature;
}
export function frameAt(buffer, width) {
  if (!isPack(buffer)) return null;
  let offset = header, last = null;
  for (let i = 0; i < widths.length; i++) {
    const length = buffer.readUInt32LE(4 + 4 * i);
    if (length) last = buffer.subarray(offset, offset + length);
    if (widths[i] === width) return last;
    offset += length;
  }
  return null;
}
export function validPack(buffer) {
  if (!isPack(buffer) || buffer.length > 512 * 1024) return false;
  let total = header;
  for (let i = 0; i < widths.length; i++) {
    const length = buffer.readUInt32LE(4 + i * 4);
    if (!length && i >= 2) continue;
    if (length < 30 || total + length > buffer.length || (i === 0 && length > 2048)) return false;
    const { extension, width, height } = portraitFormat(buffer.subarray(total, total + length));
    if (extension !== 'webp' || width > widths[i] || width * 2 !== height * 3) return false;
    total += length;
  }
  return total === buffer.length;
}
export function cardWidth(width) {
  return [288,480,768].includes(Number(width)) ? Number(width) : 480;
}
export function cardTag(key, width) {
  return key.slice(0, -1) + '-' + cardWidth(width) + '"';
}
