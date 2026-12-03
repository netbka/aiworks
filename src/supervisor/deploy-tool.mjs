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

export const DEPLOY_SERVER = 'aiworks_deploy';
export const DEPLOY_TOOLS = ['export_solution', 'unpack', 'pack', 'list_files', 'read_file', 'write_file', 'copy', 'deploy'];
const SCRIPT = fileURLToPath(import.meta.url);
const CODE = /^[A-Za-z0-9_]{1,64}$/;
const TOKEN_MARK = /^\[solution-token:([a-f0-9]{16})\]$/;
const MAX_READ = 100_000;
const MAX_WRITE = 8 * 1024 * 1024;
const MAX_LIST = 5000;
const OUTPUT_TAIL = 6000;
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
    `export_solution exports a Solution read-only from ${sources.length ? sources.join(', ') : 'no declared server'}; unpack and pack convert between a folder and a .e365 archive; list_files, read_file, write_file and copy change files of the scratch folder; ` +
    `deploy imports a packed archive into ${targets.length ? targets.join(' or ') : 'no declared server'} through the platform's own "elma-dev deploy", which proves the server and takes a rollback snapshot before it writes. ` +
    'Take a fresh export of the target\'s Solution, replace in it only the objects the packet changes (taken from a fresh export of the source server), pack it and deploy that archive. ' +
    'The tools hold the server credentials; you never see or need them. Every export and deploy is recorded. In the report name each deploy: server, Solution, archive sha256, exit code and the command\'s result lines. ' +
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
  writeFileSync(file, JSON.stringify({ ...settings, scratch, state, runId, home, node: process.execPath }, null, 2));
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
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ended */ } }, timeoutMs);
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const done = (code) => { if (settled) return; settled = true; clearTimeout(timer); resolvePromise({ code, output }); };
    child.on('error', () => done(null));
    child.on('close', (code) => done(code));
  });
}

/**
 * The deploy tools of one run. `config` is the run's deploy-tool.json; `env` the server's inherited environment (the
 * implementer's, with the resolved deploy values). Each tool returns plain data, its text already cut of every value.
 */
