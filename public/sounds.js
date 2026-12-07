// Suoni sintetizzati al volo (WebAudio): nessun file audio, tutti originali.
let ctx;
function ac() {
  ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

function tone(freq, start, dur, { type = 'sine', gain = 0.15, slideTo } = {}) {
  const a = ac();
  const o = a.createOscillator();
  const g = a.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, a.currentTime + start);
  if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, a.currentTime + start + dur);
  g.gain.setValueAtTime(0, a.currentTime + start);
  g.gain.linearRampToValueAtTime(gain, a.currentTime + start + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, a.currentTime + start + dur);
  o.connect(g).connect(a.destination);
  o.start(a.currentTime + start);
  o.stop(a.currentTime + start + dur + 0.05);
}

export const sounds = {
  muted: localStorage.getItem('trillo.muted') === '1',
  play(name) {
    if (this.muted) return;
    try {
      this[name]();
    } catch {}
  },
  message() {
    tone(880, 0, 0.12, { type: 'triangle' });
    tone(1320, 0.09, 0.18, { type: 'triangle' });
  },
  online() {
    tone(523, 0, 0.15);
    tone(659, 0.1, 0.15);
    tone(784, 0.2, 0.3);
  },
  nudge() {
    // Un "trillo": ronzio vibrante a scatti
    for (let i = 0; i < 6; i++) tone(i % 2 ? 196 : 220, i * 0.07, 0.08, { type: 'square', gain: 0.08 });
    tone(1046, 0.45, 0.25, { type: 'triangle', slideTo: 1568 });
  },
  ring() {
    tone(698, 0, 0.25, { type: 'sine', gain: 0.12 });
    tone(880, 0.3, 0.35, { type: 'sine', gain: 0.12 });
  },
  hand() {
    tone(988, 0, 0.18, { type: 'sine', gain: 0.1 });
    tone(1319, 0.12, 0.3, { type: 'sine', gain: 0.1 });
  },
  hangup() {
    tone(440, 0, 0.2, { slideTo: 220 });
  },
};
