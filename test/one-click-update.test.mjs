import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as zlib from 'node:zlib';
import { readPackage, applyPackage } from '../lib/update-package.mjs';
import { createUpdateChecker } from '../lib/github-updates.mjs';
import { createApp } from '../server.mjs';
import manifest from '../package.json' with { type:'json' };

const target = '9.1.0';
const filename = 'Mujian-Cinema-Server-' + target + '-Windows.zip';
const url = 'https://github.com/wliked69/mujian-cinema/releases/download/v' + target + '/' + filename;
const files = ['server.mjs','demo.json','scripts/desktop-server.mjs','lib/github-updates.mjs',
  'lib/service-host.mjs','lib/service-worker.mjs','lib/update-package.mjs','lib/store.mjs',
  'public/index.html','public/app.js','public/updates.js','public/updates.css'];

// Make an ordinary deflate ZIP entirely in memory, without fetching or running
// any release code. Real Windows releases have more than just website files.
function zip(extra = [], overrides = {}) {
  const members = files.map(name=>[name,'new '+name]);
  members.push(['package.json',JSON.stringify({...manifest,version:target,...overrides})],...extra);
  const local = [], central = [];
  let pos = 0;
  for (const [name,content] of members) {
    const key = Buffer.from('Mujian-Cinema/'+name), data = Buffer.from(content);
    const payload = zlib.deflateRawSync(data), header = Buffer.alloc(30), record = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20,4);
    header.writeUInt16LE(8,8);
    header.writeUInt32LE(zlib.crc32?.(data) || 0,14);
    header.writeUInt32LE(payload.length,18);
    header.writeUInt32LE(data.length,22);
    header.writeUInt16LE(key.length,26);
    record.writeUInt32LE(0x02014b50);
    header.copy(record,6,4,30);
    record.writeUInt32LE(pos,42);
    central.push(record,key);
    local.push(header,key,payload);
    pos+=header.length+key.length+payload.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(members.length,8);
  end.writeUInt16LE(members.length,10);
  end.writeUInt32LE(directory.length,12);
  end.writeUInt32LE(pos,16);
  return Buffer.concat([...local,directory,end]);
}

function release(bytes, override = {}) {
  return Response.json({tag_name:'v'+target,draft:false,prerelease:false,assets:[{
    name:filename, browser_download_url:url, state:'uploaded', size:bytes.length,
    digest:'sha256:'+createHash('sha256').update(bytes).digest('hex'), ...override
  }]});
}

test('仅匹配官方完整包和已校验的目标版本；不跟随任意重定向，不接受摘要不一致的文件',async()=>{
  const bytes = zip(), signal = new AbortController().signal;
  for (const override of [{name:'other.zip'},{digest:null},{size:33554433},{browser_download_url:'https://example.org/'}]) {
    const checker=createUpdateChecker({version:manifest.version,fetcher:()=>release(bytes,override)});
    assert.equal((await checker.check()).installable,false);
    await assert.rejects(checker.download(target,signal));
  }
  for (const fault of ['redirect','digest','none']) {
    const calls=[];
    const checker=createUpdateChecker({version:manifest.version,fetcher:async(link,opts)=>{
      calls.push(link);
      if (calls.length===1) return release(bytes);
      assert.equal(opts.redirect,'manual');
      assert.equal(opts.credentials,'omit');
      assert.deepEqual(Object.keys(opts.headers).sort(),['Accept','User-Agent']);
      if (calls.length===2) {
        assert.equal(link,url);
        return Response.redirect(fault==='redirect'?'https://example.org/':'https://release-assets.githubusercontent.com/file');
      }
      return new Response(fault==='digest'?Buffer.alloc(bytes.length):bytes);
    }});
    assert.equal((await checker.check()).installable,true);
    await assert.rejects(checker.download('8.0.0',signal));
    assert.equal(calls.length,1);
    if (fault==='none') assert.deepEqual(await checker.download(target,signal),bytes);
    else await assert.rejects(checker.download(target,signal));
    assert.equal(calls.length,fault==='redirect'?2:3);
  }
});

test('安装只读取网站文件，拒绝路径穿越、大小写冲突、版本及格式不符',()=>{
  const sample=zip([['data/library.json','x'],['ScreenRoom.exe','x'],['.runtime/node.exe','x'],['开始使用.txt','x']]);
  const selected=readPackage(sample,target);
  assert.deepEqual([...selected.keys()].sort(),[...files,'package.json'].sort());
  for (const name of ['../server.mjs','public/../data/bad.js','lib\\file.mjs','public/D:bad.js','PUBLIC/APP.js'])
    assert.throws(()=>readPackage(zip([[name,'x']]),target));
  assert.throws(()=>readPackage(zip([],{siteUpdate:2}),target));
  assert.throws(()=>readPackage(sample,'1.0.0'));
  assert.throws(()=>readPackage(sample.subarray(0,-1),target));
});

