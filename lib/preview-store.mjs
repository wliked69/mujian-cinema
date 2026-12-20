import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { validPack } from './card-variants.mjs';

// Derived files only. This directory is private, outside the two backed-up
// image directories, and is never a source for an HTTP or backup route.
export function createPreviewStore(dir, { maxBytes = 256 * 1024 ** 2, maxFiles = 8192 } = {}) {
  const entries = new Map();
  const fileName = key => 'card-' + createHash('sha256').update(key).digest('hex') + '.mcw';
  let used = 0, status = dir ? 'idle' : 'off', opening, writes = Promise.resolve();

  async function checkDirectory() {
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid preview directory');
  }
  function forget(name) {
    used -= entries.get(name) || 0;
    entries.delete(name);
  }
  function touch(name, size) {
    forget(name);
    entries.set(name, size);
    used += size;
  }
  async function trim() {
    while (used > maxBytes || entries.size > maxFiles) {
      const name = entries.keys().next().value;
      const file = path.join(dir, name);
      try {
        if ((await fs.lstat(file)).isFile()) await fs.unlink(file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      forget(name);
    }
  }

  async function open() {
    try {
      await fs.mkdir(dir, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
      await checkDirectory();
      const files = (await fs.readdir(dir, { withFileTypes: true }))
        .filter(f => f.isFile() && /^card-[a-f0-9]{64}\.(?:jpg|mcw)$/.test(f.name));
      const index = [];
      for (let offset = 0; offset < files.length; offset += 12) {
        await Promise.all(files.slice(offset, offset + 12).map(async ({ name }) => {
          const stat = await fs.lstat(path.join(dir, name)).catch(() => null);
          if (stat?.isFile()) index.push({ name, time: stat.mtimeMs, size: stat.size });
        }));
      }
      for (const f of index.sort((a,b) => a.time - b.time)) touch(f.name, f.size);
      await trim();
      status = 'ready';
    } catch { status = 'error'; }
  }
  async function ready() {
    if (status === 'idle') await (opening ??= open());
    return status === 'ready';
  }
  async function get(key) {
    if (!await ready()) return null;
    const name = fileName(key);
    if (!entries.has(name)) return null;
    try {
      await checkDirectory();
      const file = path.join(dir, name);
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > 512 * 1024) return null;
      const bytes = await fs.readFile(file);
      if (!validPack(bytes)) return null;
      touch(name, bytes.length);
      return bytes;
    } catch { return null; }
  }
  function put(key, bytes) {
    if (!dir || bytes.length > Math.min(maxBytes, 512 * 1024)) return;
    writes = writes.then(async () => {
      if (!await ready()) return;
      await checkDirectory();
      const name = fileName(key);
      const temp = path.join(dir, name + '.' + randomUUID() + '.part');
      await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
      try { await fs.rename(temp, path.join(dir, name)); }
      catch (error) { await fs.unlink(temp).catch(() => {}); throw error; }
      touch(name, bytes.length);
      await trim();
    }).catch(() => { status = 'error'; });
    return writes;
  }
  return {
    get, put, ready,
    async flush() { await opening; await writes; },
    stats: () => ({ status, files: entries.size, bytes: used }),
  };
}
