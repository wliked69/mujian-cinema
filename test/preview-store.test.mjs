import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { packFrames } from '../lib/card-variants.mjs';
import { portraitFormat } from '../lib/actor-portraits.mjs';
import { createPreviewStore } from '../lib/preview-store.mjs';
import { createCoverCache, coverValidator } from '../lib/cover-cache.mjs';
import { createApp } from '../server.mjs';

const fixture = new URL('../public/assets/truman.jpg', import.meta.url);
async function scratch(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'screenroom-preview-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  return dir;
}

// Synthetic WebP header for storage tests only. Real codec tests below.
const sample = Buffer.alloc(30);
sample.write('RIFF'); sample.writeUInt32LE(22,4); sample.write('WEBPVP8X',8);
sample[24]=23; sample[27]=15;
const header = packFrames([sample,sample,null,null]);

test('磁盘容量和文件数上限只淘汰自有缓存，损坏文件按未命中处理', async t => {
  const dir = await scratch(t), keep = path.join(dir, 'do-not-touch.jpg');
  await fs.writeFile(keep, 'mine');
  const store = createPreviewStore(dir, { maxBytes: header.length * 2, maxFiles: 3 });
  await Promise.all(['a','b'].map(k => store.put(k, header)));
  assert.ok((await store.get('a')).equals(header));
  await store.put('c', header);
  assert.equal(await store.get('b'), null);
  assert.equal(store.stats().files, 2);
  const fresh = createPreviewStore(dir, { maxFiles: 1 });
  await fresh.ready();
  assert.equal(fresh.stats().files, 1);
  const file = (await fs.readdir(dir)).find(name => name.startsWith('card-'));
  await fs.writeFile(path.join(dir, file), 'bad file');
  assert.equal(await fresh.get('a'), null);
  assert.equal(await fresh.get('c'), null);
  assert.equal(await fs.readFile(keep, 'utf8'), 'mine');
});

test('缓存路径不是普通目录时降级到内存，不修改同名文件', async t => {
  const dir = await scratch(t), blocked = path.join(dir, 'preview-cache');
  await fs.writeFile(blocked, 'original');
  const stat = await fs.stat(fixture), key = coverValidator('example.jpg',stat,true);
  const cache = createCoverCache({ available:true, resize:async()=>header, close(){} }, blocked);
  try {
    assert.ok((await cache.card(fixture, stat, key, true)).equals(header));
    assert.equal(cache.stats().disk.status, 'error');
    assert.equal(await fs.readFile(blocked, 'utf8'), 'original');
  } finally { await cache.close(); }
});

test('重启可复用已有缩略图，不调用解码器，不二次读取原图；替换文件后失效', async t => {
  const dir = await scratch(t), stat = await fs.stat(fixture);
  const key = coverValidator('example.jpg',stat,true);
  const cache = createCoverCache({available:true, resize:async()=>header, close(){}},dir);
  await cache.card(fixture, stat, key, true);
  await cache.close();
  const again = createCoverCache({available:false, close(){}}, dir);
  try {
    const source = path.join(dir,'would-fail-if-read.jpg');
    assert.ok((await again.card(source, stat, key)).equals(header));
    assert.equal(again.stats().restored, 1);
    const next = coverValidator('example.jpg',{...stat,mtimeMs:stat.mtimeMs+50},true);
    const original = await again.card(fixture, stat, next);
    assert.equal(original.length,stat.size);
    assert.equal(again.stats().restored,1);
  } finally { await again.close(); }
});

test('预热只处理站内封面，去重并跳过远程链接及 NAS 原图', async t => {
  const dir=await scratch(t);
  await fs.copyFile(fixture,path.join(dir,'a.jpg'));
  await fs.copyFile(fixture,path.join(dir,'b.jpg'));
  const cache = createCoverCache({available:true, resize:async()=>header, close(){}});
  try {
    cache.scheduleWarm([
      {poster:'/media/covers/a.jpg'}, {poster:'/media/covers/a.jpg?v=1'},
      {poster:'https://example.test/a.jpg'}, {poster:'/media/covers/b.jpg',posterFile:'not-allowed'},
      {poster:'/media/covers/../private.jpg'},
    ],dir);
    for (let i=0;i<80&&!cache.stats().checked;i++) await delay(20);
    const info=cache.stats();
    assert.equal(info.total,1);
    assert.equal(info.checked,1);
    assert.equal(info.generated,1);
  } finally { await cache.close(); }
});

