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
    const old = await req(store.get(msg.id));
    // "early": cancellazione arrivata prima del messaggio. Vale solo se l'ha mandata il suo autore.
    if (old && !(old.early && (old.early.peer !== msg.peer || old.early.by !== (msg.from || msg.peer)))) return false;
    await req(store.put(msg));
    return true;
  }
  // Restituisce false se nel frattempo il messaggio e' stato cancellato (o non c'e' piu'): chi ne tiene
  // ancora una copia in memoria (invio, trasferimento, reazione) non deve riscriverlo.
  async updateMessage(msg) {
    return !!(await this.replaceMessage(msg.id, (cur) => (!cur || cur.deleted ? null : { msg })));
  }
  // Legge e sostituisce un messaggio in un'unica transazione. decide(attuale) restituisce
  // null (non toccare) oppure { msg, kv: [chiave, valore] }, con kv salvato insieme.
  async replaceMessage(id, decide) {
    const t = this.db.transaction(['messages', 'kv'], 'readwrite');
    const done = new Promise((res, rej) => {
      t.oncomplete = () => res();
      t.onerror = t.onabort = () => rej(t.error);
    });
    const next = decide(await req(t.objectStore('messages').get(id)));
    if (next) {
      t.objectStore('messages').put(next.msg);
      if (next.kv) t.objectStore('kv').put(next.kv[1], next.kv[0]);
    }
    await done;
    return next ? next.msg : null;
  }
  // tutti i valori con chiave che inizia per prefix
  list(prefix) {
    return req(this.tx('kv').getAll(IDBKeyRange.bound(prefix, prefix + '\uffff')));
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
  // Ricerca nello storico locale: il server non ha i messaggi in chiaro, quindi
  // si cerca solo qui, sul dispositivo. Scorre tutto l'archivio (va bene anche per
  // decine di migliaia di messaggi) e restituisce i risultati piu' recenti.
  // kind: 'all' | 'text' | 'file' | 'link'; peer: limita a una conversazione.
  search(query, { kind = 'all', peer = null, limit = 200 } = {}) {
    const terms = normalize(query).split(/\s+/).filter(Boolean);
    return new Promise((res, rej) => {
      const out = [];
      const src = peer ? this.tx('messages').index('peer_ts') : this.tx('messages');
      const c = peer ? src.openCursor(IDBKeyRange.bound([peer, 0], [peer, Infinity])) : src.openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) {
          out.sort((a, b) => b.ts - a.ts);
          return res(out.slice(0, limit));
        }
        const m = cur.value;
        if (matches(m, terms, kind)) {
          // il contenuto dei file resta nell'archivio: nei risultati basta il resto
          const { blob, ...light } = m;
          out.push(light);
        }
        cur.continue();
      };
      c.onerror = () => rej(c.error);
    });
  }
  static async destroy(username) {
    await req(indexedDB.deleteDatabase('trillo-' + username));
  }
}

// minuscole e senza accenti: "perche" trova "perché"
export function normalize(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function searchableText(m) {
  if (m.type === 'text' || m.type === 'system' || m.type === 'call') return m.text || '';
  if (m.type === 'file') return `${m.name || ''} ${m.mime || ''}`;
  if (m.type === 'voice') return 'vocale messaggio vocale';
  if (m.type === 'meet') return 'riunione ' + (m.url || '');
  return '';
}

function matches(m, terms, kind) {
  if (m.deleted) return false;
  if (kind === 'text' && m.type !== 'text') return false;
  if (kind === 'file' && m.type !== 'file' && m.type !== 'voice') return false;
  if (kind === 'link' && !(m.type === 'text' && /https?:\/\//.test(m.text || ''))) return false;
  if (!terms.length) return kind !== 'all';
  const hay = normalize(searchableText(m) + ' ' + (m.fromName || ''));
  return terms.every((t) => hay.includes(t));
}
