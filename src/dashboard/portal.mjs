import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pinnedOrigin, portalCommand } from '../supervisor/portal/operator.mjs';
import { Store } from '../supervisor/store.mjs';
import { projectKey } from '../supervisor/project-settings.mjs';
import { configuredRepositories, connectedProjects, removedProjects } from './projects.mjs';
import { goalControls } from './supervisor.mjs';

// The code is data. Never start a shell or take a command name or a list of flags from a client.
const fields = {
  pair: ['portal', 'name', 'code'], approve: ['portal', 'farm'], revoke: ['farm'],
  share: ['project', 'name', 'visibility'], unshare: ['project'],
  allow: ['project', 'person', 'command'], disallow: ['project', 'person', 'command'],
  start: [], stop: [], status: [],
};
function invalid() { throw Object.assign(new Error('Check the farm, project and connection settings.'), { status: 400 }); }

// An idle project may be shared before its first goal. Local paths never become aliases.
function availableProjects(dir) {
  const store = new Store(join(dir, 'supervisor.db'), { readOnly: true });
  try {
    const removed = removedProjects(dir);
    const names = [...configuredRepositories(dir), ...connectedProjects(dir).filter(r => r.status === 'ready')
      .map(r => r.github_repository || r.id), ...goalControls(store).map(g => g.project)];
    return [...new Set(names.map(projectKey).filter(key => key && !Object.hasOwn(removed, key)))].sort();
  } finally { store.close(); }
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
    try {
      const pin = pinnedOrigin(dir);
      if (pin && pin !== link.portal) { state = { status: 'address' }; return; }
    } catch { state = { status: 'address' }; return; }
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

      if (action !== 'status') {
        try {
          await portalCommand(dir, args, () => {}, { revision: value.revision, projects: () => availableProjects(dir) });
        } catch (error) { throw Object.assign(error, { status: 400 }); }
        if (action === 'stop' || action === 'revoke') stop();
      }
      const link = await read();
      if (action === 'approve' || action === 'start') launch(link);
      let pinned = '';
      try { pinned = pinnedOrigin(dir); } catch { /* Keep local revocation available. */ }
      return { link, pinned, connection: state, choices: link.approved ? availableProjects(dir) : [] };
    },
  };
}
