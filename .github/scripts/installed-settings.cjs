const assert = require('node:assert/strict');
const { fork, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function verifyXiaobaiPtz(plugin) {
  const { ptzCapabilities, XIAOBAI_PTZ_MODEL } = await import(pathToFileURL(path.join(plugin, 'lib/ptz-control.mjs')));
  const { legacyPtzExecutable } = await import(pathToFileURL(path.join(plugin, 'lib/legacy-ptz.mjs')));
  assert.deepEqual(ptzCapabilities(XIAOBAI_PTZ_MODEL, true), {
    supported: true, available: true, directions: ['up', 'down', 'left', 'right'],
    relativeStep: true, zoom: false, absolutePosition: false,
  });
  for (const [arch, machine] of [['x64', 62], ['arm64', 183]]) {
    const executable = path.join(plugin, 'bin', `xiaobai-step-linux-${arch}`);
    await fs.access(executable, fs.constants.X_OK);
    const file = await fs.open(executable);
    try {
      const header = Buffer.alloc(20);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      assert.equal(bytesRead, header.length);
      assert.deepEqual(header.subarray(0, 6), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]));
      assert.equal(header.readUInt16LE(18), machine);
    } finally {
      await file.close();
    }
  }
  const native = await legacyPtzExecutable();
  assert.equal(native, path.join(plugin, 'bin', `xiaobai-step-linux-${process.arch}`));
  const result = spawnSync(native, [], { input: '', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 2);
  console.log('Installed Xiaobai four-direction capability and both Linux helpers verified');
}

async function verify() {
  const plugin = path.join(process.argv[2], 'node_modules/@linanw/homebridge-mijia-remote-camera');
  const pkg = require(path.join(plugin, 'package.json'));
  assert.equal(pkg.name, '@linanw/homebridge-mijia-remote-camera');
  assert.equal(require(path.join(plugin, 'config.schema.json')).customUi, true);
  await verifyXiaobaiPtz(plugin);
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
