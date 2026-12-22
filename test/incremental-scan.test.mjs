import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { scanDirectory, within } from '../lib/scanner.mjs';
import { publicMovie } from '../lib/catalog.mjs';
import { createApp } from '../server.mjs';

const index = movies => new Map(movies.map(m => [m.id, m]));
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mujian-incremental-'));
  const root = path.join(dir, 'videos');
  await fs.mkdir(root);
  t.after(async () => {
    if (within(os.tmpdir(), dir) && path.basename(dir).startsWith('mujian-incremental-')) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  const source = { id: 'local-test', path: root, type: 'local', name: '测试片库' };
  const calls = [];
  const probe = async filename => { calls.push(path.basename(filename)); return 60; };
  const scan = (movies = [], fullScan = false) => scanDirectory(source, undefined, { previous: index(movies), fullScan, probe });
  return { root, source, calls, scan, dataDir: path.join(dir, 'data') };
}

test('已有电影跳过探测，新增、替换、删除、旧索引和强制重扫分别处理', async t => {
  const { root, calls, scan } = await fixture(t);
  const a = path.join(root, '甲.mp4'), b = path.join(root, '乙.mp4');
  await fs.writeFile(a, 'old');
  const first = await scan();
  const movie = first.movies[0];
  movie.manualGenres = ['自定'];
  assert.deepEqual(calls.splice(0), ['甲.mp4']);
  await fs.writeFile(b, 'new');
  const second = await scan(first.movies);
  assert.deepEqual(calls.splice(0), ['乙.mp4']);
  assert.equal(second.movies.find(m => m.id === movie.id), movie);
  assert.deepEqual(second.stats, { skipped: 1, probed: 1 });
  await fs.unlink(b);
  await fs.writeFile(a, 'longer replacement');
  const replaced = await scan(second.movies);
  assert.equal(replaced.movies.length, 1);
  assert.deepEqual(calls.splice(0), ['甲.mp4']);
  const [legacy] = replaced.movies;
  delete legacy.scanKey;
  delete legacy.videoStamp;
  const upgraded = await scan([legacy]);
  assert.equal(upgraded.movies[0].durationSeconds, 60);
  assert.equal(calls.length, 0);
  await fs.utimes(a, 1700000000, 1700000000);
  const touched = await scan(upgraded.movies);
  assert.deepEqual(calls.splice(0), ['甲.mp4']);
  await scan(touched.movies, true);
  assert.deepEqual(calls, ['甲.mp4']);
});

test('NFO、封面、演员头像与归档变化刷新资料，不重读视频；空时长也可复用', async t => {
  const { root, source, calls, scan } = await fixture(t);
  await fs.writeFile(path.join(root, 'Film.mp4'), 'file');
  const first = await scanDirectory(source, undefined, { probe: async () => null });
  await fs.writeFile(path.join(root, 'Film.nfo'), '<movie><title>新标题</title><actor><name>A B</name></actor></movie>');
  await fs.writeFile(path.join(root, 'Film-poster.jpg'), 'art');
  const second = await scan(first.movies);
  assert.equal(second.movies[0].title, '新标题');
  assert.equal(second.movies[0].durationSeconds, null);
  assert.equal(path.basename(second.movies[0].posterFile), 'Film-poster.jpg');
  const actorDir = path.join(root, '.actors');
  await fs.mkdir(actorDir);
  await fs.writeFile(path.join(actorDir, 'A_B.jpg'), 'photo');
  const third = await scan(second.movies);
  assert.equal(third.movies[0].actorPhotoFiles[0].name, 'A B');
  await fs.writeFile(path.join(root, 'Film.nfo'), '<movie><title>修正</title></movie>');
  await fs.unlink(path.join(root, 'Film-poster.jpg'));
  source.category = '归档';
  const fourth = await scan(third.movies);
  assert.equal(fourth.movies[0].title, '修正');
  assert.equal(fourth.movies[0].folderCategory, '归档');
  assert.equal(fourth.movies[0].posterFile, '');
  assert.deepEqual(fourth.movies[0].actorPhotoFiles, []);
  await fs.unlink(path.join(root, 'Film.nfo'));
  assert.equal((await scan(fourth.movies)).movies[0].title, 'Film');
  assert.equal(calls.length, 0);
});

test('电视剧按集缓存，插入和删除集数后仍按自然顺序排列，剧集 NFO 可单独更新', async t => {
  const { root, calls, scan } = await fixture(t);
  const dir = path.join(root, '电视剧', '演示剧');
  await fs.mkdir(dir, { recursive: true });
  for (const name of ['1.mp4', '10.mp4']) await fs.writeFile(path.join(dir, name), name);
  const first = await scan();
  const unchanged = await scan(first.movies);
  assert.equal(unchanged.movies[0], first.movies[0]);
  assert.equal(unchanged.stats.skipped, 2);
  calls.length = 0;
  await fs.writeFile(path.join(dir, '2.mp4'), 'episode2');
  const added = await scan(unchanged.movies);
  assert.deepEqual(calls.splice(0), ['2.mp4']);
  assert.equal(added.movies[0].durationSeconds, 180);
  assert.deepEqual(added.movies[0].episodes.map(e => path.basename(e.filePath)), ['1.mp4', '2.mp4', '10.mp4']);
  assert.equal(added.movies[0].episodes[2].id, first.movies[0].episodes[1].id);
  await fs.writeFile(path.join(dir, 'tvshow.nfo'), '<tvshow><title>更正剧名</title></tvshow>');
  const edited = await scan(added.movies);
  assert.equal(edited.movies[0].title, '更正剧名');
  await fs.unlink(path.join(dir, '1.mp4'));
  const removed = await scan(edited.movies);
  assert.equal(removed.movies[0].id, first.movies[0].id);
  assert.equal(removed.movies[0].durationSeconds, 120);
  assert.equal(calls.length, 0);
  await fs.appendFile(path.join(dir, '10.mp4'), 'new');
  const changed = await scan(removed.movies);
  assert.deepEqual(calls, ['10.mp4']);
  assert.doesNotMatch(JSON.stringify(publicMovie(changed.movies[0])), /scanKey|videoStamp|filePath|rootPath/);
});

test('服务从磁盘重载缓存，普通扫描和全量重扫均保留自定义分类、资料与收藏', async t => {
  const { source, root, dataDir, scan } = await fixture(t);
  await fs.writeFile(path.join(root, 'old.mp4'), 'original');
  const { movies } = await scan();
  const movie = movies[0];
  movie.manualGenres = movie.genres = ['收藏分类'];
  movie.manualFacts = { cast: '自定演员', poster: '/media/custom' };
  Object.assign(movie, movie.manualFacts);
  const old = await createApp({ dataDir });
  Object.assign(old.store.state, { sources: [source], movies, useDemo: false });
  await old.store.save();
  await old.shutdown();
  const app = await createApp({ dataDir });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  let cookie = '';
  const request = (route, data) => fetch('http://127.0.0.1:' + app.server.address().port + route, {
    method: data ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-Cinema-Client': 'local', cookie },
    body: JSON.stringify(data),
  });
  try {
    const created = await request('/api/auth/setup', { username: 'local-test', password: randomUUID() });
    cookie = created.headers.get('set-cookie').split(';')[0];
    assert.equal((await request('/api/movies/' + movie.id + '/favorite', { favorite: true })).status, 200);
    for (const fullScan of [false, true]) {
      assert.equal((await request('/api/sync', { sourceId: source.id, fullScan })).status, 202);
      for (let i = 0; i < 300 && app.getJob().status === 'running'; i++) await new Promise(r => setTimeout(r, 25));
      const job = app.getJob();
      assert.equal(job.status, 'done');
      assert.equal(job.skipped, fullScan ? 0 : 1);
      assert.equal(job.probed, fullScan ? 1 : 0);
      const state = app.store.state.movies[0];
      assert.deepEqual(state.genres, ['收藏分类']);
      assert.equal(state.cast, '自定演员');
      assert.equal(state.poster, '/media/custom');
      const catalog = await (await request('/api/library')).json();
      assert.equal(catalog.movies[0].favorite, true);
      assert.doesNotMatch(JSON.stringify(catalog.movies), /scanKey|videoStamp/);
    }
  } finally { await app.shutdown(); }
});

test('补全写入的类别在重建扫描缓存时不丢失，手动清空和恢复自动类别仍有效', async t => {
  const { source, root, dataDir, scan } = await fixture(t);
  const file = path.join(root, '影片.mp4');
  await fs.writeFile(file, 'one');
  const { movies } = await scan();
  const id = movies[0].id;
  const app = await createApp({ dataDir, updateFetcher: async () => new Response(null, { status: 404 }) });
  Object.assign(app.store.state, { sources: [source], movies, useDemo: false });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  let cookie = '';
  const post = (url, body) => fetch('http://127.0.0.1:' + app.server.address().port + url, {
    method:'POST', headers:{ 'Content-Type':'application/json', 'X-Cinema-Client':'local', cookie },
    body:JSON.stringify(body)
  });
  const edit = async (field, data) => {
    const res = await post('/api/movies/' + id + '/' + field, data);
    assert.equal(res.status, 200);
    return res.json();
  };
  const rescan = async fullScan => {
    assert.equal((await post('/api/sync', { sourceId:source.id, fullScan })).status, 202);
    for (let i=0; i<300 && app.getJob().status==='running'; i++) await new Promise(r=>setTimeout(r,25));
    assert.equal(app.getJob().status,'done');
    return app.store.state.movies.find(m=>m.id===id);
  };
  try {
    const created = await post('/api/auth/setup', { username:'local-test', password:randomUUID() });
    cookie = created.headers.get('set-cookie').split(';')[0];
    const metadataGenres = ['科幻','冒险'];
    const saved = await edit('facts', { metadataGenres, studios:['片商'], cast:'演员' });
    assert.deepEqual(saved.genres, metadataGenres);
    await fs.writeFile(file,'changed video length');
    for (const fullScan of [false,true]) {
      const result = await rescan(fullScan);
      assert.deepEqual(result.genres,metadataGenres);
      assert.deepEqual(result.autoGenres,metadataGenres);
      assert.deepEqual(result.metadataGenres,metadataGenres);
      assert.equal(result.manualGenres,undefined);
      assert.equal(result.cast,'演员');
    }
    await edit('genres',{genres:[]});
    assert.deepEqual((await edit('facts',{metadataGenres:['剧情']})).genres,[]);
    assert.deepEqual((await edit('genres',{reset:true})).genres,['剧情']);
    await edit('genres',{genres:['收藏']});
    await edit('facts',{metadataGenres:['动画']});
    assert.deepEqual((await rescan(true)).genres,['收藏']);
    assert.deepEqual((await edit('genres',{reset:true})).genres,['动画']);
    await edit('facts',{metadataGenres:[]});
    assert.deepEqual((await rescan(true)).genres,[]);
  } finally { await app.shutdown(); }
});
