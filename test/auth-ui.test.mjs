import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { safeDiagnostics } from '../lib/diagnostics.mjs';

class Element {
  constructor() {
    this.value = ''; this.checked = false; this.disabled = false; this.textContent = ''; this.children = []; this.dataset = {};
    const values = new Set();
    this.classList = { add: value => values.add(value), remove: value => values.delete(value),
      contains: value => values.has(value), toggle: (value, enabled) => enabled ? values.add(value) : values.delete(value) };
  }
  replaceChildren() { this.children = []; this.value = ''; }
  append(value) { this.children.push(value); if (this.children.length === 1) this.value = value.value; }
  removeAttribute(name) { delete this[name]; }
}

async function ui({ restartRequired = false, runtime = { state: 'idle', ready: false, region: 'cn' }, clipboard,
  components = { ready: true }, statusError, configs = [{ platform: 'MijiaRemoteCamera', region: 'cn' }],
  deviceInventory = [], homeList = async () => [{ id: '202', ownerId: '11', name: '异地家庭', shared: false }],
  deviceList = async () => [{ deviceId: '801', name: '摄像头', model: 'chuangmi.camera.061a01', online: true }],
  resume = async () => ({ success: true }),
  nightGet = async () => ({ mode: 'auto' }), nightSet = async payload => ({ mode: payload.mode }) } = {}) {
  const html = await readFile(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const elements = new Map();
  const get = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  for (const match of html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g)) {
    const element = get(match[1]);
    element.disabled = /\sdisabled(?:\s|>)/.test(match[0]);
    for (const value of (match[0].match(/\bclass="([^"]*)"/)?.[1] || '').split(/\s+/).filter(Boolean)) element.classList.add(value);
  }
  get('region').value = 'cn';
  get('nightMode').value = 'auto';
  const intervals = [];
  const methods = [];
  const savedConfigs = [];
  let storedConfigs = configs;
  let saveCalls = 0;
  let now = Date.UTC(2026, 9, 23, 12, 0, 0);
  class ClockDate extends Date { static now() { return now; } }
  const homebridge = {
    hideSchemaForm() {}, getPluginConfig: async () => storedConfigs,
    updatePluginConfig: async value => { storedConfigs = JSON.parse(JSON.stringify(value)); savedConfigs.push(storedConfigs); },
    savePluginConfig: async () => { ++saveCalls; },
    request: async (method, payload) => {
      methods.push({ method, payload });
      if (method === '/device-identifiers') return deviceInventory;
      if (method === '/components') return components;
      if (method === '/status') { if (statusError) throw statusError; return runtime; }
      if (method === '/auth/status') return { state: 'idle' };
      if (method === '/auth/start') return { loginId: 'test-login', loginUrl: 'https://account.xiaomi.com/login?ticket=PRIVATE_UI', expiresIn: 30 };
      if (method === '/homes') return homeList(payload);
      if (method === '/devices') return deviceList(payload);
      if (method === '/resume') return resume(payload);
      if (method === '/select') return { success: true, restartRequired };
      if (method === '/night/get') return nightGet(payload);
      if (method === '/night/set') return nightSet(payload);
      return { success: true };
    },
  };
  const context = vm.createContext({ homebridge, URL, Date: ClockDate,
    ...(clipboard === undefined ? {} : { navigator: { clipboard } }), document: { getElementById: get, createElement: () => new Element() },
    window: { addEventListener() {} }, setInterval: fn => { intervals.push(fn); return intervals.length; },
    setTimeout: () => 1, clearTimeout() {}, clearInterval() {} });
  vm.runInContext(script, context);
  await new Promise(setImmediate); await new Promise(setImmediate);
  return { get, intervals, methods, savedConfigs, saveCalls: () => saveCalls, advance(seconds) { now += seconds * 1000; } };
}

test('background runtime polling cannot re-enable login controls during browser authorization', async () => {
  const screen = await ui();
  await screen.get('login').onclick();
  assert.equal(screen.get('login').disabled, true);
  assert.equal(screen.get('load').disabled, true);
  await screen.intervals[0]();
  assert.equal(screen.get('login').disabled, true);
  assert.equal(screen.get('load').disabled, true);
  assert.equal(screen.get('cancel').classList.contains('hide'), false);
});

test('switching an already-published camera explains the required Homebridge restart', async () => {
  const screen = await ui({ restartRequired: true });
  await screen.get('load').onclick();
  assert.equal(screen.get('save').disabled, false);
  await screen.get('save').onclick();
  assert.match(screen.get('selectionState').textContent, /重启 Homebridge/);
  const selection = screen.methods.find(call => call.method === '/select').payload;
  assert.equal(selection.homeId, '202');
  assert.equal(selection.homeOwner, '11');
  assert.equal(selection.deviceId, '801');
});

test('real runtime protocol failures are translated without raw backend details', async () => {
  const screen = await ui({ runtime: { state: 'blocked', reason: 'unsupported_transport', ready: false } });
  assert.match(screen.get('runtimeText').textContent, /协议尚不支持/);
});

test('successful lists do not mislabel a stopped camera lookup as a current login or discovery failure', async () => {
  const screen = await ui({ runtime: { state: 'blocked', reason: 'home_request_failed', ready: false,
    selected: true, authenticated: true, region: 'cn', lastFailure: 'home_request_failed' } });
  await screen.get('load').onclick();
  assert.equal(screen.get('homes').children.length, 1);
  assert.equal(screen.get('devices').children.length, 1);
  assert.equal(screen.get('save').disabled, false);
  assert.equal(screen.get('error').textContent, '');
  assert.match(screen.get('runtimeText').textContent, /连接摄像头时暂未读到设备信息.*重新连接/);
  assert.doesNotMatch(screen.get('runtimeText').textContent, /无法读取家庭或设备列表|登录状态/);
  assert.match(screen.get('connectionDetail').textContent, /上次连接（历史记录）.*当时未能读取摄像头设备信息/);
  assert.doesNotMatch(screen.get('connectionDetail').textContent, /登录状态/);
  assert.equal(screen.get('reconnect').disabled, false);
});

test('actual list failures retain a separate discovery error without changing camera connection status', async () => {
  for (const failedList of ['homes', 'devices']) {
    const screen = await ui({ runtime: { state: 'ready', ready: true, videoReceived: true },
      ...(failedList === 'homes' ? { homeList: async () => { throw { reason: 'home_request_failed' }; } }
        : { deviceList: async () => { throw { reason: 'home_request_failed' }; } }) });
    await screen.get('load').onclick();
    assert.match(screen.get('error').textContent, /无法读取家庭或设备列表，请检查网络与登录状态/);
    assert.match(screen.get('runtimeText').textContent, /已收到摄像头视频/);
    assert.equal(screen.methods.some(call => call.method === '/resume'), false);
  }
});

test('a past lookup failure is historical while retries and healthy video retain their current state', async () => {
  const runtime = { state: 'retrying', reason: 'home_request_failed', ready: false, selected: true,
    authenticated: true, retryInSeconds: 8, lastFailure: 'home_request_failed' };
  const screen = await ui({ runtime });
  assert.match(screen.get('runtimeText').textContent, /8 秒后自动重试/);
  assert.match(screen.get('connectionDetail').textContent, /历史记录.*当时未能读取摄像头设备信息/);
  assert.equal(screen.get('reconnect').disabled, true);
  Object.assign(runtime, { state: 'ready', reason: 'ready', ready: true, videoReceived: true });
  await screen.intervals[0]();
  assert.match(screen.get('runtimeText').textContent, /已收到摄像头视频/);
  assert.doesNotMatch(screen.get('runtimeText').textContent, /家庭|登录|未能读取/);
  assert.match(screen.get('connectionDetail').textContent, /历史记录/);
  assert.equal(screen.get('reconnect').disabled, true);
});

test('explicit reconnect sends one resume request then follows current status without selecting or logging in', async () => {
  let complete;
  const runtime = { state: 'blocked', reason: 'home_request_failed', ready: false,
    selected: true, authenticated: true, region: 'cn' };
  const screen = await ui({ runtime, resume: () => new Promise(resolve => { complete = resolve; }) });
  assert.equal(screen.get('reconnect').disabled, false);
  const pending = screen.get('reconnect').onclick();
  assert.equal(screen.get('reconnect').disabled, true);
  await screen.get('reconnect').onclick();
  assert.equal(screen.methods.filter(call => call.method === '/resume').length, 1);
  Object.assign(runtime, { state: 'starting', reason: 'starting', stage: 'device_lookup' });
  complete({ success: true }); await pending;
  assert.match(screen.get('runtimeText').textContent, /正在核对摄像头/);
  assert.match(screen.get('reconnectState').textContent, /已请求重新连接/);
  assert.equal(screen.get('reconnect').disabled, true);
  assert.equal(screen.methods.some(call => ['/select', '/auth/start'].includes(call.method)), false);
  assert.equal(screen.savedConfigs.length, 0);
});

test('reconnect guards healthy video, active connection attempts, missing selection and authentication changes', async () => {
  const base = { state: 'blocked', reason: 'home_request_failed', ready: false, selected: true, authenticated: true, region: 'cn' };
  for (const state of [{ state: 'ready', ready: true, videoReceived: true }, { state: 'starting' },
    { state: 'retrying' }, { selected: false }, { authenticated: false }, { paused: true }]) {
    const screen = await ui({ runtime: { ...base, ...state } });
    assert.equal(screen.get('reconnect').disabled, true);
    await screen.get('reconnect').onclick();
    assert.equal(screen.methods.some(call => call.method === '/resume'), false);
  }
  const region = await ui({ runtime: base });
  region.get('region').value = 'sg'; region.get('region').onchange();
  assert.equal(region.get('reconnect').disabled, true);
  await region.get('reconnect').onclick();
  assert.equal(region.methods.some(call => call.method === '/resume'), false);
  const auth = await ui({ runtime: base });
  await auth.get('login').onclick();
  assert.equal(auth.get('reconnect').disabled, true);
  await auth.get('reconnect').onclick();
  assert.equal(auth.methods.some(call => call.method === '/resume'), false);
  const unavailable = await ui({ runtime: base, statusError: { reason: 'plugin_not_running' } });
  assert.equal(unavailable.get('reconnect').disabled, true);
  await unavailable.get('reconnect').onclick();
  assert.equal(unavailable.methods.some(call => call.method === '/resume'), false);
});

test('a rejected reconnect preserves retry access and shows only the safe error', async () => {
  const screen = await ui({ runtime: { state: 'blocked', reason: 'home_request_failed', ready: false,
    selected: true, authenticated: true }, resume: async () => { throw { reason: 'home_request_failed', raw: 'PRIVATE_TOKEN' }; } });
  await screen.get('reconnect').onclick();
  assert.equal(screen.get('reconnect').disabled, false);
  assert.match(screen.get('reconnectState').textContent, /请求未完成/);
  assert.match(screen.get('error').textContent, /连接摄像头时暂未读到设备信息/);
  assert.doesNotMatch(screen.get('error').textContent, /无法读取家庭或设备列表|登录状态/);
  assert.doesNotMatch(screen.get('error').textContent, /PRIVATE/);
});

test('changing region cannot display old-region homes under the new region selector', async () => {
  const screen = await ui();
  screen.get('region').value = 'sg';
  screen.get('region').onchange();
  assert.equal(screen.get('load').disabled, true);
  assert.equal(screen.get('login').disabled, false);
  await screen.intervals[0]();
  assert.equal(screen.get('load').disabled, true);
  assert.match(screen.get('authState').textContent, /切换地区/);
  screen.get('region').value = 'cn';
  screen.get('region').onchange();
  assert.equal(screen.get('load').disabled, false);
});

test('connection stages, attempt number and elapsed time update while previous failures remain available', async () => {
  const runtime = { state: 'starting', reason: 'starting', stage: 'relay_connect', attempt: 2,
    connectingElapsedSeconds: 42, ready: false, videoReceived: false,
    lastFailure: 'connection_failed', lastFailureAt: '2026-10-23T11:59:00.000Z' };
  const screen = await ui({ runtime });
  assert.match(screen.get('runtimeText').textContent, /连接远程中继/);
  assert.match(screen.get('connectionDetail').textContent, /第 2 次.*已等待 42 秒/);
  assert.match(screen.get('connectionDetail').textContent, /上次连接.*远程连接未能建立/);
  screen.advance(3); screen.intervals[1]();
  assert.match(screen.get('connectionDetail').textContent, /已等待 45 秒/);
  runtime.stage = 'waiting_video'; runtime.connectingElapsedSeconds = 46;
  await screen.intervals[0]();
  assert.match(screen.get('runtimeText').textContent, /首个关键帧/);
  const report = JSON.parse(screen.get('diagnosticsReport').textContent);
  assert.equal(report.stage, 'waiting_video');
  assert.equal(report.lastFailure, 'connection_failed');
  assert.equal(report.lastFailureAt, '2026-10-23T11:59:00.000Z');
});

test('retry countdown takes precedence over failure text and counts down between status polls', async () => {
  const runtime = { state: 'retrying', reason: 'connection_failed', attempt: 2, retryInSeconds: 17,
    lastFailure: 'connection_failed', ready: false, videoReceived: true };
  const screen = await ui({ runtime });
  assert.match(screen.get('runtimeText').textContent, /17 秒后自动重试/);
  assert.equal(screen.get('runtimeStatus').dataset.live, 'false');
  screen.advance(7); screen.intervals[1]();
  assert.match(screen.get('runtimeText').textContent, /10 秒后自动重试/);
  screen.advance(10); screen.intervals[1]();
  assert.match(screen.get('runtimeText').textContent, /即将自动重试/);
  Object.assign(runtime, { state: 'starting', reason: 'starting', stage: 'authentication', attempt: 3, connectingElapsedSeconds: 1 });
  await screen.intervals[0]();
  assert.match(screen.get('runtimeText').textContent, /验证摄像头会话/);
  assert.match(screen.get('connectionDetail').textContent, /第 3 次.*已等待 1 秒/);
});

test('video is reported live only when ready and an actual video receipt are both confirmed', async () => {
  const runtime = { state: 'ready', reason: 'ready', ready: true, videoReceived: false };
  const screen = await ui({ runtime });
  assert.match(screen.get('runtimeText').textContent, /等待摄像头首帧/);
  assert.equal(screen.get('runtimeStatus').dataset.live, 'false');
  runtime.videoReceived = true;
  await screen.intervals[0]();
  assert.match(screen.get('runtimeText').textContent, /已收到摄像头视频/);
  assert.equal(screen.get('runtimeStatus').dataset.live, 'true');
  runtime.ready = false;
  await screen.intervals[0]();
  assert.equal(screen.get('runtimeStatus').dataset.live, 'false');
});

test('copied diagnostics match the safe report and omit device, source and authentication details', async () => {
  const runtime = { state: 'blocked', reason: 'connection_failed', ready: false, videoReceived: false,
    region: 'cn', attempt: 3, vendor: 4, lastFailure: 'connection_failed', lastFailureAt: '2026-10-23T11:59:00.000Z',
    deviceId: 'PRIVATE_DEVICE', homeId: 'PRIVATE_HOME', sourceUrl: 'http://127.0.0.1:1234/cam.ts?PRIVATE_URL',
    passToken: 'PRIVATE_TOKEN', serviceToken: 'PRIVATE_SESSION', lastError: 'PRIVATE_EXCEPTION', nested: { secret: 'PRIVATE_NESTED' },
    media: { snapshot: { requests: 4, successes: 3, lastBytes: 9107, lastElapsedMs: 2825,
      sourceUrl: 'PRIVATE_MEDIA_URL', passToken: 'PRIVATE_MEDIA_TOKEN', error: { text: 'PRIVATE_MEDIA_ERROR' } },
      stream: { starts: 1, state: 'starting', lastFailure: 'udp_unreachable', srtp_key: 'PRIVATE_SRTP_KEY' },
      lastEvent: { type: 'stream_failure', at: '2026-10-23T12:00:00.000Z', reason: 'udp_unreachable',
        exitCode: 1, signal: 'SIGTERM', command: ['PRIVATE_COMMAND'], endpoint: 'PRIVATE_ENDPOINT' } } };
  let copied;
  const screen = await ui({ runtime, clipboard: { async writeText(text) { copied = text; } } });
  assert.match(screen.get('runtimeText').textContent, /远程连接未能建立/);
  assert.deepEqual(JSON.parse(screen.get('diagnosticsReport').textContent), safeDiagnostics(runtime));
  assert.match(screen.get('mediaDetail').textContent, /快照 4 次.*直播 1 次/);
  await screen.get('copyDiagnostics').onclick();
  assert.equal(copied, screen.get('diagnosticsReport').textContent);
  assert.doesNotMatch(copied, /PRIVATE_|deviceId|homeId|sourceUrl|passToken|serviceToken|lastError|nested/);
  assert.match(screen.get('diagnosticsHint').textContent, /已复制/);
});

test('camera source readiness does not imply HomeKit has requested a snapshot or live stream', async () => {
  const runtime = { state: 'ready', reason: 'ready', ready: true, videoReceived: true,
    media: { snapshot: { requests: 0, successes: 0 }, stream: { starts: 0, firstFrames: 0, state: 'idle' }, lastEvent: null } };
  const screen = await ui({ runtime });
  assert.equal(screen.get('runtimeStatus').dataset.live, 'true');
  assert.match(screen.get('runtimeText').textContent, /已收到摄像头视频/);
  assert.match(screen.get('mediaDetail').textContent, /快照 0 次.*直播 0 次/);
  runtime.media.snapshot.requests = 1;
  runtime.media.snapshot.successes = 1;
  runtime.media.stream.starts = 1;
  runtime.media.stream.firstFrames = 1;
  runtime.media.stream.state = 'active';
  await screen.intervals[0]();
  assert.match(screen.get('mediaDetail').textContent, /快照 1 次.*直播 1 次/);
  assert.equal(JSON.parse(screen.get('diagnosticsReport').textContent).media.stream.state, 'active');
});

test('unknown nested media values are absent from both visible counts and copied diagnostics', async () => {
  const runtime = { state: 'ready', ready: true, videoReceived: true, media: {
    snapshot: { requests: 'PRIVATE_REQUESTS', lastElapsedMs: 'PRIVATE_ELAPSED' },
    stream: { starts: -1, state: 'PRIVATE_STATE' },
    lastEvent: { type: 'PRIVATE_EVENT', at: '2026-10-23T12:00:00.000Z', error: 'PRIVATE_ERROR' },
  } };
  let copied;
  const screen = await ui({ runtime, clipboard: { async writeText(text) { copied = text; } } });
  assert.equal(screen.get('mediaDetail').textContent, '');
  await screen.get('copyDiagnostics').onclick();
  assert.deepEqual(JSON.parse(copied), safeDiagnostics(runtime));
  assert.doesNotMatch(copied, /PRIVATE|media/);
});

test('clipboard absence has a manual-copy fallback without disturbing connection status', async () => {
  const screen = await ui({ runtime: { state: 'starting', stage: 'device_lookup', ready: false } });
  await screen.get('copyDiagnostics').onclick();
  assert.match(screen.get('diagnosticsHint').textContent, /手动选中.*复制/);
  assert.match(screen.get('runtimeText').textContent, /核对摄像头/);
  assert.equal(screen.get('error').textContent, '');
});

test('missing local components preserve the import instructions and disabled login controls', async () => {
  const screen = await ui({ components: { ready: false }, statusError: { reason: 'plugin_not_running' } });
  assert.equal(screen.get('components').classList.contains('hide'), false);
  assert.equal(screen.get('bootstrap').classList.contains('hide'), false);
  assert.equal(screen.get('login').disabled, true);
  assert.equal(screen.get('load').disabled, true);
});


test('camera audio receipt and two-way capability render only confirmed runtime metadata', async () => {
  const runtime={ready:true,videoReceived:true,audio:{enabled:true,received:false,talkbackEnabled:true}};
  const screen=await ui({runtime});
  assert.match(screen.get('audioDetail').textContent,/等待摄像头声音/);
  Object.assign(runtime.audio,{received:true,talkbackSupported:true,codec:'PCMA',sampleRate:8000,channels:1});
  await screen.intervals[0]();
  assert.match(screen.get('audioDetail').textContent,/已收到真实摄像头声音.*双向对讲/);
  assert.deepEqual(JSON.parse(screen.get('diagnosticsReport').textContent),safeDiagnostics(runtime));
});

test('night vision controls remain disabled until an explicit read confirms the real camera mode', async () => {
  const screen = await ui({ nightGet: async () => ({ mode: 'off' }) });
  assert.equal(screen.get('nightMode').disabled, true);
  assert.equal(screen.get('nightSave').disabled, true);
  assert.equal(screen.methods.some(call => call.method.startsWith('/night/')), false);
  await screen.intervals[0]();
  assert.equal(screen.methods.some(call => call.method.startsWith('/night/')), false);
  await screen.get('nightRead').onclick();
  assert.equal(screen.get('nightMode').value, 'off');
  assert.equal(screen.get('nightMode').disabled, false);
  assert.equal(screen.get('nightSave').disabled, false);
  assert.match(screen.get('nightState').textContent, /摄像头已确认：关闭/);
  assert.deepEqual(screen.methods.filter(call => call.method.startsWith('/night/')).map(call => call.method), ['/night/get']);
});

test('night mode writes send only the chosen policy and show the actual confirmed result', async () => {
  const screen = await ui({ nightGet: async () => ({ mode: 'auto' }), nightSet: async () => ({ mode: 'on', raw: 'PRIVATE_TOKEN' }) });
  await screen.get('nightRead').onclick();
  screen.get('nightMode').value = 'on';
  await screen.get('nightSave').onclick();
  const writes = screen.methods.filter(call => call.method === '/night/set');
  assert.equal(writes.length, 1);
  assert.equal(JSON.stringify(writes[0].payload), '{"mode":"on"}');
  assert.equal(screen.get('nightMode').value, 'on');
  assert.match(screen.get('nightState').textContent, /摄像头已确认：开启/);
  assert.doesNotMatch(screen.get('nightState').textContent, /PRIVATE/);
});

test('failed or malformed first reads preserve disabled night controls and never expose raw errors', async () => {
  for (const nightGet of [async () => { throw { requestError: { reason: 'night_vision_unsupported', raw: 'PRIVATE_TOKEN' } }; },
    async () => ({ mode: 'PRIVATE_TOKEN' }), async () => { throw new Error('PRIVATE_TOKEN'); }]) {
    const screen = await ui({ nightGet });
    await screen.get('nightRead').onclick();
    assert.equal(screen.get('nightMode').disabled, true);
    assert.equal(screen.get('nightSave').disabled, true);
    assert.equal(screen.get('nightRead').disabled, false);
    assert.doesNotMatch(screen.get('nightState').textContent, /PRIVATE/);
    assert.equal(screen.methods.some(call => call.method === '/night/set'), false);
  }
});

test('an unconfirmed write requires a fresh read and cannot leave an optimistic enabled mode control', async () => {
  const screen = await ui({ nightSet: async () => { throw { reason: 'night_vision_not_applied', raw: 'PRIVATE_TOKEN' }; } });
  await screen.get('nightRead').onclick();
  screen.get('nightMode').value = 'off';
  await screen.get('nightSave').onclick();
  assert.match(screen.get('nightState').textContent, /尚未确认新模式/);
  assert.equal(screen.get('nightMode').disabled, true);
  assert.equal(screen.get('nightSave').disabled, true);
  await screen.get('nightRead').onclick();
  assert.equal(screen.get('nightMode').value, 'auto');
  assert.equal(screen.get('nightSave').disabled, false);
});

test('camera selection, account and region changes require a new night-mode read', async () => {
  for (const context of ['camera', 'account', 'region']) {
    const screen = await ui();
    await screen.get('nightRead').onclick();
    assert.equal(screen.get('nightMode').disabled, false);
    if (context === 'camera') { await screen.get('load').onclick(); await screen.get('save').onclick(); }
    if (context === 'account') await screen.get('login').onclick();
    if (context === 'region') { screen.get('region').value = 'sg'; screen.get('region').onchange(); }
    assert.equal(screen.get('nightMode').disabled, true);
    assert.equal(screen.get('nightSave').disabled, true);
    assert.match(screen.get('nightState').textContent, /读取摄像头实际模式后可修改/);
  }
});

test('a delayed old-context night response cannot re-enable controls after a region change', async () => {
  let release;
  const screen = await ui({ nightGet: () => new Promise(resolve => { release = resolve; }) });
  const pending = screen.get('nightRead').onclick();
  assert.equal(screen.get('nightMode').disabled, true);
  assert.equal(screen.get('nightRead').disabled, true);
  screen.get('region').value = 'sg'; screen.get('region').onchange();
  release({ mode: 'on' }); await pending;
  assert.equal(screen.get('nightMode').disabled, true);
  assert.equal(screen.get('nightSave').disabled, true);
  assert.match(screen.get('nightState').textContent, /读取摄像头实际模式后可修改/);
});

test('feature configuration preserves bridge identity, advanced settings and additional plugin entries', async () => {
  const configs = [{ platform: 'MijiaRemoteCamera', region: 'sg', name: '摄像头子桥',
    _bridge: { username: '0E:11:22:33:44:55', port: 52012 }, quality: 0, runtimeDirectory: '/components',
    videoConfig: { maxWidth: 1920 }, enableAudio: false, enableTalkback: false, enableNightVision: true },
  { platform: 'MijiaRemoteCamera', name: '第二配置', _bridge: { port: 52013 } }];
  const original = JSON.parse(JSON.stringify(configs));
  const screen = await ui({ configs });
  assert.equal(screen.get('enableAudio').checked, false);
  assert.equal(screen.get('enableTalkback').disabled, true);
  screen.get('enableAudio').checked = true; screen.get('enableAudio').onchange();
  assert.equal(screen.get('enableTalkback').disabled, false);
  screen.get('enableTalkback').checked = true;
  screen.get('enableNightVision').checked = false;
  screen.get('enablePtzSwitches').checked = true;
  await screen.get('saveFeatures').onclick();
  assert.equal(screen.saveCalls(), 1);
  assert.deepEqual(screen.savedConfigs, [[{ ...original[0], enableAudio: true, enableTalkback: true, enableNightVision: false, enablePtzSwitches: true }, original[1]]]);
  assert.deepEqual(configs, original);
  assert.match(screen.get('featureState').textContent, /重启摄像头子桥/);
  assert.equal(screen.methods.some(call => call.method === '/night/set'), false);
});

test('the settings panel renders complete camera IDs as text without requesting discovery or saving configuration', async () => {
  const screen = await ui({deviceInventory:[{name:'<Room>',id:'9007199254740993123',ip:'192.0.2.2',mac:''},
    {name:'<Room>',id:'9007199254740993124',ip:'',mac:''}]});
  const rows = screen.get('networkRows').children.map(row => row.children.map(cell => cell.textContent));
  assert.deepEqual(rows,[['<Room>','9007199254740993123','192.0.2.2','未提供'],['<Room>','9007199254740993124','未提供','未提供']]);
  await screen.get('networkRefresh').onclick();
  assert.equal(screen.methods.filter(call => call.method === '/device-identifiers').length,2);
  assert.equal(screen.methods.some(call => ['/devices','/homes','/auth/start'].includes(call.method)),false);
  assert.equal(screen.saveCalls(),0);
});

test('adding a simultaneous camera preserves the primary, pairing config and other entries without selecting it', async () => {
  const existing = { deviceId: '800', homeId: '202', homeOwner: '11', name: 'Existing', model: 'chuangmi.camera.xiaobai', region: 'cn', matterPort: 5541 };
  const configs = [{ platform: 'MijiaRemoteCamera', region: 'cn', matterPort: 5540, enableMatter: true,
    _bridge: { username: '0E:11:22:33:44:55', port: 52012 }, runtimeDirectory: '/private/components', additionalCameras: [existing] },
  { platform: 'OtherPlugin', name: 'Unchanged' }];
  const original = JSON.parse(JSON.stringify(configs));
  const screen = await ui({ configs });
  assert.equal(screen.get('addCamera').disabled, true);
  await screen.get('load').onclick();
  assert.equal(screen.get('addCamera').disabled, false);
  await screen.get('addCamera').onclick();
  assert.equal(screen.saveCalls(), 1);
  assert.equal(screen.methods.some(call => ['/select', '/resume', '/pause', '/auth/start'].includes(call.method)), false);
  assert.deepEqual(screen.savedConfigs[0], [{ ...original[0], additionalCameras: [existing,
    { deviceId: '801', homeId: '202', homeOwner: '11', name: '摄像头', model: 'chuangmi.camera.061a01', region: 'cn', matterPort: 5542 }] }, original[1]]);
  assert.deepEqual(configs, original);
  assert.match(screen.get('additionalState').textContent, /重启摄像头子桥/);
  await screen.get('addCamera').onclick();
  assert.equal(screen.saveCalls(), 1);
  assert.match(screen.get('additionalState').textContent, /已在同时运行列表/);
});

test('removing a simultaneous camera only changes its config and retains the primary and pairings', async () => {
  const existing = { deviceId: '801', homeId: '202', homeOwner: '11', name: '<Camera>', model: 'chuangmi.camera.xiaobai', region: 'cn', matterPort: 5541 };
  const configs = [{ platform: 'MijiaRemoteCamera', matterPort: 5540, _bridge: { username: 'UNCHANGED' }, additionalCameras: [existing] }];
  const screen = await ui({ configs });
  const row = screen.get('additionalCameraList').children[0];
  assert.equal(row.children[0].textContent.includes('<Camera>'), true);
  await row.children[1].onclick();
  assert.deepEqual(screen.savedConfigs[0], [{ ...configs[0], additionalCameras: [] }]);
  assert.equal(screen.methods.some(call => ['/select', '/pause', '/resume'].includes(call.method)), false);
  assert.match(screen.get('additionalState').textContent, /配对记录会保留/);
});

test('simultaneous camera addition rejects primary duplicates, invalid discovery and the seven-camera limit', async () => {
  const primary = await ui({ runtime: { state: 'ready', ready: true, cameras: [{ primary: true, deviceId: '801', name: 'Primary' }] } });
  await primary.get('load').onclick();
  await primary.get('addCamera').onclick();
  assert.equal(primary.saveCalls(), 0);
  assert.match(primary.get('additionalState').textContent, /主摄像头/);
  const invalid = await ui({ deviceList: async () => [{ deviceId: 'bad id', name: 'Invalid', model: 'chuangmi.camera.xiaobai' }] });
  await invalid.get('load').onclick();
  await invalid.get('addCamera').onclick();
  assert.equal(invalid.saveCalls(), 0);
  const full = await ui({ configs: [{ platform: 'MijiaRemoteCamera', additionalCameras: Array.from({ length: 7 }, (_, i) => ({ deviceId: String(900 + i), matterPort: 5541 + i, name: 'Existing' })) }] });
  await full.get('load').onclick();
  await full.get('addCamera').onclick();
  assert.equal(full.saveCalls(), 0);
  assert.match(full.get('additionalState').textContent, /最多.*7/);
});

test('camera summaries require real received video and never render raw source or account details', async () => {
  const runtime = { state: 'blocked', reason: 'connection_failed', cameras: [
    { name: '<Xiaobai>', model: 'chuangmi.camera.xiaobai', ready: true, videoReceived: true, primary: false, sourceUrl: 'PRIVATE_SOURCE', serviceToken: 'PRIVATE_TOKEN' },
    { name: 'C500 Pro', model: 'chuangmi.camera.061a01', ready: false, videoReceived: false, primary: true, state: 'starting', stage: 'relay_connect', matter: { enabled: true, running: true } },
    { name: 'No frame', ready: true, videoReceived: false },
  ] };
  const screen = await ui({ runtime });
  const rows = screen.get('cameraConnections').children.map(row => row.textContent);
  assert.match(rows[0], /<Xiaobai>.*已收到视频/);
  assert.match(rows[1], /C500 Pro.*正在连接远程中继.*Matter 就绪/);
  assert.doesNotMatch(rows[1], /已收到视频/);
  assert.match(rows[2], /等待视频首帧/);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE_SOURCE|PRIVATE_TOKEN|sourceUrl|serviceToken/);
  assert.doesNotMatch(screen.get('diagnosticsReport').textContent, /PRIVATE_SOURCE|PRIVATE_TOKEN|<Xiaobai>/);
});

