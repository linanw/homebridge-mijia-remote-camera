import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { createUnifiedUiHandlers } from '../homebridge-ui/server.js';
import { readUnifiedInventory } from '../homebridge-ui/device-inventory.mjs';
import { startRpcServer } from '../lib/rpc.mjs';

const a={id:'account-a',label:'家庭 A',region:'cn',authenticated:true};
const b={id:'account-b',label:'家庭 B',region:'sg',authenticated:true};
const cam={accountId:a.id,deviceId:'9007199254740993125',homeId:'100',homeOwner:'12',name:'摄像头',model:'chuangmi.camera.123',kind:'camera',matterPort:5540};
const fan={accountId:a.id,deviceId:'200',homeId:'101',homeOwner:'12',name:'风扇',model:'dmaker.fan.p5',kind:'fan'};
const lamp={accountId:b.id,deviceId:'200',homeId:'102',homeOwner:'12',name:'台灯',model:'yeelink.light.lamp1',kind:'lamp'};
const lanFan={...fan,accountId:'local',transport:'lan',region:'local',homeId:'0',homeOwner:'0'};

class Element {
  constructor() {
    this.value='';this.checked=false;this.disabled=false;this.textContent='';this.children=[];this.dataset={};
    const classes=new Set();
    this.classList={add:value=>classes.add(value),remove:value=>classes.delete(value),
      contains:value=>classes.has(value),toggle:(value,enabled)=>enabled?classes.add(value):classes.delete(value)};
  }
  replaceChildren(){this.children=[];this.value='';}
  append(value){this.children.push(value);if(this.children.length===1)this.value=value.value;}
  removeAttribute(name){delete this[name];}
  setAttribute(name,value){this[name]=value;}
}
async function screen({configs, discover, legacy, accounts=[a,b], cameras=[], inventory=[],importCandidates=[]}={}) {
  const html=await readFile(new URL('../homebridge-ui/public/index.html',import.meta.url),'utf8');
  const script=html.match(/<script>([\s\S]*)<\/script>/)[1];
  const elements=new Map();
  const get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  for(const match of html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g)) {
    const el=get(match[1]);el.disabled=/\sdisabled(?:\s|>)/.test(match[0]);
    for(const value of (match[0].match(/\bclass="([^"]*)"/)?.[1]||'').split(/\s+/).filter(Boolean))el.classList.add(value);
  }
  get('region').value='cn';get('profileRegion').value='cn';
  const calls=[],saved=[],timers=[],intervals=[];
  let stored=configs??[{platform:'MijiaRemoteCamera',accounts:[a,b],devices:[]}];
  const homebridge={hideSchemaForm(){},getPluginConfig:async()=>stored,
    updatePluginConfig:async value=>{stored=JSON.parse(JSON.stringify(value));saved.push(stored);},savePluginConfig:async()=>{},
    request:async(path,payload)=>{
      calls.push({path,payload});
      if(path==='/unified/status')return {accounts,cameras,devices:[]};
      if(path==='/unified/accounts')return {accounts};
      if(path==='/status')return {state:'idle',region:'cn'};
      if(path==='/unified/legacy/selection')return legacy;
      if(path==='/unified/import-existing')return {devices:importCandidates};
      if(path==='/components')return {ready:true};
      if(path.endsWith('/device-identifiers'))return inventory;
      if(path==='/unified/discover')return discover(payload.accountId);
      if(path==='/unified/auth/start')return {loginId:'login',loginUrl:'https://account.xiaomi.com/login'};
      if(path==='/unified/auth/status')return {state:'idle'};
      if(path==='/unified/night/get')return {mode:'auto'};
      if(path==='/unified/night/set')return {mode:payload.mode};
      return {};
    }};
  vm.runInContext(script,vm.createContext({homebridge,URL,Date,
    document:{getElementById:get,createElement:()=>new Element()},window:{addEventListener(){}},
    setTimeout:fn=>{timers.push(fn);return timers.length;},clearTimeout(){},
    setInterval:fn=>{intervals.push(fn);return intervals.length;},clearInterval(){}}));
  await new Promise(setImmediate);await new Promise(setImmediate);
  return {get,calls,saved,intervals,timers,stored:()=>stored};
}
const home=id=>({homeId:id,homeOwner:'12',name:'同名家庭'});
const discovery=id=>id===a.id?{homes:[home('100'),home('101')],devices:[cam,fan]}:{homes:[home('102')],devices:[lamp]};
const action=(row,index)=>row.children[index].children[0];

