import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { portraitFormat } from './actor-portraits.mjs';
import { createThumbnailWorker } from './thumbnail-worker.mjs';
import { isPack, validPack, frameAt } from './card-variants.mjs';
import { createPreviewStore } from './preview-store.mjs';

const minInput = 6 * 1024;
const maxInput = 4 * 1024 * 1024;
const maxMemory = 48 * 1024 * 1024;
const canShrink = (file, size) => size >= minInput && size <= maxInput && /\.(?:jpe?g|png|webp)$/i.test(file);

export function coverValidator(file, stat, card) {
  const stamp = [file, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, card ? 'webp-1' : 'full'];
  // A card may initially use the original while its preview is being made.
  return 'W/"' + createHash('sha256').update(JSON.stringify(stamp)).digest('base64url') + '"';
}

export function unchanged(header, etag) {
  return !!header && header.split(',').some(v => v.trim() === '*' || v.trim().replace(/^W\//, '') === etag.slice(2));
}

function supported(bytes) {
  const info = portraitFormat(bytes);
  return info.width * info.height <= 16_000_000 && Math.min(info.width, info.height) >= 36 &&
    (info.extension !== 'png' || !bytes.includes('acTL'));
}

export function createCoverCache(worker = createThumbnailWorker(), directory) {
  const disk = createPreviewStore(directory);
  const cache = new Map(), pending = new Map(), compression = new Map();
  const counters = { generated: 0, restored: 0, failed: 0, small: 0, original: 0, validated: 0 };
  let memory = 0, closed = false, warmTimer, generation = 0, warming, closing;
  let progress = { checked: 0, total: 0, running: false };

  function remember(key, bytes) {
    if (closed || !bytes?.length) return;
    memory -= cache.get(key)?.length || 0;
    cache.delete(key);
    cache.set(key, bytes);
    memory += bytes.length;
    while (memory > maxMemory || cache.size > 2048) {
      const oldest = cache.keys().next().value;
      memory -= cache.get(oldest).length;
      cache.delete(oldest);
    }
  }

  async function shrink(key, bytes, background) {
    try {
      const small = await worker.resize(bytes, background);
      if (closed) return;
      if (!validPack(small)) { counters.failed++; return; }
      counters.generated++;
      remember(key, small);
      await disk.put(key, small);
    } catch { counters.failed++; }
  }

  async function restore(key) {
    const saved = await disk.get(key);
    if (!saved || closed) return null;
    if (!cache.has(key)) {
      counters.restored++;
      remember(key, saved);
    }
    return cache.get(key);
  }

  async function prepare(file, key, size, background) {
    const eligible = canShrink(file, size);
    if (eligible) {
      const saved = await restore(key);
      if (saved) return saved;
    }
    if (closed) return null;
    const bytes = await fs.readFile(file);
    if (closed || bytes.length !== size || isPack(bytes)) return null;
    remember(key, bytes);
    if (eligible && worker.available) {
      try {
        if (supported(bytes)) {
          const task = shrink(key, bytes, background).finally(() => compression.delete(key));
          compression.set(key, task);
        }
      } catch { /* Unknown formats still use the original. */ }
    }
    return bytes;
  }

  async function card(file, stat, key, background = false, waitMs = 60) {
    if (closed || stat.size > maxInput || !stat.size) return null;
    let bytes = cache.get(key);
    if (bytes) { cache.delete(key); cache.set(key, bytes); }
    else {
      let task = pending.get(key);
      if (!task) {
        if (pending.size >= 24) return null;
        task = prepare(file, key, stat.size, background).finally(() => pending.delete(key));
        pending.set(key, task);
      }
      bytes = await task;
    }
    const encoding = compression.get(key);
    if (encoding && background) await encoding;
    else if (encoding && (worker.ready || waitMs > 60)) {
      // Do not wait for worker startup or a busy decoder. A short window
      // lets an already running worker avoid transmitting the full-size file.
      let timeout;
      await Promise.race([encoding, new Promise(resolve => { timeout = setTimeout(resolve, waitMs); })]);
      clearTimeout(timeout);
    }
    return cache.get(key) || bytes;
  }

  // Only warm the website's own images, one at a time. No NAS directory
  // walks, video probes, external requests or per-image child processes.
  async function warm(movies, coversDir, token) {
    const seen = new Set();
    for (const movie of movies) {
      if (seen.size >= 4096) break;
      const name = movie && !movie.posterFile && /^\/media\/covers\/([a-z0-9_-]+\.(?:jpe?g|png|webp))(?:[?#]|$)/i.exec(movie.poster)?.[1];
      if (name) seen.add(name);
    }
    const job = progress = { checked: 0, total: seen.size, running: true };
    let budget = 512 * 1024 * 1024;
    try {
      for (const name of seen) {
        if (closed || token !== generation || budget <= 0) break;
        try {
          const file = path.join(coversDir, name);
          const stat = await fs.lstat(file);
          if (!stat.isFile() || !canShrink(file, stat.size)) continue;
          budget -= stat.size;
          await card(file, stat, coverValidator(file, stat, true), true);
        } catch { /* Missing images should not prevent other posters from loading. */ }
        finally { job.checked++; }
      }
    } finally { job.running = false; }
  }

  return {
    card,
    peek(key) { return cache.get(key); },
    async preview(key) {
      const data = cache.get(key) || await restore(key);
      const tiny = frameAt(data, 24);
      return tiny ? 'data:image/webp;base64,' + tiny.toString('base64') : '';
    },
    record(kind) { counters[kind]++; },
    stats() {
      return { ...counters, ...progress, memoryBytes: memory, disk: disk.stats(), decoder: worker.available };
    },
    scheduleWarm(movies, coversDir) {
      if (closed) return;
      const token = ++generation;
      clearTimeout(warmTimer);
      if (!movies.length) return;
      warmTimer = setTimeout(() => {
        warming = warm(movies, coversDir, token).catch(() => { counters.failed++; });
      }, 150);
      warmTimer.unref();
    },
    close() {
      if (closing) return closing;
      closed = true;
      clearTimeout(warmTimer);
      worker.close();
      cache.clear();
      memory = 0;
      return closing = (async () => {
        await Promise.allSettled([warming, ...pending.values(), ...compression.values()]);
        await disk.flush();
      })();
    }
  };
}
