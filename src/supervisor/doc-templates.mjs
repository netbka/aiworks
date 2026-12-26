// Document templates (.docx) for the deploy tools (deploy-tool.mjs `designer_publish`, Wiki W-553, 24.12.2026): on the
// Solution's author the import does not replace a template's file or the types of its variables, so a new template was put
// on PROD by hand, 20 minutes before the process that fills it. A template is taken here from this run's export of the
// source server (its file, name and variables), prepared on the target before the first write of the call, replaced
// right after the processes, read back, and put back as it was when a replacement fails.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

const refusal = (message) => Object.assign(new Error(message), { refusal: true });
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const BASE = '/api/templater/doctemplates';
const MAX_BYTES = 30 * 1024 * 1024;
const TEMPLATE_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** What two servers must hold alike of a template's variables: code, type and whether it is a list. */
export const variableShape = (list) => (list ?? []).map((item) => [item.code, item.type, Boolean(item.array)])
  .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
const contentDigest = (fileSha256, variables) => sha256(JSON.stringify([fileSha256, variableShape(variables)]));

/** The document templates of an exported Solution by their code (the same on every server). */
export function exportedDocTemplates(dir) {
  const out = {}, root = join(dir, 'templates', 'entities');
  if (!existsSync(root)) return out;
  let history = {};
  try { history = Object.fromEntries((readJson(join(dir, 'templates', 'manifest.json')).entities ?? []).map((item) => [item.code, (item.history ?? []).map((mark) => mark.version)])); } catch { history = {}; }
  for (const namespace of readdirSync(root)) {
    if (!statSync(join(root, namespace)).isDirectory()) continue;
    for (const code of readdirSync(join(root, namespace))) {
      if (!TEMPLATE_ID.test(code)) continue;
      const folder = join(dir, 'templates', 'resources', namespace, code);
      const files = existsSync(folder) ? readdirSync(folder) : [];
      let entity;
      try { entity = readJson(join(root, namespace, code)); } catch { continue; }
      if (files.length !== 1) continue;
      const path = join(folder, files[0]), hash = sha256(readFileSync(path));
      out[code] = { code, namespace, name: entity.__name, extension: entity.extension, variables: entity.variables ?? [], fileName: files[0], path, sha256: hash,
        digest: contentDigest(hash, entity.variables), history: history[code] ?? [] };
    }
  }
  return out;
}

/** The export paths of a template. */
export const docTemplatePaths = (item) => [`templates/entities/${item.namespace}/${item.code}`, `templates/resources/${item.namespace}/${item.code}/${item.fileName}`];

const ok = (response) => response.status >= 200 && response.status < 300;
const get = async (session, path, what) => {
  const response = await session.call('GET', path);
  if (!ok(response) || response.json === null) throw refusal(`${what}: HTTP ${response.status}.`);
  return response.json;
};
// A presigned storage link carries its own authorization: no cookie goes with it.
const storage = async (session, link, options = {}) => {
  let url;
  try { url = new URL(link, session.origin); } catch { url = null; }
  if (url?.protocol !== 'https:') throw refusal('The server gave no usable file link.');
  const response = await session.fetchImpl(url.href, { redirect: 'error', signal: AbortSignal.timeout(60_000), ...options });
  if (!response.ok) throw refusal(`File storage answered HTTP ${response.status}.`);
  return response;
};
const upload = async (session, bytes) => {
  const target = await get(session, `/api/disk/files/putlink?size=${bytes.length}`, 'File upload link');
  if (typeof target.hash !== 'string' || !target.hash) throw refusal('The server gave no upload id.');
  await storage(session, target.link, { method: 'PUT', body: new Uint8Array(bytes) });
  return target.hash;
};

async function live(session, item) {
  const rows = await get(session, `${BASE}/bynamespace/${encodeURIComponent(item.namespace)}`, 'Document templates');
  const own = (Array.isArray(rows) ? rows : []).filter((row) => row.namespace === item.namespace);
  const byCode = own.filter((row) => row.code === item.code), found = byCode.length ? byCode : own.filter((row) => row.code === undefined && row.__name === item.name);
  if (found.length !== 1) throw refusal(`${item.namespace}/${item.name}: the target holds ${found.length} such templates; a new one comes by deploy first.`);
  return read(session, found[0].__id);
}
async function read(session, id) {
  const value = await get(session, `${BASE}/${encodeURIComponent(id)}`, 'Document template');
  const meta = await get(session, `/api/disk/files/${encodeURIComponent(value.fileId)}`, 'Template file');
  const { link } = await get(session, `/api/disk/files/${encodeURIComponent(meta.hash)}/getlink`, 'Template file link');
  const bytes = Buffer.from(await (await storage(session, link)).arrayBuffer());
  if (bytes.length !== meta.size) throw refusal('The template file was not read whole.');
  const hash = sha256(bytes);
  return { id, value, bytes, fileName: meta.__name, sha256: hash, digest: contentDigest(hash, value.variables) };
}