async function temp(t,shutdown) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mujian-upgrade-'));
  t.after(async()=>{await shutdown?.();await fs.rm(dir,{recursive:true,force:true});});
  return dir;
}

test('替换前备份数据库和旧程序；回滚删除新增文件，不碰用户图片、启动器和运行时',async t=>{
  const root=await temp(t), dataDir=path.join(root,'data');
  await fs.mkdir(dataDir);
  const db=path.join(dataDir,'library.json'), site=path.join(root,'server.mjs');
  await fs.writeFile(db,'original database');
  await fs.writeFile(site,'original site');
  await fs.writeFile(path.join(dataDir,'photo.jpg'),'photo');
  const input=zip([['data/photo.jpg','changed'],['.runtime/node.exe','x'],['ScreenRoom.exe','x']]);
  const txn=await applyPackage({root,dataDir,files:readPackage(input,target),target});
  assert.equal(await fs.readFile(path.join(root,'backups',txn.folder,'library.json'),'utf8'),'original database');
  assert.equal(await fs.readFile(site,'utf8'),'new server.mjs');
  assert.equal(await fs.readFile(db,'utf8'),'original database');
  assert.equal(await fs.readFile(path.join(dataDir,'photo.jpg'),'utf8'),'photo');
  for (const file of ['ScreenRoom.exe','.runtime/node.exe']) await assert.rejects(fs.access(path.join(root,file)));
  await fs.writeFile(db,'unusable new database');
  await txn.rollback();
  assert.equal(await fs.readFile(db,'utf8'),'original database');
  assert.equal(await fs.readFile(site,'utf8'),'original site');
  await assert.rejects(fs.access(path.join(root,'public/app.js')));
});

test('管理员同源点击一次才安装；拒绝重复提交、任意参数、跨站及普通账号和令牌',async t=>{
  let downloads=0, installed, app;
  const gate=Promise.withResolvers();
  const dataDir=await temp(t,async()=>{gate.resolve();await app?.shutdown();}), bytes=zip();
  app=await createApp({dataDir,updateFetcher:async link=>{
    if (link.startsWith('https://api.github.com/')) return release(bytes);
    downloads++;
    await gate.promise;
    return new Response(bytes);
  },onInstall:change=>{installed=change;}});
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
  const base='http://127.0.0.1:'+app.server.address().port;
  const req=(route,headers,data)=>fetch(base+route,{method:'POST',headers:{
    'Content-Type':'application/json','X-Cinema-Client':'local',...headers
  },body:JSON.stringify(data)});
  const adminInfo={username:'owner',password:randomUUID()}, other={username:'viewer',password:randomUUID()};
  const session=res=>({Cookie:res.headers.get('set-cookie').split(';')[0],Origin:base});
  const admin=session(await req('/api/auth/setup',{},adminInfo));
  await req('/api/admin/users',admin,{...other,role:'user'});
  const viewer=session(await req('/api/auth/login',{},other));
  const {token}=await (await req('/api/admin/tokens',admin,{scope:'write',days:1,name:'test'})).json();
  assert.ok(token);
  const update=(input,headers=admin)=>req('/api/admin/updates',headers,input);
  const input={action:'install',confirm:true,target};
  assert.equal((await (await update({action:'check'})).json()).installable,true);
  for (const who of [viewer,{Authorization:'Bearer '+token,Origin:base},{Cookie:admin.Cookie},{...admin,Origin:'https://example.org'}])
    assert.equal((await update(input,who)).status,403);
  assert.equal((await update({...input,confirm:false})).status,400);
  assert.equal((await update({...input,url})).status,400);
  assert.equal((await update({...input,target:'1.0.0'})).status,409);
  assert.equal(downloads,0);
  const accepted=await update(input);
  assert.equal(accepted.status,202);
  assert.equal((await accepted.json()).installation.phase,'downloading');
  assert.equal((await update(input)).status,409);
  assert.equal(downloads,1);
  gate.resolve();
  for (let i=0;i<100 && !installed;i++) await wait(25);
  assert.equal(installed?.target,target);
  assert.ok(installed.files.has('server.mjs'));
});
