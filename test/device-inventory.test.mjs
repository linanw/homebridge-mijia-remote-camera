import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const hash = text => createHash('sha256').update(text).digest('hex');
const write = (file, data) => writeFile(file, JSON.stringify(data));

test('the Homebridge UI server reads only camera IDs and network addresses in the configured account', async t => {
  const home = await mkdtemp(join(tmpdir(), 'mijia-device-info-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const base = join(home, 'mijia-remote-camera');
  await mkdir(join(base,'.micam'), {recursive: true});
  await write(join(base,'selection.json'), {deviceId:'9007199254740993125', name:'Existing camera', homeOwner:'123',secret:'omitted'});
  await write(join(base,'.micam/credentials.json'), {region:'cn',userId:'123',deviceId:'auth-client',serviceToken:'omitted'});
  const child = fork(join(root,'homebridge-ui/server.js'), [], {env:{...process.env,HOMEBRIDGE_STORAGE_PATH:home},stdio:['ignore','ignore','ignore','ipc']});
  t.after(() => child.kill());
  assert.equal((await once(child,'message'))[0].action,'ready');
  const request = async () => {
    const response = once(child,'message');
    child.send({action:'request',path:'/device-identifiers',requestId:1,body:{source:'/unrelated'}});
    const [message] = await response; assert.equal(message.payload.success,true);
    return message.payload.data;
  };
  assert.deepEqual(await request(),[{id:'9007199254740993125',name:'Existing camera',ip:'',mac:''}]);
  for (const [account,devices] of [
    ['123',[{name:'Same',id:'9007199254740993123',ip:'fd00::3',mac:'001122334455',password:'omitted'},
      {name:'Same',id:'9007199254740993124',ip:'hostname',mac:'invalid'}]],
    ['124',[{name:'Other account',id:'888',ip:'192.0.2.1'}]],
  ]) {
    const dir = join(base,'device-inventory',hash('cn:'+account));
    await mkdir(dir,{recursive:true}); await write(join(dir,hash('123:456')+'.json'),devices);
  }
  assert.deepEqual(await request(),[
    {name:'Same',id:'9007199254740993123',ip:'fd00::3',mac:'00:11:22:33:44:55'},
    {name:'Same',id:'9007199254740993124',ip:'',mac:''},
    {id:'9007199254740993125',name:'Existing camera',ip:'',mac:''},
  ]);
});

test('the shipped camera adapter projects paginated authenticated discovery without additional requests',
  {skip: !existsSync(join(root,'assets/micam.jar')) || spawnSync('javac',['-version']).status !== 0}, async t => {
    const dir = await mkdtemp(join(tmpdir(),'mijia-discovery-'));
    t.after(() => rm(dir,{recursive:true,force:true}));
    const cp = [join(root,'assets/micam.jar'),join(root,'backend/bridge.jar'),dir].join(':');
    const compiled = spawnSync('javac',['--release','21','-cp',cp,'-d',dir,join(root,'test/fixtures/CameraInventoryProbe.java')],{encoding:'utf8'});
    assert.equal(compiled.status,0,compiled.stderr);
    const run = spawnSync(join(root,'assets/runtime/java/bin/java'),['-cp',cp,'mijia.bridge.CameraInventoryProbe'],{encoding:'utf8'});
    assert.equal(run.status,0,run.stderr);
  });
