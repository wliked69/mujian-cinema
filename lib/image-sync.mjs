import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { actorKey, movieActors, readPortrait, portraitFormat, MAX_PORTRAIT_BYTES } from './actor-portraits.mjs';
import { within } from './scanner.mjs';

const HASH = /^[0-9a-f]{64}$/;
const LOCAL = /^\/media\/(covers|actors)\/sync-[a-f0-9]{64}\.(?:jpg|webp|png)$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const idOK = id => typeof id === 'string' && /^[\w-]{1,160}$/.test(id);
const hashOK = hash => typeof hash === 'string' && HASH.test(hash);
const requireValue = (value, message='图片同步参数不正确。', status=400) => {
  if (!value) throw Object.assign(new Error(message), {status});
};
const isLocal = url => url && !/^https?:\/\//i.test(url) && !LOCAL.test(url);

// A full rescan may replace the actor objects. Retain uploaded photos only for
// actors still present; sidecars and the separate manual portrait map win.
export function retainSyncedPhotos(movie, previous) {
  const photos = new Map((previous?.actors || []).filter(a=>LOCAL.test(a.photo))
    .map(a=>[actorKey(a.name),a.photo]));
  if (!photos.size) return;
  const actors = new Map((movie.actors || []).map(a=>[actorKey(a.name),a]));
  for (const name of movieActors(movie)) {
    const key=actorKey(name), current=actors.get(key);
    if (photos.has(key) && !isLocal(current?.photo)) actors.set(key,{...current,name,photo:photos.get(key)});
  }
  movie.actors=[...actors.values()];
}

// Counts are references, not the thumbnail cache or a filesystem scan.
export function imageSyncStats(movies) {
  let covers=0, legacy=0;
  const actors=new Set();
  const oldLink=/^https?:\/\/[^/]+:8799\/media\/(?:covers|actors)\//i;
  for (const movie of movies) {
    if (LOCAL.test(movie.poster)) covers++;
    else if (oldLink.test(movie.poster)) legacy++;
    for (const actor of movie.actors || []) {
      if (LOCAL.test(actor.photo)) actors.add(actor.photo);
      else if (oldLink.test(actor.photo)) legacy++;
    }
  }
  return {covers,actors:actors.size,legacy};
}

function validate(rows) {
  requireValue(Array.isArray(rows) && rows.length>0 && rows.length<=64);
  const ids=new Set();
  for (const row of rows) {
    requireValue(idOK(row?.id) && !ids.has(row.id));
    ids.add(row.id);
    requireValue(!Object.hasOwn(row,'cover') || hashOK(row.cover));
    requireValue(Array.isArray(row.photos) && row.photos.length<=64 && (row.cover || row.photos.length));
    const keys=new Set();
    for (const photo of row.photos) {
      requireValue(typeof photo?.name==='string' && photo.name.length<=100 && hashOK(photo.hash));
      const name=actorKey(photo.name);
      requireValue(name && !keys.has(name));
      keys.add(name);
    }
  }
}

