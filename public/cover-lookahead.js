import { createBrowserCoverStore } from './cover-storage.js?v=1.7.1';

export function chooseWidth(pixels, density = 1, saveData = false) {
  const target = pixels * Math.min(3, Math.max(1, density));
  return saveData || target <= 288 ? 288 : target <= 480 ? 480 : 768;
}

export function posterRank(y, height, view, speed) {
  if (y < view && y + height >= 0) return 0;
  const below = y >= view;
  const distance = below ? y - view : -(y + height);
  const opposite = speed < -0.15 ? below : !below;
  return 1 + distance + (opposite ? view * 3 : 0);
}

// The same loader serves the home grid, actor results and the virtual grid.
// Authorization is batched, but every network image still has its own ACL.
export function createCoverLookahead(win, { viewer, expired, missing }) {
  const storage = createBrowserCoverStore(win);
  const records = new Map();
  const stats = { local:0, transferred:0, plans:0, direct:0 };
  let plans = 0, downloads = 0, scheduled = false;
  let modern = false;
  try {
    modern = !!win.fetch && !!win.URL.createObjectURL && !!win.AbortController &&
      win.document.createElement('canvas').toDataURL('image/webp').startsWith('data:image/webp');
  } catch { /* Use native lazy loading on old WebViews. */ }

  const live = r => records.get(r.node) === r && r.img.isConnected && viewer() === r.user;
  function cancel(r) {
    r.controller?.abort();
    if (r.batch && !r.batch.list.some(live)) r.batch.controller.abort();
  }
  function drop(node) {
    const r = records.get(node);
    if (!r) return;
    records.delete(node);
    cancel(r);
    if (r.blobUrl) win.URL.revokeObjectURL(r.blobUrl);
  }
  function fallback(r, denied = false) {
    if (!live(r)) return;
    r.stage = 'done';
    r.img.classList.remove('cover-pending','cover-tiny');
    if (denied) { drop(r.node); missing(r.img); }
    else if (r.remote && r.img.dataset.coverBackup) {
      // An offline server must not prevent the browser from using its own
      // route to the original CDN. Never use this path after an ACL denial.
      stats.direct++;
      r.img.loading = r.rank === 0 ? 'eager' : 'lazy';
      r.img.src = r.img.dataset.coverBackup;
    } else r.img.src = r.original;
  }
  function install(r, blob) {
    if (!live(r)) return;
    const src = win.URL.createObjectURL(blob);
    if (r.blobUrl) win.URL.revokeObjectURL(r.blobUrl);
    r.blobUrl = src;
    r.stage = 'done';
    r.img.loading = 'eager';
    r.img.onload = () => {
      if (r.blobUrl === src && r.img.currentSrc === src) {
        r.img.classList.remove('cover-pending','cover-tiny');
        r.img.onload = null;
      }
    };
    r.img.src = src;
    r.img.decode?.().catch(() => {});
  }
  async function authorize(list) {
    const user = list[0].user;
    const width = list[0].width;
    // Reclaim the plan slots on a big scroll jump or a disconnected NAS.
    const batch = { list, controller:new win.AbortController() };
    const timer = setTimeout(() => batch.controller.abort(), list[0].remote ? 2600 : 7000);
    plans++; stats.plans++;
    for (const r of list) { r.stage = 'checking'; r.batch = batch; }
    try {
      const resp = await win.fetch('/api/cover-plan', {
        method:'POST', signal:batch.controller.signal, credentials:'same-origin', cache:'no-store',
        headers:{'Content-Type':'application/json','X-Cinema-Client':'local'},
        body:JSON.stringify({width,ids:list.map(r => r.id)}),
      });
      if (!list.some(live)) return;
      if (resp.status === 401) { expired(); return; }
      if (resp.status === 403) { for (const r of list) fallback(r,true); return; }
      if (!resp.ok) throw new Error('preview plan unavailable');
      const { namespace, viewer:account, cards } = await resp.json();
      if (!list.some(live)) return;
      if (account !== user || !namespace) { expired(); return; }
      const byId = new Map(cards.map(card => [card.id, card]));
      const allowed = [];
      for (const r of list) {
        if (!live(r)) continue;
        const item = byId.get(r.id);
        if (!item || !item.url.startsWith('/media/')) { fallback(r,true); continue; }
        if (item.tiny?.startsWith('data:image/webp;base64,') && !r.blobUrl) {
          r.img.classList.add('cover-tiny');
          r.img.src = item.tiny;
        }
        r.item = item; r.namespace = namespace;
        allowed.push(r);
      }
      if (!allowed.length) return;
      const found = await storage.read(namespace, allowed.map(r => r.item.tag).filter(Boolean));
      for (const r of allowed) {
        if (!live(r)) continue;
        const hit = r.item.tag && found.get(r.item.tag);
        if (hit) { stats.local++; install(r,hit); }
        else r.stage = 'ready';
      }
    } catch {
      // Never read a cached image on a failed permission check.
      for (const r of list) fallback(r);
    } finally {
      clearTimeout(timer);
      for (const r of list) r.batch = null;
      plans--; request();
    }
  }
  async function download(r) {
    r.stage = 'loading';
    r.controller = new win.AbortController();
    const timer = setTimeout(() => r.controller.abort(), r.remote ? 5200 : 15000);
    downloads++;
    try {
      const resp = await win.fetch(r.item.url, { signal:r.controller.signal,
        credentials:'same-origin', cache:'no-store', priority:r.rank === 0 ? 'high' : 'auto' });
      if (!live(r)) return;
      if (resp.status === 401) { expired(); return; }
      if (!resp.ok) { fallback(r, resp.status === 403 || resp.status === 404); return; }
      const blob = await resp.blob();
      if (!live(r)) return;
      if (!blob.type.startsWith('image/')) { fallback(r); return; }
      stats.transferred++;
      const tag = resp.headers.get('etag');
      // The first download creates a new file. Only the authenticated
      // response can report its file stamp, never predict it on the client.
      if (tag && (tag === r.item.tag || (r.remote && r.item.cold)) &&
          resp.headers.get('x-cover-variant') === String(r.width))
        void storage.save(r.namespace, tag, blob);
      install(r,blob);
    } catch { fallback(r); }
    finally { clearTimeout(timer); downloads--; request(); }
  }
  function pump() {
    scheduled = false;
    const list = [...records.values()].filter(r => r.width && live(r) &&
      (r.stage === 'new' || r.stage === 'ready')).sort((a,b) => a.rank - b.rank);
    while (plans < 2) {
      const next = list.find(r => r.stage === 'new');
      if (!next) break;
      // A slow NAS-side poster must not stall the website's own SSD covers.
      const group = list.filter(r => r.stage === 'new' && r.width === next.width && r.nas === next.nas && r.remote === next.remote);
      void authorize(group.slice(0, next.nas ? 8 : next.remote ? 24 : 48));
    }
    for (const r of list) {
      if (r.stage !== 'ready') continue;
      if (r.item.cold && r.remote) {
        // Do not pull hundreds of unseen originals from the Internet on a
        // scrollbar jump. Visible items can overtake the small forward buffer.
        if (r.rank > win.innerHeight * 1.2 || downloads >= (r.rank === 0 ? 7 : 3)) continue;
      }
      if (downloads >= (r.rank === 0 ? 10 : 7)) break;
      void download(r);
    }
  }
  function request() {
    if (!scheduled) { scheduled = true; queueMicrotask(pump); }
  }
  function observe(node, img) {
    const original = img.getAttribute('src');
    img.removeAttribute('src');
    img.loading = 'eager';
    img.classList.add('cover-pending');
    records.set(node, {node,img,original,id:img.dataset.cardId,user:viewer(),
      remote:!!img.dataset.coverBackup,nas:!img.dataset.coverBackup && !original.startsWith('/media/covers/'),width:0,rank:0,stage:'new'});
  }
  return {
    stats,
    prepare(fragment) {
      if (!modern) return;
      for (const img of fragment.querySelectorAll('img[data-card-id]')) observe(img.closest('article'),img);
    },
    update(container, width, position, speed = 0) {
      if (!modern || !width) return;
      const tier = chooseWidth(width, win.devicePixelRatio, win.navigator.connection?.saveData);
      for (const [node,r] of records) {
        if (node.parentElement !== container) continue;
        const y = position(node);
        if (r.width && r.width !== tier) {
          // Keep an already displayed lower-resolution image during a resize.
          records.set(node, {...r,batch:null,controller:null,stage:'new',width:tier});
          cancel(r);
        }
        const current = records.get(node);
        current.width = tier;
        current.rank = container.id === 'random-grid' ? 0 : posterRank(y, width * 2/3, win.innerHeight, speed);
      }
      request();
    },
    drop,
    reset() {
      for (const node of records.keys()) drop(node);
      stats.local = stats.transferred = stats.plans = stats.direct = 0;
      void storage.clear();
    }
  };
}
