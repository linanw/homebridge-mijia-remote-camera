import test from 'node:test';
import assert from 'node:assert/strict';
import { TlvOfModel } from '@matter/main/types';
import { WebRtcTransportRequestor } from '@matter/main/clusters/web-rtc-transport-requestor';
import { MatterCameraResources, flushPendingMatterIceCandidates } from '../lib/matter-device.mjs';

const schema = TlvOfModel(WebRtcTransportRequestor.commands.iceCandidates.schema);
const candidates = count => Array.from({ length: count }, (_, index) => ({
  candidate: `candidate:${index + 1} 1 udp 1 192.0.2.1 ${10000 + index} typ host`, sdpMid: '0', sdpmLineIndex: 0,
}));
function session(count) {
  const resources = new MatterCameraResources();
  const owner = { fabricIndex: 1, nodeId: 11n };
  const stream = resources.reserve('video', owner, {});
  const item = resources.openSession({ owner, peerEndpointId: 1, video: resources.own('video', stream, owner) });
  item.pendingCandidates.push(...candidates(count));
  return { resources, item, isCurrent: () => resources.sessions.get(item.id) === item };
}

test('52 pre-answer candidates are delivered in ordered 32-entry commands with valid Matter fields', async () => {
  const { item, isCurrent } = session(52), original = [...item.pendingCandidates], batches = [];
  assert.equal(original.length, 52);
  const complete = await flushPendingMatterIceCandidates(item, { isCurrent, send: async fields => {
    assert.equal(item.ready, false, 'new callbacks must queue until all earlier batches finish');
    schema.validate(fields); schema.encode(fields); assert.ok(fields.iceCandidates.length <= 32); batches.push(fields.iceCandidates);
  } });
  assert.equal(complete, true); assert.equal(item.ready, true);
  assert.deepEqual(batches.map(batch => batch.length), [32, 20]);
  assert.deepEqual(batches.flat(), original); assert.equal(item.pendingCandidates.length, 0);
});

test('candidates gathered while a batch is in flight remain behind the existing queue', async () => {
  const { item, isCurrent } = session(52), original = [...item.pendingCandidates], extra = candidates(17), batches = [];
  await flushPendingMatterIceCandidates(item, { isCurrent, send: async fields => {
    schema.validate(fields); schema.encode(fields); assert.ok(fields.iceCandidates.length <= 32); batches.push(fields.iceCandidates);
    if (batches.length === 1) { await Promise.resolve(); assert.equal(item.ready, false); item.pendingCandidates.push(...extra); }
  } });
  assert.deepEqual(batches.map(batch => batch.length), [32, 32, 5]);
  assert.deepEqual(batches.flat(), [...original, ...extra]); assert.equal(item.ready, true);
});

test('session end during delivery prevents subsequent batches and never marks the ended session ready', async () => {
  const { resources, item, isCurrent } = session(80), batches = [];
  const complete = await flushPendingMatterIceCandidates(item, { isCurrent, send: async fields => {
    batches.push(fields.iceCandidates); await Promise.resolve(); resources.detachSession(item);
  } });
  assert.equal(complete, false); assert.equal(batches.length, 1); assert.equal(batches[0].length, 32);
  assert.equal(item.ready, false); assert.equal(resources.sessions.size, 0); assert.equal(item.pendingCandidates.length, 0);
});

test('shutdown or session identity replacement between batches cancels the remaining delivery', async () => {
  for (const cancel of ['shutdown', 'replacement']) {
    const { resources, item } = session(52); let closed = false, sent = 0;
    const complete = await flushPendingMatterIceCandidates(item, {
      isCurrent: () => !closed && resources.sessions.get(item.id) === item,
      send: async () => { sent++; await Promise.resolve(); if (cancel === 'shutdown') closed = true;
        else resources.sessions.set(item.id, { ...item, ready: false }); },
    });
    assert.equal(complete, false); assert.equal(sent, 1); assert.equal(item.ready, false);
  }
});

test('a failed batch cannot mark signalling ready or attempt later batches', async () => {
  const { item, isCurrent } = session(52); let sent = 0;
  await assert.rejects(flushPendingMatterIceCandidates(item, { isCurrent, send: async () => {
    sent++; throw Error('synthetic-requestor-rejection');
  } }), /synthetic-requestor-rejection/);
  assert.equal(sent, 1); assert.equal(item.ready, false);
});

test('single and empty pending queues preserve normal readiness without an empty ICE command', async () => {
  for (const count of [0, 1, 32, 128]) {
    const { item, isCurrent } = session(count), batches = [];
    assert.equal(await flushPendingMatterIceCandidates(item, { isCurrent, send: async fields => {
      schema.validate(fields); schema.encode(fields); assert.ok(fields.iceCandidates.length <= 32); batches.push(fields.iceCandidates);
    } }), true);
    assert.equal(item.ready, true); assert.equal(batches.flat().length, count);
    assert.ok(batches.every(batch => batch.length >= 1 && batch.length <= 32));
  }
});
