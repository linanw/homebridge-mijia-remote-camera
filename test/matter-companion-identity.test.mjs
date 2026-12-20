import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConnection, createServer } from 'node:net';
import { createMatterDevice } from '../lib/matter-device.mjs';

async function freePort(excluding = new Set()) {
  for (;;) {
    const socket = createServer();
    await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    if (!excluding.has(port)) return port;
  }
}
const media = () => ({
  async createSession() { throw new Error('No media requested in identity test'); },
  async closeSession() {},
  setMicrophoneMuted() {}, setMicrophoneVolume() {},
});
async function acceptsConnections(port) {
  await new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(1000);
    socket.once('connect', () => { socket.destroy(); resolve(); });
    socket.once('error', reject);
    socket.once('timeout', () => { socket.destroy(); reject(new Error('Matter listener unavailable')); });
  });
}

// Exercise the actual Matter filesystem namespaces used by restored companion
// cameras. Only synthetic, uncommissioned identities and loopback listeners are
// created; the live fabric and its onboarding credentials are never accessed.
test('concurrent cameras retain their original Matter identities in the shared root', { timeout: 20000 }, async () => {
  const storagePath = await mkdtemp(path.join(tmpdir(), 'mijia-matter-companions-'));
  const firstPort = await freePort();
  const secondPort = await freePort(new Set([firstPort]));
  const options = (serialNumber, port) => ({ storagePath, name: 'Synthetic companion identity QA',
    serialNumber, networkInterface: 'lo', port, media: media(),
    config: { listeningAddressIpv4: '127.0.0.1', listeningAddressIpv6: '::1' } });
  const originalOptions = options('synthetic-original-camera', firstPort);
  const companionOptions = options('synthetic-companion-camera', secondPort);
  let original, companion;
  try {
    // Model the pre-upgrade camera that already has persistent Matter data.
    original = await createMatterDevice(originalOptions);
    await original.start();
    const originalPairing = JSON.stringify(original.pairing());
    await original.close(); original = undefined;

    companion = await createMatterDevice(companionOptions);
    await companion.start();
    const companionPairing = JSON.stringify(companion.pairing());
    original = await createMatterDevice(originalOptions);
    await original.start();
    assert.equal(original.status().running, true);
    assert.equal(companion.status().running, true);
    await Promise.all([acceptsConnections(firstPort), acceptsConnections(secondPort)]);
    assert.ok(JSON.stringify(original.pairing()) === originalPairing,
      'restoring the original camera with a companion changed its identity');
    assert.ok(originalPairing !== companionPairing, 'camera identities collide');
    assert.equal((await stat(path.join(storagePath, 'matter'))).mode & 0o777, 0o700);

    await companion.close(); companion = undefined;
    assert.equal(original.status().running, true, 'closing companion stopped original camera');
    await acceptsConnections(firstPort);
    assert.ok(JSON.stringify(original.pairing()) === originalPairing,
      'closing companion changed original identity');
    companion = await createMatterDevice(companionOptions);
    await companion.start();
    assert.ok(JSON.stringify(companion.pairing()) === companionPairing,
      'restarting companion changed its persistent identity');

    await original.close(); original = undefined;
    assert.equal(companion.status().running, true, 'closing original stopped companion camera');
    await acceptsConnections(secondPort);
    assert.ok(JSON.stringify(companion.pairing()) === companionPairing,
      'closing original changed companion identity');
  } finally {
    await Promise.allSettled([original?.close(), companion?.close()]);
    await rm(storagePath, { recursive: true, force: true });
  }
});
