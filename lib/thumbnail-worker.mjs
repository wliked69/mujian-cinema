import { Worker } from 'node:worker_threads';

// One bounded, reusable decoder. Visible requests go before queued warmups.
// No PowerShell, network downloads or native Node add-ons are needed.
export function createThumbnailWorker() {
  let worker, current, ready = false, stopped = false, timer;
  const queue = [];
  function stop(failed = false) {
    clearTimeout(timer);
    stopped ||= failed;
    const old = worker;
    worker = null; ready = false;
    if (old) void old.terminate();
    current?.resolve(null);
    current = null;
    for (const job of queue.splice(0)) job.resolve(null);
  }
  function next() {
    if (!ready || current) return;
    clearTimeout(timer);
    current = queue.shift();
    if (!current) {
      timer = setTimeout(stop, 30000);
      timer.unref();
      return;
    }
    timer = setTimeout(() => stop(true), 8000);
    worker.postMessage(current.bytes);
  }
  function start() {
    const thread = new Worker(new URL('./thumbnail-codec.mjs', import.meta.url), { execArgv: [] });
    worker = thread;
    const fail = () => { if (worker === thread) stop(true); };
    thread.on('error', fail);
    thread.on('exit', fail);
    timer = setTimeout(fail, 10000);
    thread.on('message', result => {
      if (worker !== thread) return;
      if (!ready && result === 'ready') ready = true;
      else if (current) {
        current.resolve(result ? Buffer.from(result) : null);
        current = null;
      } else return fail();
      next();
    });
  }
  return {
    get ready() { return ready; },
    get available() { return !stopped; },
    resize(bytes, background = false) {
      if (stopped || queue.length >= 64 || queue.reduce((n,j) => n+j.bytes.length, bytes.length) > 16*1024*1024) return Promise.resolve(null);
      return new Promise(resolve => {
        const index = background ? -1 : queue.findIndex(j => j.background);
        queue.splice(index === -1 ? queue.length : index, 0, { bytes, resolve, background });
        try { if (!worker) start(); next(); } catch { stop(true); }
      });
    },
    close() { stop(true); }
  };
}
