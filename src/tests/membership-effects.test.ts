import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {Store} from '../storage/store.js';
import {temporary,temporaryDirectory} from './support/temporary.js';
import {registration} from './support/registration.js';
import {codexWakeScope,directMemberScope} from '../shared/codex-delivery-scope.js';
import {PartnerProfiles} from '../broker/profiles/partner-profile.js';
import {Takeovers} from '../broker/recovery/takeover.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';

test('归档配对和升房沿用原唤醒预算，离开重入则撤销全部旧投递资格',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const c=store.register(registration('claude','source')),x=store.register(registration('codex','recipient'));
  const pair=store.pair(c.id,x.id),ep=store.endpoint(x.id)!;
  const key='codexWake:'+x.id,roomKey='roomCodexWake:'+x.id,direct='codexDirect:'+x.id,retry='roomDeliveryStatus:'+x.id;
  const scope=codexWakeScope(x,ep,store.cooperationFor(x.id)!);
  const wake={scope,anchor:'anchor',at:1,attempts:2};
  store.setSetting(key,wake);
  store.unpair(pair.id);store.restorePair(pair.id);
  assert.deepEqual(store.setting(key),wake);
  store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
  assert.deepEqual(store.setting(key),wake);
  const original=store.cooperationFor(x.id)!;
  store.setSetting(roomKey,{scope,items:[wake]});
  store.setSetting(direct,{scope:JSON.stringify([directMemberScope(original),JSON.stringify([x.sessionId,ep.epoch])]),
    attempts:[],continuation:{anchor:'old',at:1,attempts:0}});
  store.setSetting(retry,{membershipId:original.membershipId,epoch:ep.epoch,nextAt:Date.now()+10000});
  store.rooms.join(pair.id,store.register(registration('codex','other')).id);
  for(const name of [key,roomKey,direct,retry])assert.ok(store.setting(name));
  store.rooms.leave(pair.id,x.id);store.rooms.join(pair.id,x.id);
  for(const name of [key,roomKey,direct,retry])assert.equal(store.setting(name),undefined);
  assert.notEqual(codexWakeScope(x,ep,store.cooperationFor(x.id)!),scope);
});

test('旧账本重开按原资格收回排队的选择和提示，保留已生效的设置和在途证据',async t=>{
  const tmp=temporaryDirectory(),file=path.join(tmp.directory,'history.db');
  let store=new Store(file);
  t.after(async()=>{store.close();await tmp.cleanup();});
  const x=store.register(registration('codex','previous')),c=store.register(registration('claude','current'));
  for(const peer of [x,c])store.updatePeer(peer.id,{owner:'nxbridge'});
  const room=store.rooms.create([c.id,x.id]),old=store.rooms.leave(room.id,x.id)!;
  const current=store.rooms.join(room.id,x.id),scope={pairId:room.id,membershipId:old.id};
  const accepted={final:{offset:10}},inFlight={choice:{requestMembership:old.id},intent:{at:10}};
  const pending={requested:{model:'previous'},status:'pending',source:'explicit',at:1};
  store.setSetting('partnerProfile:'+x.id,pending);
  store.setSetting('partnerProfile:'+c.id,pending);
  store.setSetting('managedSessionConflict:'+x.id,{...scope,memberId:c.id});
  store.setSetting('transportMigration:'+x.id,{...scope,attempts:1,state:'unknown'});
  store.setSetting('takeoverPermission:'+x.id,{sessionId:x.sessionId,accepted,inFlight});
  store.setSetting('communicationTips:'+x.id,{total:{samples:4},turns:['turn'],calls:[{id:'same',tip:'旧提示'}]});
  store.setSetting('roomPassiveWake:'+x.id,scope);
  store.setSetting('roomReplyCompletion:'+x.id,{membershipId:current.id});
  const written=store.readSnapshot(db=>db.prepare('SELECT updated_at FROM settings WHERE key=?').get('takeoverPermission:'+x.id)?.updated_at);
  assert.equal(typeof written,'number');
  for(let i=0;i<2;i++){
    store.close();store=new Store(file);
    assert.equal(store.setting('partnerProfile:'+x.id),undefined);
    assert.deepEqual(store.setting('partnerProfile:'+c.id),pending);
    assert.equal(store.setting('managedSessionConflict:'+x.id),undefined);
    assert.deepEqual(store.setting('transportMigration:'+x.id),{...scope,attempts:1,state:'unknown',retired:true});
    assert.deepEqual(store.setting('takeoverPermission:'+x.id),{sessionId:x.sessionId,accepted,
      inFlight:{...inFlight,choice:{...inFlight.choice,firstSeenAt:written,at:written},detached:true}});
    assert.deepEqual(store.setting('communicationTips:'+x.id),{membershipId:current.id,total:{samples:4},turns:[],calls:[],lastFired:{}});
    assert.equal(store.setting('roomPassiveWake:'+x.id),undefined);
    assert.deepEqual(store.setting('roomReplyCompletion:'+x.id),{membershipId:current.id});
  }
});