test('simultaneous camera and feature saves merge without overwriting either change', async () => {
  const screen = await ui({ configs: [{ platform: 'MijiaRemoteCamera', matterPort: 5540,
    enableAudio: true, _bridge: { username: 'UNCHANGED' } }] });
  await screen.get('load').onclick();
  const adding = screen.get('addCamera').onclick();
  screen.get('enableAudio').checked = false;
  const features = screen.get('saveFeatures').onclick();
  await Promise.all([adding, features]);
  assert.equal(screen.savedConfigs.length, 2);
  const config = screen.savedConfigs[1][0];
  assert.equal(config.additionalCameras[0].deviceId, '801');
  assert.equal(config.enableAudio, false);
  assert.equal(config._bridge.username, 'UNCHANGED');
});

test('late discovery from another home cannot change the device saved as an additional camera', async () => {
  let finishOld;
  const screen = await ui({
    homeList: async () => [{ id: '202', ownerId: '11', name: 'First' }, { id: '203', ownerId: '11', name: 'Second' }],
    deviceList: ({ homeId }) => homeId === '202' ? new Promise(resolve => { finishOld = resolve; })
      : Promise.resolve([{ deviceId: '802', model: 'chuangmi.camera.xiaobai', name: 'Second camera' }]),
  });
  const first = screen.get('load').onclick();
  await new Promise(setImmediate);
  screen.get('homes').value = '1';
  await screen.get('homes').onchange();
  finishOld([{ deviceId: '801', model: 'chuangmi.camera.xiaobai', name: 'First camera' }]);
  await first;
  await screen.get('addCamera').onclick();
  assert.equal(screen.savedConfigs[0][0].additionalCameras[0].homeId, '203');
  assert.equal(screen.savedConfigs[0][0].additionalCameras[0].deviceId, '802');
});

test('additional camera saving is suspended during account authorization and region changes', async () => {
  const screen = await ui();
  await screen.get('load').onclick();
  await screen.get('login').onclick();
  assert.equal(screen.get('addCamera').disabled, true);
  await screen.get('addCamera').onclick();
  assert.equal(screen.saveCalls(), 0);
  const changed = await ui();
  await changed.get('load').onclick();
  changed.get('region').value = 'sg';
  changed.get('region').onchange();
  assert.equal(changed.get('addCamera').disabled, true);
  await changed.get('addCamera').onclick();
  assert.equal(changed.saveCalls(), 0);
});
