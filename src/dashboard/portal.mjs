import { Worker } from 'node:worker_threads';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { availableProjects, portalCommand } from '../supervisor/portal/operator.mjs';

// The code is data. Never start a shell or take a command name or a list of flags from a client.
const fields = {
  pair: ['portal', 'name', 'code'], approve: ['portal', 'farm'], revoke: ['farm'],
  share: ['project', 'name', 'visibility'], unshare: ['project'],
  allow: ['project', 'person', 'command'], disallow: ['project', 'person', 'command'],
  start: [], stop: [], status: [],
};
function invalid() { throw Object.assign(new Error('Check the farm, project and connection settings.'), { status: 400 }); }

function origin(dir) {
  const path = join(dir, 'portal-origin.txt');
  if (!existsSync(path)) return '';
  const value = readFileSync(path, 'utf8').trim();
  if (!/^https:\/\/[a-z0-9.:-]+$/i.test(value) || new URL(value).origin !== value) invalid();
  return value;
}

export function farmConnection(dir) {
  let worker, state = { status: 'offline' }, closed = false;
  function stop() {
    const old = worker;
    worker = null;
    state = { status: 'offline' };
    if (old) void old.terminate();
  }
  function launch(link) {
    if (closed || worker || !link.approved || !link.automatic || link.keyCleanupPending) return;
    state = { status: 'connecting' };
    const child = new Worker(new URL('./portal-worker.mjs', import.meta.url), {
      workerData: { dir, farmId: link.farmId }, execArgv: [],
    });
    worker = child;
    child.on('message', update => {
      if (worker !== child) return;
      state = update.connected ? { status: 'online' } : update.retrySeconds ?
        { status: 'retrying', seconds: update.retrySeconds } : { status: 'stopped' };
    });
    child.on('error', () => { if (worker === child) state = { status: 'stopped' }; });
    child.on('exit', () => {
      if (worker === child) { worker = null; state = { status: 'stopped' }; }
    });
  }

  async function read() {
    let link = { paired: false };
    if (existsSync(join(dir, 'portal.db'))) await portalCommand(dir, ['status'], value => { link = value; });
    return link;
  }
  return {
    async restore() { launch(await read()); },
    close() { closed = true; stop(); },
    state: () => state,
    async request(value) {
      const action = value?.action;
      if (typeof action !== 'string' || !Object.hasOwn(fields, action)) invalid();
      const args = [action];
      for (const field of fields[action]) {
        const input = value[field];
        if (typeof input !== 'string' || !input || input.startsWith('-')) invalid();
        args.push('--' + field, input);
      }
      const pinned = origin(dir);
      if (action === 'pair' && pinned && pinned !== value.portal) invalid();
      if (action !== 'status') {
        try {
          await portalCommand(dir, args, () => {}, { revision: value.revision });
        } catch (error) { throw Object.assign(error, { status: 400 }); }
        if (action === 'stop' || action === 'revoke') stop();
      }
      const link = await read();
      if (action === 'approve' || action === 'start') launch(link);
      return { link, pinned, connection: state, choices: link.approved ? availableProjects(dir) : [] };
    },
  };
}
