import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { portraitFormat } from './actor-portraits.mjs';
import { coverValidator } from './cover-cache.mjs';

// A fixed TLS origin, not a URL proxy. No credentials, query strings, custom
// ports, redirects or admin-supplied hosts. Only use the current catalog item.
const source = /^https:\/\/c0\.jdbstatic\.com\/[A-Za-z0-9_~-][A-Za-z0-9._~\/-]*\.jpe?g$/i;
const maxBytes = 4 * 1024 * 1024;
export function mirrorInfo(movie) {
  const remote = movie?.poster;
  if (movie?.posterFile || typeof remote !== 'string' || remote.length > 1024 ||
      !source.test(remote) || remote.includes('..') || remote.includes('/./') ||
      /[\r\n]/.test(remote)) return null;
  const version = createHash('sha256').update(remote).digest('hex');
  return { remote, version, name:'net-' + version + '.jpg',
    route:'/media/' + encodeURIComponent(movie.id) + '/mirror?v=' + version };
}

async function imageBytes(response) {
  if (response.status !== 200 || response.redirected || !response.body ||
      Number(response.headers.get('content-length')) > maxBytes ||
      !/^(image\/jpe?g|application\/octet-stream)(;|$)/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel();
    throw new Error('image');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error('image');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  const format = portraitFormat(bytes);
  if (format.extension !== 'jpg' || format.width * format.height > 16_000_000) throw new Error('image');
  return bytes;
}

export function createCoverMirror(dir, covers, fetcher = fetch) {
  const jobs = new Map(), queue = [], retry = new Map();
  let closed = false, active = 0, errors = 0, pauseUntil = 0, warming;
  let progress = { running:false, checked:0, total:0, failed:0, stopped:false };
  const counts = { downloaded:0, failures:0, lastError:'' };
  const catalog = movies => {
    const list = new Map();
    for (const movie of movies) {
      const item = mirrorInfo(movie);
      if (item) list.set(item.name,item);
    }
    return list;
  };
  async function directory() {
    await fs.mkdir(dir,{mode:0o700}).catch(e=>{if (e.code!=='EEXIST') throw e;});
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('folder');
  }
  async function existing(item) {
    const file = path.join(dir,item.name);
    const stat = await fs.lstat(file).catch(e=>{ if (e.code !== 'ENOENT') throw e; });
    if (!stat) return null;
    if (!stat.isFile() || !stat.size || stat.size > maxBytes) throw new Error('folder');
    return { file, stat };
  }
  async function download(job) {
    const {item, controller} = job;
    await directory();
    const hit = await existing(item);
    if (hit) return hit;
    if (closed || controller.signal.aborted || Date.now() < pauseUntil ||
        Date.now() < (retry.get(item.name) || 0)) return null;
    let message = '无法连接外部图站，请检查服务器网络';
    const timer = setTimeout(()=>controller.abort(), job.background ? 10000 : 4000);
    try {
      const space = await fs.statfs(dir);
      if (space.bavail * space.bsize < 256*1024*1024) {
        message = '可用磁盘空间不足 256 MB'; throw new Error('space');
      }
      const response = await fetcher(item.remote, { redirect:'error', credentials:'omit',
        headers:{Accept:'image/jpeg'}, signal:controller.signal });
      message = response.status === 200 ? '外站没有返回有效的 JPEG 封面' : '外站响应 HTTP ' + response.status;
      const bytes = await imageBytes(response);
      if (closed || job.cancelled) return null;
      message = '无法保存到 data/covers，请检查权限和磁盘空间';
      await directory();
      const file = path.join(dir,item.name);
      const temp = file + '.' + randomUUID() + '.part';
      // Never publish a partial download, overwrite an original or follow a link.
      const handle = await fs.open(temp,'wx',0o600);
      try {
        try { await handle.writeFile(bytes); }
        finally { await handle.close(); }
        if (!await existing(item)) await fs.rename(temp,file);
      } finally { await fs.unlink(temp).catch(()=>{}); }
      counts.downloaded++; errors = 0; retry.delete(item.name);
      return await existing(item);
    } catch {
      if (closed || job.cancelled) return null;
      counts.failures++;
      counts.lastError = controller.signal.aborted ? '连接外部图站超时' : message;
      if (retry.size >= 1024) retry.delete(retry.keys().next().value);
      retry.set(item.name,Date.now()+30000);
      if (++errors >= 5) { pauseUntil = Date.now()+30000; errors=0; }
      return null;
    } finally { clearTimeout(timer); }
  }

  function pump() {
    while (active < 6 && queue.length) {
      const job = queue.shift();
      if (closed || job.cancelled) { job.finish(null); continue; }
      active++;
      download(job).catch(()=>{
        counts.failures++; counts.lastError='无法访问 data/covers 目录'; return null;
      }).then(result=>{ active--; job.finish(result); pump(); });
    }
  }
  async function ensure(item, { background=false, signal }={}) {
    if (closed || signal?.aborted) return null;
    const hit = await fs.lstat(dir).then(stat=>{
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
      return existing(item);
    }).catch(()=>null);
    if (hit || closed || signal?.aborted) return hit;
    let job = jobs.get(item.name);
    if (!job) {
      if (jobs.size >= 48 || Date.now()<pauseUntil || Date.now()<(retry.get(item.name)||0)) return null;
      const {promise,resolve} = Promise.withResolvers();
      job = { item, promise, background, clients:0, controller:new AbortController(),
        finish(result) { if (jobs.get(item.name)===job) jobs.delete(item.name); resolve(result); } };
      jobs.set(item.name,job);
      const i = background ? -1 : queue.findIndex(j=>j.background);
      queue.splice(i<0?queue.length:i,0,job);
    }
    job.clients++;
    const gone=()=>{
      if (--job.clients === 0 && jobs.get(item.name)===job) {
        job.cancelled=true;
        jobs.delete(item.name);
        const index=queue.indexOf(job);
        if (index>=0) { queue.splice(index,1); job.finish(null); }
        job.controller.abort();
      }
    };
    signal?.addEventListener('abort',gone,{once:true});
    pump();
    try { return await job.promise; }
    finally { signal?.removeEventListener('abort',gone); }
  }
  function stop() {
    if (!progress.running) return;
    progress.stopped = true;
    progress.controller.abort();
  }
  function start(movies) {
    if (closed || progress.running) return;
    const list = [...catalog(movies).values()];
    const status = progress = {running:true, checked:0, total:list.length, failed:0, stopped:false, controller:new AbortController()};
    retry.clear(); pauseUntil=errors=0; counts.lastError='';
    let index=0;
    async function run() {
      while (!closed && !status.stopped && index < list.length) {
        if (pauseUntil>Date.now()) { stop(); break; }
        const item=list[index++];
        try {
          const result=await ensure(item,{background:true,signal:status.controller.signal});
          if (status.stopped || closed) return;
          if (result) {
            const {file,stat}=result;
            await covers.card(file,stat,coverValidator(file,stat,true),true);
          } else status.failed++;
        } catch { status.failed++; }
        status.checked++;
      }
    }
    warming=Promise.allSettled([run(),run()]).then(()=>{status.running=false;});
  }
  async function stats(movies) {
    const set=catalog(movies);
    let saved=0;
    if (set.size && await fs.lstat(dir).then(s=>s.isDirectory() && !s.isSymbolicLink()).catch(()=>false)) {
      const entries=await fs.readdir(dir,{withFileTypes:true}).catch(()=>[]);
      for (const file of entries) if (file.isFile() && set.has(file.name)) saved++;
    }
    const {controller,...status}=progress;
    return {...counts,...status,eligible:set.size,saved,paused:Date.now()<pauseUntil};
  }
  return {
    ensure, start, stop, stats,
    get running() { return progress.running; },
    async close() {
      closed=true;stop();
      const pending=[...jobs.values()];
      for(const job of pending) job.controller.abort();
      pump();
      await Promise.allSettled([warming,...pending.map(job=>job.promise)]);
    }
  };
}
