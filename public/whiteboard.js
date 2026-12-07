// Trillo Messenger - lavagna condivisa delle riunioni.
// Ogni tratto e' una lista di punti in coordinate normalizzate (0..10000), cosi'
// la lavagna appare uguale su schermi di ogni dimensione. I tratti viaggiano
// come piccoli messaggi sul canale cifrato della riunione: l'host li controlla,
// li tiene in memoria e li rimanda agli altri (e a chi entra dopo).

export const COLORS = ['#1d2b3a', '#e53935', '#1e78e0', '#2e9d43', '#f5a623', '#8e44ad'];
export const MAX_STROKES = 3000;
const MAX_POINTS = 4000; // per tratto
const MAX_SEGMENT = 800; // coordinate per messaggio
const FLUSH_MS = 50;
const W = 1600;
const H = 900;

// Pulisce un'operazione arrivata dalla rete: null se non valida.
export function cleanOp(op) {
  if (!op || typeof op !== 'object') return null;
  if (op.k === 'x') return { k: 'x' };
  if (typeof op.id !== 'string' || !op.id || op.id.length > 80) return null;
  if (op.k === 'u') return { k: 'u', id: op.id };
  if (op.k !== 's' || !Array.isArray(op.p) || !op.p.length || op.p.length % 2 || op.p.length > MAX_SEGMENT) return null;
  const p = [];
  for (const v of op.p) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    p.push(Math.max(0, Math.min(10000, Math.round(v))));
  }
  return { k: 's', id: op.id, c: COLORS.includes(op.c) ? op.c : COLORS[0], w: Math.max(1, Math.min(30, Math.round(+op.w) || 6)), e: op.e ? 1 : 0, p };
}

export class Whiteboard {
  // me: prefisso dei miei tratti (pid). send(op): manda un'operazione agli altri.
  constructor({ canvas, me, send }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.me = me;
    this.send = send;
    this.strokes = new Map(); // id -> { id, c, w, e, p: [] }
    this.color = COLORS[0];
    this.size = 6;
    this.eraser = false;
    this.cur = null;
    this.pending = [];
    this.timer = null;
    canvas.width = W;
    canvas.height = H;
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.up(e));
  }

  // ------------------------------------------------------------ disegno locale
  pos(e) {
    const r = this.canvas.getBoundingClientRect();
    return [Math.round(((e.clientX - r.left) / r.width) * 10000), Math.round(((e.clientY - r.top) / r.height) * 10000)];
  }
  down(e) {
    if (e.button > 0) return;
    if (this.strokes.size >= MAX_STROKES) return this.onFull && this.onFull();
    e.preventDefault();
    this.canvas.setPointerCapture(e.pointerId);
    const id = `${this.me}:${Math.random().toString(36).slice(2, 10)}`;
    this.cur = { id, c: this.color, w: this.eraser ? 24 : this.size, e: this.eraser ? 1 : 0 };
    this.add(this.pos(e));
  }
  move(e) {
    if (!this.cur) return;
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of evs.length ? evs : [e]) this.add(this.pos(ev));
  }
  up() {
    if (!this.cur) return;
    this.flush();
    this.cur = null;
  }
  add(pt) {
    const s = this.strokes.get(this.cur.id);
    if (s) {
      const n = s.p.length;
      if (n >= MAX_POINTS * 2) return;
      if (Math.abs(s.p[n - 2] - pt[0]) + Math.abs(s.p[n - 1] - pt[1]) < 8) return; // punti troppo vicini
    }
    this.pending.push(...pt);
    this.apply({ k: 's', ...this.cur, p: pt });
    if (this.pending.length >= MAX_SEGMENT) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), FLUSH_MS);
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.cur || !this.pending.length) return;
    this.send({ k: 's', ...this.cur, p: this.pending });
    this.pending = [];
  }

  undo() {
    const mine = [...this.strokes.keys()].filter((id) => id.startsWith(this.me + ':')).pop();
    if (!mine) return false;
    this.apply({ k: 'u', id: mine });
    this.send({ k: 'u', id: mine });
    return true;
  }
  clear() {
    this.apply({ k: 'x' });
    this.send({ k: 'x' });
  }

  // ------------------------------------------------------------ stato condiviso
  // Applica un'operazione (gia' pulita). Ritorna true se ha creato un tratto nuovo.
  apply(op) {
    if (op.k === 'x') {
      this.strokes.clear();
      this.redraw();
      return false;
    }
    if (op.k === 'u') {
      if (this.strokes.delete(op.id)) this.redraw();
      return false;
    }
    let s = this.strokes.get(op.id);
    const fresh = !s;
    if (fresh) {
      if (this.strokes.size >= MAX_STROKES) return false;
      s = { id: op.id, c: op.c, w: op.w, e: op.e, p: [] };
      this.strokes.set(op.id, s);
    }
    const from = Math.max(0, s.p.length - 2);
    const room = MAX_POINTS * 2 - s.p.length;
    if (room <= 0) return fresh;
    s.p.push(...op.p.slice(0, room));
    this.draw(s, from);
    return fresh;
  }

  // Tutti i tratti, per chi entra dopo: a blocchi di dimensione limitata
  // (i tratti lunghi si spezzano in piu' pezzi con lo stesso id).
  snapshot(maxCoords = 16000) {
    const out = [];
    let cur = [];
    let n = 0;
    for (const s of this.strokes.values()) {
      for (let i = 0; i < s.p.length; i += MAX_SEGMENT) {
        const p = s.p.slice(i, i + MAX_SEGMENT);
        if (n + p.length > maxCoords && cur.length) {
          out.push(cur);
          cur = [];
          n = 0;
        }
        cur.push({ id: s.id, c: s.c, w: s.w, e: s.e, p });
        n += p.length;
      }
    }
    if (cur.length) out.push(cur);
    return out;
  }
  load(strokes) {
    for (const st of strokes) {
      // i tratti lunghi superano il limite del singolo messaggio: si spezzano
      for (let i = 0; i < (st.p || []).length; i += MAX_SEGMENT) {
        const op = cleanOp({ k: 's', id: st.id, c: st.c, w: st.w, e: st.e, p: st.p.slice(i, i + MAX_SEGMENT) });
        if (op) this.apply(op);
      }
    }
  }

  // ------------------------------------------------------------ rendering
  draw(s, from) {
    const ctx = this.ctx;
    const p = s.p;
    ctx.save();
    ctx.globalCompositeOperation = s.e ? 'destination-out' : 'source-over';
    ctx.strokeStyle = s.c;
    ctx.fillStyle = s.c;
    ctx.lineWidth = s.w;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const X = (i) => (p[i] / 10000) * W;
    const Y = (i) => (p[i + 1] / 10000) * H;
    if (p.length === 2) {
      ctx.beginPath();
      ctx.arc(X(0), Y(0), s.w / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(X(from), Y(from));
      for (let i = from + 2; i < p.length; i += 2) ctx.lineTo(X(i), Y(i));
      ctx.stroke();
    }
    ctx.restore();
  }
  redraw() {
    this.ctx.clearRect(0, 0, W, H);
    for (const s of this.strokes.values()) this.draw(s, 0);
  }

  toPNG() {
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const x = c.getContext('2d');
    x.fillStyle = '#fff';
    x.fillRect(0, 0, W, H);
    x.drawImage(this.canvas, 0, 0);
    return c.toDataURL('image/png');
  }
}
