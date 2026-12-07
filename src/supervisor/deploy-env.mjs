// Deploy environment of a web build task (aiworks#64, docs/SUPERVISOR.md section 11, build mode). A build task may declare
// `web.deployEnv`, Infisical (token-store) references by environment variable name, so that its implementer run can call
// a platform deploy command that reads them. The declaration, packet, prompt, spec.json, journal and logs carry the
// references and the names only. The runner (runner.mjs) resolves the values from `browserLogin.credentialStore`
// just before the implementer starts, puts them into that run's process environment only, and cuts them from every
// file of the run once it ends. The verifier never gets them.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { tokenStoreFrom, validTokenRef } from './token-store.mjs';

/**
 * The only names a task may declare: sign-in, API token and its issuing host, and SSH of a TEST or PROD server. DEV2 is
 * a source to export from only (deploy-tool.mjs), so it may name its API token and issuing host and nothing else.
 */
export const DEPLOY_ENV_KEY = /^ELMA_(TEST|PROD|DEV2)_(ADMIN_EMAIL|ADMIN_PASSWORD|TOKEN|CREDENTIAL_HOST|SSH_LOGIN|SSH_PASS)$/;
const EXPORT_ONLY = /^ELMA_DEV2_(TOKEN|CREDENTIAL_HOST)$/;
export const ALLOW_PROD = 'DEPLOY_ALLOW_PROD';
/** Every name the deploy command reads. No worker inherits one of them from the supervisor's own environment. */
export const deployEnvName = (key) => DEPLOY_ENV_KEY.test(key) || key === ALLOW_PROD;
// A value shorter than this cannot be cut from a run's output without also cutting ordinary text or JSON words (true,
// null, a short number), so it is refused.
const MIN_VALUE = 8;

const plainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const tierOf = (key) => DEPLOY_ENV_KEY.exec(key)[1];

/** Why a task's `web` carries an invalid deploy environment, or null. Shape only: no registry, no value is read. */
export function deployEnvProblem(web) {
  if (web?.deployEnv === undefined && web?.allowProd === undefined) return null;
  if (web.mode !== 'build') return 'deployEnv and allowProd are allowed only with mode build';
  const env = web.deployEnv;
  if (!plainObject(env) || !Object.keys(env).length) return 'deployEnv must be an object of { NAME: reference }';
  const keys = Object.keys(env);
  const bad = keys.find((key) => !DEPLOY_ENV_KEY.test(key) || key.startsWith('ELMA_DEV2_') && !EXPORT_ONLY.test(key));
  if (bad !== undefined) return `deployEnv names ${JSON.stringify(bad.slice(0, 80))}, which is not ELMA_TEST_* or ELMA_PROD_* of ADMIN_EMAIL, ADMIN_PASSWORD, TOKEN, CREDENTIAL_HOST, SSH_LOGIN or SSH_PASS, nor ELMA_DEV2_TOKEN or ELMA_DEV2_CREDENTIAL_HOST`;
  const ref = keys.find((key) => !validTokenRef(env[key]));
  if (ref !== undefined) return `deployEnv.${ref} must be a credential reference (letters, digits, . _ - joined by / or :), never a value`;
  // The issuing host is how a run proves which server the other values belong to (resolveDeployEnv), so it is required.
  const tier = [...new Set(keys.map(tierOf))].find((name) => !keys.includes(`ELMA_${name}_CREDENTIAL_HOST`));
  if (tier) return `deployEnv names ELMA_${tier}_* without ELMA_${tier}_CREDENTIAL_HOST`;
  if (web.allowProd !== undefined && (web.allowProd !== true || !keys.includes('ELMA_PROD_CREDENTIAL_HOST'))) {
    return 'allowProd must be true, with deployEnv naming ELMA_PROD_CREDENTIAL_HOST';
  }
  return null;
}

