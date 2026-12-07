// Shared knowledge (shared-knowledge.mjs): the owner's facts written on one computer reach another through a shared Git
// branch, and a file in that branch can never overwrite a fact, smuggle in a credential, or break the append-only table.
// Synthetic stores, a local bare repository, fictional projects; no network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/supervisor/store.mjs';
import { saveFact } from '../../src/supervisor/knowledge.mjs';
import { syncSharedKnowledge } from '../../src/dashboard/shared-knowledge.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

test('facts travel between computers through the shared branch; a branch file never overwrites, adds a secret or breaks the table', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aiworks-shared-knowledge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  git(root, 'init', '--quiet', '--bare', '-b', 'knowledge', remote);
  const computer = (name) => {
    const checkout = join(root, `${name}-checkout`), data = join(root, `${name}-data`);
    git(root, 'clone', '--quiet', remote, checkout);
    git(checkout, 'checkout', '--quiet', '--orphan', 'knowledge');
    git(checkout, 'config', 'user.name', 'Test'); git(checkout, 'config', 'user.email', 'test@example.invalid'); git(checkout, 'config', 'commit.gpgsign', 'false');
    mkdirSync(data);
    new Store(join(data, 'supervisor.db')).close();
    return { checkout, data, config: { sharedKnowledge: { checkout, branch: 'knowledge' } } };
  };
  const facts = (data) => { const store = new Store(join(data, 'supervisor.db'), { readOnly: true }); try { return store.all('SELECT project, fact_id, version, text, request_id FROM project_facts ORDER BY fact_id, version'); } finally { store.close(); } };
  const save = (data, input) => { const store = new Store(join(data, 'supervisor.db')); try { return store.tx(() => saveFact(store, input, { now: 1_700_000_000_000 })); } finally { store.close(); } };

  const a = computer('a'), b = computer('b');
  const first = save(a.data, { project: 'example/notes', action: 'add', version: 0, requestId: 'request-a-0001', text: 'Notes are searched by title.' });
  const one = await syncSharedKnowledge(a.data, { config: a.config });
  assert.deepEqual([one.state, one.exported, one.pushed], ['ok', 1, true]);

  // The second computer gets the fact as it was written, with the same id, version and request.
  const two = await syncSharedKnowledge(b.data, { config: b.config });
  assert.deepEqual([two.state, two.imported], ['ok', 1]);
  assert.deepEqual(facts(b.data), facts(a.data));

  // Both computers edit the same version of the fact before they sync: the branch keeps the first, the other row stays on
  // its own computer and is counted as a conflict; nothing is written over.
  save(a.data, { project: 'example/notes', action: 'edit', fact: first.factId, version: 1, requestId: 'request-a-0002', text: 'Notes are searched by title and tag.' });
  save(b.data, { project: 'example/notes', action: 'edit', fact: first.factId, version: 1, requestId: 'request-b-0002', text: 'Notes are searched by any word.' });
  assert.equal((await syncSharedKnowledge(a.data, { config: a.config })).state, 'ok');
  const clash = await syncSharedKnowledge(b.data, { config: b.config });
  assert.deepEqual([clash.state, clash.conflicts], ['ok', 1]);
  assert.equal(facts(b.data).find((row) => row.version === 2).request_id, 'request-b-0002', 'the local row is never overwritten');

  // A file someone put in the branch by hand that holds a credential, or claims another project, is refused.
  const planted = join(b.checkout, 'knowledge', 'example', 'notes');
  writeFileSync(join(planted, 'f-planted.v1.json'), JSON.stringify({ project: 'example/notes', factId: 'f-planted', version: 1,
    text: `The deploy key is ghp_${'A1b2C3d4'.repeat(5)}`, state: 'active', basis: null, digest: `sha256:${'0'.repeat(64)}`, requestId: 'request-planted', createdAt: 1 }));
  writeFileSync(join(planted, 'f-other.v1.json'), JSON.stringify({ project: 'example/ledger', factId: 'f-other', version: 1,
    text: 'Invoices go out nightly.', state: 'active', basis: null, digest: `sha256:${'0'.repeat(64)}`, requestId: 'request-other', createdAt: 1 }));
  const planted2 = await syncSharedKnowledge(b.data, { config: b.config });
  assert.deepEqual([planted2.imported, planted2.refused], [0, 2]);
  assert.ok(!facts(b.data).some((row) => /ghp_|Invoices/.test(row.text)));
});
