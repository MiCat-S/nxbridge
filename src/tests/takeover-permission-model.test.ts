import assert from 'node:assert/strict';
import test from 'node:test';
import {BridgeError} from '../shared/errors.js';
import {modelTraces} from './support/model-traces.js';
import {permissionReplay} from './support/permission-replay.js';

interface Frame {
  choice:string;error:string;held:boolean;detached:boolean;writes:number;control:boolean;filtered:boolean;
  window:boolean;snapshot:boolean;resultTo:string;
}

for(const [name,frames] of modelTraces<Frame>('takeoverPermission'))test('接管权限写入回放 '+name,async t=>{
  const room=frames.some(({event})=>['requesterLeaves','requesterRejoins','requesterClear','subjectRejoins','subjectLeaves'].includes(event));
  const f=permissionReplay(t,room),change=await f.change();
  let stale:ReturnType<typeof f.pending>,control=false,ordered=false,active=false;
  const admitted=()=>!control&&!f.window()&&!f.permissions().blocksControl(f.id);
  for(const [step,{event,state}] of frames.entries()){
    const messages=f.enqueue.mock.callCount(),framesSent=f.snapshots(),submitted=!!f.hold();
    switch(event){
      case'init':break;
      case'restore':case'keep':
        if(event==='restore'&&f.view()?.restore_unavailable_reason==='permission_order_unsupported')
          assert.throws(()=>f.decide(event,change),{code:'permission_order_unsupported'});
        else f.decide(event,change);
        break;
      case'check':await f.check();break;
      case'writeAhead':
        if(f.pending()&&f.view()?.state!=='restore_pending'){
          assert.throws(f.writeAhead,BridgeError);await f.complete();
        }else f.writeAhead();
        break;
      case'send':await f.send();active=f.writes()>0;break;
      case'policy_unverified':await f.complete(new BridgeError(event,'无法核验'));break;
      case'permission_order_unsupported':
        await f.complete(new BridgeError(event,'版本未核验'));
        assert.equal(f.view()?.restore_available,false);assert.equal(f.view()?.restore_unavailable_reason,event);
        break;
      case'alreadyOriginal':await f.complete(f.update('A'));break;
      case'requesterLeaves':f.store.rooms.leave(f.pair.id,f.recipient.id);break;
      case'requesterRejoins':
        stale=f.pending();f.rejoin(f.recipient.id);await f.complete();break;
      case'subjectRejoins':f.rejoin(f.id);break;
      case'subjectLeaves':f.store.rooms.leave(f.pair.id,f.id);break;
      case'pairReplacement':f.store.unpair(f.pair.id);f.store.pair(f.recipient.id,f.id);break;
      case'otherLeaves':f.store.rooms.leave(f.pair.id,f.other.id);break;
      case'promote':f.promote();break;
      case'requesterClear':case'pairClear':f.store.updatePeer(f.recipient.id,{sessionId:'new-recipient'});break;
      case'routeChange':stale=f.pending();f.changeRoute();ordered=active=false;await f.complete();break;
      case'staleWriteAhead':case'oldBroker':case'oldRoute':
        assert.ok(stale);assert.throws(stale.writeAhead,BridgeError);break;
      case'oldOriginal':case'oldFailure':case'oldPolicyChanged':
        assert.ok(stale);assert.throws(stale.guard,BridgeError);break;
      case'block':f.block(true);ordered=false;break;
      case'idle':control=false;f.block(false);break;
      case'runtimeRestart':case'hookRefresh':case'identityMigration':case'duplicateRetirement':case'profileChange':
        if(admitted()){control=true;f.block(true);}break;
      case'opened':case'untracked':case'claimUncertain':
        await f.complete();f.open(event!=='untracked');active=ordered=false;break;
      case'closed':case'closedSame':f.close();await f.read();break;
      case'neverStarted':case'wrongWriter':case'confirmClosed':
        await f.permissions().synchronize(f.id,true);break;
      case'release':
        if(f.release()){
          f.store.updatePeer(f.id,{owner:'user'});
          if(f.pending()){assert.throws(f.pending()!.send,BridgeError);await f.complete();}
        }
        break;
      case'readopt':f.store.updatePeer(f.id,{owner:'nxbridge'});break;
      case'sessionChange':f.store.updatePeer(f.id,{sessionId:'other-session'});break;
      case'restart':case'handoff':
        active=ordered=false;await f.restart();break;
      case'lost':active=false;await f.complete();break;
      case'elapsed':t.mock.timers.tick(300000);await f.permissions().synchronize(f.id);break;
      case'exhausted':
        for(const delay of [2000,8000,0]){await f.probe(false,undefined,true);t.mock.timers.tick(delay);}
        break;
      case'queuedAck':f.receipt()?.();break;
      case'rejected':f.receipt()?.('-32001');break;
      case'openSnapshot':await f.probe(false,undefined,true);break;
      case'queueBarrier':case'featureDisabled':{
        const intent=f.saved()?.inFlight?.intent;
        ordered=!f.window()&&(active||!!intent?.enqueued||!!intent?.rejected);await f.probe(ordered);break;
      }
      case'soleBarrier':case'terminal':
        ordered=!f.window();await f.probe(ordered);break;
      case'unsupported':case'probeGenerationOnly':
        await f.probe(false);break;
      case'different':case'applied':case'unchanged':case'earlyRead':case'staleRead':case'oldReceipt':
        await f.probe(false,f.update(event==='different'?'C':event==='unchanged'?'B':'A'));break;
      case'wrongSession':
        await f.probe(true,{...f.update(),sessionId:'other-session'});break;
      case'moved':await f.probe(false,{...f.update(),file:f.current().file+'.other'});break;
      case'noAppend':case'unchangedOffset':
        await f.probe(ordered&&f.validOrder(),f.saved()?.inFlight?.intent.before);break;
      case'appliedAfterFence':case'beforeAfterFence':case'otherAfterFence':
        await f.probe(ordered&&f.validOrder(),f.update(event==='appliedAfterFence'?'A':event==='beforeAfterFence'?'B':'C'));
        ordered=false;break;
      case'writerExited':await f.writerExited();break;
      default:assert.fail('未处理的权限写入事件 '+event);
    }
    const view=f.view(),hold=f.hold(),record=f.saved(),offers=(record?.choice??record?.inFlight?.choice)?.offers;
    const notices=f.enqueue.mock.calls.slice(messages),pairId=f.store.cooperationFor(f.id)?.id;
    const emitted=notices.filter(({arguments:args})=>args[2].source==='takeover_permission_result');
    if(submitted&&!state.held){
      const fresh=notices.filter(({arguments:args})=>args[2].source==='takeover_permission_change');
      assert.equal(fresh.length,state.choice==='pending'?1:0);
      if(fresh.length)assert.equal(fresh[0]!.arguments[0],pairId);
    }
    const resultTo=submitted&&emitted.length?emitted.length===1&&emitted[0]!.arguments[0]===pairId&&
      emitted[0]!.arguments[1]===f.caller().id?'current':'unexpected':'';
    const actual:Frame={choice:view?.state??'',error:view?.error_code??'',held:!!hold,detached:!!hold?.detached,
      writes:f.writes(),control,filtered:!!offers&&room&&!offers.some(ref=>ref.id===f.other.id),
      window:!!f.window(),snapshot:event==='openSnapshot'&&f.snapshots()>framesSent,resultTo};
    assert.deepEqual(actual,state,step+' '+event);
  }
  await f.complete();
});