/**
 * What spec.json carries for a run's deploy environment: references, the store, the origins its hosts must be in and
 * whether PROD may be written. Null when the run gets none: no declaration, not the implementer, or a publication
 * repair (it corrects report text only). `origins` are the task's page origins the registry lists in buildOrigins;
 * `prod` holds only when the task declares allowProd, the campaign's target environment is "prod" (its scope) and the
 * project's registry entry grants PROD deploys (`prodGranted`, web.deployProd: true).
 */
export function deployEnvSpec({ web, kind, publicationRepair = false, buildOrigins, environment, prodGranted = false, credentialStore, sessionId }) {
  if (!web?.deployEnv || kind !== 'implement' || publicationRepair) return null;
  const listed = new Set(buildOrigins ?? []);
  const origins = [...new Set(web.urls.map((url) => new URL(url).origin))].filter((origin) => listed.has(origin));
  return { refs: { ...web.deployEnv }, origins, prod: web.allowProd === true && environment === 'prod' && prodGranted === true,
    credentialStore: credentialStore ?? { kind: 'windows' }, sessionId };
}

/** The names a run's environment will hold, for the implementer prompt. Names only. */
export const deployEnvNames = (spec) => [...Object.keys(spec.refs).sort(), ...(spec.prod ? [`${ALLOW_PROD}=true`] : [])];

const refused = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });

/** The host that issued the API token, as an origin: a URL, or a bare host[:port] read as HTTPS. Null when invalid. */
export function hostOrigin(value) {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    return url.origin;
  } catch { return null; }
}

/**
 * Resolves `spec` (deployEnvSpec) through `store` ({ get(ref) }). Returns { env, secrets }: `env` holds the declared
 * names, plus DEPLOY_ALLOW_PROD=true only when spec.prod and the PROD host is one of spec.origins; `secrets` every value
 * to cut from the run's files (the CREDENTIAL_HOST origins excepted: they are declared pages). Throws, naming a key and never a value, when a reference does not resolve
 * (WEB_DEPLOY_ENV_UNRESOLVED) or a tier's CREDENTIAL_HOST is not one of the allowed origins
 * (WEB_DEPLOY_ENV_ORIGIN_NOT_ALLOWED).
 */
export function resolveDeployEnv(spec, store) {
  const env = {};
  for (const [key, ref] of Object.entries(spec.refs)) {
    if (!DEPLOY_ENV_KEY.test(key) || !validTokenRef(ref)) throw refused('WEB_DEPLOY_ENV_INVALID', `${key} is not a declared deploy name`);
    let value;
    try { value = store.get(ref); } catch { value = null; }
    if (typeof value !== 'string' || value.length < MIN_VALUE || /[\0\r\n]/.test(value)) {
      throw refused('WEB_DEPLOY_ENV_UNRESOLVED', `${key} does not resolve to a usable value in the credential store`);
    }
    env[key] = value;
  }
  for (const tier of new Set(Object.keys(env).map(tierOf))) {
    const origin = hostOrigin(env[`ELMA_${tier}_CREDENTIAL_HOST`] ?? '');
    if (!origin || !spec.origins.includes(origin)) {
      throw refused('WEB_DEPLOY_ENV_ORIGIN_NOT_ALLOWED', `ELMA_${tier}_CREDENTIAL_HOST is not one of the task's pages listed in web.buildOrigins`);
    }
  }
  if (spec.prod === true && env.ELMA_PROD_CREDENTIAL_HOST) env[ALLOW_PROD] = 'true';
  return { env, secrets: secretsOf(env) };
}

// The issuing host is one of the task's declared pages, already in its scope and report; every other value is cut, raw and
// JSON-escaped (once and twice: a transcript may hold a tool result's JSON inside a JSON line), longest first.
export const secretsOf = (env) => [...new Set(Object.entries(env).filter(([key]) => DEPLOY_ENV_KEY.test(key) && !key.endsWith('_CREDENTIAL_HOST'))
  .flatMap(([, value]) => { const once = JSON.stringify(value).slice(1, -1); return [value, once, JSON.stringify(once).slice(1, -1)]; }))]
  .sort((a, b) => b.length - a.length);

