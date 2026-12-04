// Archivio locale (IndexedDB): le chat esistono solo qui, sul dispositivo.
function req(r) {
  return new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

export class LocalStore {
  static async open(username) {
    const r = indexedDB.open('trillo-' + username, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('kv');
      const m = d.createObjectStore('messages', { keyPath: 'id' });
      m.createIndex('peer_ts', ['peer', 'ts']);
    };
    const s = new LocalStore();
    s.db = await req(r);
    s.username = username;
    return s;
  }
  tx(store, mode = 'readonly') {
    return this.db.transaction(store, mode).objectStore(store);
  }
  get(key) {
    return req(this.tx('kv').get(key));
  }
  set(key, val) {
    return req(this.tx('kv', 'readwrite').put(val, key));
  }
  del(key) {
    return req(this.tx('kv', 'readwrite').delete(key));
  }
  async addMessage(msg) {
    // Restituisce false se il messaggio c'era gia' (protezione da duplicati/replay)
    const store = this.tx('messages', 'readwrite');
    const exists = await req(store.getKey(msg.id));
    if (exists) return false;
    await req(store.put(msg));
    return true;
  }
  updateMessage(msg) {
    return req(this.tx('messages', 'readwrite').put(msg));
  }
  getMessage(id) {
    return req(this.tx('messages').get(id));
  }
  history(peer, limit = 200) {
    return new Promise((res, rej) => {
      const out = [];
      const range = IDBKeyRange.bound([peer, 0], [peer, Infinity]);
      const c = this.tx('messages').index('peer_ts').openCursor(range, 'prev');
      c.onsuccess = () => {
        const cur = c.result;
        if (cur && out.length < limit) {
          out.push(cur.value);
          cur.continue();
        } else res(out.reverse());
      };
      c.onerror = () => rej(c.error);
    });
  }
  async clearHistory(peer) {
    const msgs = await this.history(peer, Infinity);
    const store = this.tx('messages', 'readwrite');
    await Promise.all(msgs.map((m) => req(store.delete(m.id))));
  }
  static async destroy(username) {
    await req(indexedDB.deleteDatabase('trillo-' + username));
  }
}