test('unified management enables devices across accounts, homes and duplicate IDs in different regions',async()=>{
  const ui=await screen({discover:discovery});
  assert.equal(ui.get('legacyAuth').classList.contains('hide'),true);
  assert.equal(ui.get('profile').children.length,2);
  await ui.get('profileDiscover').onclick();
  assert.equal(ui.get('unifiedHome').children.length,3);
  ui.get('unifiedHome').value=JSON.stringify(['12','101']);ui.get('unifiedHome').onchange();
  assert.equal(ui.get('unifiedDiscovered').children.length,1);
  await action(ui.get('unifiedDiscovered').children[0],4).onclick();
  assert.equal(ui.stored()[0].devices[0].deviceId,'200');
  ui.get('profile').value=b.id;ui.get('profile').onchange();
  assert.equal(ui.get('unifiedDiscovered').children.length,0);
  await ui.get('profileDiscover').onclick();
  await action(ui.get('unifiedDiscovered').children[0],4).onclick();
  assert.deepEqual(ui.stored()[0].devices.map(device=>[device.accountId,device.homeId]),[[a.id,'101'],[b.id,'102']]);
  assert.deepEqual(ui.calls.filter(call=>call.path==='/unified/discover').map(call=>call.payload.accountId),[a.id,b.id]);
  await action(ui.get('unifiedEnabled').children[0],4).onclick();
  assert.deepEqual(ui.stored()[0].devices.map(device=>device.accountId),[b.id]);
});

test('late account discovery cannot replace another profile’s device selection',async()=>{
  let complete;
  const ui=await screen({discover:id=>id===a.id?new Promise(resolve=>{complete=resolve;}):discovery(id)});
  const pending=ui.get('profileDiscover').onclick();
  ui.get('profile').value=b.id;ui.get('profile').onchange();
  await ui.get('profileDiscover').onclick();
  complete(discovery(a.id));await pending;
  assert.equal(ui.get('unifiedDiscovered').children[0].children[0].textContent,lamp.name+' · '+lamp.model+' · ID '+lamp.deviceId);
  await action(ui.get('unifiedDiscovered').children[0],4).onclick();
  assert.equal(ui.stored()[0].devices[0].accountId,b.id);
});

test('legacy migration preserves existing camera selection, additional ports and bridge configuration',async()=>{
  const oldConfig={platform:'MijiaRemoteCamera',name:'米家远程摄像头',_bridge:{username:'existing'},matterPort:5540,additionalCameras:[{...cam,deviceId:'999',matterPort:5541}]};
  const old={...cam,accountId:'legacy'},next={...old,deviceId:'999',matterPort:5541};
  const ui=await screen({configs:[oldConfig],legacy:{account:{id:'legacy',label:'原米家账户',region:'cn'},devices:[old,next]}});
  await ui.get('migrateUnified').onclick();
  assert.deepEqual(ui.stored()[0].accounts,[{id:'legacy',label:'原米家账户',region:'cn'}]);
  assert.deepEqual(ui.stored()[0].devices,[old,next]);
  assert.deepEqual(ui.stored()[0]._bridge,oldConfig._bridge);
  assert.equal(ui.get('unifiedManager').classList.contains('hide'),false);
});

test('importing existing devices explicitly preserves cameras and adds local and cloud accessories without credentials',async()=>{
  const old={...cam,accountId:'legacy',region:'cn'};
  const cloudLamp={...lamp,deviceId:'201',accountId:'legacy',region:'cn'};
  const oldConfig={platform:'MijiaRemoteCamera',name:'米家远程摄像头',matterPort:5540};
  const ui=await screen({configs:[oldConfig],legacy:{account:{id:'legacy',label:'原米家账户',region:'cn'},devices:[old]},
    importCandidates:[{...lanFan,token:'PRIVATE',ip:'192.0.2.1'},{...cloudLamp,token:'PRIVATE'}]});
  assert.equal(ui.calls.some(call=>call.path==='/unified/import-existing'),false);
  await ui.get('legacyImport').onclick();
  assert.deepEqual(ui.stored()[0].accounts,[{id:'legacy',label:'原米家账户',region:'cn'}]);
  assert.deepEqual(ui.stored()[0].devices,[old,lanFan,cloudLamp]);
  assert.doesNotMatch(JSON.stringify(ui.stored()),/PRIVATE|192\.0\.2\.1/);
  assert.match(ui.get('unifiedEnabled').children[1].children[1].textContent,/局域网/);
  const before=ui.saved.length;
  await ui.get('unifiedImport').onclick();
  assert.equal(ui.saved.length,before);
});

