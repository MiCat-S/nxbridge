import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {custody,custodyFamily,key,receipt,recordReplacementRelease,retirement,stageKey,type Replacement,
  type ReplacementRelease} from '../broker/profiles/claude-replacement-ledger.js';
import {nativeOwnership,saveNativeOwnership} from '../process/owned-native.js';
import {setup} from './support/claude-replacement.js';
import {registration} from './support/registration.js';
import {modelTraces} from './support/model-traces.js';

interface Frame {
  now:number;phase:string;member:number;peer:number;launches:number;notices:string[];work:string;
  keys:{op:number;stage:number;retire:number;receipt:number};retained:number;retiredPeer:number;
  row:string;retirement:string;other:string;
}

for(const [name,frames] of modelTraces<Frame>('memberReplacement')){
  if(!frames.some(frame=>frame.event==='replace'))continue;
  test('后台 Claude 更换轨迹 '+name,async t=>{
    t.mock.timers.enable({apis:['Date'],now:3_600_000});
    const f=setup(t),{old,store,room,caller,service,ports}=f,ledger=store.rooms;
    f.options.unknown=true;
    let stage='',subject=old.id,neighbor='',operation='',initialAnswer:(answer:boolean)=>void;
    const ids=[''],memberships=[ledger.membership(room.id,old.id)!.id];
    const read=()=>store.setting<Replacement>(key(old.id));
    const detached=()=>store.setting<ReplacementRelease>(custody(stage))??store.setting<ReplacementRelease>(custody(old.id));
    const target=()=>detached()?.target??(read()?.phase==='retiring'?old.id:stage);
    const number=(id?:string)=>id===undefined?0:ids.indexOf(id);
    let pending:{messageId:string;membershipId:string};
    for(const {event,state} of frames){
      switch(event){
        case 'init':case 'inspectIdle':break;
        case 'replace':
          if(detached())assert.throws(f.request,{code:'replacement_pending'});
          else{
            f.request();operation=read()!.id;
            if(ids.length===1)initialAnswer=f.decision();
            ids.push(operation);
          }
          break;
        case 'lateYes':initialAnswer!(true);break;
        case 'yes':case 'no':f.settle(event==='yes');stage=read()?.stage??stage;break;
        case 'tick':await f.tick();break;
        case 'restart':
          if(read()?.phase==='confirm')await f.tick();
          break;
        case 'upgrade':{
          const {since,...legacy}=read()!;
          store.setSetting(key(old.id),legacy);break;
        }
        case 'unscopedUpgrade':
          store.setSetting(key(old.id),{...read(),installed:undefined});
          await f.tick();break;
        case 'neighbor':{
          const other=f.register(store.placeholder('claude',f.home),'neighbor',process.pid+5);
          const origin=store.register(registration('codex','other-caller'));
          neighbor=other.id;ledger.create([origin.id,neighbor]);
          store.setSetting('ownedClaudePolicy:'+neighbor,{sessionId:other.sessionId,inboundAccept:false});
          let approve!:(answer:boolean)=>void;
          service.request(origin,other,{model:'other'},(_form,answer)=>{approve=answer;return{request_id:randomUUID()};});
          approve(true);break;
        }
        case 'fault':{
          const readKeys=store.settingKeys.bind(store);
          const order=t.mock.method(store,'settingKeys',(family:string)=>readKeys(family).sort((a,b)=>Number(b===key(old.id))-Number(a===key(old.id))));
          const fault=t.mock.method(ports,'blocked',(id:string)=>{if(id===old.id)throw Error('单个后台状态暂时不可读');return false;});
          await f.tick();fault.mock.restore();order.mock.restore();
          if(neighbor)assert.ok(store.faults.status().some(row=>row.stage==='replacement:'+key(old.id)));
          break;
        }
        case 'early':case 'second':case 'limit':case 'hour':
          t.mock.timers.tick(({early:299,second:1,limit:1800,hour:3600})[event]*1000);break;
        case 'leave':
          ledger.leave(room.id,subject);service.rosterChanged(room.id);break;
        case 'rejoin':
          ledger.leave(room.id,subject);ledger.join(room.id,subject);service.rosterChanged(room.id);break;
        case 'registration':
          f.bind(store.peer(stage));await f.tick();break;
        case 'lateRegistration':{
          const proof=nativeOwnership(f.home,stage)!;
          saveNativeOwnership({...proof,id:randomUUID()});
          const check=t.mock.method(ports.lifecycle,'reconcileUnregisteredCreation');
          await f.tick();
          assert.equal(check.mock.callCount(),0);
          check.mock.restore();saveNativeOwnership(proof);break;
        }
        case 'absent':
          ports.lifecycle.reconcileUnregisteredCreation=async(peer,_mode,authorize)=>{
            authorize?.();store.updatePeer(peer.id,{state:'offline'});
          };
          await f.tick();break;
        case 'invalid':{
          const ep=store.endpoint(stage)!;
          store.saveEndpoint({...ep,nativeProfile:{model:'unexpected',effective:{model:'unexpected'},observedAt:Date.now()}});break;
        }
        case 'verified':store.updatePeer(stage,{state:'ready'});break;
        case 'stageBusy':store.updatePeer(stage,{state:'busy'});break;
        case 'unknownDelivery':{
          const {message}=ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:caller.id,body:'原消息',
            callId:'delivery',addressees:[{peerId:old.id,replyRequired:false}]});
          pending={messageId:message.id,membershipId:memberships[0]!};
          assert.ok(ledger.claim(pending,'epoch'));
          assert.ok(ledger.transition(pending,'unknown'));break;
        }
        case 'settled':assert.ok(ledger.transition(pending!,'contextObserved'));break;
        case 'lateRelease':recordReplacementRelease(store,target(),randomUUID());break;
        case 'released':
          f.retiring.delete(target());
          recordReplacementRelease(store,target(),operation);break;
        case 'activeEndpoint':assert.ok(store.endpoint(target()));break;
        case 'targetTransferred':store.updatePeer(target(),{owner:'user'});await f.tick();break;
        case 'offline':
          store.deactivate(target());store.updatePeer(target(),{state:'offline'});break;
        default:assert.fail(event);
      }
      const op=read(),detachedRelease=detached();
      if(ledger.membership(room.id,stage))subject=stage;
      const seat=ledger.membership(room.id,subject)?.id;
      if(seat&&!memberships.includes(seat))memberships.push(seat);
      const release=detachedRelease?.target??(op?.phase==='retiring'?old.id:op?.phase==='discarding'?stage:undefined);
      const markers={op:number(op?.id),stage:number(store.setting(stageKey(stage))),
        retire:number(store.setting(retirement(old.id))??store.setting(retirement(stage))),
        receipt:number(store.setting(receipt(old.id))??store.setting(receipt(stage)))};
      assert.equal(Date.now(),state.now*1000,event);
      assert.deepEqual(markers,state.keys,event);
      assert.equal(op?.phase??'',state.phase,event);
      assert.equal(store.setting<Replacement>(key(neighbor))?.phase??'',state.other,event);
      assert.equal(f.launched.filter(id=>id!==store.setting<Replacement>(key(neighbor))?.stage).length,state.launches,event);
      assert.equal(subject===old.id?1:2,state.peer,event);
      assert.equal(memberships.length,state.member,event);
      assert.equal(ledger.hasReplacementWork(memberships[0]!),state.work!=='',event);
      assert.equal(store.settingKeys(custodyFamily).length,state.retained,event);
      assert.equal(release===old.id?1:release?2:0,state.retiredPeer,event);
      const tag=(row?:{zh:string;en:string;code?:string})=>{
        if(!row)return '';

        if(row.code==='claude_replacement_failure'){
          assert.equal(state.notices.at(-1),'failed',event);
          assert.match(row.en,/replacement failed/);
          return '';
        }
        const target=[old.id,stage].find(id=>id&&row.en.includes('nxbridge retire --member '+id));
        if(!target)return row.zh.includes('确认是否')?'confirm':'waiting';
        assert.ok(row.zh.includes('nxbridge retire --member '+target),event);
        return target===old.id?'retireOld':'retireStage';
      };
      assert.equal(tag(service.status(room.id)[0]),state.row,event);
      assert.equal(tag(service.releases.status()[0]),state.retirement,event);
      const notices=f.notices.map(text=>text.startsWith('replaced:')?'replaced':text.startsWith('Replacement cancelled')?'cancelled':'failed');
      assert.deepEqual(notices,state.notices.flatMap(note=>note==='replaced'?[note,note]:[note]),event);
    }
  });
}
