// Limite ai tentativi di accesso per indirizzo, diretto e dietro un reverse proxy.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

async function start(t, port, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trillo-rate-'));
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: port, DATA_FILE: path.join(dir, 'server.json'), ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => p.kill());
  await new Promise((res, rej) => {
    p.stdout.once('data', res);
    p.once('exit', () => rej(new Error('server non partito')));
  });
  return async (forwardedFor, realIp) => {
    const headers = { 'Content-Type': 'application/json' };
    if (forwardedFor) headers['X-Forwarded-For'] = forwardedFor;
    if (realIp) headers['X-Real-IP'] = realIp;
    const r = await fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', headers, body: '{"username":"nessuno","authKey":"x"}' });
    return r.status;
  };
}
async function exhaust(login, ip) {
  for (let i = 0; i < 30; i++) assert.equal(await login(ip), 401);
  assert.equal(await login(ip), 429);
}

test('dietro il proxy ogni indirizzo ha il suo limite', async (t) => {
  const login = await start(t, 8101);
  await exhaust(login, '203.0.113.1');
  assert.equal(await login('203.0.113.2'), 401);
  assert.equal(await login('::ffff:203.0.113.1'), 429); // stesso indirizzo, scritto in forma IPv6
});

test('un X-Forwarded-For inventato dal client non aggira il limite', async (t) => {
  // nginx ($proxy_add_x_forwarded_for) accoda l'indirizzo vero a cio' che manda il client
  const login = await start(t, 8102);
  for (let i = 0; i < 30; i++) assert.equal(await login(`10.9.9.${i}, 203.0.113.1`), 401);
  assert.equal(await login('10.9.9.99, 203.0.113.1'), 429);
});

test('X-Real-IP di nginx vince su un X-Forwarded-For inventato', async (t) => {
  const login = await start(t, 8105);
  for (let i = 0; i < 30; i++) assert.equal(await login(`10.9.9.${i}`, '203.0.113.1'), 401);
  assert.equal(await login('10.9.9.99', '203.0.113.1'), 429);
  assert.equal(await login('10.9.9.99', '203.0.113.2'), 401);
});

test('senza intestazione, o se non e\' un indirizzo, vale quello della connessione', async (t) => {
  const login = await start(t, 8103);
  await exhaust(login);
  assert.equal(await login('non-un-ip'), 429);
});

test('chi si collega da un indirizzo non fidato non puo\' usare X-Forwarded-For', async (t) => {
  const login = await start(t, 8104, { TRUST_PROXY: '192.0.2.10' }); // 127.0.0.1 non e' piu' fidato
  await exhaust(login, '203.0.113.1');
  assert.equal(await login('203.0.113.2'), 429);
});