test('a matching local device prevents duplicate publication when discovered in a cloud home',async()=>{
  const ui=await screen({configs:[{platform:'MijiaRemoteCamera',accounts:[a],devices:[lanFan]}],discover:discovery});
  await ui.get('profileDiscover').onclick();
  const row=ui.get('unifiedDiscovered').children.find(row=>row.children[0].textContent.includes(fan.name));
  assert.match(action(row,4).textContent,/其他连接/);
  assert.equal(action(row,4).disabled,true);
  assert.equal(ui.get('profile').children.some(option=>option.value==='local'),false);
});

test('an imported cloud match can use a different registered account and region',async()=>{
  const ui=await screen({configs:[{platform:'MijiaRemoteCamera',accounts:[a],devices:[]}],
    importCandidates:[{...lamp,region:b.region}]});
  await ui.get('unifiedImport').onclick();
  assert.deepEqual(ui.stored()[0].accounts.map(value=>value.id),[a.id,b.id]);
  assert.equal(ui.stored()[0].devices[0].accountId,b.id);
  assert.equal(ui.stored()[0].devices[0].region,b.region);
});

test('camera operations target the selected account and device, with selection-specific settings',async()=>{
  const camB={...cam,accountId:b.id,deviceId:'999',matterPort:5541,enableNightVision:false};
  const ui=await screen({configs:[{platform:'MijiaRemoteCamera',accounts:[a,b],devices:[cam,camB]}],
    cameras:[{...cam,state:'ready',ready:true},{...camB,state:'ready',ready:true}]});
  await ui.get('nightRead').onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.find(call=>call.path==='/unified/night/get').payload)),{accountId:a.id,deviceId:cam.deviceId});
  ui.get('unifiedCamera').value=JSON.stringify([b.id,camB.homeOwner,camB.deviceId]);ui.get('unifiedCamera').onchange();
  await new Promise(setImmediate);
  assert.equal(ui.get('nightSave').disabled,true);
  assert.equal(ui.get('matterPort').value,'5541');
  assert.equal(ui.get('enableNightVision').checked,false);
  await ui.get('nightRead').onclick();
  ui.get('nightMode').value='off';await ui.get('nightSave').onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.find(call=>call.path==='/unified/night/set').payload)),{accountId:b.id,deviceId:'999',mode:'off'});
  ui.get('enableNightVision').checked=true;await ui.get('saveFeatures').onclick();
  assert.equal(ui.stored()[0].devices[0].enableNightVision,undefined);
  assert.equal(ui.stored()[0].devices[1].enableNightVision,true);
});


test('polling an unchanged device list retains the existing buttons and option nodes',async()=>{
  const ui=await screen({configs:[{platform:'MijiaRemoteCamera',accounts:[a,b],devices:[cam,fan]}],
    cameras:[{...cam,state:'ready',ready:true}],discover:discovery});
  await ui.get('profileDiscover').onclick();
  const enabled=action(ui.get('unifiedEnabled').children[0],4);
  const profileOption=ui.get('profile').children[0];
  const discovered=action(ui.get('unifiedDiscovered').children[0],4);
  await ui.intervals[0]();
  assert.equal(action(ui.get('unifiedEnabled').children[0],4),enabled);
  assert.equal(ui.get('profile').children[0],profileOption);
  assert.equal(action(ui.get('unifiedDiscovered').children[0],4),discovered);
});

test('unified server validates scopes and only returns safe discovery and status views',async()=>{
  const calls=[];
  const handlers=createUnifiedUiHandlers({async request(method,payload){
    calls.push({method,payload});
    if(method==='discover')return {homes:[{...home('100'),token:'PRIVATE'}],devices:[{...cam,token:'PRIVATE'},lamp]};
    if(method==='import.existing')return {devices:[{...lanFan,token:'PRIVATE',ip:'192.0.2.1'},
      {...lamp,accountId:'legacy',region:'cn',token:'PRIVATE'},cam,{...lanFan,accountId:'other'}]};
    if(method==='status')return {accounts:[{...a,userId:'PRIVATE',token:'PRIVATE'}],cameras:[{...cam,state:'ready',metadata:{secret:'PRIVATE'}}],devices:[{...fan,token:'PRIVATE'}]};
    return {};
  }});
  const response=await handlers['/unified/discover']({accountId:a.id,unsafe:'PRIVATE'});
  assert.equal(response.devices.length,1);assert.equal(response.homes.length,1);
  assert.doesNotMatch(JSON.stringify(response),/PRIVATE/);
  assert.deepEqual(calls[0],{method:'discover',payload:{accountId:a.id}});
  await handlers['/unified/discover']({accountId:'_valid-profile'});
  assert.deepEqual(calls.at(-1),{method:'discover',payload:{accountId:'_valid-profile'}});
  assert.doesNotMatch(JSON.stringify(await handlers['/unified/status']({})),/PRIVATE/);
  const imported=await handlers['/unified/import-existing']({token:'PRIVATE',source:'./other'});
  assert.equal(imported.devices.length,2);
  assert.equal(imported.devices[0].transport,'lan');
  assert.doesNotMatch(JSON.stringify(imported),/PRIVATE|192\.0\.2\.1/);
  assert.deepEqual(calls.at(-1),{method:'import.existing',payload:{}});
  await handlers['/unified/night/set']({accountId:b.id,deviceId:'999',mode:'auto',secret:'PRIVATE'});
  assert.deepEqual(calls.at(-1),{method:'night.set',payload:{mode:'auto',accountId:b.id,deviceId:'999'}});
  await assert.rejects(handlers['/unified/night/set']({accountId:'../bad',deviceId:'999',mode:'auto'}));
  await assert.rejects(handlers['/unified/night/set']({accountId:b.id,deviceId:'999',mode:'invalid'}));
});

