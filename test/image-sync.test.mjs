import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { createApp } from '../server.mjs';
import { retainSyncedPhotos } from '../lib/image-sync.mjs';

const endpoint='/api/admin/image-sync';
const jpg=await fs.readFile(new URL('../public/assets/dune.jpg',import.meta.url));
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV9UAAAAASUVORK5CYII=','base64');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const cover=hash(jpg), portrait=hash(png);
const name='演员甲';
const file=(kind,sha,id='a')=>endpoint+'/file?kind='+kind+'&id='+id+'&hash='+sha;
const row={id:'a',cover,photos:[{name,hash:portrait}]};
const blank={id:'a',sourceId:'s',kind:'local',title:'保留此片名',cast:name,genres:['剧情'],genreModel:2,
  poster:'http://example.test:8799/media/covers/a.jpg',actors:[{name,photo:'http://example.test:8799/media/actors/a.png'}],
  manualFacts:{cast:name,releaseDate:'2024-02-05'}};

async function setup(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'cinema-img-'));
  const dataDir=path.join(root,'data');
  let app, base;
  async function start() {
    app=await createApp({dataDir,coverFetcher:async()=>{throw Error('不允许外部请求');}});
    app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
    base='http://127.0.0.1:'+app.server.address().port;
  }
  await start();
  t.after(async()=>{await app.shutdown();await fs.rm(root,{recursive:true,force:true});});
  const req=(route,auth={},body,method=body===undefined?'GET':'POST',type)=>fetch(base+route,{
    headers:{...auth,'X-Cinema-Client':'local','Content-Type':type||(Buffer.isBuffer(body)?'application/octet-stream':'application/json')},
    method,body:Buffer.isBuffer(body)?body:JSON.stringify(body)
  });
  const session=async(route,info)=>{
    const res=await req(route,{},info);assert.ok(res.ok);
    return {Cookie:res.headers.get('set-cookie').split(';')[0]};
  };
  const admin=await session('/api/auth/setup',{username:'sync-admin',password:randomUUID()});
  const token=async scope=>{
    const res=await req('/api/admin/tokens',admin,{name:'test',scope,days:1});assert.ok(res.ok);
    const {id,token}=await res.json();
    return {id,headers:{Authorization:'Bearer '+token}};
  };
  const {state}=app.store;
  state.sources=[{id:'s',type:'local',name:'片源',path:root}];
  state.libraries=[{id:'lib',name:'片库',sourceIds:['s'],revision:1}];
  state.movies=[structuredClone(blank)];
  return {req,session,admin,token,state,dataDir,restart:async()=>{await app.shutdown();await start();}};
}

test('图片同步限制读、分类和普通用户，撤销令牌立即失效，拒绝非图片、错误摘要和目录参数',async t=>{
  const {req,session,admin,token,dataDir}=await setup(t);
  const info=await (await req(endpoint,admin)).json();assert.equal(info.protocol,1);
  assert.equal((await req(endpoint)).status,401);
  const user={username:'sync-viewer',password:randomUUID()};
  assert.ok((await req('/api/admin/users',admin,user)).ok);
  const viewer=await session('/api/auth/login',user);
  for (const auth of [viewer,(await token('read')).headers,(await token('classify')).headers]) {
    assert.equal((await req(endpoint,auth)).status,403);
    assert.equal((await req(file('covers',cover),auth,jpg)).status,403);
  }
  const write=await token('write'), auth=write.headers;
  assert.equal((await req(endpoint,auth)).status,200);
  assert.equal((await req(file('covers',cover,'missing'),auth,jpg)).status,404);
  assert.equal((await req(file('../actors',cover),auth,jpg)).status,400);
  assert.equal((await req(file('covers',portrait),auth,jpg)).status,400);
  assert.equal((await req(file('covers',portrait),auth,png,'POST','image/jpeg')).status,400);
  const text=Buffer.from('<svg onload="alert(0)"></svg>');
  assert.equal((await req(file('covers',hash(text)),auth,text)).status,400);
  for (const rows of [[row,row],[{...row,cover:'http://example.test/'}],[{...row,id:'../a'}],[],Array(65).fill(row)]) {
    assert.equal((await req(endpoint+'/plan',auth,{rows})).status,400);
  }
  assert.ok((await req('/api/admin/tokens/'+write.id,admin,{},'DELETE')).ok);
  assert.equal((await req(file('covers',cover),auth,jpg)).status,401);
  assert.deepEqual(await fs.readdir(path.join(dataDir,'covers')).catch(()=>[]),[]);
});

