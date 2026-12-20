import * as zlib from 'node:zlib';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Only the runtime subset of the official full ZIP is installed. Never extract
// into a user directory or run a bundled installer/postinstall script.
const rootFiles = new Set(['server.mjs','package.json','demo.json','scripts/desktop-server.mjs']);
const required = [...rootFiles, 'lib/github-updates.mjs','lib/service-host.mjs','lib/service-worker.mjs',
  'lib/update-package.mjs','lib/store.mjs','public/index.html','public/app.js','public/updates.js','public/updates.css'];
const segment = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,140}$/;
function allowed(name) {
  if (name.length > 225 || !name.split('/').every(p => segment.test(p) && !p.endsWith('.') &&
      !/^(?:aux|con|nul|prn|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p))) return false;
  return rootFiles.has(name) || /^lib\/.+\.(?:mjs|js|wasm|json|md|txt)$/.test(name) ||
    /^lib\/vendor\/.+\/LICENSE$/.test(name) || /^public\/.+\.(?:html|css|js|json|svg|jpe?g|webp|png|ico|woff2?)$/.test(name);
}
function ensure(ok) { if (!ok) throw Error('invalid release package'); }

// Read the deliberately small, single-volume ZIP format used by releases.
// Offsets, expansion, file types and names are bounded even after SHA-256.
export function readPackage(bytes, target) {
  const end = bytes.length - 22;
  ensure(end >= 0 && bytes.length <= 32*1024*1024 && bytes.readUInt32LE(end) === 0x06054b50);
  ensure(bytes.readUInt32LE(end+4) === 0 && !bytes.readUInt16LE(end+20));
  const count = bytes.readUInt16LE(end+10);
  let pos = bytes.readUInt32LE(end+16), total = 0;
  const directory = pos, prefix = 'Mujian-Cinema/';
  ensure(count > 0 && count <= 1500 && bytes.readUInt16LE(end+8) === count && pos + bytes.readUInt32LE(end+12) === end);
  const files = new Map(), seen = new Set();
  for (let i = 0; i < count; i++) {
    ensure(pos + 46 <= end && bytes.readUInt32LE(pos) === 0x02014b50);
    const flags = bytes.readUInt16LE(pos+8), method = bytes.readUInt16LE(pos+10), crc = bytes.readUInt32LE(pos+16);
    const compressed = bytes.readUInt32LE(pos+20), size = bytes.readUInt32LE(pos+24);
    const n = bytes.readUInt16LE(pos+28), offset = bytes.readUInt32LE(pos+42);
    const kind = (bytes.readUInt32LE(pos+38) >>> 16) & 0xf000;
    ensure((kind === 0 || kind === 0x8000) && !(flags & ~0x806) && (method === 0 || method === 8));
    const raw = bytes.subarray(pos+46,pos+46+n);
    const full = new TextDecoder('utf-8',{fatal:true}).decode(raw);
    ensure(full.startsWith(prefix) && !/[\\:\x00-\x1f]/.test(full));
    const name = full.slice(prefix.length);
    ensure(name && !name.split('/').some(part=>!part || part==='.' || part==='..' || /[. ]$/.test(part)));
    const key = name.toLowerCase();
    ensure(!seen.has(key)); seen.add(key);
    pos += 46 + n + bytes.readUInt16LE(pos+30) + bytes.readUInt16LE(pos+32);
    ensure(offset + 30 <= directory && bytes.readUInt32LE(offset) === 0x04034b50 &&
      bytes.readUInt16LE(offset+6) === flags && bytes.readUInt16LE(offset+8) === method &&
      bytes.readUInt32LE(offset+14) === crc && bytes.readUInt32LE(offset+18) === compressed &&
      bytes.readUInt32LE(offset+22) === size && bytes.readUInt16LE(offset+26) === n &&
      bytes.subarray(offset+30,offset+30+n).equals(raw));
    const start = offset + 30 + n + bytes.readUInt16LE(offset+28);
    ensure(start + compressed <= directory);
    if (!allowed(name)) continue;
    ensure(size <= 12*1024*1024 && (total += size) <= 64*1024*1024);
    const payload = bytes.subarray(start, start+compressed);
    const data = method === 8 ? zlib.inflateRawSync(payload,{maxOutputLength:Math.max(1,size)}) : payload;
    ensure(data.length === size && (!zlib.crc32 || zlib.crc32(data) === crc));
    files.set(name,Buffer.from(data));
  }
  ensure(pos === end && required.every(name=>files.get(name)?.length));
  const manifest = JSON.parse(files.get('package.json').toString('utf8'));
  ensure(manifest.name === 'screen-room' && manifest.version === target && manifest.type === 'module' &&
    manifest.siteUpdate === 1 && manifest.engines?.node === '>=22');
  return files;
}