export function createDeployTools(config, env = process.env) {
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

  // Moves a package's solution token out of the scratch folder (into the state folder), leaving a marker.
  const hideToken = (dir) => {
    const manifest = join(dir, 'package.json');
    if (!existsSync(manifest)) return;
    let data;
    try { data = JSON.parse(readFileSync(manifest, 'utf8')); } catch { return; }
    const token = data?.solution?.token;
    if (typeof token !== 'string' || !token || TOKEN_MARK.test(token)) return;
    const id = createHash('sha256').update(token).digest('hex').slice(0, 16);
    writeFileSync(tokensFile, JSON.stringify({ ...readTokens(), [id]: token }));
    data.solution.token = `[solution-token:${id}]`;
    writeFileSync(manifest, JSON.stringify(data, null, 1));
  };
  // A copy of `dir` outside the scratch folder with its solution token restored, for the packer.
  const staged = (dir) => {
    const copy = join(state, `stage-${randomBytes(6).toString('hex')}`);
    cpSync(dir, copy, { recursive: true });
    const manifest = join(copy, 'package.json');
    if (existsSync(manifest)) {
      const data = JSON.parse(readFileSync(manifest, 'utf8'));
      const id = TOKEN_MARK.exec(data?.solution?.token ?? '')?.[1];
      if (id) {
        const token = readTokens()[id];
        if (!token) { rmSync(copy, { recursive: true, force: true }); throw refusal('The package names a solution token this run did not export.'); }
        data.solution.token = token;
        writeFileSync(manifest, JSON.stringify(data, null, 1));
      }
    }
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
  const archivePath = (rel) => {
    if (!/\.e365$/i.test(rel ?? '')) throw refusal('An archive path ends in .e365.');
    return confined(scratch, rel);
  };

  async function exportSolution({ server: tier, code, dir }) {
    if (!['dev2', 'test', 'prod'].includes(tier)) throw refusal('server is dev2, test or prod.');
    if (!CODE.test(code ?? '')) throw refusal('code is a Solution code: letters, digits and _.');
    const source = server(tier);
    const out = newDir(dir);
    // Read-only: the packer's export only. Its host and token reach this child alone, by its own variables.
    const run = await packer(['export', 'solution', `--code=${code}`, `--out=${out}`, '--allow-deps', '--dts=false'],
      { [packerSettings.hostEnv]: source.origin, [packerSettings.tokenEnv]: source.token });
    if (run.code === 0) hideToken(out);
    event({ tool: 'export_solution', server: tier, origin: source.origin, code, exitCode: run.code });
    return { server: tier, code, dir, exitCode: run.code, output: tail(run.output) };
  }

  async function unpack({ archive, dir }) {
    const source = archivePath(archive);
    if (!existsSync(source) || !statSync(source).isFile()) throw refusal(`${archive} is not a file.`);
    const out = newDir(dir);
    const run = await packer(['unpack', `--src=${source}`, `--out=${out}`]);
    if (run.code === 0) { walk(out); hideToken(out); }
    return { archive, dir, exitCode: run.code, output: tail(run.output) };
  }

  async function pack({ dir, archive }) {
    const source = confined(scratch, dir);
    if (!existsSync(source) || !statSync(source).isDirectory()) throw refusal(`${dir} is not a folder.`);
    walk(source);
    const out = archivePath(archive);
    if (existsSync(out)) throw refusal(`${archive} already exists.`);
    mkdirSync(dirname(out), { recursive: true });
    const copy = staged(source);
    try {
      const run = await packer(['pack', `--src=${copy}`, `--out=${out}`]);
      return { dir, archive, exitCode: run.code, sha256: run.code === 0 && existsSync(out) ? sha256File(out) : null, output: tail(run.output) };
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

  const git = (args) => spawnSync('git', ['-C', elmaWorktree, ...args], { encoding: 'utf8', windowsHide: true, timeout: 120_000,
    env: baseEnv(env, packerSettings) });

  // One deploy at a time in the platform worktree, across runs: an exclusive lock file holding the owner's pid.
  function lock() {
    const dir = join(elmaWorktree, '.local');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'aiworks-deploy.lock');
    for (let attempt = 0; attempt < 2; attempt++) {
      try { const fd = openSync(file, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd); return () => rmSync(file, { force: true }); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const pid = Number(readFileSync(file, 'utf8'));
        let alive = false;
        try { process.kill(pid, 0); alive = Number.isInteger(pid) && pid > 0; } catch { alive = false; }
        if (alive) throw refusal('Another deploy is running in the platform worktree; try again later.');
        rmSync(file, { force: true });
      }
    }
    throw refusal('The platform worktree deploy lock could not be taken.');
  }

  async function deploy({ server: tier, archive }) {
    let target = null, sha256 = null, solution = null, commit = null, code = null, run = null, refused = true;
    try {
      if (!['test', 'prod'].includes(tier)) throw refusal('server is test or prod.');
      target = server(tier);
      // PROD only under #66's conditions: the runner sets DEPLOY_ALLOW_PROD=true in this run's environment, never otherwise.
      const prod = tier === 'prod';
      if (prod && env[ALLOW_PROD] !== 'true') throw refusal('PROD deploy is not allowed in this run (DEPLOY_ALLOW_PROD is not set for it).');
      const source = archivePath(archive);
      if (!existsSync(source) || !statSync(source).isFile()) throw refusal(`${archive} is not a file.`);
      const cli = join(elmaWorktree, 'elma-development', 'bin', 'elma-dev.mjs');
      if (!existsSync(cli)) throw refusal('The deploy tool is not set up on this host (elma-dev not found in deployTool.elmaWorktree).');
      // The worktree holds no credentials of its own: elma-dev would read a missing name from its .env.
      if (existsSync(join(elmaWorktree, '.env'))) throw refusal('The platform worktree has a .env file; the operator must remove it.');
      const release = lock();
      const work = join(state, `deploy-${randomBytes(6).toString('hex')}`);
      try {
        const status = git(['status', '--porcelain']);
        if (status.status !== 0 || status.stdout.trim()) throw refusal('The platform worktree is not clean; the operator must restore it.');
        // The archive is copied out of the scratch folder first, so the recorded sha256 is exactly what is imported.
        mkdirSync(work, { recursive: true });
        const copied = join(work, 'package.e365'), unpacked = join(work, 'package');
        cpSync(source, copied);
        sha256 = sha256File(copied);
        const opened = await packer(['unpack', `--src=${copied}`, `--out=${unpacked}`]);
        if (opened.code !== 0) throw refusal(`The archive could not be unpacked: ${tail(opened.output)}`);
        walk(unpacked);
        let manifest;
        try { manifest = JSON.parse(readFileSync(join(unpacked, 'package.json'), 'utf8')); } catch { manifest = null; }
        solution = manifest?.solution?.code ?? manifest?.code ?? null;
        if (!CODE.test(solution ?? '')) { solution = null; throw refusal('The archive has no Solution code in its package.json.'); }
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
          // Only this call's own changes are discarded: the tree was clean before it.
          git(['reset', '-q', '--hard', 'HEAD']);
          git(['clean', '-q', '-fd', '--', rel]);
          throw error;
        }
        commit = git(['rev-parse', 'HEAD']).stdout.trim();
        // The child gets this tier's names only, its host, the task id, the packer, and the PROD permit only for PROD.
        const tierEnv = Object.fromEntries(TIER_NAMES.map((name) => `ELMA_${target.name}_${name}`).filter((key) => typeof env[key] === 'string')
          .map((key) => [key, env[key]]));
        const childEnv = { ...baseEnv(env, packerSettings), ...(home ? { USERPROFILE: home, HOME: home } : {}), ELMA_TASK_ID: elmaTaskId,
          ...(packerSettings.pathEnv && packerSettings.command.length === 1 ? { [packerSettings.pathEnv]: packerSettings.command[0] } : {}), ...tierEnv, [`ELMA_${target.name}_HOST`]: target.origin,
          [ALLOW_PROD]: prod ? 'true' : 'false' };
        refused = false;
        run = await runChild([node, cli, 'deploy', tier, solution], { cwd: elmaWorktree, env: childEnv, timeoutMs: 45 * 60_000 });
        code = run.code;
      } finally {
        rmSync(work, { recursive: true, force: true });
        release();
      }
    } finally {
      // Every call, refused or run: no value, only what identifies it.
      event({ tool: 'deploy', server: ['test', 'prod'].includes(tier) ? tier : null, origin: target?.origin ?? null, code: solution,
        archiveSha256: sha256, commit, exitCode: code, refused });
    }
    return { server: tier, solution, archiveSha256: sha256, commit, exitCode: code, output: tail(run.output) };
  }

  return { export_solution: exportSolution, unpack, pack, list_files: listFiles, read_file: readFile, write_file: writeFile, copy, deploy, cut };
}

/** The run's export and deploy calls for the journal, once: the file is renamed when read, and hidden tokens removed. */
export function takeDeployEvents(runDir) {
  const state = join(runDir, 'deploy-state');
  rmSync(join(state, 'solution-tokens.json'), { force: true });
  const file = join(state, 'events.jsonl');
  let text = '';
  try { text = readFileSync(file, 'utf8'); renameSync(file, join(state, 'events.journaled.jsonl')); } catch { return []; }
  const events = [];
  for (const line of text.split('\n').filter(Boolean)) {
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    if (!['export_solution', 'deploy'].includes(item?.tool)) continue;
    events.push({ tool: item.tool, server: ['dev2', 'test', 'prod'].includes(item.server) ? item.server : null, origin: hostOrigin(item.origin ?? '') ?? null,
      code: CODE.test(item.code ?? '') ? item.code : null, exitCode: Number.isInteger(item.exitCode) ? item.exitCode : null,
      ...(item.tool === 'deploy' ? { archiveSha256: /^[a-f0-9]{64}$/.test(item.archiveSha256 ?? '') ? item.archiveSha256 : null,
        commit: /^[a-f0-9]{40}$/.test(item.commit ?? '') ? item.commit : null, refused: item.refused === true } : {}), at: String(item.at ?? '').slice(0, 40) });
  }
  return events;
}

const DESCRIPTIONS = {
  export_solution: 'Export a Solution read-only from a declared server (dev2, test or prod) into a new folder of the scratch folder. Nothing is written on the server.',
  unpack: 'Unpack a .e365 package archive of the scratch folder into a new folder of the scratch folder.',
  pack: 'Pack a folder of the scratch folder into a new .e365 archive in the scratch folder; returns its sha256.',
  list_files: 'List the files and folders under a folder of the scratch folder.',
  read_file: 'Read a text file of the scratch folder (up to 100000 characters per call; use offset for more).',
  write_file: 'Write a text file of the scratch folder, replacing it.',
  copy: 'Copy a file or folder of the scratch folder to another place in it, replacing what is there.',
  deploy: 'Import a packed .e365 archive of the scratch folder into the test or prod server through the platform\'s own `elma-dev deploy`, which proves the server and takes a rollback snapshot first. Every call is recorded.',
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
    deploy: z.strictObject({ server: z.enum(['test', 'prod']), archive: rel }),
  };
  const create = () => {
    const tools = createDeployTools(config);
    const server = new McpServer({ name: 'aiworks-deploy', version: '1.0.0' }, { capabilities: { tools: {} } });
    for (const name of DEPLOY_TOOLS) {
      server.registerTool(name, { description: DESCRIPTIONS[name], inputSchema: schemas[name],
        annotations: { readOnlyHint: ['list_files', 'read_file'].includes(name), destructiveHint: name === 'deploy', openWorldHint: ['export_solution', 'deploy'].includes(name) } },
      async (args) => {
        try { return { content: [{ type: 'text', text: JSON.stringify(await tools[name](args)) }] }; }
        catch (error) {
          // A refusal names what is wrong; any other error is cut of values like every output.
          const message = error?.refusal ? error.message : `${name} failed: ${String(error?.message ?? error).slice(0, 300)}`;
          return { isError: true, content: [{ type: 'text', text: tools.cut(message) }] };
        }
      });
    }
    return server;
  };
  serveStdio(create);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await serve(process.argv[2]);