test('分批直传：中断后只补缺图，同内容去重，提交前普通用户不可见，重启后按权限读取原图',async t=>{
  const {req,admin,session,token,state,restart,dataDir}=await setup(t);
  const user={username:'sync-home',password:randomUUID()};
  assert.ok((await req('/api/admin/users',admin,user)).ok);
  const viewer=await session('/api/auth/login',user);
  const write=(await token('write')).headers;
  state.movies.push({...structuredClone(blank),id:'b'});
  const batch={rows:[row,{...row,id:'b'},{...row,id:'orphan'}]};
  const stats=async()=> (await (await req('/api/admin/previews',admin)).json()).covers.transferred;
  assert.deepEqual(await stats(),{covers:0,actors:0,legacy:4});
  const plan=async()=> (await req(endpoint+'/plan',write,batch)).json();
  const commit=()=>req(endpoint+'/commit',write,batch);
  assert.equal((await plan()).missing.length,2);
  assert.equal((await commit()).status,409);
  assert.equal((await (await req(file('covers',cover),write,jpg)).json()).stored,true);
  const local='/media/covers/sync-'+cover+'.jpg', photo='/media/actors/sync-'+portrait+'.png';
  assert.equal((await req(local,viewer)).status,404);
  assert.equal((await commit()).status,409);
  assert.deepEqual(state.movies[0],blank);
  assert.deepEqual((await plan()).missing.map(m=>m.hash),[portrait]);
  assert.equal((await (await req(file('covers',cover),write,jpg)).json()).stored,false);
  assert.equal((await (await req(file('actors',portrait),write,png)).json()).stored,true);
  assert.deepEqual(await (await commit()).json(),{changed:2,covers:2,actors:2,absent:1,protectedCount:0});
  assert.equal((await (await commit()).json()).changed,0);
  assert.deepEqual(await plan(),{found:2,missing:[]});
  assert.deepEqual(await stats(),{covers:2,actors:1,legacy:0});
  for (const key of ['covers','actors']) assert.equal((await fs.readdir(path.join(dataDir,key))).length,1);
  assert.equal((await req(local,viewer)).status,200);
  await restart();
  const movie=(await (await req('/api/library',admin)).json()).movies.find(m=>m.id==='a');
  assert.equal(movie.poster,local);assert.equal(movie.actors[0].photo,photo);
  assert.equal(movie.title,blank.title);assert.deepEqual(movie.genres,blank.genres);
  assert.equal(movie.manualFacts.releaseDate,blank.manualFacts.releaseDate);
  for (const [url,bytes] of [[local,jpg],[photo,png]]) {
    assert.equal((await req(url)).status,401);
    const response=await req(url,viewer);assert.equal(response.status,200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
  }
});

test('同步保护人工设置、本地配图和已变更的演员；重扫时不把头像错配给其他人',async t=>{
  const {req,admin,state}=await setup(t);
  const movie=state.movies[0];
  movie.posterFile='sidecar.jpg';
  const route='/api/admin/actors/portrait?name='+encodeURIComponent(name);
  assert.ok((await req(route,admin,png,'POST','image/png')).ok);
  const batch={rows:[{...row,photos:[...row.photos,{name:'演员乙',hash:portrait}]}]};
  const before=structuredClone(movie);
  assert.deepEqual(await (await req(endpoint+'/plan',admin,batch)).json(),{found:0,missing:[]});
  assert.equal((await (await req(endpoint+'/commit',admin,batch)).json()).protectedCount,3);
  assert.deepEqual(movie,before);
  const photo='/media/actors/sync-'+portrait+'.png';
  const next={cast:name+' / 乙',actors:[{name:'乙',photo:'/media/actors/sidecar.jpg'}]};
  retainSyncedPhotos(next,{actors:[{name,photo},{name:'乙',photo},{name:'丙',photo}]});
  assert.deepEqual(next.actors,[{name:'乙',photo:'/media/actors/sidecar.jpg'},{name,photo}]);
});
