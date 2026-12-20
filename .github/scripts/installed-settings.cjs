const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

async function verify() {
  const plugin = path.join(process.argv[2], 'node_modules/@linanw/homebridge-mijia-remote-camera');
  const pkg = require(path.join(plugin, 'package.json'));
  assert.equal(pkg.name, '@linanw/homebridge-mijia-remote-camera');
  assert.equal(require(path.join(plugin, 'config.schema.json')).customUi, true);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-packed-ui-'));
  const config = path.join(directory, 'config.json');
  await fs.writeFile(config, JSON.stringify({ platforms: [] }));
  const child = fork(path.join(plugin, 'homebridge-ui/server.js'), [], {
    env: { ...process.env, HOMEBRIDGE_STORAGE_PATH: directory, HOMEBRIDGE_CONFIG_PATH: config },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const signal = AbortSignal.timeout(15000);
  try {
    assert.equal((await once(child, 'message', { signal }))[0].action, 'ready');
    const waiting = once(child, 'message', { signal });
    child.send({ action: 'request', path: '/device-identifiers', body: {}, requestId: 1 });
    const [reply] = await waiting;
    assert.equal(reply.payload.success, true);
    assert.deepEqual(reply.payload.data, []);
    const waitingUnified = once(child, 'message', { signal });
    child.send({ action: 'request', path: '/unified/device-identifiers', body: {}, requestId: 2 });
    const [unified] = await waitingUnified;
    assert.equal(unified.payload.success, true);
    assert.deepEqual(unified.payload.data, []);
  } finally {
    child.kill();
    await fs.rm(directory, { recursive: true, force: true });
  }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
