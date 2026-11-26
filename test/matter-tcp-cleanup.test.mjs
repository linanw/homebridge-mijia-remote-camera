import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// Isolate the cancellation race so a regression cannot leave the test runner
// holding unauthenticated TCP listeners. The child also explicitly closes any
// late-created protocols before exiting; the parent deadline is a final guard.
const source = `
import { createMatterMedia } from ${JSON.stringify(new URL('../lib/matter-media.mjs', import.meta.url).href)};
const media = createMatterMedia({ runtime: { ensureReady: () => new Promise(() => {}) },
  config: { matterLoopbackIce: true, enableAudio: false } });
const creating = media.createSession({ id: 'synthetic-cancel-during-gather', video: {} });
const session = media.session, peer = session.peer;
let closePromise, triggered = false, connections = [], closeError = false;
const deadline = setTimeout(() => process.exit(3), 5000); deadline.unref();
peer.iceGatheringStateChange.subscribe(state => {
  if (state !== 'gathering' || triggered) return;
  triggered = true;
  // Retain connections now: peer.close() clears its transport-manager inventory.
  connections = peer.dtlsTransports.map(transport => transport.iceTransport.connection);
  closePromise = media.close().catch(() => { closeError = true; });
});
let report;
try {
  let createRejected = false;
  try { await creating; } catch { createRejected = true; }
  await closePromise;
  await new Promise(resolve => setTimeout(resolve, 30));
  const protocols = connections.flatMap(connection => connection.protocols);
  report = { triggered, createRejected, closeError, closedSessions: media.sessions.size === 0,
    tcpEnabled: peer.config.iceUseTcp === true && peer.config.iceTcpPassive === true,
    remainingProtocols: protocols.length, listeningTcpServers: protocols.filter(protocol => protocol.server?.listening).length };
} finally {
  // close() is idempotent at peer level, so directly release late protocols too.
  for (const connection of connections) {
    for (const protocol of [...connection.protocols]) { try { await protocol.close(); } catch {} }
    try { await connection.close(); } catch {}
  }
  try { await peer.close(); } catch {}
  try { await media.close(); } catch {}
  clearTimeout(deadline);
}
console.log(JSON.stringify(report));
`;

test('closing a Matter camera during ICE gathering leaves no late TCP listener behind', { timeout: 8000 }, () => {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8', timeout: 6500, maxBuffer: 1024 * 1024,
    env: { ...process.env, DEBUG: '' },
  });
  assert.equal(run.error, undefined, 'isolated cancellation probe timed out');
  assert.equal(run.status, 0, 'isolated cancellation probe did not finish cleanup');
  assert.equal(run.stderr, '');
  const report = JSON.parse(run.stdout);
  assert.equal(report.triggered, true, 'fixture must cancel during gathering');
  assert.equal(report.tcpEnabled, true, 'fixture must exercise passive ICE-TCP');
  assert.equal(report.createRejected, true);
  assert.equal(report.closeError, false);
  assert.equal(report.closedSessions, true);
  assert.equal(report.listeningTcpServers, 0, 'cancellation left a passive TCP server listening');
  assert.equal(report.remainingProtocols, 0, 'closed ICE retained late-created transports');
});
