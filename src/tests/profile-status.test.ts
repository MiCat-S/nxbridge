import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {formatPartnerProfile} from '../app/commands/partner-profile-command.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {Takeovers} from '../broker/recovery/takeover.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {formatRoomStatus} from '../integration/room-copy.js';
import {atomicJson} from '../shared/files.js';
import {legacyManagedPeerName} from '../shared/host-metadata.js';
import type {Store} from '../storage/store.js';
import type {Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function actor(store:Store,peer:Peer){
  const binding=store.bindings.current(peer.id);
  return {host:peer.host,memberId:peer.id,sessionId:peer.sessionId!,callId:'profile-status',
    ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
}

test('成员差异只在所属配对或房间展示一次，默认配置告警独立保留',async t=>{
  const {store,broker,c,x}=fixture(t,{profileWarnings:['默认值提示','默认值提示']});
  broker.enableRooms();store.pair(c.id,x.id);
  const outside=store.register(registration('claude','outside')),alone=store.register(registration('claude','alone'));
  const remote=store.register(registration('codex','remote'));
  store.rooms.create([outside.id,remote.id]);
  for(const [id,name] of [[x.id,'本组'],[remote.id,'外组']] as const){
    const peer=store.updatePeer(id,{owner:'nxbridge',name,state:'ready'});
    broker.profiles.set(peer,{model:name+'选择',effort:'high'});
    broker.profiles.applied(peer,{model:name+'实际',effort:'high'});
  }
  for(const [reader,visible] of [[c,'本组'],[x,'本组'],[outside,'外组'],[alone,'']] as const){
    const status=broker.status(actor(store,reader)) as any;
    assert.deepEqual(status.profile_warnings,['默认值提示']);
    const rows=status.problems.filter((row:any)=>row.code==='profile_warning');
    assert.equal(rows.length,visible?1:0);
    if(visible){
      assert.ok(rows[0].zh.includes('「'+visible+'」'));
      assert.ok(rows[0].zh.includes(visible+'选择')&&rows[0].zh.includes(visible+'实际'));
      assert.doesNotMatch(rows[0].zh,/high/);
      assert.equal(formatStatus(status).split(rows[0].zh).length,2);
    }
    const model=await broker.dispatch('status',{actor:actor(store,reader),model_view:true});
    for(const absent of ['本组','外组'].filter(name=>name!==visible)){
      assert.ok(!JSON.stringify(status).includes(absent+'选择'));
      assert.ok(!JSON.stringify(model).includes(absent+'选择'));
    }
  }
  const global=broker.status() as any,text=formatGlobalStatus(global),issues=buildDoctorVerdict({bridge:global}).issues;
  assert.deepEqual(global.capabilities.profile_warnings,['默认值提示']);
  for(const marker of ['本组选择','外组选择','默认值提示']){
    assert.equal(text.split(marker).length,2);
    assert.equal(issues.filter(item=>item.zh.includes(marker)).length,1);
  }
});

test('模型状态保留冻结告警，同一路径替换为有效文件后自动清除',async t=>{
  const {broker,store,c}=fixture(t,{partnerProfiles:{agy:{source:'frozen'}}});
  const file=path.join(broker.home,'frozen-profiles.json');
  const check=async()=>{
    const model=await broker.dispatch('status',{actor:actor(store,c),model_view:true}) as any;
    return model.problems?.find((p:any)=>p.code==='profile_warnings')?.en;
  };
  assert.equal(await check(),undefined);
  atomicJson(file,{version:0});
  assert.match(await check(),/frozen-profiles.json/);
  assert.match(formatStatus(broker.status(actor(store,c))),/codex\|claude\|agy/);
  atomicJson(file,{version:1,profiles:{}});
  assert.equal(await check(),undefined);
});

test('原配对升房时保留旧插件可见档位，观察者重入后撤销旧搭档字段',async t=>{
  const {broker,store,c,x}=fixture(t);
  broker.enableRooms();
  const pair=store.pair(c.id,x.id),peer=store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  const endpoint=store.endpoint(c.id)!,revision='profile-status-test';
  store.saveEndpoint({...endpoint,modRevision:revision});
  const read=()=>(broker as any).modRead(actor(store,c),'status',{
    sessionId:c.sessionId,native:{pid:endpoint.pid,procStart:endpoint.procStart},revision,
  },endpoint.epoch);
  broker.profiles.set(peer,{serviceTier:'fast'});
  broker.profiles.applied(peer,{serviceTier:'default'});
  const notice=(await read()).partner.partner_profile.tier_notice;
  assert.equal(notice.reported,'standard');
  assert.equal(notice.saved,undefined);
  const third=store.register(registration('codex','third'));
  store.rooms.promotePair(pair.id,third.id,store.rooms.room(pair.id)!.revision);
  const promoted=await read();
  assert.deepEqual(promoted.partner.partner_profile.tier_notice,notice);
  assert.equal(promoted.partner.partner_profile.tier_diagnostic,undefined);
  store.rooms.leave(pair.id,c.id);store.rooms.join(pair.id,c.id);
  const rejoined=await read();
  assert.equal(rejoined.partner,undefined);
  assert.ok(rejoined.problems.some((row:any)=>row.code==='tier_notice'));
});

test('档位提示消退后查询仍保留诊断，排队的选择不会被显示成已生效',t=>{
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  const peer=store.updatePeer(x.id,{owner:'nxbridge',state:'ready'}),profiles=broker.profiles;
  profiles.set(peer,{serviceTier:'fast'});
  profiles.applied(peer,{serviceTier:null});
  const get=()=>({host:peer.host,...profiles.view(store.peer(x.id),{diagnostics:true})});
  const notice=get().tier_notice!.message;
  assert.equal(formatPartnerProfile(get()).split(notice).length,2);
  profiles.tierEnded(store.peer(x.id));
  const after=get();
  assert.equal(after.tier_notice,undefined);
  assert.equal(after.tier_diagnostic?.message,notice);
  assert.ok(!formatStatus(broker.status(actor(store,c))).includes(notice));
  assert.ok(formatPartnerProfile(after).includes(notice));
  assert.doesNotMatch(formatPartnerProfile(after),/已生效/);
  profiles.set(store.peer(x.id),{model:'next'},false,c,true);
  assert.match(formatPartnerProfile(get()),/next.*排队/);
  profiles.set(store.peer(x.id),{},true,c,true);
  assert.match(formatPartnerProfile(get()),/清除单独选择.*排队/);
});

test('临时接管、用户窗口、未入组与无效观察范围不显示托管提示',()=>{
  const room={kind:'pair' as const,id:'g',paused:false};
  const member={host:'codex',member_id:'id',address:'x',name:'小甲',owner:'nxbridge',state:'ready',enabled:true,
    partner_profile:{status:'applied',requested:{model:'别名',effort:0},effective:{model:'canonical',effort:'high'},
      differing_fields:['effort'],warnings:['差异'],tier_notice:{message:'档位暂未确认'}}} as const;
  const rows=projectStatus({room,members:[member]}).problems;
  assert.deepEqual(rows.map(row=>row.code),['tier_notice','profile_warning']);
  assert.match(rows[1]!.zh,/小甲.*推理强度 0.*推理强度 high.*告诉 AI/);
  assert.doesNotMatch(rows[1]!.zh,/别名|canonical/);
  assert.deepEqual(projectStatus({room,members:[{...member,in_foreground:true}]}).problems,[]);
  assert.deepEqual(projectStatus({room,members:[{...member,owner:'user'}]}).problems,[]);
  assert.deepEqual(projectStatus({members:[member]}).problems,[]);
  assert.deepEqual(projectStatus({room:null,members:[member]}).problems,[]);
});

test('旧配对的状态栏、命令行和诊断共用成员名，接管只隐藏设置提示',t=>{
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  const peer=store.updatePeer(x.id,{owner:'nxbridge',state:'ready',name:legacyManagedPeerName('codex')});
  broker.profiles.set(peer,{model:'wanted',serviceTier:'fast'});
  broker.profiles.applied(peer,{model:'actual',serviceTier:null});
  const read=()=>broker.status(actor(store,c),{heartbeat:true}) as any;
  const first=read(),notice=first.partner.partner_profile.tier_notice.message;
  const issues=buildDoctorVerdict({bridge:{peers:[first.partner],problems:first.problems}}).issues;
  const rows=issues.filter(i=>i.code==='member_problem').map(i=>i.zh);
  const text=formatStatus(first);
  assert.equal(text.split(notice).length,2);
  assert.ok(rows.some(row=>row.startsWith('Codex：'+notice)));
  assert.ok(rows.some(row=>row.startsWith('「Codex」')));
  for(const line of [text,first.status_bar.info,...rows])assert.doesNotMatch(line,/nxbridge · codex 搭档|Codex：「Codex」/);
  const selected=broker.profiles.intent(peer);
  new Takeovers(store).begin(store.peer(x.id),store.endpoint(x.id));
  const held=read();
  assert.equal(held.partner.in_foreground,true);
  assert.equal(held.partner.partner_profile.tier_notice,undefined);
  assert.equal(held.partner.partner_profile.warnings,undefined);
  assert.deepEqual(broker.profiles.intent(peer),selected);
  store.deleteSetting('takeover:'+x.id);
  assert.equal(read().partner.partner_profile.tier_notice.message,notice);
});

test('三种后台未确认设置的提示沿用原起点，自动名称只显示一次',()=>{
  const room={kind:'room' as const,id:'g',paused:false};
  for(const [host,label] of [['codex','Codex'],['claude','Claude'],['agy','Gemini']] as const){
    for(const name of [label,legacyManagedPeerName(host),'值班']){
      const member={host,name,member_id:'id',address:'x',owner:'nxbridge',state:'ready',enabled:true,
        partner_profile:{status:'unknown',at:1,unknown_at:100}} as const;
      const view={room,members:[member]};
      const expected=name==='值班'?label+'「值班」':'「'+label+'」';
      const ready=projectStatus(view,300100);
      assert.equal(ready.problems[0]?.code,host==='agy'?'AGY_PROFILE_UNKNOWN':'profile_unknown');
      assert.equal(ready.problems[0]?.since,100);
      assert.ok(!formatRoomStatus(view,300099).includes(expected));
      for(const line of [ready.status_bar.info!,formatRoomStatus(view,300100)]){
        assert.ok(line.includes(expected));
        assert.ok(!line.includes(label+'「'+label+'」')&&!line.includes(legacyManagedPeerName(host)));
      }
      assert.ok(!ready.problems[0]!.en.includes(label+' '+label));
      assert.ok(!formatRoomStatus({room,members:[{...member,in_foreground:true}]},300100).includes(expected));
    }
  }
});
