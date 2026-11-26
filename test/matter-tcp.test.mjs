import test from 'node:test';
import assert from 'node:assert/strict';
import { RTCPeerConnection, RTCRtpCodecParameters } from 'werift';
import { createMatterMedia } from '../lib/matter-media.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!check()) { assert.ok(Date.now() < deadline, 'TCP media condition timed out'); await delay(20); }
}
const tcpOnlySdp = sdp => sdp.split(/\r?\n/).filter(line =>
  !line.startsWith('a=candidate:') || /\sTCP\s/i.test(line)).join('\r\n');

test('a TCP-only requestor negotiates and receives protected RTP without UDP candidates', { timeout: 18000 }, async () => {
  // No encoder is necessary to verify ICE-TCP, DTLS and SRTP transport. Keep
  // source startup pending and send a known RTP packet through the owned track.
  const media = createMatterMedia({ runtime: { ensureReady: () => new Promise(() => {}) },
    config: { matterLoopbackIce: true, enableAudio: false }, connectTimeoutMs: 12000 });
  const remote = new RTCPeerConnection({ bundlePolicy: 'max-bundle', iceServers: [],
    iceUseIpv6: false, iceUseTcp: true, iceTcpPassive: true, iceAdditionalHostAddresses: ['127.0.0.1'],
    iceFilterCandidatePair: pair => pair.localCandidate.transport === 'tcp' && pair.remoteCandidate.transport === 'tcp',
    codecs: { video: [new RTCRtpCodecParameters({ mimeType: 'video/H264', clockRate: 90000,
      payloadType: 96, parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f' })] } });
  let received;
  remote.onTrack.subscribe(track => track.onReceiveRtp.subscribe(packet => { received = packet; }));
  try {
    remote.addTransceiver('video', { direction: 'recvonly' });
    await remote.setLocalDescription(await remote.createOffer());
    const offer = tcpOnlySdp(remote.localDescription.sdp);
    assert.match(offer, /a=candidate:.*\stcp\s/i);
    assert.doesNotMatch(offer, /a=candidate:.*\sudp\s/i);
    const { answer } = await media.createSession({ id: 'tcp-only', offer, video: {} });
    const filteredAnswer = tcpOnlySdp(answer);
    assert.match(filteredAnswer, /a=candidate:.*\stcp\s.*tcptype passive/i);
    await remote.setRemoteDescription({ type: 'answer', sdp: filteredAnswer });
    await until(() => remote.connectionState === 'connected' && media.session?.peer.connectionState === 'connected');
    const selected = remote.dtlsTransports.map(dtls => dtls.iceTransport.connection.nominated).filter(Boolean);
    assert.ok(selected.length > 0);
    assert.ok(selected.every(pair => pair.localCandidate.transport === 'tcp' && pair.remoteCandidate.transport === 'tcp'));
    const packet = Buffer.from([0x80, 96, 0, 1, 0, 1, 0x5f, 0x90, 0, 0, 0, 7, 0x61, 0]);
    media.session.videoTrack.writeRtp(packet);
    await until(() => received);
    assert.deepEqual(received.payload, packet.subarray(12));
  } finally {
    await media.close();
    await remote.close();
  }
  assert.equal(media.sessions.size, 0);
  assert.equal(media.sources.size, 0);
});