test('实际服务重启：首次访问命中磁盘小图，详情原图不变，未登录与撤权请求无法借缓存访问', {timeout:25000}, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'screenroom-reload-'));
  let app, base;
  async function start() {
    app = await createApp({ dataDir:dir });
    app.server.listen(0,'127.0.0.1');
    await once(app.server,'listening');
    base = 'http://127.0.0.1:'+app.server.address().port;
  }
  const send = (route, cookie='', body, headers={}) => fetch(base+route, {
    method:body?'POST':'GET',body:JSON.stringify(body),
    headers:{Cookie:cookie,'Content-Type':'application/json','X-Cinema-Client':'local',...headers}
  });
  const login = async (route, body) => (await send(route,'',body)).headers.get('set-cookie').split(';')[0];
  try {
    await start();
    const admin=await login('/api/auth/setup',{username:'preview-admin',password:randomUUID()});
    const state=app.store.state;
    state.libraries=[{id:'lib',name:'样例',sourceIds:['s']}];
    state.sources=[{id:'s',name:'样例',type:'local'}];
    const user={username:'preview-user',password:randomUUID()};
    await send('/api/admin/users', admin, user);
    const cookie=await login('/api/auth/login',user);
    const src='/media/covers/preview.jpg', card=src+'?thumb=card&fmt=webp&w=288';
    await fs.mkdir(path.join(dir,'covers'));
    await fs.copyFile(fixture,path.join(dir,'covers','preview.jpg'));
    state.movies=[{id:'one',title:'sample',sourceId:'s',genres:[],poster:src,kind:'local'}];
    await app.store.save();
    const first=await send(card,cookie);
    assert.equal(first.status,200);
    await first.arrayBuffer();
    const summary=async()=> (await (await send('/api/admin/diagnostics',admin)).json()).covers;
    for(let i=0;i<100&&!(await summary()).disk.files;i++) await delay(80);
    assert.equal((await summary()).disk.files,1);
    await app.shutdown();
    await start();
    const preview=await send(card,cookie);
    assert.equal(preview.status,200);
    assert.equal(preview.headers.get('content-type'),'image/webp');
    const bytes=Buffer.from(await preview.arrayBuffer()), original=await fs.readFile(fixture);
    assert.ok(bytes.length>0 && bytes.length<original.length/2);
    assert.ok(Buffer.from(await (await send(src,cookie)).arrayBuffer()).equals(original));
    const stats=await summary();
    assert.equal(stats.generated,0);
    assert.equal(stats.restored,1);
    assert.equal(stats.small,1);
    assert.equal((await send('/api/admin/diagnostics',cookie)).status,403);
    const plan = (who, width=288, ids=['one']) => send('/api/cover-plan',who,{ids,width});
    assert.equal((await plan('')).status,401);
    assert.equal((await plan(cookie,288,Array(49).fill('one'))).status,400);
    const group = await (await plan(cookie)).json();
    assert.equal(group.cards.length,1);
    assert.equal(group.cards[0].tag,preview.headers.get('etag'));
    assert.equal(group.cards[0].url,card);
    assert.equal(portraitFormat(bytes).width,288);
    assert.match(group.cards[0].tiny,/^data:image\/webp;base64,/);
    assert.equal(portraitFormat(Buffer.from(group.cards[0].tiny.split(',')[1],'base64')).width,24);
    assert.notEqual(group.namespace,(await (await plan(admin)).json()).namespace);
    assert.notEqual(group.cards[0].tag,(await (await plan(cookie,480)).json()).cards[0].tag);
    assert.equal((await (await plan(cookie,288,['..','bad'])).json()).cards.length,0);
    const tag={'If-None-Match':preview.headers.get('etag')};
    const other=await send(src+'?thumb=card&fmt=webp&w=480',cookie,undefined,tag);
    assert.equal(other.status,200);
    assert.equal(portraitFormat(Buffer.from(await other.arrayBuffer())).width,480);
    assert.equal((await send(card,cookie,undefined,tag)).status,304);
    assert.equal((await summary()).validated,1);
    assert.equal((await send(card,'',undefined,tag)).status,401);
    await fs.copyFile(new URL('../public/assets/arrival.jpg',import.meta.url),path.join(dir,'covers','preview.jpg'));
    assert.notEqual(group.cards[0].tag,(await (await plan(cookie)).json()).cards[0].tag);
    app.store.state.libraries[0].sourceIds=[];
    assert.deepEqual((await (await plan(cookie)).json()).cards,[]);
    assert.equal((await send(card,cookie,undefined,tag)).status,404);
    const diskFile=(await fs.readdir(path.join(dir,'preview-cache')))[0];
    assert.equal((await send('/data/preview-cache/'+diskFile,cookie)).status,404);
    assert.equal((await send('/media/covers/'+diskFile,cookie)).status,404);
  } finally { await app?.shutdown(); await fs.rm(dir,{recursive:true,force:true}); }
});
