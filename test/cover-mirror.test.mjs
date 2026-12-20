import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { mirrorInfo, createCoverMirror } from '../lib/cover-mirror.mjs';

const prefix='https://c0.jdbstatic.com/covers/';
const movie = (id='one') => ({id,title:'demo',sourceId:'s',genres:[],kind:'local',poster:prefix+id+'.jpg'});
const picture = await fs.readFile(new URL('../public/assets/truman.jpg',import.meta.url));
const image = () => new Response(picture,{headers:{'content-type':'image/jpeg'}});
async function temp(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'cinema-mirror-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return dir;
}

test('只处理已支持的固定 HTTPS 图站和普通 JPEG 路径，不接受跳转、参数和自定义目标',()=>{
  const src=movie();
  assert.match(mirrorInfo(src).name,/^net-[0-9a-f]{64}\.jpg$/);
  assert.equal(mirrorInfo({...src,posterFile:'local'}),null);
  for(const poster of ['http://c0.jdbstatic.com/x.jpg','https://c0.jdbstatic.com:8080/x.jpg',
    'https://c0.jdbstatic.com.example.test/x.jpg', 'https://c0.jdbstatic.com@example.test/x.jpg',
    'https://example.test/x.jpg',prefix+'../bad.jpg',prefix+'a.jpg?key=private',prefix+'a.svg',
    prefix+'a.jpg#f',prefix+'x.jpg\n',prefix+'%2fexample.jpg']) assert.equal(mirrorInfo({poster}),null);
});

test('异常内容、过大响应、外站错误与失败冷却期间均不保存伪造封面',async t=>{
  const dir=await temp(t);
  const responses=[()=>new Response('error',{status:403}),()=>new Response('page',{headers:{'content-type':'image/jpeg'}}),
    ()=>new Response(picture,{headers:{'content-type':'image/jpeg','content-length':String(5*1024**2)}})];
  let calls=0;
  const mirror=createCoverMirror(dir,{},async()=>responses[calls++]());
  for(const id of ['a','b','c','c']) assert.equal(await mirror.ensure(mirrorInfo(movie(id))),null);
  assert.equal(calls,3);
  assert.deepEqual(await fs.readdir(dir),[]);
  await mirror.close();
});

test('批量预存时允许暂停，前台重复访问合并，撤销一个请求不影响另一个',async t=>{
  const dir=await temp(t);
  let calls=0;
  const mirror=createCoverMirror(dir,{card:async()=>null},async(url,init)=>{
    calls++; await delay(85,undefined,{signal:init.signal});return image();
  });
  const list=Array.from({length:30},(_,i)=>movie(String(i)));
  mirror.start(list);await delay(12);mirror.stop();
  for(let i=0;i<80&&(await mirror.stats(list)).running;i++) await delay(10);
  const status=await mirror.stats(list);
  assert.equal(status.running,false); assert.equal(status.stopped,true);
  assert.ok(status.checked<30);
  calls=0;
  const controller=new AbortController(), item=mirrorInfo(movie());
  const p=mirror.ensure(item,{signal:controller.signal}), q=mirror.ensure(item);
  await delay(20);controller.abort();
  await p;
  assert.ok((await q).file.endsWith(item.name));
  assert.equal(calls,1);
  await mirror.close();
});

