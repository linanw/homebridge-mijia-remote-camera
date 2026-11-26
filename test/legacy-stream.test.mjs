import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { validateLegacyOptions, provisionLegacy } from '../bin/legacy-stream.mjs';

const options = { storagePath: '/private/storage', javaPath: '/private/java', jarPath: '/private/micam.jar',
  bridgePath: '/plugin/bridge.jar', ffmpegPath: '/private/ffmpeg', region: 'cn', homeId: '1', homeOwner: '2', deviceId: '3',
  port: 32000, quality: 1 };
function backend(reply, code = 0, observe = () => {}) {
  return (command, args, config) => {
    observe(command, args, config);
    const child = new EventEmitter(); child.stdout = new PassThrough();
    child.kill = () => { process.nextTick(() => child.emit('close', null)); };
    process.nextTick(() => { child.stdout.write(JSON.stringify(reply)); child.emit('close', code); });
    return child;
  };
}
test('legacy child validates IDs, paths and ports before spawning anything', () => {
  assert.equal(validateLegacyOptions(options), options);
  for (const patch of [{ deviceId: '3 --bad' }, { javaPath: 'relative' }, { port: 80 }, { quality: 4 }, { region: 'bad' }])
    assert.throws(() => validateLegacyOptions({ ...options, ...patch }), { reason: 'invalid_request' });
});
test('device-scoped source remains private and no account data appears in argv or environment options', async () => {
  const sourceUrl = 'xiaomi://192.168.1.2?model=chuangmi.camera.xiaobai&uid=TEST&password=PRIVATE_DEVICE_AUTH';
  const result = await provisionLegacy(options, { spawnProcess: backend({ success: true, sourceUrl }, 0, (command, args, config) => {
    assert.equal(command, options.javaPath);
    assert.ok(args.includes('mijia.bridge.LegacyProvision'));
    assert.equal(JSON.stringify(args).includes('PRIVATE'), false);
    assert.equal(config.env.JAVA_TOOL_OPTIONS, undefined);
    assert.deepEqual(config.stdio, ['ignore', 'pipe', 'ignore']);
  }) });
  assert.equal(result, sourceUrl);
});
test('upstream errors and arbitrary source URLs never escape as an error message', async () => {
  await assert.rejects(provisionLegacy(options, { spawnProcess: backend({ success: false, reason: 'PRIVATE_SECRET' }, 2) }),
    { reason: 'backend_failed', message: 'backend_failed' });
  for (const sourceUrl of ['https://example.invalid/PRIVATE_SECRET', 'xiaomi://user:PRIVATE_SECRET@192.168.1.2?model=chuangmi.camera.xiaobai'])
    await assert.rejects(provisionLegacy(options, { spawnProcess: backend({ success: true, sourceUrl }) }), { reason: 'backend_failed' });
});
test('an aborted provisioning request kills its helper and settles', async () => {
  const controller = new AbortController(); let killed = 0;
  const pending = provisionLegacy(options, { signal: controller.signal, spawnProcess: () => {
    const child = new EventEmitter(); child.stdout = new PassThrough();
    child.kill = () => { killed++; process.nextTick(() => child.emit('close', null)); }; return child;
  } });
  controller.abort();
  await assert.rejects(pending, { reason: 'stopped' }); assert.equal(killed, 1);
});