test('unified Device ID panel is cache-only and omits credentials, owner and profile data',async t=>{
  const root=await mkdtemp(join(tmpdir(),'unified-inventory-ui-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(root,'unified'));
  const values=[{...fan,region:'cn',ip:'192.0.2.1',mac:'001122334455',token:'PRIVATE'},
    {...lamp,region:'sg',ip:'invalid',mac:'invalid',password:'PRIVATE'}];
  await writeFile(join(root,'unified','inventory.json'),JSON.stringify(values));
  const devices=await readUnifiedInventory(root);
  assert.deepEqual(devices,[
    {id:'200',name:'风扇',region:'cn',homeName:'',ip:'192.0.2.1',mac:'00:11:22:33:44:55'},
    {id:'200',name:'台灯',region:'sg',homeName:'',ip:'',mac:''},
  ]);
  const ui=await screen({inventory:devices});
  assert.equal(ui.get('networkRows').children.length,2);
  assert.equal(ui.get('networkRows').children[0].children[2].textContent,'200');
  assert.equal(ui.calls.some(call=>call.path.includes('/discover')),false);
});

test('inventory collapses only LAN devices with a verified matching cloud DID, model and IP',async t=>{
  const root=await mkdtemp(join(tmpdir(),'mijia-inventory-transport-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(root,'unified'));
  const cloud={...fan,region:'cn',ip:'192.0.2.1'};
  const local={...lanFan,ip:cloud.ip};
  await writeFile(join(root,'unified','inventory.json'),JSON.stringify([
    local,cloud,{...cloud,region:'sg'},
    {...local,deviceId:'201',ip:'192.0.2.2'},{...cloud,deviceId:'201',ip:'192.0.2.3'},
    {...local,deviceId:'202',ip:''},{...cloud,deviceId:'202',ip:''},
    {...local,deviceId:'203',model:'other.fan.1'},{...cloud,deviceId:'203'},
  ]));
  const rows=await readUnifiedInventory(root);
  assert.deepEqual(rows.filter(value=>value.id===fan.deviceId).map(value=>[value.region,value.localMatch]),[['cn',true],['sg',true]]);
  assert.equal(rows.filter(value=>value.region==='local').length,3);
  const ui=await screen({configs:[{platform:'MijiaRemoteCamera',accounts:[a,b],devices:[lanFan]}],inventory:rows});
  assert.equal(ui.get('networkRows').children.length,rows.length);
});

test('the actual Homebridge UI child proxies unified requests to its own private socket',async t=>{
  const root=await mkdtemp(join(tmpdir(),'mijia-unified-ipc-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const calls=[];
  const runtime=await startRpcServer(join(root,'mijia-remote-camera','unified'),async(method,payload)=>{
    calls.push({method,payload});
    if(method==='discover')return discovery(payload.accountId);
    throw new Error('unexpected request');
  });
  const child=fork(fileURLToPath(new URL('../homebridge-ui/server.js',import.meta.url)),[],{
    env:{...process.env,HOMEBRIDGE_STORAGE_PATH:root},stdio:['ignore','ignore','ignore','ipc'],
  });
  try {
    assert.equal((await once(child,'message'))[0].action,'ready');
    const response=once(child,'message');
    child.send({action:'request',path:'/unified/discover',requestId:1,body:{accountId:b.id}});
    const [result]=await response;
    assert.equal(result.payload.success,true);
    assert.deepEqual(result.payload.data.devices.map(value=>value.deviceId),[lamp.deviceId]);
    assert.deepEqual(calls,[{method:'discover',payload:{accountId:b.id}}]);
  } finally {
    child.kill();
    if(child.exitCode===null&&child.signalCode===null)await once(child,'exit');
    await runtime.close();
  }
});