test('首次访问外链落盘，原图和 WebP 跨设备复用，权限校验、暂停续传、备份及重启后离线可读', {timeout:30000},async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'cinema-remote-site-'));
  const calls=[];
  let app,base,offline=false;
  async function start(){
    app=await createApp({dataDir:dir,coverFetcher:async(url,init)=>{
      calls.push(url);
      assert.equal(init.redirect,'error'); assert.equal(init.credentials,'omit');
      assert.deepEqual(Object.keys(init.headers),['Accept']);
      if(offline)throw Error('offline');
      await delay(30);
      return image();
    }});
    app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
    base='http://127.0.0.1:'+app.server.address().port;
  }
  const send=(route,cookie='',body,extra={})=> fetch(base+route,{method:body?'POST':'GET',body:JSON.stringify(body),
    headers:{Cookie:cookie,'Content-Type':'application/json','X-Cinema-Client':'local',...extra}});
  const login=async(route,user)=>(await send(route,'',user)).headers.get('set-cookie').split(';')[0];
  try {
    await start();
    const admin=await login('/api/auth/setup',{username:'mirror-test',password:randomUUID()});
    const state=app.store.state;
    state.libraries=[{id:'lib',name:'demo',sourceIds:['s']}];
    state.sources=[{id:'s',name:'demo',type:'local'}];
    const user={username:'mirror-view',password:randomUUID()};
    await send('/api/admin/users',admin,user);
    const viewer=await login('/api/auth/login',user);
    const report=async()=>(await (await send('/api/admin/previews',admin)).json()).covers;
    const warm=()=>send('/api/admin/previews',admin,{action:'start'});
    const plan=async()=>(await (await send('/api/cover-plan',viewer,{ids:['one'],width:288})).json()).cards;
    state.movies=[movie(),movie('two'),{...movie('three'),poster:movie().poster}];
    await app.store.save();
    const info=mirrorInfo(movie());
    const catalog=await (await send('/api/library',viewer)).json();
    assert.equal(catalog.movies[0].localPoster,info.route);
    assert.equal(catalog.movies[0].poster,movie().poster);
    assert.equal((await report()).external.eligible,2);
    const [cold]=await plan();
    assert.equal(cold.cold,true);
    assert.equal((await send('/api/admin/previews',viewer,{action:'start'})).status,403);
    assert.equal((await send(cold.url)).status,401);
    assert.equal((await send(info.route+'b',viewer)).status,404);
    state.libraries[0].sourceIds=[];
    assert.deepEqual(await plan(),[]);
    assert.equal((await send(cold.url,viewer)).status,404);
    assert.equal(calls.length,0);
    state.libraries[0].sourceIds=['s'];
    const [full,card]=await Promise.all([send(info.route,admin),send(cold.url,viewer)]);
    assert.equal(full.status,200);assert.equal(card.status,200);
    assert.ok(Buffer.from(await full.arrayBuffer()).equals(picture));
    await card.arrayBuffer();
    assert.equal(calls.length,1);
    assert.ok((await fs.readFile(path.join(dir,'covers',info.name))).equals(picture));
    assert.equal((await warm()).status,200);
    for(let i=0;i<160&&(await report()).external.running;i++)await delay(35);
    const stats=await report();
    assert.equal(stats.external.saved,2);
    assert.equal(stats.external.failed,0);
    assert.equal(stats.disk.files,2);
    assert.equal(calls.length,2);
    const [hot]=await plan();
    assert.match(hot.tiny,/^data:image\/webp/);
    assert.equal(hot.url,cold.url);
    const backup=await send('/api/admin/movie-backup',admin);
    assert.equal(backup.status,200);
    assert.ok(gunzipSync(Buffer.from(await backup.arrayBuffer())).includes('covers/'+info.name));
    await app.shutdown();offline=true;await start();
    assert.equal((await send(info.route,viewer)).status,200);
    const cached=await send(cold.url,viewer);
    assert.equal(cached.headers.get('content-type'),'image/webp');
    assert.equal(cached.headers.get('etag'),hot.tag);
    assert.equal(calls.length,2);
    app.store.state.libraries[0].sourceIds=[];
    assert.equal((await send(cold.url,viewer,undefined,{'If-None-Match':hot.tag})).status,404);
    app.store.state.movies[0].poster=prefix+'changed.jpg';
    assert.equal((await send(cold.url,admin)).status,404);
    assert.equal((await send(mirrorInfo(app.store.state.movies[0]).route,admin)).status,503);
    assert.equal(calls.length,3);
  } finally {await app?.shutdown();await fs.rm(dir,{recursive:true,force:true});}
});