test('重建许可随申请人离房撤销，已经退役的迁移不会永久占用原资格',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const c=store.register(registration('claude','origin')),x=store.register(registration('codex','old')),g=store.register(registration('agy','agy'));
  const room=store.rooms.create([c.id,x.id,g.id]),member=store.rooms.membership(room.id,x.id)!;
  const holder={memberId:g.id,membershipId:store.rooms.membership(room.id,g.id)!.id,roomId:room.id};
  const key='agyRecreation:'+g.id+':'+holder.membershipId;
  store.setSetting(key,{state:'armed',holder,caller:{id:c.id,membershipId:store.rooms.membership(room.id,c.id)!.id,sessionId:c.sessionId}});
  store.setSetting('transportMigration:'+x.id,{pairId:room.id,membershipId:member.id,attempts:1,state:'unknown'});
  store.rooms.leave(room.id,c.id);assert.equal(store.setting(key),undefined);
  store.rooms.leave(room.id,x.id);
  store.maintain({historyMaxAgeMs:1000},Date.now()+2000);
  assert.equal(store.rooms.originalMember(member.id),undefined);
  assert.equal(store.setting<{retired:boolean}>('transportMigration:'+x.id)?.retired,true,'停止预算仍属于原会话');
});

test('旧设置按原房间和发出时间认领，损坏的诊断不阻塞升级和离房',async t=>{
  const tmp=temporaryDirectory(),file=path.join(tmp.directory,'legacy.db');
  let store=new Store(file);
  t.after(async()=>{store.close();await tmp.cleanup();});
  const c=store.register(registration('claude','issuer')),x=store.register(registration('codex','owner'));
  store.updatePeer(x.id,{owner:'nxbridge'});
  const room=store.rooms.create([c.id,x.id]);
  store.rooms.leave(room.id,x.id);
  const current=store.rooms.join(room.id,x.id),issuer=store.rooms.membership(room.id,c.id)!;
  const profile={requested:{model:'current'},status:'pending',at:current.joinedAt+1};
  const offer={id:c.id,pairId:room.id,membershipId:issuer.id};
  const key='takeoverPermission:'+x.id;
  store.setSetting('partnerProfile:'+x.id,profile);
  store.setSetting('partnerProfile:'+c.id,profile);
  store.setSetting(key,{choice:{state:'pending',offers:[offer]}});
  store.readSnapshot(db=>{
    db.prepare('UPDATE settings SET updated_at=? WHERE key=?').run(profile.at,key);
    db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)').run('pairIssues:'+x.id,'{',profile.at);
  });
  store.close();store=new Store(file);
  assert.deepEqual(store.setting('partnerProfile:'+x.id),profile);
  assert.equal(store.setting('partnerProfile:'+c.id),undefined,'不为用户窗口保留后台设置');
  assert.deepEqual(store.setting(key),{choice:{state:'pending',offers:[offer],firstSeenAt:profile.at,at:profile.at,
    subject:{kind:'room',roomId:room.id,membershipId:current.id}}});
  store.rooms.leave(room.id,x.id);
  assert.equal(store.rawSetting('pairIssues:'+x.id),'{');
  assert.equal(store.setting('partnerProfile:'+x.id),undefined);
  assert.deepEqual(store.setting(key),{});
});

