import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { compareVersions, createUpdateChecker } from '../lib/github-updates.mjs';
import { createApp } from '../server.mjs';
import manifest from '../package.json' with { type:'json' };

const release = (tag_name, extra = {}) => Response.json({
  tag_name, draft:false, prerelease:false, published_at:'2026-08-04T00:00:00Z',
  html_url:'https://invalid.example/', body:'<script>untrusted</script>', ...extra
}, { headers:{ ETag:'"testetag"' } });

test('仅比较网站正式版本，按数值而不是字符串比较，不建议降级', async () => {
  assert.equal(compareVersions('v1.10.0','1.9.99'),1);
  assert.equal(compareVersions('1.8.0','v1.8.0'),0);
  assert.equal(compareVersions('v1.6.2','1.8.0'),-1);
  for (const bad of ['v2.0.0-beta','v2.0','1.99.00','app-v9.0.0','v1.2.3/other',null,{}])
    assert.equal(compareVersions(bad,'1.8.0'),null);
  for (const [tag,status] of [['v1.6.2','ahead'],['1.8.0','current'],['v2.0.0','available']]) {
    const checker = createUpdateChecker({ version:'1.8.0', fetcher:async () => release(tag) });
    const result = await checker.check();
    assert.equal(result.status,status);
    assert.equal(result.releaseUrl,'https://github.com/wliked69/mujian-cinema/releases/tag/'+tag);
    assert.doesNotMatch(JSON.stringify(result),/invalid\.example|script|testetag/);
  }
});

test('固定匿名 GitHub 请求，合并并发，短期复用，ETag 304 与离线保留上次版本', async () => {
  let time = Date.now(), calls = 0;
  const options = [];
  const checker = createUpdateChecker({ version:'1.8.0', now:()=>time, fetcher:async (url,opts)=>{
    assert.equal(url,'https://api.github.com/repos/wliked69/mujian-cinema/releases/latest');
    options.push(opts);
    calls++;
    if (calls===1) return release('v1.9.0');
    if (calls===2) return new Response(null,{status:304});
    throw Error('untrusted-network-details');
  }});
  const results = await Promise.all([checker.check(),checker.check()]);
  assert.equal(calls,1); assert.equal(results[0].status,'available');
  assert.equal((await checker.check()).cached,true);
  assert.equal(options[0].credentials,'omit'); assert.equal(options[0].redirect,'error');
  assert.deepEqual(Object.keys(options[0].headers).sort(),['Accept','User-Agent']);
  time+=61000;
  const cached=await checker.check();
  assert.equal(options[1].headers['If-None-Match'],'"testetag"');
  assert.equal(cached.latestVersion,'1.9.0'); assert.equal(cached.error,'');
  time+=61000;
  const failed=await checker.check();
  assert.equal(failed.latestVersion,'1.9.0'); assert.match(failed.error,/检查失败/);
  assert.doesNotMatch(JSON.stringify(failed),/untrusted-network-details/);
});

test('拒绝草稿、预发布、异常标签、超限和非 JSON 响应；限流时遵守重试间隔', async () => {
  for (const fetcher of [
    ()=>release('v9.0.0',{ draft:true }), ()=>release('v9.0.0',{ prerelease:true }),
    ()=>release('sender-v9.0.0'), ()=>new Response('not json'), ()=>new Response('x'.repeat(1048577)),
    ()=>new Response(null,{status:404}), ()=>new Response(null,{status:500})
  ]) {
    const result=await createUpdateChecker({ version:'1.8.0',fetcher }).check();
    assert.equal(result.status,'unknown'); assert.ok(result.error);
  }
  let now=Date.now(),calls=0;
  const checker=createUpdateChecker({ version:'1.8.0',now:()=>now,fetcher:()=>{
    calls++;
    return new Response(null,{status:429,headers:{'Retry-After':'180'}});
  }});
  assert.match((await checker.check()).error,/限制/);
  now+=120000;
  assert.ok((await checker.check()).cached); assert.equal(calls,1);
  now+=61000;
  await checker.check();assert.equal(calls,2);
});

