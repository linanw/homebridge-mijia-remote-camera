import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { hasSupportedNativeRuntime } from './helpers/native-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const java = path.join(root, 'assets/runtime/java/bin/java');
const jar = path.join(root, 'assets/micam.jar');
const compiler = spawnSync('javac', ['-version'], { encoding: 'utf8' });
const ready = hasSupportedNativeRuntime() && existsSync(java) && existsSync(jar) && compiler.status === 0;

test('legacy provisioning validates exact camera, private LAN target and device credentials with bounded renewal', { skip: !ready }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mijia-legacy-java-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.JAVA_TOOL_OPTIONS; delete env._JAVA_OPTIONS; delete env.JDK_JAVA_OPTIONS;
  const built = spawnSync('javac', ['--release', '21', '-cp', jar, '-d', directory,
    path.join(root, 'backend/CameraInventory.java'),
    path.join(root, 'backend/LegacyProvision.java'), path.join(root, 'test/fixtures/LegacyProvisionProbe.java')],
  { encoding: 'utf8', env, timeout: 15000 });
  assert.equal(built.status, 0, built.stderr);
  const result = spawnSync(java, ['-cp', `${jar}:${directory}`, 'mijia.bridge.LegacyProvisionProbe'],
    { encoding: 'utf8', env, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, '');
  assert.equal(result.stdout.includes('synthetic-UID'), false);
  const report = JSON.parse(result.stdout);
  assert.equal(report.success, true); assert.ok(report.checks >= 150);

  const storage = path.join(directory, 'storage'); await mkdir(path.join(storage, '.micam'), { recursive: true });
  const file = path.join(storage, '.micam/credentials.json');
  const secret = '{"passToken":"SYNTHETIC_PRIVATE_TOKEN",BROKEN';
  await writeFile(file, secret, { mode: 0o600 });
  const run = args => spawnSync(java, [`-Duser.home=${storage}`, '-cp', `${jar}:${directory}`,
    'mijia.bridge.LegacyProvision', ...args], { encoding: 'utf8', env, timeout: 5000 });
  const missing = run(['cn', '1', '2', '3']);
  assert.equal(missing.status, 2); assert.equal(missing.stderr, '');
  assert.deepEqual(JSON.parse(missing.stdout), { success: false, reason: 'authentication_required' });
  assert.equal(await readFile(file, 'utf8'), secret);
  const invalid = run(['cn', '1', '2', '3\nSYNTHETIC_PRIVATE_TOKEN']);
  assert.equal(invalid.status, 7); assert.equal(invalid.stderr, '');
  assert.deepEqual(JSON.parse(invalid.stdout), { success: false, reason: 'invalid_request' });
  assert.equal(await readFile(file, 'utf8'), secret);
  await writeFile(file, '{}');
  const noRenewal = run(['cn', '1', '2', '3']);
  assert.equal(noRenewal.status, 2); assert.equal(noRenewal.stderr, '');
  assert.deepEqual(JSON.parse(noRenewal.stdout), { success: false, reason: 'authentication_required' });
  assert.equal(await readFile(file, 'utf8'), '{}');
});