/**
 * Reads the target's template and stages the source's file, writing nothing the target uses. `target` is the template in
 * this run's export of the target; `known`, the digest the last transfer left there. A target changed by hand is refused:
 * its last version is not in the source's history, and it is not what the last transfer left.
 */
export async function prepareDocTemplate(session, source, { target, known = null, settled = false }) {
  const label = `${source.namespace}/${source.name}`;
  const before = await live(session, source);
  if (before.digest === source.digest && before.value.__name === source.name) return { source, label, before, same: true };
  if (!target || target.digest !== before.digest) throw refusal(`${label}: the target's template is not the one in this run's export of the target: export it again.`);
  const inSource = target.history.length > 0 && source.history.includes(target.history.at(-1));
  if (!inSource && known !== before.digest && !settled) {
    throw refusal(`${label}: the template on the target was changed there, not by a transfer (file ${before.fileName}, last version ${target.history.at(-1) ?? 'unknown'}). It is not replaced: report the difference.`);
  }
  const bytes = readFileSync(source.path), extension = extname(source.fileName).slice(1).toLowerCase();
  if (!bytes.length || bytes.length > MAX_BYTES || sha256(bytes) !== source.sha256) throw refusal(`${label}: the source file is empty, too large or changed.`);
  if (extension !== String(before.value.extension).toLowerCase()) throw refusal(`${label}: the source file is .${extension}, the target's template .${before.value.extension}.`);
  const hash = await upload(session, bytes);
  const parsed = await session.call('PUT', `${BASE}/parse`, { extension, hash });
  if (!ok(parsed)) throw refusal(`${label}: the target could not read the file (HTTP ${parsed.status}).`);
  if (parsed.json?.templateError) throw refusal(`${label}: an error in the template text: ${String(parsed.json.templateError.location ?? 'place not named').slice(0, 200)}.`);
  const types = new Map(source.variables.map((item) => [item.code, item]));
  const untyped = Object.keys(parsed.json?.variables ?? {}).map((code) => code.replace(/^\$/, '')).filter((code) => !types.has(code) || types.get(code).type === 'JSON');
  if (untyped.length) throw refusal(`${label}: the source holds no type for ${untyped.slice(0, 10).join(', ')}. Choose it on the source server and export again.`);
  return { source, label, before, hash, same: false };
}

const put = (session, id, { name, fileName, hash, variables }) =>
  session.call('PUT', `${BASE}/${encodeURIComponent(id)}`, { name, file_name: fileName, file_hash: hash, variables });

/** Replaces a prepared template and reads it back. The file and variables before it are kept in `backupDir` first. */
export async function replaceDocTemplate(session, prepared, { backupDir, note = {} }) {
  const { source, label, before, hash, same } = prepared;
  const base = { object: label, kind: 'document template', file: source.fileName };
  if (same) return { ...base, status: 'same' };
  if ((await read(session, before.id)).digest !== before.digest) throw refusal(`${label}: the template changed while the call ran.`);
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(join(backupDir, `${source.code}${extname(before.fileName)}`), before.bytes);
  writeFileSync(join(backupDir, `${source.code}.json`), JSON.stringify({ id: before.id, name: before.value.__name, fileName: basename(before.fileName), sha256: before.sha256, variables: before.value.variables ?? [] }, null, 1));
  note.writing = true;
  const saved = await put(session, before.id, { name: source.name, fileName: source.fileName, hash, variables: source.variables });
  const after = await read(session, before.id);
  const readback = ok(saved) && after.digest === source.digest ? 'match' : 'differs';
  const old = new Map(variableShape(before.value.variables).map(([code, ...rest]) => [code, rest.join()])), now = new Map(variableShape(after.value.variables).map(([code, ...rest]) => [code, rest.join()]));
  return { ...base, status: 'published', readback, before: { file: before.fileName, sha256: before.sha256 }, sha256: after.sha256,
    variables: { added: [...now.keys()].filter((code) => !old.has(code)), removed: [...old.keys()].filter((code) => !now.has(code)), retyped: [...now.keys()].filter((code) => old.has(code) && old.get(code) !== now.get(code)) } };
}

/** Puts a template back as it was before the call; resolves whether it reads back so. */
export async function restoreDocTemplate(session, { before }) {
  const saved = await put(session, before.id, { name: before.value.__name, fileName: before.fileName, hash: await upload(session, before.bytes), variables: before.value.variables ?? [] });
  return ok(saved) && (await read(session, before.id)).digest === before.digest;
}