test('启动即异步检查，之后每天一次；关闭自动检查后只允许手动触发', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let calls=0;
  const checker=createUpdateChecker({version:'1.8.0',fetcher:async()=>{calls++;return release('v1.8.1');}});
  checker.start();checker.start();
  assert.ok(checker.snapshot().checking);
  await checker.check();
  assert.equal(calls,1);
  t.mock.timers.tick(86400000-1);assert.equal(calls,1);
  t.mock.timers.tick(1);await checker.check();assert.equal(calls,2);
  checker.setEnabled(false);
  t.mock.timers.tick(2*86400000);assert.equal(calls,2);
  await checker.check();assert.equal(calls,3);
  checker.close();
});

test('关闭时中断网络检查，不占用网站退出流程', async ()=>{
  let active;
  const checker=createUpdateChecker({ version:'1.8.0',fetcher:(_,opts)=>new Promise((_,reject)=>{
    active=opts.signal;active.addEventListener('abort',()=>reject(Error('aborted')),{once:true});
  })});
  checker.start();
  const inflight=checker.check();
  checker.close();assert.ok(active.aborted);
  assert.equal((await inflight).checking,false);
});

test('网站更新仅管理员会话可读写，关闭选择重启后有效，不影响手动检查或普通用户心跳', async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mujian-updates-'));
  let app,base,calls=0;
  t.after(async()=>{await app?.shutdown();await fs.rm(dir,{recursive:true,force:true});});
  async function start(){
    app=await createApp({dataDir:dir,updateFetcher:async()=>{calls++;return release('v9.0.0');}});
    app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
    base='http://127.0.0.1:'+app.server.address().port;
  }
  await start();
  assert.equal(app.updates.snapshot().checking,true);
  for (let i=0; i<80 && !calls; i++) await wait(100);
  assert.equal(calls,1);
  const endpoint='/api/admin/updates';
  const req=(route,auth={},data)=>fetch(base+route,{method:data?'POST':'GET',headers:{...auth,'Content-Type':'application/json','X-Cinema-Client':'local'},body:data?JSON.stringify(data):undefined});
  const login=async(user,route='/api/auth/login')=>{
    const res=await req(route,{},{username:user,password:'x'});
    return {Cookie:res.headers.get('set-cookie').split(';')[0]};
  };
  assert.equal((await req(endpoint)).status,401);
  const admin=await login('tester','/api/auth/setup');
  const user=await req('/api/admin/users',admin,{username:'viewer',password:'x',role:'user'});
  assert.equal(user.status,201);
  const viewer=await login('viewer');
  const issued=await (await req('/api/admin/tokens',admin,{scope:'write',days:1,name:'test'})).json();
  assert.ok(issued.token);
  for(const who of [viewer,{Authorization:'Bearer '+issued.token}]){
    assert.equal((await req(endpoint,who)).status,403);
    assert.equal((await req(endpoint,who,{action:'check'})).status,403);
    assert.equal((await req(endpoint,who,{action:'configure',enabled:false})).status,403);
  }
  const result=await (await req(endpoint,admin)).json();
  assert.equal(result.currentVersion,manifest.version);
  assert.equal(result.status,'available');assert.equal(result.latestVersion,'9.0.0');
  assert.equal((await (await req('/api/auth/heartbeat',admin,{})).json()).updates.status,'available');
  assert.equal((await (await req('/api/auth/heartbeat',viewer,{})).json()).updates,undefined);
  assert.equal((await req(endpoint,admin,{action:'configure',enabled:'false'})).status,400);
  const conf=await req(endpoint,admin,{action:'configure',enabled:false});
  assert.equal((await conf.json()).enabled,false);
  await app.shutdown(); await start();
  assert.equal(calls,1);assert.equal(app.updates.snapshot().enabled,false);assert.equal(app.updates.snapshot().checking,false);
  assert.equal((await (await req(endpoint,admin,{action:'check'})).json()).status,'available');
  assert.equal(calls,2);
});
