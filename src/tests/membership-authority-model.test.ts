import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {roomNoticeScope} from '../broker/health/contracts.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {GroupHealthNotices} from '../broker/health/group-health-notices.js';
import {PairAnomalies} from '../broker/pairing/pair-anomalies.js';
import {RoomFormation} from '../broker/rooms/formation.js';
import type {RoomDelivery} from '../shared/room-model.js';
import {Store} from '../storage/store.js';
import type {Peer} from '../types.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

interface Roster {
  kind:'pair'|'room'|'restorable'|'archived';seat:'original'|'new'|'empty';frozen:boolean;off:boolean;
  proof:'none'|'sending'|'unknown'|'retired'|'observed';issue:'none'|'pair'|'room';
}

function diagnostics(store:Store){
  const delivery=new DeliveryHealth(store);
  return{pair:new PairAnomalies(store,delivery,'0.1.2'),group:new GroupHealthNotices(store,delivery)};
}


async function automaticPick(store:Store,source:Peer){
  const unexpected=()=>assert.fail('未经选择不应进入原生确认或提交');
  const formation=new RoomFormation(store,{
    policies:()=>[{host:'codex',installed:true,enabled:true,canAttach:true,canCreate:true}],
    observe:async()=>({complete:true,candidates:[]}),supportsRoom:()=>true,rulesAdopted:()=>true,
    withRosterChange:async(_ids,work)=>work(),authorizeNative:unexpected,reserve:unexpected,acceptDraft:unexpected,committed:unexpected,
  });
  const actor={host:source.host,sessionId:source.sessionId!,memberId:source.id,callId:'grow'};
  const plan=await formation.prepare(actor,{mode:'grow'});
  assert.equal(plan.slots.find(slot=>slot.host==='codex')?.mode,'choose');
  await assert.rejects(formation.commitAutomatic(actor,plan),{code:'formation_choice_required'});
}

