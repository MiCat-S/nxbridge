import assert from 'node:assert/strict';
import test from 'node:test';
import {modelTraces} from './support/model-traces.js';
import {permissionReplay} from './support/permission-replay.js';

interface Frame {
  closing:boolean;detached:boolean;held:boolean;before:string;after:string;available:boolean;reused:boolean;settled:boolean;
  latest:string;previousA:boolean;previousB:boolean;previousC:boolean;
}

for(const [name,frames] of modelTraces<Frame>('takeoverPermissionChain'))test('接管权限基线回放 '+name,async t=>{
  const f=permissionReplay(t,frames.some(frame=>frame.event==='leave'));
  let ordered=false;
  for(const [step,{event,state}] of frames.entries()){
    const previous=f.saved(),settlements=f.settle.mock.callCount();
    switch(event){
      case'init':break;
      case'open':case'claimUncertain':case'untracked':
        await f.complete();f.open(event!=='untracked');ordered=false;break;
      case'newScope':
        f.update(undefined,true);if(!f.window())f.open();break;
      case'closeA':case'closeB':case'closeC':f.close(event.slice(-1));break;
      case'wrongFile':await f.read({...f.current(),file:f.current().file+'.other'});break;
      case'olderOffset':await f.read({...f.current(),offset:1});break;
      case'unreadable':case'staleRead':await f.permissions().synchronize(f.id,true);break;
      case'read':await f.read();break;
      case'keep':f.decide('keep');break;
      case'leave':f.store.rooms.leave(f.pair.id,f.id);break;
      case'sameSessionRejoin':f.rejoin(f.id);break;
      case'promote':f.promote();break;
      case'restart':case'handoff':ordered=false;await f.restart();break;
      case'release':if(f.release())f.store.updatePeer(f.id,{owner:'user'});break;
      case'readopt':f.store.updatePeer(f.id,{owner:'nxbridge'});break;
      case'sessionChange':f.store.updatePeer(f.id,{sessionId:'new-session'});break;
      case'writeAhead':

        if(!f.hold())f.decide('restore');
        await f.check();f.writeAhead();break;
      case'send':await f.send();break;
      case'queuedAck':f.receipt()?.();break;
      case'nativeApplied':f.update(previous!.inFlight!.choice.original.policy.approval);break;
      case'oldIntentProof':
        await f.probe(true);ordered=!f.window();break;
      case'verifiedRestore':case'freshRead':
        await f.probe(ordered,f.current());break;
      case'writerExited':await f.writerExited();break;
      case'neverStarted':case'confirmClosed':case'wrongWriter':await f.permissions().synchronize(f.id);break;
      default:assert.fail('未处理的权限基线事件 '+event);
    }
    const view=f.view(),accepted=f.permissions().accepted(f.id),saved=f.saved();
    const pending=view?.state==='pending'?view:undefined,field=pending?.changed_fields[0];
    const known=(label:string)=>!!accepted?.previous.some(e=>e.policy.approval===label);
    const retired=!!(previous?.closing?.detached||previous?.isolated);
    const actual:Frame={closing:!!saved?.closing,detached:!!(saved?.closing?.detached||saved?.isolated),
      held:f.permissions().holdsDelivery(f.id),before:String(field?.before??''),after:String(field?.after??''),
      available:!!pending?.restore_available,reused:!!pending&&pending.change_id===previous?.carry?.id,
      settled:retired&&f.settle.mock.callCount()>settlements,latest:String(accepted?.final.policy.approval??''),
      previousA:known('A'),previousB:known('B'),previousC:known('C')};
    assert.deepEqual(actual,state,step+' '+event);
  }
  await f.complete();
});
