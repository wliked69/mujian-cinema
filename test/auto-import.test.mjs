import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { createAutoImport } from '../lib/auto-import.mjs';
import { scanDirectory, within } from '../lib/scanner.mjs';
import { createApp } from '../server.mjs';

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mujian-auto-'));
  t.after(async () => {
    if (within(os.tmpdir(), dir) && path.basename(dir).startsWith('mujian-auto-')) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  return dir;
}

function harness(state, options = {}) {
  const calls = [], probes = [];
  let timer, saves = 0, job;
  const worker = createAutoImport({
    store: { state, save: async () => { saves++; } },
    busy: () => false, setJob: value => { job = value; },
    scan(source, progress, opts) {
      calls.push(source.id);
      return scanDirectory(source, progress, { ...opts, probe: async file => { probes.push(file); return 60; } });
    },
    timers: {
      clearTimeout(id) { if (id === timer) timer = null; },
      setTimeout(fn, delay) { assert.ok(!timer); return timer = { fn, delay }; },
    },
    ...options,
  });
  worker.start();
  return { worker, calls, probes, state, get saves() { return saves; }, get job() { return job; },
    get delay() { return timer?.delay; },
    tick() { const { fn } = timer; timer = null; return fn(); } };
}

const on = { enabled: true, intervalMinutes: 5 };
test('默认关闭；只导入连续两轮稳定的新视频，已有记录、API 和空文件不处理', async t => {
  const dir = await temp(t);
  const source = { id: 'disk', type: 'local', path: dir };
  const state = { movies: [], sources: [source, { id: 'web', type: 'api' }] };
  const h = harness(state);
  assert.equal(h.delay, undefined);
  const put = (name, data) => fs.writeFile(path.join(dir, name), data);
  await put('A.mp4', 'first');
  await put('A.nfo', '<movie><title>片名</title><genre>剧情</genre></movie>');
  await put('A.jpg', 'cover');
  await put('B.mkv', '');
  await h.worker.configure(on);
  await h.tick();
  assert.equal(h.delay, 20000);
  assert.equal(h.worker.snapshot().waiting, 1);
  await put('A.mp4', 'still copying');
  await h.tick();
  assert.equal(h.delay, 300000);
  assert.equal(state.movies.length, 0);
  assert.equal(h.probes.length, 0);
  assert.equal(h.saves, 1);
  await h.tick();
  assert.equal(h.saves, 2);
  assert.equal(state.movies.length, 1);
  const movie = state.movies[0];
  assert.equal(movie.title, '片名');
  assert.deepEqual(movie.genres, ['剧情']);
  assert.equal(path.basename(movie.posterFile), 'A.jpg');
  assert.equal(state.sources[0].count, 1);
  await put('A.nfo', '<movie><title>旧片不重扫</title></movie>');
  await put('A.mp4', 'new size');
  const revision = state.updatedAt;
  await h.tick();
  assert.equal(state.movies[0], movie);
  assert.equal(state.updatedAt, revision);
  assert.equal(h.saves, 2);
  assert.equal(h.probes.length, 1);
  assert.ok(h.calls.every(id => id === 'disk'));
  assert.equal(h.job.status, 'done');
  await h.worker.configure({ ...on, enabled: false });
  assert.equal(h.delay, undefined);
  assert.equal(harness(state).delay, undefined);
});

test('新剧集按文件名排序；断开来源或不完整目录不删旧片，不改手动资料', async t => {
  const root = await temp(t);
  const show = path.join(root, '电视剧', '样例');
  await fs.mkdir(show, { recursive: true });
  const file = name => path.join(show, name);
  await fs.writeFile(file('E10.mp4'), 'old');
  const source = { type: 'local', path: root, id: 'tv' };
  const { movies } = await scanDirectory(source, undefined, { probe: async () => 90 });
  const old = movies[0];
  Object.assign(old, { title: '已编辑', manualGenres: [], genres: [], metadataGenres: ['剧情'],
    manualFacts: { series: ['系列'] }, series: ['系列'], poster: 'manual' });
  const state = { movies, sources: [source, { ...source, path: file('offline'), id: 'other' }], autoImport: on };
  const h = harness(state);
  await fs.rename(file('E10.mp4'), file('E10.offline'));
  await fs.writeFile(file('E2.mp4'), 'new');
  await h.tick();
  await h.tick();
  assert.equal(h.worker.snapshot().last.failures, 1);
  assert.equal(h.worker.snapshot().last.episodes, 1);
  assert.equal(h.worker.snapshot().last.added, 0);
  assert.equal(state.movies.length, 1);
  const updated = state.movies[0];
  assert.deepEqual(updated.episodes.map(e => e.title), ['1. E2', '2. E10']);
  assert.equal(updated.episodes[1].id, old.episodes[0].id);
  assert.equal(updated.durationSeconds, 150);
  for (const key of ['id','manualFacts','title','series','poster','genres','metadataGenres','manualGenres','addedAt']) {
    assert.deepEqual(updated[key], old[key]);
  }
  await fs.rename(file('E10.offline'), file('E10.mp4'));
  await h.tick();
  assert.equal(h.saves, 1);
  assert.equal(h.probes.length, 1);
  assert.equal(state.movies[0].episodes.length, 2);
});

test('忙时推迟；扫描期间关闭会中止入库，不会启动第二轮', async () => {
  let busy = true;
  const state = { sources: [{ type: 'local' }], movies: [], autoImport: on };
  const h = harness(state, {
    busy: () => busy,
    scan: (_, __, { signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ movies: [{ id: 'later' }], warnings: [] }));
    }),
  });
  await h.tick();
  assert.equal(h.delay, 10000);
  assert.equal(h.job, undefined);
  busy = false;
  const task = h.tick();
  assert.equal(h.worker.snapshot().running, true);
  assert.equal(h.delay, undefined);
  await h.worker.close();
  await task;
  assert.equal(h.delay, undefined);
  assert.equal(h.job.status, 'idle');
  assert.deepEqual(state.movies, []);
});

