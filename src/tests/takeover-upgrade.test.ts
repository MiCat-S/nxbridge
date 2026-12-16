import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {hostingRecord} from '../broker/recovery/session-hosting.js';
import {observedCodexTakeoverWindow,Takeovers} from '../broker/recovery/takeover.js';
import type {PermissionState} from '../broker/recovery/takeover-permission-state.js';
import {ConfigurationReload} from '../config/config-reload.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {claudeChild,claudeChildFile} from '../hosts/claude/claude-child.js';
import {sameWindowProcess} from '../hosts/window-evidence.js';
import type {verifiedWindowProcess} from '../hosts/window-identity.js';
import {windowKey} from '../integration/hooks/session-bindings.js';
import {processIdentity,type probeProcesses} from '../process/process.js';
import {atomicJson} from '../shared/files.js';
import {initializeRoomSchema} from '../storage/schema-rooms.js';
import {Store} from '../storage/store.js';
import {lifecycle} from './support/broker-fixture.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {registration} from './support/registration.js';
import {claimDirectWindow} from './support/takeover-direct.js';
import {temporaryDirectory} from './support/temporary.js';


async function previousLedger(home:string,file:string){
  const own=await processIdentity(process.pid),now=Date.now()-60_000,roomId=randomUUID();
  const db=new DatabaseSync(file);
  try{
    initializeRoomSchema(db);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,6);
    db.prepare("INSERT INTO rooms(id,kind,created_at) VALUES(?,'room',?)").run(roomId,now);
    const save=(key:string,value:unknown)=>db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)').run(key,JSON.stringify(value),now);
    const members=(['codex','claude','agy'] as const).map(host=>{
      const id=randomUUID(),sessionId=randomUUID(),membershipId=randomUUID(),leaseId=randomUUID();
      const peer={id,sessionId,host,cwd:home,name:host,kind:'root',parentId:null,owner:'nxbridge',
        state:'ready',permission:'prompting',updatedAt:now,stateSince:now,enabled:true};
      db.prepare('INSERT INTO peers(id,host,session_id,data) VALUES(?,?,?,?)').run(id,host,sessionId,JSON.stringify(peer));
      db.prepare('INSERT INTO room_members(id,room_id,peer_id,joined_at) VALUES(?,?,?,?)').run(membershipId,roomId,id,now);
      const native={pid:own.pid,procStart:own.startedAt};
      const foreground=host==='codex'?{pid:63001,procStart:'旧版远程窗口'}:native;
      const bindingEpoch=host==='codex'?undefined:randomUUID();
      const endpoint={peerId:id,epoch:randomUUID(),address:host==='codex'?'unix://old-app-server':host,
        mode:host==='codex'?'app-server':host==='claude'?'claude-inbox':'agy-foreground',
        configHome:home,...native,active:true,seenAt:now,bindingEpoch,
        ...(host==='codex'?{runtimeId:randomUUID()}:{nativeSession:{interactive:true}})};
      db.prepare('INSERT INTO endpoints(peer_id,epoch,data) VALUES(?,?,?)').run(id,endpoint.epoch,JSON.stringify(endpoint));
      if(bindingEpoch){
        const identity={host,configHome:home,...native},key=windowKey(identity);
        const binding={...identity,key,peerId:id,sessionId,epoch:bindingEpoch,active:true,transitioning:false,observedAt:now,activatedAt:now};
        db.prepare('INSERT INTO window_bindings(key,peer_id,active,data) VALUES(?,?,1,?)').run(key,id,JSON.stringify(binding));
        db.prepare('INSERT INTO session_lineage(peer_id,host,config_home,session_id,epoch,reason,observed_at) VALUES(?,?,?,?,?,?,?)')
          .run(id,host,home,sessionId,bindingEpoch,'unknown',now);
      }
      const lease={id:leaseId,peerId:id,pairId:roomId,cooperationKind:'room',membershipId,sessionId,startedAt:now,
        controller:{pid:63002,procStart:'旧版控制器'},foreground};
      if(host==='codex'){
        const original={sessionId,cwd:home,file:path.join(home,'history.jsonl'),offset:10,roots:[home],
          policy:{approval:'on-request',reviewer:'user',sandbox:{type:'readOnly'},active:null}};
        const final={...original,offset:20,policy:{...original.policy,approval:'never'}};
        const carry={id:randomUUID(),original,final,state:'pending',subject:{kind:'room',roomId,membershipId}};
        save('takeoverPermission:'+id,{sessionId,carry,choice:{...carry,state:'superseded'}});
        save('takeover:'+id,{...lease,kind:'remote',endpoint,permissionBaseline:final});
        save('hosting:'+id,{pairId:roomId,memberId:id,membershipId,sessionId,cwd:home,configHome:home,
          origin:'managed',background:true,verified:true,at:now});
      }else if(host==='claude'){
        const handoffId=randomUUID(),address='旧版后台',file=claudeChildFile(home,id);
        mkdirSync(path.dirname(file),{recursive:true});
        atomicJson(file,{version:1,peerId:id,sessionId,cwd:home,configHome:home,address,hasSession:true,
          phase:'user',handoffId,updatedAt:now,foreground:{pid:own.pid,startedAt:own.startedAt}});
        const generation=JSON.stringify([id,sessionId,home,address,null,null,null,null,null]);
        save('takeover:'+id,{...lease,kind:'child',handoffId,claude:{generation,ready:true}});
      }else{
        save('takeover:'+id,{...lease,kind:'child',agy:{configHome:home,ready:true,gated:true,
          endpointEpoch:endpoint.epoch,bindingEpoch}});
      }
      return{id,host,sessionId,membershipId,leaseId,foreground,endpoint};
    });
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    return{now,roomId,members};
  }finally{db.close();}
}

