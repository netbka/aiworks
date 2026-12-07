import test from 'node:test';
import assert from 'node:assert/strict';
import { pairFarm } from '../../scripts/pair-farm.mjs';

test('device pairing transfers only the selected unique project credential to its locally trusted HTTPS registry', async () => {
  const ref = 'aiworks-campaign-api:sample', token = 'example-device-credential';
  const config = { farmPairing: { registryOrigin: 'https://registry.example.test', publicUrl: 'https://worker.example.test' },
    campaignApi: { enabled: true, port: 4319, tokenRef: ref } };
  let sends = 0;
  const options = { config, projectId: 'sample', invitation: 'a'.repeat(32), credentialStore: { get: () => token },
    send: async (url, init) => {
      sends++;
      assert.equal(url.href, 'https://registry.example.test/api/farm-enrollment');
      assert.equal(init.redirect, 'error');
      assert.deepEqual(JSON.parse(init.body), { projectId: 'sample', address: 'https://worker.example.test/', token });
      return { status: 201, json: async () => ({ farmId: '00000000-0000-4000-8000-000000000000', accepting: false }) };
    } };
  await pairFarm(options);
  config.farmPairing.registryOrigin = 'http://registry.example.test';
  await assert.rejects(pairFarm(options));
  config.farmPairing.registryOrigin = 'https://registry.example.test';
  delete config.campaignApi.tokenRef;
  config.campaignApi.tokenRefs = [ref, 'aiworks-campaign-api:other'];
  await assert.rejects(pairFarm(options));
  assert.equal(sends, 1);
});
