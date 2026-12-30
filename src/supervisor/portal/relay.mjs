import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import { command, snapshot } from './control.mjs';
import { checkOrigin, pairing } from './operator.mjs';

const LIMIT = 1024 * 1024;
function encode(value) {
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data) > LIMIT) throw new Error('Portal frame too large.');
  return data;
}

function session(db, dir, initial, key, print, signal, managedFarm) {
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'pem' });
  const { portal, farmId } = initial;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(portal.replace(/^https:/, 'wss:') + '/api/farm/relay', {
      followRedirects: false, handshakeTimeout: 10000, maxPayload: LIMIT, perMessageDeflate: false, rejectUnauthorized: true,
    });
    let phase = 'opening', bindings, previous, sent = 0, heartbeat = Date.now(), failed = false;
    const stop = () => ws.terminate();
    signal?.addEventListener('abort', stop, { once: true });
    function current() {
      const link = pairing(db);
      checkOrigin(dir, portal);
      if (link?.approved && (!managedFarm || link.automatic) && link.farmId === farmId && link.ref === initial.ref && link.portal === portal) return link;
      stop();
    }
    function publish(link) {
      const view = snapshot(dir, link);
      const hello = encode(view.hello), state = encode(view.state);
      if (ws.bufferedAmount > LIMIT) return stop();
      // A slow snapshot may race unshare. Serialize only the final check and enqueue with operator changes.
      db.exec('BEGIN IMMEDIATE');
      try {
        const fresh = current();
        if (!fresh || JSON.stringify(fresh.projects) !== JSON.stringify(link.projects)) return;
        if (previous !== hello) ws.send(hello);
        ws.send(state);
        previous = hello;
        bindings = view.bindings;
        lastProjects = JSON.stringify(link.projects);
        sent = Date.now();
      } finally { db.exec('COMMIT'); }
    }
    function handle(bytes, binary) {
      const link = current();
      if (!link || ws.readyState !== WebSocket.OPEN) return;
      if (binary || (!bindings && bytes.length > 2048)) return stop();
      const msg = JSON.parse(bytes.toString());
      if (phase === 'challenge' && msg.type === 'challenge' && msg.proofVersion === 2 && typeof msg.challenge === 'string' &&
          /^[A-Za-z0-9_-]{22,256}$/.test(msg.challenge)) {
        phase = 'proof';
        const signature = sign(null, Buffer.from('aiworks-farm-key-proof-v2:' + farmId + ':' + msg.challenge), key).toString('base64url');
        return ws.send(encode({ type: 'proof', signature }));
      }
      if (phase === 'proof' && msg.type === 'connected' && msg.farmId === farmId) {
        phase = 'ready';
        publish(link);
        print({ connected: true, farmId });
        return;
      }
      if (!bindings || msg.type !== 'command' || ws.bufferedAmount > LIMIT) return stop();
      const reply = command(db, dir, farmId, msg, bindings, managedFarm);
      const fresh = current();
      if (!fresh) return;
      ws.send(encode(reply));
      if (reply.status === 'done') publish(fresh);
    }
    const fail = () => { failed = true; stop(); };
    const timer = setInterval(() => {
      try {
        const link = current();
        if (!link || Date.now() - heartbeat > (bindings ? 55000 : 10000)) return stop();
        if (phase === 'ready' && ws.readyState === WebSocket.OPEN && (Date.now() - sent >= 15000 ||
            JSON.stringify(link.projects) !== lastProjects)) {
          publish(link);
        }
      } catch { fail(); }
    }, 1000);
    let lastProjects = JSON.stringify(initial.projects);
    ws.on('open', () => {
      try {
        if (!current()) return;
        phase = 'challenge';
        ws.send(encode({ type: 'key', publicKey, proofVersion: 2, farmId }));
      } catch { fail(); }
    });
    ws.on('ping', () => { if (bindings) heartbeat = Date.now(); });
    ws.on('message', (bytes, binary) => { try { handle(bytes, binary); } catch { fail(); } });
    ws.on('error', stop);
    ws.on('close', code => {
      clearInterval(timer);
      signal?.removeEventListener('abort', stop);
      if (failed) reject(new Error('Check the relay protocol and project size limits.'));
      else resolve({ code, ready: Boolean(bindings) });
    });
  });
}

export async function connect(db, dir, keys, print, signal, managedFarm) {
  const first = pairing(db);
  let delay = 1000, recoveringUntil = managedFarm ? Date.now() + 45000 : 0;
  while (!signal?.aborted && first?.approved) {
    const link = pairing(db);
    if (!link?.approved || link.ref !== first.ref || (managedFarm && (!link.automatic || managedFarm !== link.farmId))) return;
    checkOrigin(dir, link.portal);
    const key = createPrivateKey({ key: Buffer.from(keys.get(link.ref), 'base64url'), type: 'pkcs8', format: 'der' });
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Invalid key.');
    const { code, ready } = await session(db, dir, link, key, print, signal, managedFarm);
    if (signal?.aborted || code === 4403 || pairing(db)?.ref !== first.ref) return;
    // The gateway can retain the old connection for two 20s heartbeat periods after a NAT change.
    // Bound ambiguous policy retries. Never retry a policy closure of a fully established session.
    if (ready && code !== 1008) recoveringUntil = Date.now() + 45000;
    if ((code === 1008 && (ready || Date.now() >= recoveringUntil)) || code === 4401) {
      print({ connected: false, message: 'Check Portal approval, revocation and duplicate connections before reconnecting.' });
      return;
    }
    if (ready) delay = 1000;
    print({ connected: false, retrySeconds: delay / 1000 });
    await wait(delay, null, { signal }).catch(() => {});
    delay = Math.min(30000, delay * 2);
  }
}