test('从 d2178ba4 的磁盘账本升级后，三家活动窗口沿用原租约、绑定和后台，不重新启动',async t=>{
  const tmp=temporaryDirectory(),home=tmp.directory,file=path.join(home,'nxbridge.db');
  let current:Store|undefined,service:Broker|undefined;
  t.after(async()=>{await service?.stop();current?.close();await tmp.cleanup();});
  const {members,roomId,now}=await previousLedger(home,file);
  const store=current=Store.openBroker(file);
  const codex=new FakeAdapter(),claude=new FakeAdapter();
  const agy=new AgyAdapter(home,{},async()=>assert.fail('不应启动 Gemini'));
  const open=t.mock.method(agy,'openOwned'),close=t.mock.method(agy,'closeOwned'),cancel=t.mock.method(agy,'cancelOwned');
  const config={...DEFAULT_CONFIG,implicit:'never' as const,claudeHome:home,codexHome:home,agyBinary:process.execPath};
  const broker=service=new Broker(store,config,{codex,claude,agy} as unknown as Adapters,home);
  broker.installRoomSupport();
  const {takeovers}=broker as unknown as {takeovers:Takeovers};
  const system=takeovers as unknown as {probe:typeof probeProcesses;verify:typeof verifiedWindowProcess};

  const probe:typeof probeProcesses=async rows=>rows.map(()=>'alive' as const);
  const verify:typeof verifiedWindowProcess=async(lease,host,candidate)=>members.some(member=>
    member.host===host&&member.leaseId===lease.id&&sameWindowProcess(member.foreground,candidate))?candidate:undefined;
  t.mock.method(system,'probe',probe);
  t.mock.method(system,'verify',verify);
  await broker.start();
  await lifecycle(broker).observeManagedExits();
  const sender=members.find(member=>member.host==='codex')!,recipient=members.find(member=>member.host==='agy')!;
  const receipt=await broker.dispatch('room.send',{actor:{host:sender.host,memberId:sender.id,sessionId:sender.sessionId,
    callId:randomUUID()},message:'继续原房间的工作',to:recipient.id}) as {message_id:string};
  assert.equal(store.rooms.message(receipt.message_id)?.senderMembershipId,sender.membershipId);
  assert.equal(store.rooms.deliveryFor(receipt.message_id,recipient.id)?.membershipId,recipient.membershipId);
  await broker.pump();
  for(const {id,host,membershipId,sessionId,foreground,leaseId,endpoint} of members){
    const peer=store.peer(id),lease=takeovers.get(id)!;
    assert.equal(peer.sessionId,sessionId);
    assert.equal(peer.owner,'nxbridge');
    assert.equal(peer.state,'ready');
    assert.equal(store.rooms.membership(roomId,id)?.id,membershipId);
    assert.equal(store.endpoint(id)?.epoch,endpoint.epoch);
    assert.equal(store.bindings.current(id)?.epoch,endpoint.bindingEpoch);
    assert.equal(lease.id,leaseId);
    assert.equal(lease.window?.legacy,true);
    assert.ok(sameWindowProcess(lease.verifiedNative,foreground));
    assert.equal(takeovers.wait(id),undefined);
    if(host==='claude')assert.equal(claudeChild(home,id)?.phase,'user');
    if(host==='codex'){
      assert.ok(observedCodexTakeoverWindow(store,peer,store.endpoint(id)!));
      assert.equal(hostingRecord(store,peer)?.background,true);
      const permission=store.setting<PermissionState>('takeoverPermission:'+id)!;
      assert.equal(permission.carry?.firstSeenAt,now);
      assert.equal(permission.carry?.state,'pending');
      assert.equal(permission.choice?.state,'superseded');
    }
  }
  for(const host of [codex,claude]){
    assert.deepEqual([...host.created,...host.released,...host.woken],[]);
    assert.equal(host.ensured,0);
    assert.equal(host.runtimeReleased,false);
  }
  for(const operation of [open,close,cancel])assert.equal(operation.mock.callCount(),0);
  assert.ok(!store.events().some(row=>row.type==='takeover.returned'||row.type==='takeover.asserted'||row.type==='hosting.released'));
});