/** `buffer` with every secret cut, or null when none occurs. Works on bytes, so a binary file stays as it was. */
export function cutSecrets(buffer, secrets) {
  let out = buffer, hit = false;
  for (const secret of secrets) {
    const needle = Buffer.from(secret, 'utf8');
    if (!needle.length || out.indexOf(needle) < 0) continue;
    hit = true;
    const parts = [];
    let from = 0, at;
    while ((at = out.indexOf(needle, from)) >= 0) { parts.push(out.subarray(from, at), Buffer.from('[credential]')); from = at + needle.length; }
    parts.push(out.subarray(from));
    out = Buffer.concat(parts);
  }
  return hit ? out : null;
}

function* filesUnder(path) {
  let stat;
  try { stat = statSync(path); } catch { return; }
  if (stat.isFile()) { yield path; return; }
  if (!stat.isDirectory()) return;
  let names = [];
  try { names = readdirSync(path); } catch { yield path; return; }
  for (const name of names) yield* filesUnder(join(path, name));
}

/**
 * Cuts `secrets` from every file of the ended run: the run directory and Claude's own transcript of its session (it
 * lives in Claude's config folder, not the run directory). `env` is the worker's environment.
 * Returns { changed, failed } counts; a file that could not be read or written counts as failed.
 */
export function redactRun({ runDir, secrets, env = {}, sessionId = null }) {
  const roots = [runDir];
  // Claude names a session's project folder after its working directory, shortened and hashed when long, so every
  // project folder is searched for this session's own id (a fresh UUID).
  if (sessionId && /^[\w-]+$/.test(sessionId)) {
    const projects = join(env.CLAUDE_CONFIG_DIR || join(env.USERPROFILE || env.HOME || homedir(), '.claude'), 'projects');
    let folders = [];
    try { folders = readdirSync(projects); } catch { /* no transcript folder */ }
    for (const folder of folders) roots.push(join(projects, folder, `${sessionId}.jsonl`), join(projects, folder, sessionId));
  }
  let changed = 0, failed = 0;
  for (const root of roots) {
    for (const file of filesUnder(root)) {
      try {
        const cut = cutSecrets(readFileSync(file), secrets);
        if (cut) { writeFileSync(file, cut); changed++; }
      } catch { failed++; }
    }
  }
  return { changed, failed };
}

/**
 * For a run that did not end through its runner (cancelled, lost, crashed or without confirmed containment): resolves
 * the run's references again and cuts their values from its files, unless the runner already did. Best effort and
 * silent; returns the counts, or null when the run had no deploy environment. `store` is injectable for tests.
 */
export function redactAbandonedRun(runDir, { store = null } = {}) {
  let spec, result;
  try { spec = JSON.parse(readFileSync(join(runDir, 'spec.json'), 'utf8')); } catch { return null; }
  if (!spec?.deployEnv?.refs) return null;
  try { result = existsSync(join(runDir, 'result.json')) ? JSON.parse(readFileSync(join(runDir, 'result.json'), 'utf8')) : null; } catch { result = null; }
  if (result?.deployEnvRedaction) return result.deployEnvRedaction;
  let reader;
  try { reader = store ?? tokenStoreFrom(spec.deployEnv.credentialStore); } catch { return null; }
  const env = {};
  for (const [key, ref] of Object.entries(spec.deployEnv.refs)) {
    try { const value = reader.get(ref); if (DEPLOY_ENV_KEY.test(key) && typeof value === 'string' && value.length >= MIN_VALUE) env[key] = value; }
    catch { /* a value that cannot be read now cannot be cut */ }
  }
  const secrets = secretsOf(env);
  return secrets.length ? redactRun({ runDir, secrets, env: { ...process.env, ...spec.env }, sessionId: spec.deployEnv.sessionId }) : null;
}
