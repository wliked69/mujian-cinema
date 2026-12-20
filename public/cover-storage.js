// IndexedDB also works on ordinary LAN origins where service workers are
// unavailable. Only derived WebP files are cached. No usernames, URLs,
// access tokens, raw covers or film titles are stored.
const maxBytes = 48 * 1024 * 1024, maxEntries = 1400;
const expires = 7 * 86400000;
export function createBrowserCoverStore(win) {
  let opening, database, scope = '', epoch = 0, bytes = 0;
  const memory = new Map();
  function remember(key, blob) {
    bytes -= memory.get(key)?.size || 0;
    memory.delete(key);
    memory.set(key, blob);
    bytes += blob.size;
    while (bytes > 12 * 1024 * 1024 || memory.size > 420) {
      const first = memory.keys().next().value;
      bytes -= memory.get(first).size;
      memory.delete(first);
    }
  }
  function open() {
    if (opening) return opening;
    opening = new Promise(resolve => {
      try {
        const request = win.indexedDB.open('mujian-local-cards', 1);
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore('images');
          store.createIndex('time','time');
          request.result.createObjectStore('info');
        };
        request.onsuccess = () => {
          database = request.result;
          database.onversionchange = () => database.close();
          resolve(database);
        };
        request.onerror = request.onblocked = () => resolve(null);
      } catch { resolve(null); }
    });
    return opening;
  }
  // Metadata and blobs change atomically. Competing tabs are serialized by IDB.
  async function transaction(token, operation) {
    const db = await open();
    if (!db || token !== epoch) return;
    await new Promise(resolve => {
      try {
        const tx = db.transaction(['images','info'],'readwrite');
        tx.oncomplete = tx.onerror = tx.onabort = resolve;
        const store = tx.objectStore('images'), info = tx.objectStore('info');
        const request = info.get('state');
        request.onsuccess = () => {
          if (token !== epoch) return;
          let state = request.result;
          if (!state || state.scope !== scope || !scope) {
            store.clear();
            state = {scope, size:0, count:0};
            info.put(state, 'state');
          }
          if (scope) operation(store,state,info);
        };
      } catch { resolve(); }
    });
  }
  function assign(next) {
    if (next === scope) return;
    scope = next; epoch++;
    bytes = 0; memory.clear();
  }
  return {
    // Only call this after receiving a fresh server-authorized list of tags.
    async read(namespace, tags) {
      assign(namespace);
      const token = epoch, found = new Map();
      const missing = [];
      for (const tag of tags) {
        const blob = memory.get(tag);
        if (blob) { found.set(tag, blob); remember(tag,blob); }
        else missing.push(tag);
      }
      if (missing.length) {
        const pending = transaction(token, store => {
          for (const tag of missing) {
            const req = store.get(tag);
            req.onsuccess = () => {
              const record = req.result;
              if (token !== epoch || !record || Date.now() - record.time > expires ||
                  record.blob?.type !== 'image/webp') return;
              remember(tag, record.blob);
              found.set(tag, record.blob);
            };
          }
        });
        // Private browsing or a busy database must never block the grid.
        let timer;
        await Promise.race([pending, new Promise(r => { timer = setTimeout(r, 70); })]);
        clearTimeout(timer);
      }
      return token === epoch ? found : new Map();
    },
    save(namespace, tag, blob) {
      if (!namespace || scope !== namespace || blob.type !== 'image/webp' || !blob.size || blob.size > 256 * 1024) return;
      remember(tag,blob);
      return transaction(epoch, (store,state,info) => {
        const req = store.get(tag);
        req.onsuccess = () => {
          const time = Date.now();
          state.size += blob.size - (req.result?.size || 0);
          if (!req.result) state.count++;
          store.put({time,blob,size:blob.size},tag);
          if (state.count <= maxEntries && state.size <= maxBytes) {
            info.put(state, 'state'); return;
          }
          const cursor = store.index('time').openCursor();
          cursor.onsuccess = () => {
            const row = cursor.result;
            if (row && (state.count > maxEntries * 0.9 || state.size > maxBytes * 0.9)) {
              state.size -= row.value.size; state.count--;
              row.delete(); row.continue();
            } else info.put(state, 'state');
          };
        };
      });
    },
    clear() {
      assign('');
      return transaction(epoch, () => {});
    },
  };
}