test('协调器停机期间关闭 Gemini，重启立即撤销待登记转交，再次开启后迟到的原生登记只临时接管',async t=>{
  const tmp=temporaryDirectory(),home=tmp.directory,file=path.join(home,'nxbridge.db');
  let store=new Store(file),broker:Broker|undefined;
  t.after(async()=>{await broker?.stop();store.close();await tmp.cleanup();});
  const sender=store.register(registration('claude','原成员',{cwd:home}));
  const peer=store.updatePeer(store.placeholder('agy',home).id,{sessionId:randomUUID(),state:'offline'});
  store.rooms.create([sender.id,peer.id]);
  const native=await processIdentity(process.pid),foreground={pid:native.pid,procStart:native.startedAt};
  const old=new Takeovers(store),lease=old.begin(peer,undefined,undefined,foreground,undefined,undefined,{configHome:home,release:true});
  old.readyAgy(lease);
  claimDirectWindow(store,old,lease,foreground);
  store.close();
  const config=path.join(home,'config.toml');
  writeFileSync(config,'[hosts.agy]\nenabled=false\n','utf8');
  store=Store.openBroker(file);
  const reload=new ConfigurationReload(home);
  broker=new Broker(store,reload.load(),{codex:new FakeAdapter(),claude:new FakeAdapter()} as unknown as Adapters,
    home,undefined,undefined,undefined,reload);
  const {takeovers}=broker as unknown as {takeovers:Takeovers};
  assert.equal(takeovers.get(peer.id)?.agy?.release,undefined);
  assert.equal(takeovers.get(peer.id)?.id,lease.id);
  t.mock.method(broker,'pump',async()=>{});
  writeFileSync(config,'[hosts.agy]\nenabled=true\n','utf8');
  await broker.dispatch('reload',{});
  const input=registration('agy',peer.sessionId!,{cwd:home,endpoint:{
    mode:'agy-foreground',configHome:home,address:'tui',epoch:randomUUID(),...foreground,nativeSession:{interactive:true},
  }});
  assert.equal((await takeovers.registration(input))?.owner,'nxbridge');
  assert.equal(takeovers.get(peer.id)?.agy?.endpointEpoch,input.endpoint.epoch);
  assert.ok(!hostingRecord(store,peer)?.released);
});