test('入库写盘失败回滚，重试不丢候选或重复入库', async t => {
  const root = await temp(t);
  const state = { movies: [], sources: [{ type: 'local', path: root, id: 'disk' }], autoImport: on };
  await fs.writeFile(path.join(root, 'retry.mkv'), 'ready');
  let fail = true;
  const h = harness(state, { store: { state, async save() { if (fail) throw new Error('full'); } } });
  await h.tick();
  await h.tick();
  assert.equal(h.job.status, 'error');
  assert.equal(state.movies.length, 0);
  assert.equal(state.updatedAt, undefined);
  assert.equal(state.sources[0].count, undefined);
  fail = false;
  await h.tick();
  await h.tick();
  assert.equal(state.movies.length, 1);
  assert.equal(state.sources[0].count, 1);
});

test('自动入库设置仅管理员会话可用，校验参数，服务重启保留设置', async t => {
  const dataDir = await temp(t);
  let app, url;
  async function start() {
    app = await createApp({ dataDir, updateFetcher: async () => new Response('', { status: 503 }) });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    url = 'http://127.0.0.1:' + app.server.address().port;
  }
  t.after(async () => app?.shutdown());
  await start();
  const endpoint = '/api/admin/auto-import';
  const req = (route, auth, data) => fetch(url + route, { method: data ? 'POST' : 'GET',
    headers: { ...auth, 'Content-Type': 'application/json', 'X-Cinema-Client': 'local' }, body: JSON.stringify(data) });
  const session = res => ({ Cookie: res.headers.get('set-cookie').split(';')[0] });
  const admin = session(await req('/api/auth/setup', {}, { username: 'owner', password: 'x' }));
  assert.equal((await req(endpoint)).status, 401);
  assert.equal((await (await req(endpoint, admin)).json()).enabled, false);
  await req('/api/admin/users', admin, { username: 'viewer', password: 'x', role: 'user' });
  const viewer = session(await req('/api/auth/login', {}, { username: 'viewer', password: 'x' }));
  const { token } = await (await req('/api/admin/tokens', admin, { scope: 'write', name: 'test', days: 1 })).json();
  for (const auth of [viewer, { Authorization: 'Bearer ' + token }]) {
    assert.equal((await req(endpoint, auth)).status, 403);
    assert.equal((await req(endpoint, auth, on)).status, 403);
  }
  for (const input of [{ ...on, enabled: 'yes' }, { ...on, intervalMinutes: 0 }]) {
    assert.equal((await req(endpoint, admin, input)).status, 400);
  }
  assert.equal((await req(endpoint, admin, { enabled: true, intervalMinutes: 10 })).status, 200);
  await app.shutdown();
  await start();
  const saved = await (await req(endpoint, admin)).json();
  assert.equal(saved.enabled, true);
  assert.equal(saved.intervalMinutes, 10);
  assert.ok(saved.nextAt);
});