test('归档配对收回操作权，恢复原资格后不重复发出旧请求',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x'));
  const peer=store.updatePeer(x.id,{owner:'nxbridge'}),pair=store.pair(c.id,x.id);
  const key='partnerProfile:'+peer.id,applied={requested:{model:'confirmed'},status:'applied',at:1};
  const reference={...applied,reference:true};
  store.setSetting(key,{requested:{model:'queued'},status:'pending',lastApplied:applied,at:2});
  store.unpair(pair.id);
  assert.equal(store.departedBackground(peer),true);
  assert.deepEqual(store.setting(key),reference);
  store.restorePair(pair.id);
  assert.equal(store.departedBackground(peer),false);
  assert.deepEqual(store.setting(key),reference);
});

test('首笔设置的发起者离房，Codex 仍能按开窗前的设置和序号核对归还读数',t=>{
  const store=new Store(':memory:'),profiles=new PartnerProfiles(store,temporary(t),DEFAULT_CONFIG);
  t.after(()=>store.close());
  const issuer=store.register(registration('claude','issuer')),x=store.register(registration('codex','owned'));
  const room=store.rooms.create([issuer.id,x.id]);
  const peer=store.updatePeer(x.id,{owner:'nxbridge',state:'ready',model:'original',effort:'low',serviceTier:'standard'});
  store.saveEndpoint({...store.endpoint(x.id)!,runtimeId:'original'});
  profiles.set(peer,{model:'pending'},false,issuer);
  const lease=new Takeovers(store).begin(peer,store.endpoint(x.id));
  lease.foreground={pid:process.pid,procStart:'test'};
  store.setSetting('takeover:'+x.id,lease);
  store.rooms.leave(room.id,issuer.id);
  assert.equal(profiles.intent(peer)?.serial,lease.profileBefore!.serial);
  assert.deepEqual(profiles.requested(peer),{});
  profiles.foregroundReturned(lease,peer);
  store.deleteSetting('takeover:'+x.id);
  assert.deepEqual(profiles.intent(peer)?.foreground?.before,lease.profileBefore);
  assert.ok(profiles.readback(peer,{model:'original',effort:'high'}));
  assert.deepEqual(profiles.requested(peer),{effort:'high'});
  assert.equal(profiles.intent(peer)?.authorization?.issuer,undefined);
});

for(const queued of [false,true])test('撤销开窗后的设置，按该次请求的时间和实测值识别前台改动 '+(queued?'排队':'直接选择'),t=>{
  const store=new Store(':memory:'),profiles=new PartnerProfiles(store,temporary(t),DEFAULT_CONFIG);
  t.after(()=>store.close());
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const issuer=store.register(registration('claude','issuer')),x=store.register(registration('codex','owned'));
  const room=store.rooms.create([issuer.id,x.id]);
  const initial=store.updatePeer(x.id,{owner:'nxbridge',state:'ready',model:'old',effort:'low'});
  store.saveEndpoint({...store.endpoint(x.id)!,runtimeId:'original'});
  profiles.set(initial,{effort:'low'});
  profiles.applied(initial,{model:'current',effort:'low'});
  const peer=store.peer(x.id),original=profiles.intent(peer)!;
  const lease=new Takeovers(store).begin(peer,store.endpoint(x.id));
  lease.verifiedNative=lease.foreground={pid:process.pid,procStart:'test'};
  store.setSetting('takeover:'+x.id,lease);
  t.mock.timers.tick(10);
  profiles.set(peer,{model:'pending'},false,issuer,queued);
  store.rooms.leave(room.id,issuer.id);
  if(queued)assert.equal(profiles.intent(peer)?.at,original.at);
  profiles.adoptObserved(peer,{model:'stale'},Date.now());
  assert.equal(profiles.intent(peer)?.foreground,undefined,'同一毫秒的读取无法证明发生在新选择之后');
  t.mock.timers.tick(10);
  const actual={model:'current',effort:'high'};
  profiles.adoptObserved(peer,actual,Date.now());
  assert.deepEqual(profiles.intent(peer)?.foreground?.change,{effort:'high'});
  profiles.foregroundReturned(lease,peer);
  store.deleteSetting('takeover:'+x.id);
  assert.ok(profiles.readback(peer,actual));
  assert.deepEqual(profiles.requested(peer),{effort:'high'});
});

