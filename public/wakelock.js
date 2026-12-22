// Tiene lo schermo acceso durante chiamate e riunioni (Screen Wake Lock API).
// Il browser rilascia il blocco quando la pagina va in background: lo riprendiamo al ritorno.
let wanted = false;
let lock = null;

async function acquire() {
  if (!wanted || lock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    lock = await navigator.wakeLock.request('screen');
    lock.addEventListener('release', () => (lock = null));
    if (!wanted) release();
  } catch {
    lock = null; // batteria scarica, permesso negato, ecc.: pazienza
  }
}

function release() {
  const l = lock;
  lock = null;
  if (l) l.release().catch(() => {});
}

document.addEventListener('visibilitychange', acquire);

export function keepAwake(on) {
  wanted = !!on;
  if (wanted) acquire();
  else release();
}
