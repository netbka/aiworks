// Deploy tools of a web build run (aiworks#64, docs/SUPERVISOR.md section 11, build mode). A build implementer has only
// browser tools, so a module installed by import (locked on its server) cannot change through the pages. For a task that
// declares web.deployEnv, and only while its project's registry switch allows it (the controller checks before every
// dispatch), the run also gets this MCP server. It works in one per-run scratch folder and offers: a read-only Solution
// export from a declared server, unpack and pack of a package, plain file list/read/write/copy confined to the scratch
// folder, and `deploy` of a packed archive through the platform's own `elma-dev deploy test|prod`. There is no shell.
//
// Values: the server inherits the implementer's process environment, where the runner put the resolved deployEnv values
// (deploy-env.mjs); it adds no second way to read a secret. Each child gets only the values its job needs: an export only
// its server's host and token, `elma-dev deploy` only its tier's names, and DEPLOY_ALLOW_PROD=true only for PROD and only
// when the runner set it under the PROD conditions. Tool results carry no value: every output is cut like the run's files
// ([credential]), and a package's own solution token is moved out of the scratch folder while the implementer can read it.
// Every export and deploy call is appended to the run's event file, which the controller journals when the run ends.
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ALLOW_PROD, cutSecrets, DEPLOY_ENV_KEY, hostOrigin, secretsOf } from './deploy-env.mjs';
import { designerSession, objectName, pinProblems, publishTemplate, publishWidget, semanticHashes, sourceTemplate, sourceWidget, templateForms,
  templatePaths, widgetPaths } from './designer-publish.mjs';

import { docTemplatePaths, exportedDocTemplates, prepareDocTemplate, replaceDocTemplate, restoreDocTemplate } from './doc-templates.mjs';

export const DEPLOY_SERVER = 'aiworks_deploy';
export const DEPLOY_TOOLS = ['export_solution', 'unpack', 'pack', 'list_files', 'read_file', 'write_file', 'copy', 'compare', 'deploy', 'designer_publish', 'verify_transfer'];
const SCRIPT = fileURLToPath(import.meta.url);
const CODE = /^[A-Za-z0-9_]{1,64}$/;
const TOKEN_MARK = /^\[solution-token:([a-f0-9]{16})\]$/;
const MAX_READ = 100_000;
const MAX_WRITE = 8 * 1024 * 1024;
const MAX_LIST = 5000;
const OUTPUT_TAIL = 6000;
// A deploy child's limit; the implementer's MCP tool timeout is set above it (executors.mjs).
export const DEPLOY_TIMEOUT_MS = 45 * 60_000;
// The tier names elma-dev reads for the target it deploys (its lib/native-target-probe.mjs releaseRefs).
const TIER_NAMES = ['ADMIN_EMAIL', 'ADMIN_PASSWORD', 'TOKEN', 'CREDENTIAL_HOST', 'SSH_LOGIN', 'SSH_PASS'];
// Never passed to a child: a deploy name or permit of any tier, a package tool's own credential variables, Claude's own.
const NOT_PASSED = /^(ELMA|DEPLOY_|CLAUDE|ANTHROPIC|MCP_)/i;

const refusal = (message) => Object.assign(new Error(message), { refusal: true });
const plainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const absoluteArgv = (value) => Array.isArray(value) && value.length >= 1 && value.length <= 8 && value.every((item) => typeof item === 'string' && item)
  && isAbsolute(value[0]);

// The names the packer and elma-dev read: never a deploy name, its permit, or a name that changes how a program starts.
const ENV_NAME = /^[A-Z][A-Z0-9_]{2,40}$/;
const envNameAllowed = (name) => ENV_NAME.test(name) && !DEPLOY_ENV_KEY.test(name) && name !== ALLOW_PROD &&
  !/^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|WINDIR|HOME|USERPROFILE|TEMP|TMP|NODE_OPTIONS|NODE_PATH|ELMA_TASK_ID)$/.test(name) && !/^ELMA_(TEST|PROD|DEV2?)_/.test(name);

/**
 * The operator's deploy tool settings (config.json `deployTool`), or null when absent or invalid:
 * `elmaWorktree` an absolute path to a prepared task worktree of the platform repository (its elma-dev runs there),
 * `elmaTaskId` that worktree's task id, and `packer` the platform's native packer: `command` an argv prefix with an
 * absolute executable, `hostEnv` and `tokenEnv` the variable names it reads a server address and API token from, and
 * the optional `pathEnv`, the name elma-dev reads the packer's path from.
 */
export function deployToolSettings(config) {
  if (!plainObject(config) || !plainObject(config.packer)) return null;
  const { elmaWorktree, elmaTaskId } = config;
  const { command, hostEnv, tokenEnv, pathEnv } = config.packer;
  if (typeof elmaWorktree !== 'string' || !isAbsolute(elmaWorktree)) return null;
  if (typeof elmaTaskId !== 'string' || !/^[a-z0-9][a-z0-9-]{2,79}$/.test(elmaTaskId)) return null;
  if (!absoluteArgv(command) || !envNameAllowed(hostEnv) || !envNameAllowed(tokenEnv) || hostEnv === tokenEnv) return null;
  if (pathEnv !== undefined && (!envNameAllowed(pathEnv) || [hostEnv, tokenEnv].includes(pathEnv))) return null;
  return { elmaWorktree, elmaTaskId, packer: { command, hostEnv, tokenEnv, ...(pathEnv ? { pathEnv } : {}) } };
}

/**
 * What the implementer is told about its deploy tools: which servers it may export from and deploy to (names only), or
 * that this host has none set up. `spec` is the run's deployEnvSpec.
 */
export function deployToolPrompt(spec, available) {
  if (!available) return 'No deploy tool is set up on this host (config.json deployTool), so a change that needs the deploy command cannot be made in this run: say so in the report.\n';
  const tiers = [...new Set(Object.keys(spec.refs).map((key) => DEPLOY_ENV_KEY.exec(key)?.[1]).filter(Boolean))];
  const sources = tiers.filter((tier) => spec.refs[`ELMA_${tier}_TOKEN`]).map((tier) => tier.toLowerCase());
  const targets = tiers.filter((tier) => tier !== 'DEV2' && (tier !== 'PROD' || spec.prod)).map((tier) => tier.toLowerCase());
  return `Deploy tools (this run only, an exception to the browser-only rule above): the "${DEPLOY_SERVER}" MCP server with ${DEPLOY_TOOLS.join(', ')}. ` +
    'Use them only for a change the packet says to transfer by package import. They work only inside this run\'s scratch folder, by relative paths; there is no shell. ' +
    `export_solution exports a Solution read-only from ${sources.length ? sources.join(', ') : 'no declared server'}; pack makes a named .e365 archive of a folder (kept outside the scratch folder) and unpack reverses it; list_files, read_file, write_file and copy change files of the scratch folder; ` +
    `deploy imports an archive this run packed, by its name, into ${targets.length ? targets.join(' or ') : 'no declared server'} through the platform's own "elma-dev deploy", which proves the server and takes a rollback snapshot before it writes. ` +
    'compare names what differs between two exported folders, or the changed lines of two files: use it instead of reading both. ' +
    'Take a fresh export of the target\'s Solution, replace in it only the objects the packet changes (taken from a fresh export of the source server), pack it and deploy that archive. ' +
    'The tools hold the server credentials; you never see or need them. Every export and deploy is recorded. In the report name each deploy: server, Solution, archive sha256, exit code and the command\'s result lines. ' +
    'After the last change of a Solution call verify_transfer with every file or folder of it that the packet transfers: the program takes a fresh export of the target and compares it with the source, so do not export and compare again yourself. Put its result in the report. ' +
    'A Solution the target holds as its author (its export says settings.locked: false) takes no changed form or process by deploy: deploy the rest (fields, new objects), then publish the changed and new forms, screens and widgets, and after them the processes, with designer_publish from the source export folder; it pins each process\'s forms to the target\'s own versions. ' +
    'A changed document template (.docx, under templates/) goes the same way: name it in documents of the designer_publish call that publishes the process filling it. A template changed by hand on the target is refused: report it. ' +
    'Exit code 0 is not acceptance: check the change on the pages afterwards.\n';
}

/**
 * Prepares the run's deploy tool folders and settings file and returns its mcpServers entry. The scratch folder is all
 * the file tools reach; the state folder (outside it) holds hidden solution tokens and the event file.
 */