async function stat(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
async function directory(dir, create = false) {
  if (create) await fs.mkdir(dir,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  const info = await fs.lstat(dir);
  ensure(info.isDirectory() && !info.isSymbolicLink());
}
async function destination(root, name) {
  ensure(allowed(name));
  let dir = root;
  for (const part of name.split('/').slice(0,-1)) {
    dir = path.join(dir,part);
    await directory(dir,true);
  }
  const filename = path.join(root,name), info = await stat(filename);
  ensure(!info || (info.isFile() && !info.isSymbolicLink() && info.nlink === 1));
  return {filename,exists:!!info};
}

async function replace(filename, bytes) {
  const temp = path.join(path.dirname(filename),'.mujian-'+randomUUID()+'.tmp');
  try {
    await fs.writeFile(temp,bytes,{flag:'wx',mode:0o600,flush:true});
    await fs.rename(temp,filename);
  } finally {
    await fs.unlink(temp).catch(()=>{});
  }
}

// Called only after the server has flushed and released its listeners.
// Preserve a private backup of every changed file and the complete library
// database. Covers, media, launcher and .runtime are never update targets.
export async function applyPackage({root,dataDir,files,target}) {
  ensure(/^\d+\.\d+\.\d+$/.test(target) && files instanceof Map && required.every(n=>files.has(n)));
  await directory(root); await directory(dataDir);
  const backups = path.join(root,'backups');
  await directory(backups,true);
  const backup = await fs.mkdtemp(path.join(backups,'website-'+Date.now()+'-'));
  const folder = path.basename(backup);
  const library = path.join(dataDir,'library.json'), db = await stat(library);
  ensure(db?.isFile() && !db.isSymbolicLink() && db.nlink===1);
  await fs.writeFile(path.join(backup,'library.json'),await fs.readFile(library),{flag:'wx',mode:0o600,flush:true});
  const plan = [], written = [];
  for (const [name, data] of files) {
    const {filename,exists} = await destination(root,name);
    if (exists) {
      const original = await fs.readFile(filename);
      if (original.equals(data)) continue;
      const dest = await destination(backup,name);
      await fs.writeFile(dest.filename,original,{flag:'wx',mode:0o600,flush:true});
    }
    plan.push({name,exists});
  }
  await fs.writeFile(path.join(backup,'manifest.json'),JSON.stringify({target,files:plan},null,2),{flag:'wx',mode:0o600,flush:true});
  async function rollback(restoreData = true) {
    const failures = [];
    for (const {name,exists} of [...written].reverse()) {
      try {
        const dest = await destination(root,name);
        if (exists) await replace(dest.filename,await fs.readFile(path.join(backup,name)));
        else if (dest.exists) await fs.unlink(dest.filename);
      } catch { failures.push(name); }
    }
    if (restoreData) {
      try { await replace(library,await fs.readFile(path.join(backup,'library.json'))); }
      catch { failures.push('library.json'); }
    }
    if (failures.length) throw Object.assign(Error('rollback failed'),{rollbackFailed:true});
  }
  try {
    for (const item of plan) {
      const dest=await destination(root,item.name);
      ensure(dest.exists===item.exists);
      await replace(dest.filename,files.get(item.name));
      written.push(item);
    }
  } catch (error) {
    await rollback(false);
    throw error;
  }
  return {folder,rollback};
}