// Neither the client nor the catalog supplies filesystem paths or download
// URLs to this API. Files are immutable and are not associated until commit.
export function createImageSync({ dataDir, store, auth, imageIndex, portraits, busy }) {
  const {state}=store;
  let uploads=0, committing=false;
  async function directory(kind) {
    requireValue(kind==='covers' || kind==='actors');
    const dir=path.join(dataDir,kind);
    await fs.mkdir(dir,{mode:0o700}).catch(e=>{ if(e.code!=='EEXIST') throw e; });
    const stat=await fs.lstat(dir), root=await fs.realpath(dataDir), actual=await fs.realpath(dir);
    requireValue(stat.isDirectory() && !stat.isSymbolicLink() && within(root,actual),'图片目录不能是链接。');
    return actual;
  }
  async function locate(dir,kind,hash) {
    for(const ext of ['jpg','webp','png']) {
      const name='sync-'+hash+'.'+ext, file=path.join(dir,name);
      const info=await fs.lstat(file).catch(e=>{if(e.code!=='ENOENT') throw e;});
      if (!info) continue;
      requireValue(info.isFile() && !info.isSymbolicLink() && info.size<=MAX_PORTRAIT_BYTES,
        '目标图片异常，未覆盖。',409);
      const bytes=await fs.readFile(file);
      requireValue(digest(bytes)===hash && portraitFormat(bytes).extension===ext,
        '目标图片校验失败，未覆盖。',409);
      return '/media/'+kind+'/'+name;
    }
    return null;
  }
  async function upload(req,url,check) {
    const id=url.searchParams.get('id'), kind=url.searchParams.get('kind'), hash=url.searchParams.get('hash');
    requireValue(idOK(id) && hashOK(hash) && ['covers','actors'].includes(kind));
    requireValue(state.movies.some(m=>m.id===id),'目标影片不存在。',404);
    requireValue(uploads<6,'图片上传繁忙，请稍后重试。',429);
    uploads++;
    try {
      const image=await readPortrait(req);
      requireValue(digest(image.bytes)===hash,'图片内容与摘要不符。');
      const dir=await directory(kind);
      if (await locate(dir,kind,hash)) return {ok:true,stored:false};
      const free=await fs.statfs(dir);
      requireValue(free.bavail*free.bsize>256*1024*1024+image.bytes.length,'图片目录磁盘空间不足。',507);
      const file=path.join(dir,'sync-'+hash+'.'+image.extension);
      const tmp=path.join(dir,'.sync-'+randomUUID()+'.part');
      const handle=await fs.open(tmp,'wx',0o600);
      try {
        try { await handle.writeFile(image.bytes); } finally { await handle.close(); }
        check();
        // Only the same validated digest can race to the same destination.
        if (await locate(dir,kind,hash)) return {ok:true,stored:false};
        await fs.rename(tmp,file);
      } finally { await fs.unlink(tmp).catch(()=>{}); }
      return {ok:true,stored:true};
    } finally { uploads--; }
  }

  function collect(rows) {
    const library=new Map(state.movies.map(m=>[m.id,m]));
    const wanted=new Map(), matches=[];
    let absent=0, protectedCount=0;
    for(const row of rows) {
      const movie=library.get(row.id);
      if (!movie) { absent++;continue; }
      const item={movie,photos:[]};
      if (row.cover) {
        if (movie.posterFile || isLocal(movie.poster) || isLocal(movie.manualFacts?.poster)) protectedCount++;
        else {
          item.cover='covers/'+row.cover;
          wanted.set(item.cover,{kind:'covers',hash:row.cover,id:movie.id});
        }
      }
      const names=new Map(movieActors(movie).map(n=>[actorKey(n),n]));
      for(const p of row.photos) {
        const key=actorKey(p.name), name=names.get(key);
        const actor=movie.actors?.find(a=>actorKey(a.name)===key);
        if(!name || portraits().has(key) || isLocal(actor?.photo) ||
           movie.actorPhotoFiles?.some(a=>actorKey(a.name)===key)) {protectedCount++;continue;}
        const ref='actors/'+p.hash;
        item.photos.push({key,name,ref});
        wanted.set(ref,{kind:'actors',hash:p.hash,id:movie.id});
      }
      matches.push(item);
    }
    return {wanted,matches,absent,protectedCount};
  }

  async function batch(rows,commit,check,user) {
    validate(rows);
    const {wanted}=collect(rows);
    const paths=new Map(), missing=[], dirs=new Map();
    for (const {kind} of wanted.values()) if (!dirs.has(kind)) dirs.set(kind,await directory(kind));
    const files=[...wanted];
    for(let start=0;start<files.length;start+=4) {
      await Promise.all(files.slice(start,start+4).map(async ([ref,entry])=>{
        const url=await locate(dirs.get(entry.kind),entry.kind,entry.hash);
        if (url) paths.set(ref,url); else missing.push(entry);
      }));
    }
    check();
    if (!commit) return {missing,found:paths.size};
    requireValue(!committing,'其他同步任务正在保存。',409);
    const {matches,absent,protectedCount,wanted:current}=collect(rows);
    requireValue([...current.keys()].every(k=>paths.has(k)),'目标缺少图片，请重新补传。',409);
    const changes=[];
    let covers=0, actors=0;
    for (const {movie,cover,photos} of matches) {
      const patch={};
      if (cover && (movie.poster!==paths.get(cover) || movie.manualFacts?.poster!==paths.get(cover))) {
        patch.poster=paths.get(cover);
        patch.manualFacts={...movie.manualFacts,poster:patch.poster};
        covers++;
      }
      for (const {key,name,ref} of photos) {
        const idx=movie.actors?.findIndex(a=>actorKey(a.name)===key) ?? -1;
        const existing=movie.actors?.[idx], photo=paths.get(ref);
        if (existing?.photo===photo) continue;
        const list=patch.actors ??= [...(movie.actors || [])];
        if (idx<0) list.push({name,photo}); else list[idx]={...existing,photo};
        actors++;
      }
      if(Object.keys(patch).length) changes.push({movie,patch,old:{...movie}});
    }
    if (changes.length) {
      committing=true;
      try {
        for(const {movie,patch} of changes) Object.assign(movie,patch);
        imageIndex.invalidate();
        auth.audit(user,'images.sync','ok',String(changes.length));
        await store.save();
      } catch(error) {
        for(const {movie,patch,old} of changes) for (const k of Object.keys(patch)) {
          if (movie[k]===patch[k]) { if (Object.hasOwn(old,k)) movie[k]=old[k]; else delete movie[k]; }
        }
        imageIndex.invalidate();
        throw error;
      } finally { committing=false; }
    }
    return {changed:changes.length,covers,actors,absent,protectedCount};
  }
  return async (action,req,url,body,actor)=>{
    const check=()=>{
      const current=auth.actor(req);
      requireValue(current?.user?.id===actor.user.id && current.user.role==='admin' &&
        (!current.token || current.token.scope==='write'),'需要管理员或 write 令牌。',403);
      requireValue(!busy(),'正在扫描、迁移、备份或关站，请稍后补传。',409);
    };
    check();
    if (action==='info') return {protocol:1,maxBytes:MAX_PORTRAIT_BYTES,maxRows:64};
    if (action==='file') return upload(req,url,check);
    req.setEncoding('utf8');
    return batch((await body(req))?.rows,action==='commit',check,actor.user);
  };
}
