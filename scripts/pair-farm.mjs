// Pair an already configured project-scoped campaign API with the owner's previously trusted registry.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { campaignApiAuthorized, campaignApiSettings } from '../src/supervisor/remote-campaigns.mjs';
import { campaignTokenRef } from '../src/supervisor/campaign-token.mjs';
import { readToken, tokenStoreFrom } from '../src/supervisor/token-store.mjs';

function httpsAddress(value, originOnly) {
  let url;
  try { url = new URL(value); } catch { throw Error('Configure farmPairing.registryOrigin and farmPairing.publicUrl on this device before pairing.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || (originOnly && url.pathname !== '/'))
    throw Error('Pairing requires a trusted HTTPS origin and a credential-free HTTPS farm address.');
  return url;
}

export async function pairFarm({ config, projectId, invitation, credentialStore, send = fetch }) {
  const settings = campaignApiSettings(config), ref = campaignTokenRef(projectId);
  if (!settings.enabled || !settings.port || !settings.tokens.some(t => t.tokenRef === ref && t.projectId === projectId))
    throw Error('Enable the dedicated campaign API with a token scoped to the selected project first.');
  const registry = httpsAddress(config.farmPairing?.registryOrigin, true);
  const address = httpsAddress(config.farmPairing?.publicUrl, false).href;
  if (!/^[a-zA-Z0-9_-]{32}$/.test(invitation)) throw Error('The invitation code has an invalid format.');
  const store = credentialStore ?? tokenStoreFrom(settings.credentialStore);
  const token = readToken(store, ref);
  if (!token || campaignApiAuthorized(settings, 'Bearer ' + token, { store })?.projectId !== projectId)
    throw Error('The farm has no usable credential uniquely scoped to this project.');
  const response = await send(new URL('/api/farm-enrollment', registry), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + invitation, 'X-AIWorks-Pairing': '1' },
    body: JSON.stringify({ projectId, address, token })
  });
  if (response.status !== 201) throw Error('Enrollment did not return a receipt (HTTP ' + response.status + '). Check the owner registry before issuing another invitation.');
  const receipt = await response.json();
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(receipt?.farmId) || receipt.accepting !== false)
    throw Error('Invalid enrollment receipt. Check the owner registry.');
  return { farmId: receipt.farmId, accepting: false };
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '.')).href) {
  try {
    const { values } = parseArgs({ options: { data: { type: 'string' }, project: { type: 'string' } } });
    if (!values.data || !values.project || process.stdin.isTTY) throw Error('Use --data <directory> --project <id> and pass the one-time code through standard input.');
    const config = JSON.parse(readFileSync(resolve(values.data, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    let line = '';
    for await (const chunk of process.stdin) { line += chunk.toString(); if (line.length > 128) throw Error('Invitation too long.'); }
    const receipt = await pairFarm({ config, projectId: values.project, invitation: line.trim() });
    console.log(JSON.stringify(receipt));
  } catch (error) {
    // A malformed JSON response can contain remote content. Never echo it to the console.
    console.error(error instanceof SyntaxError ? 'Invalid configuration or enrollment response.' : error.message);
    process.exitCode = 1;
  }
}
