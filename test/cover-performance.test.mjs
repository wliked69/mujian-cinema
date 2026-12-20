import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { crc32, deflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import fs from 'node:fs/promises';
import { createApp } from '../server.mjs';
import { allowedHost } from '../lib/network.mjs';
import { createImageIndex } from '../lib/library-access.mjs';
import { createCoverCache, coverValidator } from '../lib/cover-cache.mjs';
import { frameAt, validPack } from '../lib/card-variants.mjs';
import { createThumbnailWorker } from '../lib/thumbnail-worker.mjs';
import { portraitFormat } from '../lib/actor-portraits.mjs';

const fixture = new URL('../public/assets/truman.jpg', import.meta.url);

test('九宫格和列表只给站内封面请求小图，优先首屏，详情与外链保留原地址', async () => {
  const source = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function safeImage('), source.indexOf('function fallback('));
  const render = vm.runInNewContext(code + '\nimage', {
    URL, location: { origin: 'http://localhost:3210' },
    esc: value => value.replaceAll('&', '&amp;'), fallback: () => 'placeholder'
  });
  const movie = { title: '例', poster: '/media/covers/abc-1.jpg?v=2' };
  assert.match(source, /image\(m, index\)/);
  assert.match(source, /image\(movie, index\)/);
  assert.match(source, /image\(m\)/);
  assert.match(render(movie, 0), /src="\/media\/covers\/abc-1\.jpg\?v=2&amp;thumb=card".*loading="eager" fetchpriority="high"/);
  assert.match(render({ ...movie, poster: '/media/m_1/poster' }, 12), /\/media\/m_1\/poster\?thumb=card.*loading="lazy"/);
  assert.doesNotMatch(render(movie), /thumb=/);
  assert.match(render({ ...movie, poster: 'https://example.test/abc.jpg?ref=1' }, 1), /src="https:\/\/example\.test\/abc\.jpg\?ref=1"/);
  assert.equal(render({ ...movie, poster: 'invalid' }, 0), 'placeholder');
});

test('常用本机与实际网卡地址不必为每个图片请求枚举网络接口', t => {
  const enumerated = t.mock.method(os, 'networkInterfaces', () => ({}));
  const localAddress = '192.168.0.50';
  assert.equal(allowedHost('127.0.0.1:3210', false), true);
  assert.equal(allowedHost('localhost', false), true);
  assert.equal(allowedHost(localAddress + ':3210', true, { localAddress }), true);
  assert.equal(allowedHost(localAddress, false, { localAddress }), false);
  assert.equal(allowedHost('[fdab::2]:3210', true, { localAddress: 'fdab::2', enableIpv6: true }), true);
  assert.equal(allowedHost('[fdab::2]:3210', true, { localAddress: 'fdab::2' }), false);
  assert.equal(allowedHost('invalid.test', true, { localAddress }), false);
  assert.equal(enumerated.mock.callCount(), 0);
  assert.equal(allowedHost('192.168.0.51', true, { localAddress }), false);
});

test('图片索引按当前账号和片库权限判断；改资料、换头像、扫描和删来源不会沿用旧权限', () => {
  const index = createImageIndex();
  const libraries = [{ id: 'a', sourceIds: ['a'] }, { id: 'b', sourceIds: ['b'] }];
  const movie = { sourceId: 'a', poster: '/media/covers/a.jpg?v=1', cast: '演员', genres: ['剧情'] };
  const movies = [movie, { sourceId: 'b', poster: '/media/covers/b.jpg' }];
  const viewer = { enabled: true, role: 'user', libraryAccess: { libraryIds: ['a'], genres: null } };
  let portraits = new Map([['演员', '/media/actors/a.jpg']]);
  const allows = path => index.allows(viewer, libraries, movies, portraits, path);
  assert.equal(allows('/media/covers/a.jpg'), true);
  assert.equal(allows('/media/covers/b.jpg'), false);
  assert.equal(allows('/media/actors/a.jpg'), true);
  portraits = new Map();
  assert.equal(allows('/media/actors/a.jpg'), false);
  viewer.libraryAccess.genres = ['科幻'];
  assert.equal(allows('/media/covers/a.jpg'), false);
  viewer.libraryAccess.genres = null;
  movie.poster = '/media/covers/b.jpg'; index.invalidate();
  assert.equal(allows('/media/covers/a.jpg'), false);
  assert.equal(allows('/media/covers/b.jpg'), true);
  assert.equal(index.allows(viewer, libraries, movies.slice(1), portraits, '/media/covers/b.jpg'), false);
});

test('同一封面的并发请求合并读取，缩图失败保留原图，文件更新使用新缓存键', async t => {
  const bytes = await fs.readFile(fixture);
  const stat = await fs.stat(fixture);
  const cache = createCoverCache({ available: true, resize: async () => { throw new Error('no decoder'); }, close() {} });
  t.after(() => cache.close());
  const reads = t.mock.method(fs, 'readFile');
  const key = coverValidator('x.jpg', stat, true);
  const result = await Promise.all(Array.from({ length: 8 }, () => cache.card(fixture, stat, key)));
  assert.equal(reads.mock.callCount(), 1);
  for (const item of result) assert.ok(item?.equals(bytes));
  assert.notEqual(key, coverValidator('x.jpg', { ...stat, mtimeMs: stat.mtimeMs + 50 }, true));
  assert.notEqual(key, coverValidator('x.jpg', stat, false));
  assert.ok(cache.peek(key)?.equals(bytes));
});

test('离线 WebP 编码：微缩预览与多档分辨率、保留原图，错误后仍能继续编码', async t => {
  const worker = createThumbnailWorker();
  t.after(() => worker.close());
  const bytes = await fs.readFile(fixture);
  const [bad, small] = await Promise.all([worker.resize(Buffer.from('not an image')), worker.resize(bytes)]);
  assert.equal(bad, null);
  // Send only the central 3:2 area that the card displays, not the entire portrait.
  assert.ok(validPack(small));
  const frame = frameAt(small,480);
  assert.ok(frame.length < 68 * 1024);
  assert.deepEqual([24,288,480].map(k => portraitFormat(frameAt(small,k)).width),[24,288,480]);
  assert.equal(portraitFormat(frame).extension, 'webp');
  assert.equal(portraitFormat(frame).height,320);
  assert.ok(validPack(await worker.resize(frame)));
  const wide = await worker.resize(await fs.readFile(new URL('../public/assets/dune-backdrop.jpg', import.meta.url)));
  assert.equal(portraitFormat(frameAt(wide,768)).width,768);
  assert.throws(() => portraitFormat(small));
  assert.ok((await fs.readFile(fixture)).equals(bytes));
});

test('静态 PNG 可离线生成 WebP，尺寸低于分档时不放大', async t => {
  const worker = createThumbnailWorker();
  t.after(() => worker.close());
  function chunk(type, data) {
    const buffer=Buffer.alloc(12+data.length);
    buffer.writeUInt32BE(data.length);
    buffer.write(type,4);
    data.copy(buffer,8);
    buffer.writeUInt32BE(crc32(buffer.subarray(4,8+data.length)),8+data.length);
    return buffer;
  }
  const header=Buffer.alloc(13);
  header.writeUInt32BE(180);header.writeUInt32BE(120,4);
  header[8]=8;header[9]=6;
  const pixels=Buffer.alloc(120*(1+4*180),150);
  for(let i=0;i<120;i++) pixels[i*(1+4*180)]=0;
  const bytes=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
  const result=await worker.resize(bytes);
  assert.ok(validPack(result));
  assert.equal(portraitFormat(frameAt(result,768)).width,180);
  assert.equal(portraitFormat(frameAt(result,24)).width,24);
});

test('封面授权先于 304；原图更新和权限撤销生效；视频 Range 未变；片库按客户端协商压缩', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cinema-cover-'));
  const app = await createApp({ dataDir: dir });
  t.after(async () => { await app.shutdown(); await fs.rm(dir, { recursive: true, force: true }); });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const send = (route, cookie, body, headers, method = body ? 'POST' : 'GET') => fetch(base + route, {
    method, headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Cinema-Client': 'local', ...headers },
    body: JSON.stringify(body)
  });
  const login = async (route, data) => (await send(route, '', data)).headers.get('set-cookie').split(';')[0];
  const admin = await login('/api/auth/setup', { username: 'test-admin', password: randomUUID() });
  const state = app.store.state;
  state.libraries = [{ id: 'lib', name: '测试', sourceIds: ['src'] }];
  state.sources = [{ id: 'src', type: 'local', name: '来源' }];
  const user = { username: 'test-viewer', password: randomUUID() };
  assert.equal((await send('/api/admin/users', admin, user)).status, 201);
  const cookie = await login('/api/auth/login', user);
  const cover = '/media/covers/one.jpg', posterFile = path.join(dir, 'covers', 'one.jpg');
  const filePath = path.join(dir, 'test.mp4');
  await fs.mkdir(path.dirname(posterFile));
  await fs.writeFile(posterFile, 'original');
  await fs.writeFile(filePath, '0123456789');
  const movie = { id: 'a', kind: 'local', filePath, rootPath: dir, title: '测试', sourceId: 'src', poster: cover, genres: [] };
  state.movies = [movie, { ...movie, poster: '', id: 'b', posterFile, overview: 'example text'.repeat(2000) }];
  const request = (route, headers, method) => send(route, cookie, undefined, headers, method);
  const library = await request('/api/library', { 'Accept-Encoding': 'gzip' });
  assert.equal(library.headers.get('content-encoding'), 'gzip');
  assert.equal((await library.json()).movies.length, 2);
  const plain = await request('/api/library', { 'Accept-Encoding': 'gzip;q=0,identity' });
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal((await plain.json()).movies.length, 2);
  for (const route of [cover + '?thumb=card', '/media/b/poster?thumb=card', cover]) {
    const image = await request(route);
    assert.match(image.headers.get('cache-control'), /private, no-cache/);
    assert.equal(image.headers.get('vary'), 'Cookie');
    assert.equal(await image.text(), 'original');
    const headers = { 'If-None-Match': image.headers.get('etag') };
    assert.ok(headers['If-None-Match']);
    assert.equal((await request(route, headers)).status, 304);
    assert.equal((await request(route, headers, 'HEAD')).status, 304);
    assert.equal((await send(route, '', undefined, headers)).status, 401);
    state.libraries[0].sourceIds = [];
    assert.equal((await request(route, headers)).status, 404);
    state.libraries[0].sourceIds = ['src'];
  }
  const url = cover + '?thumb=card';
  const old = (await request(url, {}, 'HEAD')).headers.get('etag');
  await fs.writeFile(posterFile, 'changed poster');
  const changed = await request(url, { 'If-None-Match': old });
  assert.equal(await changed.text(), 'changed poster');
  assert.notEqual(changed.headers.get('etag'), old);
  assert.equal((await send('/api/movies/a/facts', admin, { poster: '/media/covers/new.jpg' })).status, 200);
  assert.equal((await request(url)).status, 404);
  const video = await request('/media/a/video?thumb=card', { Range: 'bytes=1-4' });
  assert.equal(video.status, 206);
  assert.equal(video.headers.get('cache-control'), 'private, no-store');
  assert.equal(await video.text(), '1234');
});
