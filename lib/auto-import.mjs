import { scanDirectory } from './scanner.mjs';
import { durationLabel, validDuration } from './duration.mjs';
import { preserveGenres } from './genres.mjs';

const intervals = [1, 5, 10, 30, 60];
const settleMs = 20_000;

// Merge by stable episode IDs, never replacing the show's metadata or assuming
// that an episode missing from this directory listing has been deleted.
function appendEpisodes(show, additions) {
  const episodes = [...show.episodes, ...additions.episodes]
    .sort((a, b) => a.filePath.localeCompare(b.filePath, 'zh', { numeric: true }))
    .map((e, index) => ({ ...e, title: (index + 1) + '. ' + e.title.replace(/^\d+\.\s*/, '') }));
  const durationSeconds = episodes.every(e => validDuration(e.durationSeconds))
    ? episodes.reduce((sum, e) => sum + e.durationSeconds, 0) : null;
  const merged = { ...show, episodes, durationSeconds,
    duration: show.manualFacts?.duration ?? durationLabel(durationSeconds),
    fileModifiedAt: [show.fileModifiedAt, additions.fileModifiedAt].filter(Boolean).sort().at(-1) };
  delete merged.scanKey;
  return merged;
}

export function createAutoImport({ store, busy, setJob, scan = scanDirectory, timers = globalThis }) {
  const { state } = store;
  const saved = state.autoImport;
  let config = { enabled: saved?.enabled === true,
    intervalMinutes: intervals.includes(saved?.intervalMinutes) ? saved.intervalMinutes : 5 };
  let started = false, closed = false, saving = false, timer, active, controller;
  let pending = new Map(), nextAt = null, last = null;
  const snapshot = () => ({ ...config, running: !!active, nextAt, last,
    waiting: pending.size, updatedAt: state.updatedAt,
    folders: state.sources.filter(s => s.type === 'local').length });

  async function commit(added, changed) {
    const before = { movies: state.movies, useDemo: state.useDemo, updatedAt: state.updatedAt, sources: state.sources };
    const now = new Date().toISOString();
    state.movies = state.movies.map(m => changed.get(m.id) || m).concat(added);
    state.updatedAt = now;
    state.useDemo = false;
    const touched = new Set([...added, ...changed.values()].map(m => m.sourceId));
    state.sources = state.sources.map(s => touched.has(s.id) ? { ...s, lastSync: now, lastError: '',
      count: state.movies.filter(m => m.sourceId === s.id).length } : s);
    try { await store.save(); }
    catch (error) { Object.assign(state, before); throw error; }
  }

  async function run(signal) {
    const job = { automatic: true, status: 'running', found: 0, folders: 0, warnings: [],
      message: '正在检查新视频…', startedAt: Date.now() };
    setJob(job);
    const next = new Map(), added = [], changed = new Map();
    let episodes = 0, failures = 0, warnings = 0;
    try {
      for (const source of state.sources) {
        if (source.type !== 'local') continue;
        signal.throwIfAborted();
        const previous = new Map(state.movies.filter(m => m.sourceId === source.id).map(m => [m.id, m]));
        const candidates = new Map();
        let result;
        try {
          result = await scan(source, progress => Object.assign(job, progress), { previous, signal,
            acceptNew(id, stamp, size) {
              if (size <= 0) return false;
              if (pending.get(id) === stamp) return true;
              candidates.set(id, stamp);
              return false;
            }
          });
        } catch {
          signal.throwIfAborted();
          failures++;
          continue;
        }
        for (const [id, stamp] of candidates) next.set(id, stamp);
        warnings += result.warnings.length;
        for (const movie of result.movies) {
          const show = previous.get(movie.id);
          if (!show) {
            preserveGenres(movie);
            added.push(movie);
          } else if (show.episodes && movie.episodes?.length && show !== movie) {
            changed.set(show.id, appendEpisodes(show, movie));
          }
          episodes += movie.episodes?.length || 0;
        }
      }
      signal.throwIfAborted();
      if (added.length || changed.size) await commit(added, changed);
      pending = next;
      last = { at: new Date().toISOString(), added: added.length, episodes, failures, warnings };
      job.found = added.length;
      job.message = '自动检查完成：新增 ' + added.length + ' 部，新增剧集 ' + episodes + ' 集。';
      if (failures) job.warnings.push(failures + ' 个文件夹检查失败，请检查 NAS 连接和访问权限。');
      job.status = failures && !added.length && !changed.size ? 'error' : 'done';
    } catch {
      job.status = signal.aborted ? 'idle' : 'error';
      job.message = signal.aborted ? '' : '自动入库失败，请检查数据目录、磁盘空间和写入权限。';
      if (!signal.aborted) last = { at: new Date().toISOString(), error: job.message };
    } finally { job.finishedAt = Date.now(); }
  }

  function clearTimer() {
    timers.clearTimeout(timer);
    nextAt = null;
  }
  // One timer after completion, never an overlapping interval. Only the first
  // discovery gets a quick recheck; a long copy won't hammer a NAS every 20s.
  function schedule(delay) {
    clearTimer();
    if (!started || !config.enabled || closed || saving || active) return;
    nextAt = new Date(Date.now() + delay).toISOString();
    timer = timers.setTimeout(tick, delay);
    timer.unref?.();
  }
  async function tick() {
    nextAt = null;
    if (busy()) return schedule(10_000);
    const quick = !pending.size;
    controller = new AbortController();
    active = run(controller.signal);
    try { await active; }
    finally {
      active = null;
      controller = null;
      schedule(quick && pending.size ? settleMs : config.intervalMinutes * 60_000);
    }
  }

  async function configure(input) {
    if (typeof input?.enabled !== 'boolean' || !intervals.includes(input.intervalMinutes)) {
      throw new Error('请选择是否开启自动入库和有效的检查间隔。');
    }
    if (saving || closed) throw new Error('设置正在保存或服务正在关闭，请稍后再试。');
    saving = true;
    clearTimer();
    const previous = state.autoImport;
    try {
      controller?.abort();
      await active;
      state.autoImport = { enabled: input.enabled, intervalMinutes: input.intervalMinutes };
      await store.save();
      config = state.autoImport;
    } catch (error) { state.autoImport = previous; throw error; }
    finally {
      pending.clear();
      saving = false;
      schedule(1000);
    }
    return snapshot();
  }

  return {
    snapshot, configure,
    start() { if (!started) { started = true; schedule(10_000); } },
    close() { closed = true; clearTimer(); controller?.abort(); return active; }
  };
}