export function deployToolServer({ runDir, settings, runId, home }) {
  const scratch = join(runDir, 'deploy-scratch'), state = join(runDir, 'deploy-state');
  mkdirSync(scratch, { recursive: true });
  mkdirSync(state, { recursive: true });
  const file = join(runDir, 'deploy-tool.json');
  writeFileSync(file, JSON.stringify({ ...settings, scratch, state, runId, home, node: process.execPath, docTemplateLedger: join(dirname(dirname(runDir)), 'doc-template-ledger.json') }, null, 2));
  return { command: process.execPath, args: [SCRIPT, file] };
}

const inside = (root, path) => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/**
 * The absolute path of `rel` inside `scratch`, or a refusal. Only a relative path; it must stay inside the scratch folder
 * after resolution, and no existing part of it below the folder may be a link (symbolic link or junction) or resolve
 * outside the folder. `root: true` allows the folder itself.
 */
export function confined(scratch, rel, { root = false } = {}) {
  if (typeof rel !== 'string' || rel.length > 400 || rel.includes('\0') || isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || /^[\\/]/.test(rel)) {
    throw refusal('Use a relative path inside the scratch folder.');
  }
  const base = realpathSync(scratch);
  const full = resolve(base, rel || '.');
  if (!inside(base, full) || (!root && full === base)) throw refusal('The path leaves the scratch folder.');
  let at = base;
  for (const part of relative(base, full).split(sep).filter(Boolean)) {
    at = join(at, part);
    let stat;
    try { stat = lstatSync(at); } catch { break; }
    if (stat.isSymbolicLink()) throw refusal('Links are not followed in the scratch folder.');
    if (!inside(base, realpathSync(at))) throw refusal('The path leaves the scratch folder.');
  }
  return full;
}

/** Every file and folder under `dir` (relative, forward slashes); refuses when one is a link. */
function walk(dir, { limit = Infinity } = {}) {
  const out = [];
  const visit = (path) => {
    for (const name of readdirSync(path)) {
      const full = join(path, name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw refusal(`${relative(dir, full).replaceAll('\\', '/')} is a link; links are not followed.`);
      if (out.length >= limit) return;
      out.push({ path: relative(dir, full).replaceAll('\\', '/'), dir: stat.isDirectory(), size: stat.isDirectory() ? null : stat.size });
      if (stat.isDirectory()) visit(full);
    }
  };
  visit(dir);
  return out;
}

const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
// The forms and widgets of an exported or unpacked Solution: relative path -> sha256 of every file under widgets/.
const widgetHashes = (dir) => existsSync(join(dir, 'widgets'))
  ? Object.fromEntries(walk(join(dir, 'widgets')).filter((entry) => !entry.dir).map((entry) => [`widgets/${entry.path}`, sha256File(join(dir, 'widgets', ...entry.path.split('/')))]))
  : {};
// Every file of an exported or unpacked Solution except its root package.json: the server writes that one anew at each
// export (error ids, a catalogue of related objects), so it says nothing about what was imported.
const treeHashes = (dir) => Object.fromEntries(walk(dir).filter((entry) => !entry.dir && entry.path !== 'package.json')
  .map((entry) => [entry.path, sha256File(join(dir, ...entry.path.split('/')))]));
const differing = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((path) => a[path] !== b[path]).sort();
// A manifest lists every object of its kind, also those this transfer leaves as they were, so a merged one may differ from
// the source; it must still be what was deployed.
const isManifest = (path) => /(^|\/)manifest\.json$/.test(path);
const MAX_NAMED = 200;
// A child's inherited environment: no deploy name or permit, and none of the packer's own names (set per child below).
const baseEnv = (env, packer = {}) => Object.fromEntries(Object.entries(env).filter(([key]) => !NOT_PASSED.test(key) &&
  ![packer.hostEnv, packer.tokenEnv, packer.pathEnv].includes(key)));

/** Runs `argv` without a shell; resolves { code, output } with the output tail (stdout then stderr). */
function runChild(argv, { cwd, env, timeoutMs }) {
  return new Promise((resolvePromise) => {
    let output = Buffer.alloc(0), settled = false;
    const keep = (chunk) => { output = Buffer.concat([output, chunk]); if (output.length > 1024 * 1024) output = output.subarray(output.length - 1024 * 1024); };
    let child;
    try { child = spawn(argv[0], argv.slice(1), { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: false }); }
    catch { resolvePromise({ code: null, output: Buffer.from('could not start') }); return; }
    // The whole tree: elma-dev starts the packer and the server proof as its own children.
    const timer = setTimeout(() => {
      try { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); else child.kill('SIGKILL'); }
      catch { /* ended */ }
    }, timeoutMs);
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const done = (code) => { if (settled) return; settled = true; clearTimeout(timer); resolvePromise({ code, output }); };
    child.on('error', () => done(null));
    child.on('close', (code) => done(code));
  });
}

/**
 * The deploy tools of one run. `config` is the run's deploy-tool.json; `env` the server's inherited environment (the
 * implementer's, with the resolved deploy values); `fetchImpl` what designer_publish reaches its server with (tests). Each tool returns plain data, its text already cut of every value.
 */