for(const edge of ['原窗口','归还前撤销后继','归还后撤销后继','目标离房'] as const)test('发起者离房后，Gemini 按原成员资格和选择顺序核对前台记录 '+edge,t=>{
  let catalogReady=false;
  const home=temporary(t),store=new Store(':memory:'),profiles=new PartnerProfiles(store,home,DEFAULT_CONFIG,undefined,
    (_peer,requested)=>catalogReady?{available:true,resolved:requested}:undefined);
  t.after(()=>store.close());
  const issuer=store.register(registration('claude','issuer')),other=store.register(registration('codex','other'));
  const id=store.register(registration('agy','owned',{endpoint:{mode:'agy-acp',address:'agy',epoch:'old',
    pid:process.pid,procStart:'test',runtimeId:'old'}})).id;
  const room=store.rooms.create([issuer.id,id,other.id]);
  const peer=store.updatePeer(id,{owner:'nxbridge',state:'ready',model:'original',effort:'low'});
  const endpoint=store.endpoint(id)!,root={realRoot:home,rawRoot:home,dev:2n,ino:3n};
  profiles.set(peer,{model:'pending'},false,issuer);
  const lease=new Takeovers(store).begin(peer,endpoint,undefined,undefined,undefined,undefined,
    {ready:true,configHome:home,endpointEpoch:'window',bindingEpoch:'binding'});
  lease.foreground={pid:process.pid,procStart:'test'};
  store.setSetting('takeover:'+id,lease);
  store.deactivate(id);
  store.saveEndpoint({...endpoint,mode:'agy-foreground',epoch:'window',bindingEpoch:'binding'});
  const actual={model:'edited',effort:'high'};
  profiles.adoptObserved(peer,actual,Date.now(),false,undefined,root);
  const observed=profiles.intent(peer)!.foreground!;
  const giveBack=()=>{
    store.deactivate(id);
    profiles.foregroundReturned(lease,peer);
    store.deleteSetting('takeover:'+id);
  };
  const before=edge==='归还前撤销后继',superseded=before||edge==='归还后撤销后继';
  if(!before)giveBack();
  if(superseded)profiles.set(peer,{model:'later'},false,other,before);
  const marker=profiles.intent(peer)!.foreground!;
  store.rooms.leave(room.id,issuer.id);
  assert.deepEqual(profiles.intent(peer)?.foreground,marker);
  if(edge==='目标离房'){
    store.rooms.leave(room.id,id);
    assert.equal(profiles.intent(peer)?.foreground,undefined);
    return;
  }
  if(superseded){
    assert.equal(profiles.intent(peer)?.queued?.requested.model,'later');
    store.rooms.leave(room.id,other.id);
    assert.ok(profiles.intent(peer)!.serial!>observed.serial);
  }
  if(before)giveBack();
  const returned=profiles.intent(peer)!.foreground!;
  assert.ok(returned.returned&&returned.agy);
  if(before)assert.equal(returned.change,undefined);
  store.saveEndpoint({...endpoint,epoch:'new',runtimeId:'new'});
  store.setSetting('agyForegroundResume:'+id,{leaseId:lease.id});
  profiles.agyResumed(peer,{route:{memberId:id,sessionId:peer.sessionId!,roomId:room.id,
    membershipId:store.cooperationFor(id)!.membershipId!,generation:'new'},transcriptRoot:root});
  assert.equal(profiles.intent(peer)?.foreground?.context,profiles.context(peer));
  if(!superseded){
    assert.equal(profiles.readback(peer,actual),false,'目录未就绪时应保留待核实的窗口选择');
    assert.equal(profiles.intent(peer)?.foreground?.leaseId,lease.id);
  }
  catalogReady=true;
  assert.ok(profiles.readback(peer,actual));
  assert.deepEqual(profiles.requested(peer),edge==='原窗口'?actual:{});
});
