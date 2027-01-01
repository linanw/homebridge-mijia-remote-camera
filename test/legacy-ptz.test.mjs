import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { createLegacyPtz } from '../lib/legacy-ptz.mjs';
import { requestPtzStep } from '../lib/ptz-control.mjs';

test('Xiaobai sends one validated direction on the private pipe and rejects revisiting a stale selection', async t => {
  const calls = [], inputs = [];
  let ready = false, changed = false;
  const ptz = createLegacyPtz({
    executable: '/fixture/xiaobai-step', source: 'PRIVATE_TEST_SOURCE', ready: () => ready,
    guard: async () => { if (changed) throw new Error('stale selection'); },
    spawnProcess(executable, argv, options) {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.kill = () => child.emit('close', 1);
      calls.push({ executable, argv, stdio: options.stdio });
      child.stdin = new Writable({ write(chunk, encoding, done) {
        inputs.push(chunk.toString());
        if (inputs.length > 1) child.stdout.write('XIAOBAI_PTZ_ACCEPTED\n');
        done();
      } });
      child.stdin.on('finish', () => child.emit('close', 0));
      return child;
    },
  });
  const server = createServer((req, res) => void ptz.request(req, res));
  server.listen(0, '127.0.0.1');
  t.after(() => { ptz.close(); server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const port = server.address().port, control = { port, token: ptz.token };
  const post = (body, token) => fetch(`http://127.0.0.1:${port}/ptz/move`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await post({ direction: 'left' }, 'a'.repeat(64))).status, 404);
  await assert.rejects(requestPtzStep(control, 'left'), { reason: 'ptz_unavailable' });
  ready = true;
  assert.equal((await post({ direction: 'left', speed: 4 }, ptz.token)).status, 400);
  changed = true;
  await assert.rejects(requestPtzStep(control, 'left'), { reason: 'ptz_unavailable' });
  assert.equal(calls.length, 0);
  changed = false;
  assert.deepEqual(await requestPtzStep(control, 'left'), { accepted: true, direction: 'left', movement: 'step' });
  await assert.rejects(requestPtzStep(control, 'right'), { reason: 'ptz_busy' });
  await new Promise(resolve => setTimeout(resolve, 1820));
  assert.deepEqual(await requestPtzStep(control, 'right'), { accepted: true, direction: 'right', movement: 'step' });
  assert.deepEqual(calls, [{ executable: '/fixture/xiaobai-step', argv: [], stdio: ['pipe', 'pipe', 'ignore'] }]);
  assert.deepEqual(inputs, ['PRIVATE_TEST_SOURCE\n', 'left\n', 'right\n']);
});
