import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {RegisterInput} from '../types.js';
import {BridgeError} from '../shared/errors.js';
import {claudeAutoHolds,claudeAutoKey,observeClaudeAuto,type ClaudeAutoFallback} from '../hosts/claude/claude-auto-mode.js';
import {contextKey,custodyFor,recordContextHold,type ContextResume} from '../storage/claude-resume-state.js';
import {saveNativeOwnership,type NativeOwnership} from '../process/owned-native.js';
import {claudeResumeGuidance} from '../broker/health/claude-resume-status.js';
import {deletionEndpoint} from '../broker/rooms/deleted-session-state.js';
import {modelTraces} from './support/model-traces.js';
import {claudeResumeFixture} from './support/claude-resume-fixture.js';
import {roomDeletionFixture} from './support/room-deletion-fixture.js';
import {lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

interface Frame {
  task:string;phase:string;held:boolean;launches:number;stops:number;wakes:number;notices:string[];
  retained:number;retiredPeer:number;retirement:string;row:string;work:string;now:number;
  peer:number;member:number;session:number;route:number;revision:number;other:string;keys:Record<string,number>;
}

const traces=['manual','control','custody','sameWriter','context','conflict','independent'];
for(const [name,frames] of modelTraces<Frame>('memberReplacement').filter(([id])=>traces.includes(id))){
  test('Quint 成员原会话接回与权限副本逐事件回放 '+name,async t=>{
    t.mock.timers.enable({apis:['Date'],now:3600000});
    const events=frames.map(f=>f.event),pair=events.includes('pair'),context=events[1]==='context';
    const f=await claudeResumeFixture(t,{room:!pair,context,exited:context&&events[2]==='dead'});
    const {store,home,c,x,proof,agent}=f,id=c.id,room=store.rooms.room(f.pair.id)!;
    const first=store.cooperationFor(id)!.membershipId;
    const deletion=roomDeletionFixture(t,'claude',pair,{store,home,room,old:c,sender:x});
    const peer=()=>store.peer(id),endpoint=()=>deletionEndpoint(store,id)!;
    const auto=()=>store.setting<ClaudeAutoFallback>(claudeAutoKey(id));
    const resume=()=>store.setting<ContextResume>(contextKey(id));
    const adapter=f.claude as any;
    const target: RegisterInput={...f.target,sessionId:context?c.sessionId!:f.target.sessionId,contextReason:context?undefined:'fork'};
    const next={...f.targetProof(),sessionId:target.sessionId};
    let registrationResult:RegisterInput|undefined,launches=0,stops=0,wakes=0,revision=1;
    let canControl=true,exited=false,released=false,offline=false,accepted:string|undefined;
    const saveIntent=(stage:'prepared'|'submitted'|'absent')=>{
      const intent:NativeOwnership={...next,phase:stage==='absent'?'failed':'intent',native:undefined,handle:undefined,
        sessionId:context?c.sessionId!:undefined,submission:{stage,attempt:1,cwd:c.cwd,...(stage==='submitted'?{submittedAt:Date.now()}:{})}};
      saveNativeOwnership(intent);
    };
    adapter.release=async(_peer:unknown,before:Function|undefined,control:any)=>{
      control.guard();
      if(!canControl)throw new BridgeError('claude_mode_pending','原生接口暂不可用');
      if(before){
        const commit=await before(agent);commit();stops++;
        throw new BridgeError('control_timeout','停止回执待查');
      }
      assert.equal(control.observeStopOnly,true);
      if(control.generation){
        assert.equal(control.generation.launchId,next.id);
        if(released&&offline)control.settled({native:next.native,recordIds:[]});
      }else if(exited)control.settled({native:proof.native,recordIds:[]});
    };
    adapter.createManualCopy=async(_peer:unknown,_proof:unknown,guard:Function,onIntent:Function)=>{
      assert.equal(context,false);
      guard();saveIntent('prepared');onIntent(next.id);guard();
      launches++;saveIntent('submitted');
      throw new BridgeError('control_timeout','副本启动回执待查');
    };
    adapter.wake=async(_peer:unknown,_ep:unknown,_signal:unknown,before:Function,affinity:any)=>{
      assert.equal(context,true);
      saveIntent('prepared');await before();affinity.resumeGuard();launches++;saveIntent('submitted');
      throw new BridgeError('control_timeout','原会话启动回执待查');
    };
    adapter.manualCopyRegistration=adapter.discover=async()=>registrationResult;
    const held=()=>claudeAutoHolds(store,peer())||deletion.service.held(id);
    for(const {event,state} of frames){
      switch(event){
        case'init':break;
        case'pair':assert.equal(room.kind,'pair');break;
        case'context':{
          const binding=store.bindings.current(id);
          if(binding)store.transaction(()=>recordContextHold(store,peer(),binding));
          else assert.ok(held());
          break;
        }
        case'manual':
          observeClaudeAuto(store,peer(),{...endpoint(),nativePermission:f.source.endpoint.nativePermission,
            nativeAutoMode:{observedAt:2,unavailable:{at:2,tool:'Agent'}}});
          break;
        case'busy':store.updatePeer(id,{state:'busy'});break;
        case'controlPending':canControl=false;break;
        case'staleBackground':store.saveEndpoint({...endpoint(),nativeBackground:{tasks:0,crons:0,observedAt:1}});break;
        case'early':t.mock.timers.tick(299000);break;
        case'second':t.mock.timers.tick(1000);break;
        case'hour':t.mock.timers.tick(3600000);break;
        case'restart':{

          if(!launches)saveNativeOwnership({...proof,phase:'intent',handle:undefined,native:undefined});
          await f.restart();deletion.restart();break;
        }
        case'inspectIdle':
          canControl=true;store.updatePeer(id,{state:'ready'});saveNativeOwnership(proof);
          store.saveEndpoint({...endpoint(),nativeBackground:{tasks:0,crons:0,observedAt:5}});break;
        case'inspectDead':exited=true;deletion.holder('dead');break;
        case'dead':exited=true;deletion.holder('dead');break;
        case'tick':
          if(deletion.op())await deletion.tick();else await f.sweep();
          break;
        case'wake':
          if(!held())wakes++;
          else await assert.rejects(lifecycle(f.broker).prepare(peer(),{},store.cooperationFor(id)),{code:'claude_start_pending'});
          break;
        case'accepted':
          accepted=store.accept(f.pair,x,'等接回后再投递',randomUUID()).id;break;
        case'promote':store.rooms.adoptPair(room.id,store.rooms.room(room.id)!.revision);break;
        case'leave':deletion.leave();break;
        case'rejoin':store.rooms.join(room.id,id);break;
        case'released':released=true;break;
        case'offline':offline=true;break;
        case'wrongSession':
          saveNativeOwnership(next);registrationResult={...target,sessionId:context?randomUUID():c.sessionId!};
          await f.sweep();break;
        case'registration':
          if(deletion.op())deletion.registration();
          else{
            saveNativeOwnership(next);registrationResult={...target,state:'busy'};await f.sweep();
          }
          break;
        case'lateRegistration':
          registrationResult=target;await f.sweep();break;
        case'defaultFlag':delete target.endpoint.nativePermission;registrationResult=target;break;
        case'verified':
          if(deletion.op())deletion.verdict('verified');else registrationResult=target;
          break;
        case'absent':case'oldAbsent':saveIntent('absent');await f.sweep();break;
        case'revision':revision++;break;
        case'present':saveNativeOwnership(next);break;
        case'modeMismatch':case'modeChanged':
          store.saveEndpoint({...endpoint(),nativePermission:{mode:event==='modeMismatch'?'auto':'default',permission:'prompting',observedAt:7}});
          await f.sweep();break;
        case'session':{
          const current=registration('claude',randomUUID(),{state:'ready',cwd:c.cwd});
          store.adopt(id,{...current,endpoint:{...current.endpoint,configHome:proof.configHome}});

          deletion.ports.blocked=()=>true;break;
        }
        case'deleted':deletion.deleted();break;
        case'inspectLoss':await deletion.inspectLoss();break;
        case'settled':deletion.ports.blocked=()=>false;break;
        default:assert.fail('未回放事件 '+event);
      }

      const label=name+' / '+event,manual=auto(),operation=resume()??(manual&&!['ready','resolved'].includes(manual.phase)?manual:undefined);
      const op=deletion.op(),custody=custodyFor(store,id);
      const replacement=deletion.target()&&store.rooms.membership(room.id,deletion.target());
      const current=replacement?store.peer(deletion.target()):peer(),otherSession=peer().sessionId!==c.sessionId;
      const member=store.cooperationFor(current.id),view=claudeResumeGuidance(store,home,current);
      const text=view.claude_context_hold?.zh??view.claude_auto_mode?.status_text?.zh??deletion.service.status(room.id)[0]?.zh??'';
      const row=text.includes('nxbridge open claude --member '+id)?text.includes('--interrupt')?'openInterrupt':'open':
        text.includes('nxbridge room leave --room '+room.id+' --member '+id)?'leave':
        text.includes('nxbridge unpair --member '+id)?'unpair':'';
      const copies=store.events().filter(e=>e.type==='claude.auto.replaced').map(()=>'manual');
      const changed=peer().sessionId===target.sessionId&&endpoint().epoch===target.endpoint.epoch;
      const key=(prefix:string)=>store.settingKeys('claudeReplacement'+prefix).length;
      const observed:Frame={
        task:op?'deleted':operation?'hold' in operation?'context':'manual':'',
        phase:op?.phase??(operation&&'reason' in operation&&operation.pre_stop?'preStop':
          operation&&'reason' in operation&&operation.mode_mismatch?'modeMismatch':operation?.phase??''),
        row,held:held(),launches:launches+deletion.launches.length,stops,wakes,now:Date.now()/1000,
        work:accepted?store.message(accepted).state:'',notices:[...copies,...deletion.notices],
        retained:custody.length,retiredPeer:custody.length?1:0,retirement:deletion.service.retirements().length?'retireStage':'',
        peer:replacement?3:1,member:member&&member.membershipId!==first?2:1,
        session:replacement?(otherSession?5:3):otherSession?(changed?2:3):1,
        route:replacement?(otherSession?4:3):changed||otherSession?2:1,
        revision:replacement?store.rooms.room(room.id)!.revision-room.revision+1:revision,other:'',
        keys:{op:key(''),stage:key('Stage'),retire:key('Retire'),receipt:key('Receipt')},
      };
      assert.deepEqual(observed,state,label);
      if(event==='wake'||event==='restart')assert.ok(launches<=1,label);
      if(accepted)assert.equal(store.message(accepted).attempts,0,label);
      if(operation&&operation.phase==='pending'&&Date.now()-operation.at<300000)assert.deepEqual(view,{},label);
    }
  });
}
