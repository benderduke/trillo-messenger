// Attrezzi per i test del protocollo: avvia un server (Node o Rust) e ci parla
// direttamente, senza browser.
const { spawn } = require('child_process');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const NODE = `${process.execPath} server.js`;
const RUST = process.env.RUST_SERVER || path.join(ROOT, 'server-rs', 'target', 'release', 'trillo-server');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startServer(cmd, port, env) {
  const [bin, ...args] = cmd.split(' ');
  const proc = spawn(bin, args, { cwd: ROOT, env: { ...process.env, PORT: String(port), ...env }, stdio: ['ignore', 'ignore', 'inherit'] });
  const base = `http://localhost:${port}`;
  const exited = new Promise((r) => proc.on('exit', r));
  proc.on('error', (e) => console.error(e.message));
  for (let i = 0; ; i++) {
    try {
      await fetch(base + '/api/config');
      break;
    } catch {
      if (i > 100 || proc.exitCode !== null) throw new Error('il server non parte: ' + cmd);
      await sleep(50);
    }
  }
  const post = async (p, body, headers = {}) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const connect = async (query) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?${query}`);
    const c = { ws, got: [], send: (m) => ws.send(typeof m === 'string' ? m : JSON.stringify(m)) };
    ws.on('message', (d) => c.got.push(JSON.parse(d)));
    ws.on('close', (code) => c.got.push({ closed: code }));
    await new Promise((ok, no) => ws.on('open', ok).on('error', no));
    return c;
  };
  const stop = () => (proc.kill('SIGTERM'), exited);
  return { base, post, connect, stop, exited, proc };
}

// Dati di registrazione finti ma ben formati: per il server le chiavi sono opache.
const account = (username, extra) => ({
  username,
  displayName: username[0].toUpperCase() + username.slice(1),
  authKey: 'chiave-' + username,
  authSalt: 'sale-' + username,
  publicKey: { kty: 'EC', crv: 'P-256', x: 'x-' + username, y: 'y-' + username, ext: true },
  encPrivateKey: { salt: 'a', iv: 'b', data: 'c' },
  ...extra,
});

module.exports = { NODE, RUST, ROOT, sleep, startServer, account };