for(const [name,frames] of modelTraces<Roster>('membershipAuthority'))test('成员资格与原投递证明轨迹 '+name,async t=>{
  t.mock.timers.enable({apis:['Date'],now:100_000});
  const tmp=temporaryDirectory(),file=path.join(tmp.directory,'authority.db');
  let store=new Store(file),health=diagnostics(store);
  t.after(async()=>{store.close();await tmp.cleanup();});
  const source=store.register(registration('claude','source'));
  const window=registration('codex','recipient',{endpoint:{mode:'embedded',address:'',epoch:'native',pid:process.pid,
    procStart:'window',configHome:tmp.directory}});

  const recipient=frames.some(frame=>frame.event==='retire')
    ?store.updatePeer(store.register(registration('codex','managed')).id,{owner:'nxbridge'}):store.register(window);
  const endpoint=store.endpoint(recipient.id)!,session=recipient.sessionId!;
  const third=store.register(registration('agy','third')),pair=store.pair(source.id,recipient.id);
  const original=store.rooms.membership(pair.id,recipient.id)!.id,sender=store.rooms.membership(pair.id,source.id)!.id;
  const seats=new Set([original]);
  let claim:RoomDelivery|undefined,verified:RoomDelivery|undefined;
  const copy=()=>claim&&store.rooms.delivery(claim);

  for(const [step,{event,state}] of frames.entries()){
    const why=name+' / '+step+' '+event,room=store.rooms.room(pair.id)!,subject=store.peer(recipient.id);
    const before=store.cooperationFor(subject.id);
    switch(event){
      case 'init':break;
      case 'pairIssue':case 'groupIssue':{
        const failure={state:'failed' as const,turnId:'turn-'+step,tools:[],lastProgressAt:Date.now(),lastEventAt:Date.now()};
        if(event==='pairIssue')health.pair.observe(store.pairFor(subject.id)!,subject,failure);
        else{
          const group=store.rooms.roomFor(subject.id)!;
          health.group.refresh({id:group.id,kind:'room',subject,membershipId:before!.membershipId,health:failure,
            issues:health.pair.roomIssues(group,subject,failure),peers:()=>store.rooms.members(group.id).map(member=>{
              const peer=store.peer(member.peerId);
              return{peer,scope:roomNoticeScope(group.id,member.id,peer,store.endpoint(peer.id)?.epoch,store.bindings.current(peer.id)?.epoch)};
            })});
        }
        break;
      }
      case 'claim':{
        const {id}=store.accept(pair,source,'只给原资格的配对原文','send');
        const attempt=store.claimPair(id,0,endpoint);assert.ok(attempt);
        claim=store.rooms.deliveryFor(id,subject.id)!;
        assert.equal(claim.membershipId,original);
        assert.equal(claim.attempts,attempt.attempts);assert.equal(claim.epoch,attempt.epoch);
        assert.equal(store.pairOrigin(id,subject.id,attempt)?.sessionId,session);
        break;
      }
      case 'lost':
        assert.ok(store.settlePairAttempt(claim!.messageId,claim!,'unknown'));
        verified=copy();break;
      case 'retire':
        store.recordLegacyCodexRetirement(subject,endpoint,new Map([[verified!.messageId,verified!]]));break;
      case 'wrongProof':{
        const attempt=claim!,{messageId}=attempt;
        assert.equal(store.rooms.transition({messageId,membershipId:before!.membershipId!},'contextObserved',{expected:attempt}),undefined);
        assert.equal(store.rooms.observeLegacyCodexDelivery(third.id,session,messageId,'其他成员',attempt),false);
        assert.equal(store.rooms.observeLegacyCodexDelivery(subject.id,'other',messageId,'其他会话',attempt),false);
        for(const proof of [{...attempt,attempts:attempt.attempts+1},{...attempt,epoch:'other'}])
          assert.equal(store.rooms.observeLegacyCodexDelivery(subject.id,session,messageId,'其他尝试',proof),false);
        break;
      }
      case 'receipt':{
        const attempt=claim!,id=attempt.messageId,current=room.kind==='pair'&&subject.sessionId===session;
        let published=0;
        store.onRoomDelivery=store.onDeliveryObserved=()=>{published++;};
        if(room.kind==='pair'){
          assert.equal(store.pairOrigin(id,subject.id,attempt)?.sessionId,session);
          assert.ok(store.observePairContext(store.message(id),attempt,'原会话回执',current));
        }else assert.ok(store.rooms.observeLegacyCodexDelivery(subject.id,session,id,'原配对回执',attempt));
        assert.equal(published,current?1:0,'历史回执不能通知当前会话');
        break;
      }
      case 'autoPromote':case 'joinThird':{
        const join=event==='joinThird';
        const promote=()=>join?store.rooms.promotePair(pair.id,third.id,room.revision):store.rooms.adoptPair(pair.id,room.revision);
        if(store.rooms.promotionHold(pair.id,join?'join':'adopt')){
          assert.throws(promote,{code:'room_promotion_pending'});
          assert.deepEqual(store.rooms.room(pair.id),room);
          assert.equal(store.cooperationFor(third.id),undefined);
        }else{
          promote();
          assert.equal(store.rooms.members(pair.id).length,join?3:2);
          assert.equal(store.rooms.membership(pair.id,source.id)?.id,sender);
        }
        break;
      }
      case 'staleRevision':
        assert.throws(()=>store.rooms.leave(pair.id,subject.id,room.revision-1),{code:'room_membership_changed'});break;
      case 'rollback':
        assert.throws(()=>store.transaction(()=>{
          store.rooms.leave(pair.id,subject.id,room.revision);
          assert.equal(store.cooperationFor(subject.id),undefined);
          throw Error('回滚离房');
        }),/回滚离房/);
        assert.deepEqual(store.rooms.room(pair.id),room);break;
      case 'leave':store.rooms.leave(pair.id,subject.id,room.revision);break;
      case 'autoPick':await automaticPick(store,source);break;
      case 'pick':{
        const join=()=>store.rooms.join(pair.id,subject.id,room.revision);
        if(room.archived)assert.throws(join,{code:'room_membership_changed'});
        else{
          const member=join();
          assert.ok(!seats.has(member.id),'重新加入必须分配新资格');seats.add(member.id);
        }
        break;
      }
      case 'unpair':store.unpair(pair.id);break;
      case 'archive':store.rooms.archive(pair.id);break;
      case 'restore':
        if(room.kind==='room'||before)assert.throws(()=>store.restorePair(pair.id),{code:before?'pair_exists':'pair_restore_unavailable'});
        else{
          store.restorePair(pair.id);
          assert.equal(store.cooperationFor(source.id)?.membershipId,sender);
        }
        break;
      case 'otherRoom':{
        const other=store.register(registration('claude','other-'+step));
        const create=()=>store.rooms.create([subject.id,other.id]);
        if(before)assert.throws(create,{code:'room_member_busy'});else create();
        break;
      }
      case 'pause':case 'resume':store.rooms.setPaused(pair.id,event==='pause');break;
      case 'tick':t.mock.timers.tick(60_000);store.maintain();break;
      case 'disable':case 'enable':store.updatePeer(subject.id,{enabled:event==='enable'});break;
      case 'sessionChange':
        assert.equal(store.register({...window,sessionId:'next-'+step,contextStart:true,contextReason:'switch'}).id,subject.id);break;
      case 'restart':store.close();store=new Store(file);store.recover();health=diagnostics(store);break;
      default:assert.fail(why);
    }

    const peer=store.peer(recipient.id),current=store.cooperationFor(peer.id),first=store.rooms.room(pair.id)!;
    const kind=current?.kind??(first.archived?first.kind==='pair'?'restorable':'archived':first.kind);
    const seat=current?.membershipId??store.rooms.membership(pair.id,peer.id)?.id;
    if(first.archived)assert.equal(store.rooms.members(pair.id).length,0,why);
    assert.equal(store.pairFor(peer.id)?.id,current?.kind==='pair'?pair.id:undefined,why);
    assert.equal(!!current?.legacyMember,current?.kind==='room'&&seat===original,why);


    const paired=health.pair.issues(peer.id).some(issue=>issue.kind==='turn_failed');
    const grouped=health.group.issues(peer).some(issue=>issue.kind==='turn_failed');
    assert.ok(!(paired&&grouped),why);
    const delivery=copy();
    if(claim){
      assert.ok(delivery,why);
      assert.equal(delivery.attempts,claim.attempts,why);assert.equal(delivery.epoch,claim.epoch,why);
      assert.deepEqual(store.rooms.deliveries(claim.messageId).map(row=>row.membershipId),[original],why);
      assert.deepEqual(store.rooms.deliveryFor(claim.messageId,peer.id),current?.membershipId===original?delivery:undefined,why);
    }
    const proof=delivery?.state==='contextObserved'?'observed':
      delivery&&store.rooms.isRetiredUnknown(delivery,session)?'retired':delivery?.state??'none';
    assert.deepEqual({kind,seat:!seat?'empty':seat===original?'original':'new',frozen:current?.paused??first.paused,
      off:peer.enabled===false,proof,issue:paired?'pair':grouped?'room':'none'},state,why);
  }
});