export function createDeployTools(config, env = process.env, { fetchImpl = fetch } = {}) {
  const { scratch, state, runId, home, node, elmaWorktree, elmaTaskId, packer: packerSettings } = config;
  const tokensFile = join(state, 'solution-tokens.json');
  const eventsFile = join(state, 'events.jsonl');
  const readTokens = () => { try { return JSON.parse(readFileSync(tokensFile, 'utf8')); } catch { return {}; } };
  // Every deploy value of this run (as deploy-env.mjs cuts them from the run's files) and every hidden solution token.
  const secrets = () => {
    const values = Object.fromEntries(Object.entries(env).filter(([key, value]) => DEPLOY_ENV_KEY.test(key) && typeof value === 'string' && value.length >= 8));
    const tokens = Object.values(readTokens()).filter((token) => typeof token === 'string' && token.length >= 8)
      .flatMap((token) => { const once = JSON.stringify(token).slice(1, -1); return [token, once, JSON.stringify(once).slice(1, -1)]; });
    return [...new Set([...secretsOf(values), ...tokens])].sort((a, b) => b.length - a.length);
  };
  const cut = (text) => {
    const buffer = Buffer.isBuffer(text) ? text : Buffer.from(String(text), 'utf8');
    return (cutSecrets(buffer, secrets()) ?? buffer).toString('utf8');
  };
  const tail = (buffer) => { const text = cut(buffer); return text.length > OUTPUT_TAIL ? `…${text.slice(-OUTPUT_TAIL)}` : text; };
  const event = (record) => appendFileSync(eventsFile, `${JSON.stringify({ at: new Date().toISOString(), runId, ...record })}\n`);

  // A tier's server, from its issuing host (the runner checked it is one of the task's allowed pages).
  const server = (tier) => {
    const name = tier.toUpperCase();
    const origin = hostOrigin(env[`ELMA_${name}_CREDENTIAL_HOST`] ?? '');
    const token = env[`ELMA_${name}_TOKEN`];
    if (!origin || typeof token !== 'string' || !token) throw refusal(`This run has no declared ${name} server (ELMA_${name}_CREDENTIAL_HOST and ELMA_${name}_TOKEN).`);
    return { name, origin, token };
  };

  // Moves a package's solution token out of the scratch folder (into the state folder), leaving a marker. Fails closed:
  // a manifest that is a link or cannot be read is moved out of the scratch folder and the call is refused.
  const hideToken = (dir) => {
    const manifest = join(dir, 'package.json');
    let stat;
    try { stat = lstatSync(manifest); } catch { return; }
    let data = null;
    if (stat.isFile()) { try { data = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, '')); } catch { data = null; } }
    if (!data || typeof data !== 'object') {
      renameSync(manifest, join(state, `unreadable-${randomBytes(6).toString('hex')}.json`));
      throw refusal('The package.json the packer wrote could not be read; it was moved out of the scratch folder.');
    }
    const token = data?.solution?.token;
    if (typeof token !== 'string' || !token || TOKEN_MARK.test(token)) return;
    const id = createHash('sha256').update(token).digest('hex').slice(0, 16);
    writeFileSync(tokensFile, JSON.stringify({ ...readTokens(), [id]: token }));
    data.solution.token = `[solution-token:${id}]`;
    writeFileSync(manifest, JSON.stringify(data, null, 1));
  };
  // Before sharing packer output with the worker, whatever the exit code: the token first, then no links.
  const secure = (dir) => {
    try { hideToken(dir); walk(dir); }
    catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
  };
  // A copy of `dir` outside the scratch folder with its solution token restored, for the packer.
  const staged = (dir) => {
    const copy = join(state, `stage-${randomBytes(6).toString('hex')}`);
    cpSync(dir, copy, { recursive: true });
    try {
      const manifest = join(copy, 'package.json');
      if (existsSync(manifest)) {
        const data = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, ''));
        const id = TOKEN_MARK.exec(data?.solution?.token ?? '')?.[1];
        if (id) {
          const token = readTokens()[id];
          if (!token) throw refusal('The package names a solution token this run did not export.');
          data.solution.token = token;
          writeFileSync(manifest, JSON.stringify(data, null, 1));
        }
      }
    } catch (error) { rmSync(copy, { recursive: true, force: true }); throw error; }
    return copy;
  };
  const packer = (args, extraEnv = {}, timeoutMs = 20 * 60_000) => runChild([...packerSettings.command, ...args],
    { cwd: state, env: { ...baseEnv(env, packerSettings), ...extraEnv }, timeoutMs });
  const newDir = (rel) => {
    const dir = confined(scratch, rel);
    if (existsSync(dir) && readdirSync(dir).length) throw refusal(`${rel} already exists and is not empty.`);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  // MCP calls can overlap. Keep raw packages and the bytes used for server snapshots outside worker-writable
  // scratch. Recheck the destination after the awaits so a concurrent edit is never silently overwritten.
  const packageOutput = async (dir, produce, record) => {
    newDir(dir);
    const out = join(state, `unpack-${randomBytes(6).toString('hex')}`);
    mkdirSync(out);
    try {
      const run = await produce(out);
      secure(out);
      if (run.code === 0 && record) await record(out);
      cpSync(out, newDir(dir), { recursive: true });
      return run;
    } finally { rmSync(out, { recursive: true, force: true }); }
  };
  // Archives live outside the scratch folder (they hold the real solution token), by name; only archives this run's
  // pack made, unchanged since, are unpacked or deployed.
  const archives = join(state, 'archives'), packedFile = join(state, 'packed.json');
  const readPacked = () => { try { return JSON.parse(readFileSync(packedFile, 'utf8')); } catch { return {}; } };
  const archiveFile = (name) => {
    if (typeof name !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}\.e365$/.test(name)) throw refusal('archive is a file name ending in .e365, without folders.');
    return join(archives, name);
  };
  // The packed archive `name`, copied to `into`; refused unless this run packed it and it is unchanged. Returns its sha256.
  // Per `${tier}:${code}`, from this run's last export of that server: whether the server holds the Solution as its author
  // (`locked`, from the export's own package.json) and the sha256 of its widgets/ files as a pack and unpack give them back
  // (the real packer rewrites some forms, e.g. adds empty script fields, so raw export bytes would never match a deploy).
  // `widgets: null` — the round trip failed; a deploy to an author server then refuses (it cannot tell what changed).
  const exportsFile = join(state, 'exports.json');
  const readExports = () => { try { return JSON.parse(readFileSync(exportsFile, 'utf8')); } catch { return {}; } };
  const writeExport = (key, value) => { const all = readExports(); if (value) all[key] = value; else delete all[key]; writeFileSync(exportsFile, JSON.stringify(all)); };
  // Per `${tier}:${code}`: the files of this run's first export of that server, before anything the run changed there, also
  // in the Designer; null when they could not be read.
  const firstFile = join(state, 'first-exports.json');
  const readFirst = () => { try { return JSON.parse(readFileSync(firstFile, 'utf8')); } catch { return {}; } };
  // The files of `dir` as the packer gives them back after a pack and an unpack, or null when the round trip failed.
  const roundTrip = async (dir, read) => {
    const work = join(state, `roundtrip-${randomBytes(6).toString('hex')}`), archive = `${work}.e365`, back = join(work, 'back');
    let copy = null;
    try {
      copy = staged(dir);
      const packed = await packer(['pack', `--src=${copy}`, `--out=${archive}`]);
      if (packed.code !== 0 || !existsSync(archive)) return null;
      const opened = await packer(['unpack', `--src=${archive}`, `--out=${back}`]);
      return opened.code === 0 ? read(back) : null;
    } catch { return null; }
    finally { for (const path of [copy, work, archive].filter(Boolean)) rmSync(path, { recursive: true, force: true }); }
  };
  // The real packer writes the flag under `solution.settings`, an older form at the root's `settings`; reading only the
  // root left every server unknown. It is not the same everywhere (22.12.2026): the Solution a server authors says false
  // there (contract_management on DEV2, TEST and PROD), one it only installed says true (the 1C integration on PROD).
  const recordExport = async (tier, code, out, dir) => {
    let locked = null;
    try {
      const data = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8').replace(/^﻿/, ''));
      locked = data?.settings?.locked ?? data?.solution?.settings?.locked ?? null;
    } catch { locked = null; }
    const raw = treeHashes(out);
    const back = await roundTrip(out, (folder) => { const hashes = treeHashes(folder); return { hashes, semantic: semanticHashes(folder, Object.keys(hashes)) }; });
    const files = back?.hashes ?? null;
    const widgets = files && Object.fromEntries(Object.entries(files).filter(([path]) => path.startsWith('widgets/')));
    const key = `${tier}:${code}`, first = readFirst();
    if (!(key in first)) writeFileSync(firstFile, JSON.stringify({ ...first, [key]: files }));
    const documents = Object.fromEntries(Object.values(exportedDocTemplates(out)).map(({ code: id, digest, history }) => [id, { digest, history }]));
    writeExport(key, { locked, widgets, files, semantic: back?.semantic ?? null, dir, raw, documents });
    if (tier === 'dev2') rememberDocuments(documents);
  };
  // Per `${tier}:${code}`: the files of this run's last deploy and what its deploys changed on the server.
  const deploysFile = join(state, 'deploys.json');
  const readDeploys = () => { try { return JSON.parse(readFileSync(deploysFile, 'utf8')); } catch { return {}; } };
  const packedCopy = (name, into) => {
    const file = archiveFile(name), recorded = readPacked()[name];
    if (!recorded || !existsSync(file)) throw refusal(`${name} is not an archive this run packed.`);
    cpSync(file, into);
    const sha256 = sha256File(into);
    if (sha256 !== recorded) throw refusal(`${name} changed after it was packed.`);
    return sha256;
  };
  // A start record before each export or deploy child, and an end record after it: a call killed in between is reported
  // as interrupted (readDeployEvents).
  const started = (record) => { const id = randomBytes(8).toString('hex'); event({ id, phase: 'start', ...record }); return id; };

  async function exportSolution({ server: tier, code, dir }) {
    if (!['dev2', 'test', 'prod'].includes(tier)) throw refusal('server is dev2, test or prod.');
    if (!CODE.test(code ?? '')) throw refusal('code is a Solution code: letters, digits and _.');
    const source = server(tier);
    const id = started({ tool: 'export_solution', server: tier, origin: source.origin, code });
    let run = null;
    try {
      // Read-only: the packer's export only. Its host and token reach this child alone, by its own variables.
      run = await packageOutput(dir, (out) => packer(['export', 'solution', `--code=${code}`, `--out=${out}`, '--allow-deps', '--dts=false'],
        { [packerSettings.hostEnv]: source.origin, [packerSettings.tokenEnv]: source.token }), (out) => recordExport(tier, code, out, dir));
    } finally {
      event({ id, phase: 'end', tool: 'export_solution', server: tier, origin: source.origin, code, exitCode: run?.code ?? null });
    }
    return { server: tier, code, dir, exitCode: run.code, output: tail(run.output) };
  }

  async function unpack({ archive, dir }) {
    const work = join(state, `unpack-${randomBytes(6).toString('hex')}.e365`);
    try {
      packedCopy(archive, work);
      const run = await packageOutput(dir, (out) => packer(['unpack', `--src=${work}`, `--out=${out}`]));
      return { archive, dir, exitCode: run.code, output: tail(run.output) };
    } finally { rmSync(work, { force: true }); }
  }

  async function pack({ dir, archive }) {
    const source = confined(scratch, dir);
    if (!existsSync(source) || !statSync(source).isDirectory()) throw refusal(`${dir} is not a folder.`);
    walk(source);
    const out = archiveFile(archive);
    if (existsSync(out)) throw refusal(`${archive} already exists.`);
    mkdirSync(archives, { recursive: true });
    const copy = staged(source);
    try {
      const run = await packer(['pack', `--src=${copy}`, `--out=${out}`]);
      const sha256 = run.code === 0 && existsSync(out) ? sha256File(out) : null;
      if (sha256) writeFileSync(packedFile, JSON.stringify({ ...readPacked(), [archive]: sha256 }));
      else rmSync(out, { force: true });
      return { dir, archive, exitCode: run.code, sha256, output: tail(run.output) };
    } finally { rmSync(copy, { recursive: true, force: true }); }
  }

  function listFiles({ dir = '.' }) {
    const path = confined(scratch, dir, { root: true });
    if (!existsSync(path)) return { dir, entries: [] };
    const entries = walk(path, { limit: MAX_LIST });
    return { dir, entries, truncated: entries.length >= MAX_LIST };
  }

  function readFile({ path: rel, offset = 0, length = MAX_READ }) {
    const path = confined(scratch, rel);
    if (!existsSync(path) || !statSync(path).isFile()) throw refusal(`${rel} is not a file.`);
    const bytes = readFileSync(path);
    if (bytes.subarray(0, 8192).includes(0)) throw refusal(`${rel} is binary; only text files are read.`);
    const text = cut(bytes);
    const start = Math.max(0, Math.trunc(offset)), size = Math.min(MAX_READ, Math.max(1, Math.trunc(length)));
    return { path: rel, size: text.length, offset: start, text: text.slice(start, start + size), more: start + size < text.length };
  }

  function writeFile({ path: rel, content }) {
    if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_WRITE) throw refusal('content is text up to 8 MB.');
    const path = confined(scratch, rel);
    if (existsSync(path) && !statSync(path).isFile()) throw refusal(`${rel} is a folder.`);
    mkdirSync(dirname(path), { recursive: true });
    confined(scratch, rel);
    writeFileSync(path, content, 'utf8');
    return { path: rel, bytes: Buffer.byteLength(content) };
  }

  function copy({ from, to }) {
    const source = confined(scratch, from), target = confined(scratch, to);
    if (!existsSync(source)) throw refusal(`${from} does not exist.`);
    if (inside(source, target) || inside(target, source)) throw refusal('from and to must not contain each other.');
    if (statSync(source).isDirectory()) walk(source);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target, { recursive: true, verbatimSymlinks: true });
    return { from, to, replaced: true };
  }

  // What differs between two folders, or two text files, of the scratch folder: names for folders, changed lines for files.
  function compare({ a, b }) {
    const left = confined(scratch, a), right = confined(scratch, b);
    for (const [rel, path] of [[a, left], [b, right]]) if (!existsSync(path)) throw refusal(`${rel} does not exist.`);
    const folders = [left, right].map((path) => statSync(path).isDirectory());
    if (folders[0] !== folders[1]) throw refusal('Compare two folders or two files.');
    if (folders[0]) {
      const [one, two] = [treeHashes(left), treeHashes(right)];
      const name = (list) => ({ count: list.length, files: list.slice(0, MAX_NAMED) });
      return { a, b, same: differing(one, two).length === 0, changed: name(differing(one, two).filter((path) => one[path] && two[path])),
        onlyInA: name(Object.keys(one).filter((path) => !two[path]).sort()), onlyInB: name(Object.keys(two).filter((path) => !one[path]).sort()),
        note: 'A package.json in the root of the folders is not compared.' };
    }
    if (sha256File(left) === sha256File(right)) return { a, b, same: true, diff: '', truncated: false };
    const run = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '-U3', '--', left, right],
      { cwd: state, encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: baseEnv(env, packerSettings) });
    if (![0, 1].includes(run.status)) throw refusal('The files could not be compared.');
    // What stands before the first changed block is git's header, which names the folders of this host; a binary file has no block.
    const at = run.stdout.search(/^@@ /m);
    if (at < 0) return { a, b, same: false, diff: '', truncated: false, note: 'The files differ; they have no text difference to show.' };
    const text = cut(run.stdout.slice(at));
    return { a, b, same: false, diff: text.slice(0, 40_000), truncated: text.length > 40_000 };
  }

  const git = (args) => spawnSync('git', ['-C', elmaWorktree, ...args], { encoding: 'utf8', windowsHide: true, timeout: 120_000,
    env: baseEnv(env, packerSettings) });

  // One deploy at a time in the platform worktree, across runs: an exclusive lock file holding the owner's pid and a
  // nonce. A lock whose pid is gone is moved aside under a unique name before it is removed, so two callers cannot both
  // take it; a lock still being written (no pid yet) counts as held.
  function lock() {
    const dir = join(elmaWorktree, '.local');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'aiworks-deploy.lock');
    const nonce = randomBytes(8).toString('hex');
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(file, 'wx');
        writeFileSync(fd, `${process.pid} ${nonce}`); closeSync(fd);
        return () => { try { if (readFileSync(file, 'utf8') === `${process.pid} ${nonce}`) rmSync(file, { force: true }); } catch { /* gone */ } };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let owner = '';
        try { owner = readFileSync(file, 'utf8'); } catch { continue; }
        const pid = Number(owner.split(' ')[0]);
        let alive = !(Number.isInteger(pid) && pid > 0);
        if (!alive) { try { process.kill(pid, 0); alive = true; } catch (probe) { alive = probe.code === 'EPERM'; } }
        if (alive) throw refusal('Another deploy is running in the platform worktree; try again later.');
        // Moved aside, then checked: if another caller replaced the stale lock meanwhile, its fresh lock goes back.
        const aside = `${file}.stale-${nonce}`;
        try { renameSync(file, aside); } catch { continue; }
        let moved = '';
        try { moved = readFileSync(aside, 'utf8'); } catch { /* unreadable */ }
        if (moved !== owner) {
          try { renameSync(aside, file); } catch { /* the lock was taken again; leave the moved one for the operator */ }
          throw refusal('Another deploy is running in the platform worktree; try again later.');
        }
        rmSync(aside, { force: true });
      }
    }
    throw refusal('The platform worktree deploy lock could not be taken.');
  }

  let deploying = 0;
  async function deploy({ server: tier, archive }) {
    if (designing) throw refusal('A designer_publish is running: deploy after it ends.');
    deploying += 1;
    try { return await importArchive({ server: tier, archive }); } finally { deploying -= 1; }
  }

  async function importArchive({ server: tier, archive }) {
    let target = null, sha256 = null, solution = null, commit = null, run = null, id = null, changed = null;
    try {
      if (!['test', 'prod'].includes(tier)) throw refusal('server is test or prod.');
      target = server(tier);
      // PROD only under #66's conditions: the runner sets DEPLOY_ALLOW_PROD=true in this run's environment, never otherwise.
      const prod = tier === 'prod';
      if (prod && env[ALLOW_PROD] !== 'true') throw refusal('PROD deploy is not allowed in this run (DEPLOY_ALLOW_PROD is not set for it).');
      archiveFile(archive);
      const cli = join(elmaWorktree, 'elma-development', 'bin', 'elma-dev.mjs');
      if (!existsSync(cli)) throw refusal('The deploy tool is not set up on this host (elma-dev not found in deployTool.elmaWorktree).');
      // The worktree holds no credentials of its own: elma-dev would read a missing name from its .env.
      if (existsSync(join(elmaWorktree, '.env'))) throw refusal('The platform worktree has a .env file; the operator must remove it.');
      const release = lock();
      const work = join(state, `deploy-${randomBytes(6).toString('hex')}`);
      try {
        const status = git(['status', '--porcelain']);
        if (status.status !== 0 || status.stdout.trim()) throw refusal('The platform worktree is not clean; the operator must restore it.');
        // The archive this run packed, copied first, so the recorded sha256 is exactly what is imported.
        mkdirSync(work, { recursive: true });
        const copied = join(work, 'package.e365'), unpacked = join(work, 'package');
        sha256 = packedCopy(archive, copied);
        const opened = await packer(['unpack', `--src=${copied}`, `--out=${unpacked}`]);
        if (opened.code !== 0) throw refusal(`The archive could not be unpacked: ${tail(opened.output)}`);
        walk(unpacked);
        const sent = treeHashes(unpacked);
        let manifest;
        try { manifest = JSON.parse(readFileSync(join(unpacked, 'package.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { manifest = null; }
        const code = manifest?.solution?.code ?? manifest?.code ?? null;
        if (!CODE.test(code ?? '')) throw refusal('The archive has no Solution code in its package.json.');
        solution = code;
        // Wiki package 34 (04.12.2026): TEST held the Solution as its author (settings.locked: false). There the import
        // refuses a changed form («collision») or skips it with exit code 0, so a changed form or widget is refused here, by
        // name, against this run's export of the same server; it is changed in the Designer instead.
        // The target's own state decides, as this run exported it — not the archive's package.json, which may come from the
        // source (DEV2 is the author of what it built) or be edited. Without an export of the target, an archive that says
        // locked: false is held to the same rule.
        const key = `${tier}:${solution}`, recorded = readExports()[key] ?? null;
        if (recorded ? recorded.locked === false : (manifest?.settings?.locked ?? manifest?.solution?.settings?.locked) === false) {
          if (!recorded?.widgets) throw refusal(`${tier.toUpperCase()} may hold ${solution} as its author (settings.locked: false): export it from ${tier} with export_solution first, so the deploy can tell its forms and widgets apart.`);
          const before = recorded.widgets, now = widgetHashes(unpacked);
          const changed = [...new Set([...Object.keys(now), ...Object.keys(before)])].filter((path) => now[path] !== before[path]).sort();
          // Wiki package 164 (22.12.2026): an imported process keeps the source server's form version numbers, which on the
          // author name another (older) form or none; a process the target already holds is published with designer_publish.
          const templates = Object.keys(sent).filter((path) => /^processor\/entities\/[^/]+\/template\/[^/]+\.(json|ts)$/.test(path)
            && recorded.files?.[path] && sent[path] !== recorded.files[path]).sort();
          if (changed.length || templates.length) {
            // After a change in the Designer the record is out of date: the next deploy needs a fresh export of the target.
            writeExport(key, null);
            const all = [...changed, ...templates];
            throw refusal(`${tier.toUpperCase()} holds ${solution} as its author (settings.locked: false): the import refuses a changed form or widget there («collision») or skips it silently, and an imported process pins its forms to the source's version numbers. ` +
              `Publish these with designer_publish (or in the Designer on ${tier.toUpperCase()}), not by deploy: leave them out of the archive, then export ${tier} again before any deploy: ${all.slice(0, 8).join(', ')}${all.length > 8 ? ` and ${all.length - 8} more` : ''}.`);
          }
        }
        // elma-dev deploys elma-development/elma/solutions/<code> from a clean, committed tree; the package's solution token
        // goes to its gitignored sidecar, as elma-dev pull leaves it.
        const rel = `elma-development/elma/solutions/${solution}`;
        const into = join(elmaWorktree, ...rel.split('/'));
        try {
          rmSync(into, { recursive: true, force: true });
          mkdirSync(dirname(into), { recursive: true });
          cpSync(unpacked, into, { recursive: true });
          const token = manifest?.solution?.token;
          if (typeof token === 'string' && token) {
            writeFileSync(join(into, '.solution-token.local.json'), JSON.stringify({ token, note: 'written by the AIWORKS deploy tool; gitignored' }, null, 2));
            manifest.solution.token = '<hidden by the AIWORKS deploy tool - real value in .solution-token.local.json, gitignored>';
            writeFileSync(join(into, 'package.json'), JSON.stringify(manifest, null, 1));
          }
          if (git(['add', '-A', '--', rel]).status !== 0) throw refusal('git add failed in the platform worktree.');
          if (git(['diff', '--cached', '--quiet']).status !== 0) {
            const made = git(['-c', 'user.name=AIWORKS deploy tool', '-c', 'user.email=aiworks-deploy@localhost.invalid', 'commit', '-q', '-m',
              `AIWORKS deploy ${tier} ${solution}: archive ${sha256}, run ${runId}`]);
            if (made.status !== 0) throw refusal('git commit failed in the platform worktree.');
          }
          const after = git(['status', '--porcelain']);
          if (after.status !== 0 || after.stdout.trim()) throw refusal('The platform worktree is not clean after the commit.');
        } catch (error) {
          // Only this call's own changes are discarded, ignored files included: the tree was clean before it.
          git(['reset', '-q', '--hard', 'HEAD']);
          git(['clean', '-q', '-fdx', '--', rel]);
          throw error;
        }
        commit = git(['rev-parse', 'HEAD']).stdout.trim();
        // The child gets this tier's names only, its host, the task id, the packer, and the PROD permit only for PROD.
        const tierEnv = Object.fromEntries(TIER_NAMES.map((name) => `ELMA_${target.name}_${name}`).filter((key) => typeof env[key] === 'string')
          .map((key) => [key, env[key]]));
        const childEnv = { ...baseEnv(env, packerSettings), ...(home ? { USERPROFILE: home, HOME: home } : {}), ELMA_TASK_ID: elmaTaskId,
          ...(packerSettings.pathEnv && packerSettings.command.length === 1 ? { [packerSettings.pathEnv]: packerSettings.command[0] } : {}), ...tierEnv,
          [`ELMA_${target.name}_HOST`]: target.origin, [ALLOW_PROD]: prod ? 'true' : 'false' };
        // For verify_transfer, written before the import: what this run sends, and what the server held at the run's
        // first export. Without an export before the first deploy it stays unknown: a later one already shows the change.
        const deploys = readDeploys();
        deploys[key] = { files: sent, before: deploys[key] ? deploys[key].before : readFirst()[key] ?? null };
        writeFileSync(deploysFile, JSON.stringify(deploys));
        id = started({ tool: 'deploy', server: tier, origin: target.origin, code: solution, archiveSha256: sha256, commit });
        run = await runChild([node, cli, 'deploy', tier, solution], { cwd: elmaWorktree, env: childEnv, timeoutMs: DEPLOY_TIMEOUT_MS });
        changed = recorded?.files ? differing(sent, recorded.files) : null;
      } finally {
        rmSync(work, { recursive: true, force: true });
        release();
      }
    } finally {
      // Every call, refused or run: no value, only what identifies it.
      event({ ...(id ? { id } : {}), phase: 'end', tool: 'deploy', server: ['test', 'prod'].includes(tier) ? tier : null, origin: target?.origin ?? null,
        code: solution, archiveSha256: sha256, commit, exitCode: run?.code ?? null, refused: !id });
    }
    return { server: tier, solution, archiveSha256: sha256, commit, exitCode: run.code,
      ...(changed ? { changedOnServer: { count: changed.length, files: changed.slice(0, MAX_NAMED) } } : {}), output: tail(run.output) };
  }

  // Per `${tier}:${code}`, for verify_transfer: `before`, the files of the target at this run's first export, frozen at the
  // first designer_publish (always taken before its first write); `paths`, the export paths of what it published and read
  // back equal, or found equal; `attempted`, those of every object it began to write, read back equal or not.
  const designerFile = join(state, 'designer.json');
  const readDesigner = () => { try { return JSON.parse(readFileSync(designerFile, 'utf8')); } catch { return {}; } };
  let designing = 0, verifying = 0;
  // Kept between runs. Per `${tier}:${template code}`: the digest the last transfer left there. Per `seen:${template code}`:
  // the digests the template had in the exports of DEV2, which tell a target no transfer is recorded for from one changed
  // by hand. A file that cannot be read stops the call: read as empty, the next write would drop every other entry.
  const ledgerFile = config.docTemplateLedger ?? join(state, 'doc-template-ledger.json');
  const readLedger = () => {
    if (!existsSync(ledgerFile)) return {};
    try { return JSON.parse(readFileSync(ledgerFile, 'utf8')); } catch { throw refusal('The record of transferred document templates (doc-template-ledger.json) cannot be read: report it.'); }
  };
  const writeLedger = (entries) => {
    const next = `${ledgerFile}.${process.pid}.tmp`;
    writeFileSync(next, JSON.stringify({ ...readLedger(), ...entries }, null, 1));
    renameSync(next, ledgerFile);
  };
  // An export never fails for the record: without it a transfer is refused, not wrong.
  function rememberDocuments(documents) {
    try {
      const ledger = readLedger();
      const fresh = Object.entries(documents).filter(([id, item]) => !ledger[`seen:${id}`]?.includes(item.digest));
      if (fresh.length) writeLedger(Object.fromEntries(fresh.map(([id, item]) => [`seen:${id}`, [...(ledger[`seen:${id}`] ?? []), item.digest].slice(-50)])));
    } catch { /* see above */ }
  }

  /**
   * Publishes forms, screens and process templates of this run's export of the source server on the target the way the
   * Designer does (designer-publish.mjs), signed in as the target's administrator. Widgets first, then processes; the
   * first failure stops the call and is named. The source folder must be exactly as export_solution wrote it.
   */
  async function designerPublish({ server: tier, source: from, code, dir, widgets = [], processes = [], documents = [], settledDocuments = [], comment }) {
    if (!['test', 'prod'].includes(tier)) throw refusal('server is test or prod.');
    if (!['dev2', 'test'].includes(from) || from === tier) throw refusal('source is another server: dev2 or test.');
    if (!CODE.test(code ?? '')) throw refusal('code is a Solution code: letters, digits and _.');
    if (tier === 'prod' && env[ALLOW_PROD] !== 'true') throw refusal('PROD is not allowed in this run (DEPLOY_ALLOW_PROD is not set for it).');
    if (typeof comment !== 'string' || !comment.trim() || comment.length > 500) throw refusal('comment is the version comment: 1 to 500 characters.');
    const names = (list, kind) => list.map((item) => objectName(item) ?? (() => { throw refusal(`${kind} are namespace/code, like contract_management.contracts/create_form.`); })());
    const widgetNames = names(widgets, 'widgets'), processNames = names(processes, 'processes');
    if (!widgetNames.length && !processNames.length && !documents.length) throw refusal('Name at least one widget, process or document template.');
    const recorded = readExports()[`${from}:${code}`];
    if (!recorded?.raw || recorded.dir !== dir) throw refusal(`Export ${code} from ${from} into ${dir} with export_solution first: only that export is published.`);
    const folder = confined(scratch, dir);
    const edited = existsSync(folder) ? differing(treeHashes(folder), recorded.raw) : ['(the folder is gone)'];
    if (edited.length) throw refusal(`${dir} changed after export_solution wrote it (${edited.slice(0, 5).join(', ')}): export ${from} again into a new folder.`);
    // Everything the call publishes is read here, before any await: the worker cannot change it while the call runs.
    const sources = widgetNames.map((name) => sourceWidget(folder, name) ?? (() => { throw refusal(`${name.namespace}/${name.code} is not a widget of the ${from} export.`); })());
    const templates = processNames.map((name) => sourceTemplate(folder, name) ?? (() => { throw refusal(`${name.namespace}/${name.code} is not a process of the ${from} export.`); })());
    const forms = templates.map((item) => templateForms(folder, item));
    const held = exportedDocTemplates(folder);
    const papers = [...new Set(documents)].map((id) => held[id] ?? (() => { throw refusal(`${id} is not a document template of the ${from} export: documents are the file names under templates/entities/<namespace>/.`); })());
    const total = sources.length + templates.length + papers.length;
    const key = `${tier}:${code}`, first = readFirst()[key] ?? null, targetExport = readExports()[key] ?? null;
    // Only on the Solution's author, and only measured: the target exported before this call, so verify_transfer can tell
    // what the writes changed.
    if (!first || !targetExport) throw refusal(`Export ${code} from ${tier} with export_solution before the first designer_publish: verify_transfer compares the target with that export.`);
    if (targetExport.locked !== false) throw refusal(`${tier.toUpperCase()} does not hold ${code} as its author (settings.locked is ${JSON.stringify(targetExport.locked)} in its last export): designer_publish is for an author target; transfer it by deploy.`);
    const target = server(tier);
    const email = env[`ELMA_${target.name}_ADMIN_EMAIL`], password = env[`ELMA_${target.name}_ADMIN_PASSWORD`];
    if (typeof email !== 'string' || !email || typeof password !== 'string' || !password) throw refusal(`This run has no ${target.name} administrator sign-in (ELMA_${target.name}_ADMIN_EMAIL and ELMA_${target.name}_ADMIN_PASSWORD).`);
    if (designing || deploying) throw refusal('Another designer_publish or a deploy is running: call it after that ends.');
    if (verifying) throw refusal('A verify_transfer is running: call designer_publish after it ends.');
    designing += 1;
    let release = null;
    try { release = lock(); } catch (error) { designing -= 1; throw error; }
    // Frozen before the first write of the run and never moved by a later call.
    const record = readDesigner();
    record[key] = { before: record[key]?.before ?? first, paths: record[key]?.paths ?? [], attempted: record[key]?.attempted ?? [] };
    writeFileSync(designerFile, JSON.stringify(record));
    const id = started({ tool: 'designer_publish', server: tier, origin: target.origin, code, objects: total });
    const results = [], wrote = [];
    let session = null, ready = [];
    const good = (item) => item.status === 'same' || (item.status === 'published' && item.readback === 'match');
    // One object: a throw keeps its name and the version before it, and whether a write may have reached the target.
    const one = async (item, kind, publish) => {
      const note = {};
      let result;
      try { result = await publish(note); } catch (error) {
        result = { object: `${item.namespace}/${papers.includes(item) ? item.name : item.code}`, kind, status: 'failed', before: note.before ?? null,
          reason: `${error?.refusal ? error.message : `the call failed: ${String(error?.message ?? error).slice(0, 300)}`}${note.build ? `; its build version ${note.build}, the source's script plus a comment, is published` : ''}${note.writing ? '; a write may have reached the target: read it in the Designer' : ''}` };
      }
      if (note.writing) wrote.push(item);
      results.push(result);
      return result.status !== 'failed';
    };
    try {
      session = await designerSession({ origin: target.origin, email, password, fetchImpl });
      // Every template is checked and its file staged before the first write: a refusal leaves the target untouched.
      const ledger = papers.length ? readLedger() : {};
      for (const item of papers) ready.push(await prepareDocTemplate(session, item, { target: targetExport.documents?.[item.code] ?? null,
        known: ledger[`${tier}:${item.code}`] ?? null, seen: ledger[`seen:${item.code}`] ?? [], settled: settledDocuments.includes(item.code) }));
      let going = true;
      for (const item of sources) if (going) going = await one(item, 'widget', (note) => publishWidget(session, item, { comment, note }));
      for (const [at, item] of templates.entries()) if (going) going = await one(item, 'process', (note) => publishTemplate(session, item, { comment, forms: forms[at], note }));
      // Right after the processes that fill them, and only when every one of those was published.
      if (going && results.every(good)) {
        const replaced = [];
        for (const item of ready) {
          if (!going) break;
          going = await one(item.source, 'document template', async (note) => { try { return await replaceDocTemplate(session, item, { backupDir: join(state, 'doc-templates', tier), note }); } finally { if (note.writing) replaced.push(item); } }) && good(results.at(-1));
        }
        if (!going) for (const item of replaced.reverse()) {
          const back = await restoreDocTemplate(session, item).catch(() => false);
          // In its own row: a template put back is not published, and those never begun stay in notAttempted.
          const row = results.find((result) => result.object === item.label && result.kind === 'document template');
          Object.assign(row, { status: 'failed', reason: `${row.reason ? `${row.reason}; ` : ''}${back ? 'put back as it was: a template of this call was not replaced' : 'NOT put back: read it on the target; its file before the call is kept with the run'}` });
        } else if (ready.length) writeLedger(Object.fromEntries(ready.map((item) => [`${tier}:${item.source.code}`, item.source.digest])));
      }
    } catch (error) {
      results.push({ status: 'failed', reason: error?.refusal ? error.message : `the call failed: ${String(error?.message ?? error).slice(0, 300)}` });
    } finally {
      await session?.close().catch(() => null);
      release();
      designing -= 1;
      const named = (list) => list.map((item) => `${item.namespace}/${papers.includes(item) ? item.name : item.code}`);
      const done = new Set(results.filter(good).map((item) => item.object));
      const pathsOf = (item) => papers.includes(item) ? [...docTemplatePaths(item), 'templates/manifest.json'] : sources.includes(item) ? [...widgetPaths(item), 'widgets/manifest.json'] : templatePaths(item);
      // What verify_transfer compares as the Designer leaves it (see semanticHashes), whatever later calls add; and what a
      // call began to write, which it always checks.
      const all = readDesigner();
      all[key].paths = [...new Set([...all[key].paths, ...[...sources, ...templates, ...papers].filter((item) => done.has(named([item])[0])).flatMap(pathsOf)])].sort();
      all[key].attempted = [...new Set([...all[key].attempted, ...wrote.flatMap(pathsOf).filter((path) => !isManifest(path))])].sort();
      writeFileSync(designerFile, JSON.stringify(all));
      const readback = results.length === total && results.every(good) ? 'match' : results.some((item) => item.status === 'failed') ? 'failed' : 'differs';
      event({ id, phase: 'end', tool: 'designer_publish', server: tier, origin: target.origin, code, readback,
        published: results.filter((item) => item.status === 'published').length, same: results.filter((item) => item.status === 'same').length,
        failed: results.filter((item) => item.status === 'failed').length });
    }
    const readback = results.length === total && results.every((item) => item.status === 'same' || (item.status === 'published' && item.readback === 'match'));
    return JSON.parse(cut(JSON.stringify({ server: tier, source: from, code, readback: readback ? 'match' : 'not proved', results,
      ...(results.length < total ? { notAttempted: [...widgets, ...processes, ...documents].slice(results.length) } : {}),
      note: 'Rollback: each result names the version before; restore it in the Designer\'s history. After the last write call verify_transfer.' })));
  }

  /**
   * Whether the target now holds the transferred files exactly as the source does: a fresh export of the target, compared by
   * this program with the source's export of this run (both as the packer gives them back). `paths` are the files or folders
   * of the Solution the packet transfers; every file that differs from what the target held before this run's first deploy,
   * also one that is gone, is added to them. A match is recorded as
   * the run's proof (`readback`), which no text of the worker can make.
   */
  async function verifyTransfer({ server: tier, source: from, code, paths }) {
    if (!['test', 'prod'].includes(tier)) throw refusal('server is test or prod.');
    if (!['dev2', 'test', 'prod'].includes(from) || from === tier) throw refusal('source is another server: dev2, test or prod.');
    if (!CODE.test(code ?? '')) throw refusal('code is a Solution code: letters, digits and _.');
    if (deploying || designing) throw refusal('A deploy or designer_publish is running: call verify_transfer after it ends.');
    verifying += 1;
    try { return await verifyOnce({ server: tier, source: from, code, paths }); } finally { verifying -= 1; }
  }

  async function verifyOnce({ server: tier, source: from, code, paths }) {
    const exported = readExports()[`${from}:${code}`];
    const target = server(tier), origin = exported?.files;
    if (!origin) throw refusal(`Export ${code} from ${from} with export_solution first: it is compared with that export.`);
    const sent = readDeploys()[`${tier}:${code}`] ?? null;
    const id = started({ tool: 'verify_transfer', server: tier, origin: target.origin, code });
    const out = join(state, `unpack-${randomBytes(6).toString('hex')}`);
    let run = null, readback = 'failed', checked = 0;
    try {
      mkdirSync(out, { recursive: true });
      run = await packer(['export', 'solution', `--code=${code}`, `--out=${out}`, '--allow-deps', '--dts=false'],
        { [packerSettings.hostEnv]: target.origin, [packerSettings.tokenEnv]: target.token });
      secure(out);
      const back = run.code === 0 ? await roundTrip(out, (folder) => { const hashes = treeHashes(folder); return { hashes, semantic: semanticHashes(folder, Object.keys(hashes)) }; }) : null;
      const now = back?.hashes ?? null;
      if (!now) return { server: tier, source: from, code, matches: false, reason: 'The fresh export of the target could not be read.', exitCode: run.code, output: tail(run.output) };
      const wanted = paths.map((path) => path.replaceAll('\\', '/').replace(/^\.?\//, '').replace(/\/+$/, ''));
      const within = (path, root) => path === root || path.startsWith(`${root}/`);
      const all = [...new Set([...Object.keys(origin), ...Object.keys(now)])];
      const unknown = wanted.filter((root) => !all.some((path) => within(path, root)));
      const asked = all.filter((path) => wanted.some((root) => within(path, root)));
      // What designer_publish wrote is compared as the Designer leaves it (semanticHashes): each server compiles its own
      // scripts, numbers its own versions and keeps its own history marks.
      const design = readDesigner()[`${tier}:${code}`] ?? null;
      const designed = new Set(design?.paths ?? []);
      // The baselines this run's writes froze, each before its first write: one that is missing leaves the run unmeasured.
      const bases = [...(sent ? [sent.before] : []), ...(design ? [design.before] : [])];
      const before = bases.length && bases.every(Boolean) ? bases[0] : null;
      // What designer_publish wrote is always checked; the manifest only when asked or changed, as for a deploy.
      const written = [...new Set([...asked, ...[...designed].filter((path) => !isManifest(path)), ...(design?.attempted ?? []), ...(before ? differing(now, before) : [])])];
      // Each task form of a checked process is checked with it, as the Designer leaves it: a pin names a version by number,
      // and the number alone does not say that the form there is the source's.
      const formPaths = new Set(written.filter((path) => /^processor\/entities\/[^/]+\/template\/[^/]+\.json$/.test(path) && now[path]).flatMap((path) => {
        let template = null;
        try { template = JSON.parse(readFileSync(join(out, ...path.split('/')), 'utf8').replace(/^\uFEFF/, '')); } catch { return []; }
        const namespace = path.split('/')[2];
        return (Array.isArray(template?.forms) ? template.forms : []).filter((form) => form?.widget?.deleted !== true && typeof form?.code === 'string')
          .flatMap((form) => widgetPaths({ namespace, code: form.code }));
      }));
      const semantic = new Set([...designed, ...formPaths]);
      const same = (path) => now[path] === origin[path] || (semantic.has(path) && Boolean(back.semantic[path]) && back.semantic[path] === exported.semantic?.[path]);
      const files = [...new Set([...written, ...formPaths])].filter((path) => now[path] || origin[path]).sort();
      checked = files.length;
      const unlike = files.filter((path) => !same(path) && !(isManifest(path) && now[path] && now[path] === sent?.files[path]));
      const lost = sent ? Object.keys(sent.files).filter((path) => now[path] !== sent.files[path] && !designed.has(path)).sort() : [];
      const others = differing(now, origin).filter((path) => !files.includes(path) && !same(path));
      // Without the target's export before the first write nobody can say what the writes changed, so nothing is proved.
      const unmeasured = bases.length > 0 && !before;
      // On the Solution's author an imported process keeps the source's form version numbers, which there name other
      // forms (wiki package 164): every checked process must pin each form to the version the target publishes. An export
      // numbers every widget 1, so the target's Designer is asked; also when the export says nothing of its author.
      let locked = null;
      try { locked = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8').replace(/^\uFEFF/, '')); locked = locked?.settings?.locked ?? locked?.solution?.settings?.locked ?? null; } catch { locked = null; }
      const checkedTemplates = files.filter((path) => /^processor\/entities\/[^/]+\/template\/[^/]+\.json$/.test(path) && now[path])
        .map((path) => ({ namespace: path.split('/')[2], code: path.split('/').at(-1).replace(/\.json$/, '') }));
      let pins = [];
      if (locked !== true && checkedTemplates.length) {
        const email = env[`ELMA_${target.name}_ADMIN_EMAIL`], password = env[`ELMA_${target.name}_ADMIN_PASSWORD`];
        if (typeof email !== 'string' || !email || typeof password !== 'string' || !password) pins = [`no ${target.name} administrator sign-in in this run, so the form versions of ${checkedTemplates.length} process(es) were not checked`];
        else {
          let session = null;
          try { session = await designerSession({ origin: target.origin, email, password, fetchImpl }); pins = await pinProblems(session, checkedTemplates); }
          catch (error) { pins = [`the form versions could not be checked: ${error?.refusal ? error.message : String(error?.message ?? error).slice(0, 200)}`]; }
          finally { await session?.close().catch(() => null); }
        }
      }
      const matches = files.length > 0 && !unlike.length && !unknown.length && !lost.length && !unmeasured && !pins.length;
      readback = matches ? 'match' : 'differs';
      const name = (list) => ({ count: list.length, files: list.slice(0, MAX_NAMED) });
      return { server: tier, source: from, code, matches, checked: name(files), differsFromSource: name(unlike), notAsDeployed: name(lost), unknownPaths: unknown,
        ...(unmeasured ? { reason: `${tier} was not exported before this run's first deploy or designer_publish, so what they changed is unknown. This stays so for the run: report it.` } : {}),
        ...(pins.length ? { formVersions: { count: pins.length, problems: pins.slice(0, MAX_NAMED), note: 'A process pins a form to a version the target does not publish: publish the process with designer_publish.' } } : {}),
        otherDifferences: { ...name(others), note: 'Not transferred: name in the report any of these the packet asked for.' } };
    } finally {
      rmSync(out, { recursive: true, force: true });
      event({ id, phase: 'end', tool: 'verify_transfer', server: tier, origin: target.origin, code, exitCode: run?.code ?? null, readback, files: checked });
    }
  }

  return { export_solution: exportSolution, unpack, pack, list_files: listFiles, read_file: readFile, write_file: writeFile, copy, compare, deploy,
    designer_publish: designerPublish, verify_transfer: verifyTransfer, cut };
}

/**
 * The run's export and deploy calls for the journal: one entry per call, from its end record, or `interrupted` when only
 * its start was written (the run was stopped while the child ran). Only known fields, each checked; never a value.
 */
export function readDeployEvents(runDir) {
  let text = '';
  try { text = readFileSync(join(runDir, 'deploy-state', 'events.jsonl'), 'utf8'); } catch { return []; }
  const calls = new Map();
  let anonymous = 0;
  for (const line of text.split('\n').filter(Boolean)) {
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    if (!['export_solution', 'deploy', 'designer_publish', 'verify_transfer'].includes(item?.tool) || !['start', 'end'].includes(item.phase)) continue;
    const key = typeof item.id === 'string' && /^[a-f0-9]{16}$/.test(item.id) ? item.id : `anonymous-${anonymous++}`;
    if (item.phase === 'start' && calls.has(key)) continue;
    calls.set(key, { ...item, interrupted: item.phase === 'start' });
  }
  return [...calls.values()].map((item) => ({ ...(/^[a-f0-9]{16}$/.test(item.id ?? '') ? { id: item.id } : {}), tool: item.tool, server: ['dev2', 'test', 'prod'].includes(item.server) ? item.server : null,
    origin: hostOrigin(item.origin ?? '') ?? null, code: CODE.test(item.code ?? '') ? item.code : null,
    exitCode: Number.isInteger(item.exitCode) ? item.exitCode : null, ...(item.interrupted ? { interrupted: true } : {}),
    ...(item.tool === 'deploy' ? { archiveSha256: /^[a-f0-9]{64}$/.test(item.archiveSha256 ?? '') ? item.archiveSha256 : null,
      commit: /^[a-f0-9]{40}$/.test(item.commit ?? '') ? item.commit : null, refused: item.refused === true } : {}),
    ...(item.tool === 'verify_transfer' ? { readback: ['match', 'differs'].includes(item.readback) ? item.readback : 'failed', files: Number.isSafeInteger(item.files) ? item.files : 0 } : {}),
    ...(item.tool === 'designer_publish' ? { readback: ['match', 'differs'].includes(item.readback) ? item.readback : 'failed',
      ...Object.fromEntries(['published', 'same', 'failed'].map((key) => [key, Number.isSafeInteger(item[key]) ? item[key] : 0])) } : {}),
    at: String(item.at ?? '').slice(0, 40) }));
}

/**
 * Whether a run's calls prove its transfer without a second worker (web.review "readback"): for every Solution the
 * latest deploy or designer_publish succeeded and the last call on it is a verify_transfer that matched;
 * every write went to TEST, none was cut short, and no refused deploy left its Solution unnamed. Returns the proofs
 * `[{ code, files, at }]`, or null. Calls in the order they were recorded.
 */
export function readbackProof(events) {
  const calls = (events ?? []).filter((item) => item.tool !== 'export_solution');
  if (!calls.length || calls.some((item) => item.server !== 'test' || item.interrupted || !item.code)) return null;
  const last = new Map(), imported = new Set();
  for (const item of calls) {
    if (item.tool === 'deploy') {
      if (!item.refused && item.exitCode === 0) imported.add(item.code);
      else imported.delete(item.code);
    }
    // A Designer publication read back equal is a write like a deploy that succeeded; one that failed or differs is not.
    if (item.tool === 'designer_publish') {
      if (item.readback === 'match' && !item.interrupted) imported.add(item.code);
      else imported.delete(item.code);
    }
    last.delete(item.code);
    last.set(item.code, item);
  }
  const proofs = [...last.values()];
  return proofs.every((item) => item.tool === 'verify_transfer' && item.readback === 'match' && item.files > 0 && imported.has(item.code))
    ? proofs.map((item) => ({ code: item.code, files: item.files, at: item.at })) : null;
}

/**
 * After the journal took the events: marks them journaled, and removes everything of the run that holds a real solution
 * token (hidden tokens, packed archives, staged and unpacked copies). Best effort.
 */
export function finishDeployTool(runDir) {
  const state = join(runDir, 'deploy-state');
  try { renameSync(join(state, 'events.jsonl'), join(state, 'events.journaled.jsonl')); } catch { /* none */ }
  let names = [];
  try { names = readdirSync(state); } catch { return; }
  for (const name of names) {
    if (/^(solution-tokens\.json|archives|stage-.*|deploy-.*|unpack-.*|roundtrip-.*|unreadable-.*)$/.test(name)) rmSync(join(state, name), { recursive: true, force: true });
  }
}

const DESCRIPTIONS = {
  export_solution: 'Export a Solution read-only from a declared server (dev2, test or prod) into a new folder of the scratch folder. Nothing is written on the server.',
  unpack: 'Unpack an archive this run packed (by its name) into a new folder of the scratch folder.',
  pack: 'Pack a folder of the scratch folder into a new archive, named like target.e365 (no folders); returns its sha256. Archives are kept outside the scratch folder.',
  list_files: 'List the files and folders under a folder of the scratch folder.',
  read_file: 'Read a text file of the scratch folder (up to 100000 characters per call; use offset for more).',
  write_file: 'Write a text file of the scratch folder, replacing it.',
  copy: 'Copy a file or folder of the scratch folder to another place in it, replacing what is there.',
  compare: 'Compare two folders (names of the changed files and of those only in one) or two text files (changed lines) of the scratch folder. Use it instead of reading both.',
  deploy: 'Import an archive this run packed (by its name) into the test or prod server through the platform\'s own `elma-dev deploy`, which proves the server and takes a rollback snapshot first. Every call is recorded.',
  designer_publish: 'Publish forms, screens and process templates of this run\'s export of the source server on the test or prod server the way the Designer does, signed in as its administrator: for a Solution the target holds as its author (settings.locked: false), where the import refuses or skips a changed form and an imported process keeps the source\'s form version numbers. Widgets (namespace/code) are compiled on the target, locked, published and read back; then each process is saved as a draft and published, as the Designer does (the target builds the code a process runs only from a draft, also when the source already equals the target\'s), with every form pinned to the version the target holds, after its forms were checked to equal the source\'s. A process the target does not hold yet comes by deploy first. documents are document templates (the file names under templates/entities/<namespace>/ of the source export): each is checked before the first write, replaced with its file and variable types right after the processes, read back, and put back when one fails; one changed by hand on the target is refused, unless settledDocuments names it, which you do only when the packet says that change may be replaced. Every call is recorded.',
  verify_transfer: 'After the transfer: take a fresh export of the test or prod server and compare the given files or folders of the Solution, and everything this run deployed, with this run\'s export of the source server. Call it last, once per Solution.',
};

async function serve(configFile) {
  const { McpServer } = await import('@modelcontextprotocol/server');
  const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
  const z = await import('zod/v4');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  const rel = z.string().min(1).max(400);
  const schemas = {
    export_solution: z.strictObject({ server: z.enum(['dev2', 'test', 'prod']), code: z.string().regex(CODE), dir: rel }),
    unpack: z.strictObject({ archive: rel, dir: rel }),
    pack: z.strictObject({ dir: rel, archive: rel }),
    list_files: z.strictObject({ dir: rel.optional() }),
    read_file: z.strictObject({ path: rel, offset: z.number().int().min(0).optional(), length: z.number().int().min(1).max(MAX_READ).optional() }),
    write_file: z.strictObject({ path: rel, content: z.string() }),
    copy: z.strictObject({ from: rel, to: rel }),
    compare: z.strictObject({ a: rel, b: rel }),
    deploy: z.strictObject({ server: z.enum(['test', 'prod']), archive: rel }),
    designer_publish: z.strictObject({ server: z.enum(['test', 'prod']), source: z.enum(['dev2', 'test']), code: z.string().regex(CODE), dir: rel,
      widgets: z.array(z.string().min(3).max(200)).max(100).optional(), processes: z.array(z.string().min(3).max(200)).max(50).optional(),
      documents: z.array(z.string().uuid()).max(50).optional(), settledDocuments: z.array(z.string().uuid()).max(50).optional(), comment: z.string().min(1).max(500) }),
    verify_transfer: z.strictObject({ server: z.enum(['test', 'prod']), source: z.enum(['dev2', 'test', 'prod']), code: z.string().regex(CODE), paths: z.array(rel).min(1).max(200) }),
  };
  const create = () => {
    const tools = createDeployTools(config);
    const server = new McpServer({ name: 'aiworks-deploy', version: '1.0.0' }, { capabilities: { tools: {} } });
    for (const name of DEPLOY_TOOLS) {
      server.registerTool(name, { description: DESCRIPTIONS[name], inputSchema: schemas[name],
        annotations: { readOnlyHint: ['list_files', 'read_file', 'compare', 'verify_transfer'].includes(name), destructiveHint: ['deploy', 'designer_publish'].includes(name), openWorldHint: ['export_solution', 'deploy', 'designer_publish', 'verify_transfer'].includes(name) } },
      async (args) => {
        try { return { content: [{ type: 'text', text: JSON.stringify(await tools[name](args)) }] }; }
        catch (error) {
          // A refusal names what is wrong; any other error is cut of values like every output.
          const message = tools.cut(error?.refusal ? error.message : `${name} failed: ${String(error?.message ?? error)}`);
          return { isError: true, content: [{ type: 'text', text: message.slice(0, 2000) }] };
        }
      });
    }
    return server;
  };
  serveStdio(create);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await serve(process.argv[2]);
