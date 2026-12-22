import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {codexDeliveryHoldText} from '../broker/delivery/codex-delivery-hold-text.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {permissionVisibility} from '../broker/recovery/takeover-permission.js';
import type {Choice,PermissionState} from '../broker/recovery/takeover-permission-state.js';
import {BridgeError} from '../shared/errors.js';
import {visibleStatusProblems} from '../shared/status-visibility.js';
import {modelTraces} from './support/model-traces.js';
import {permissionReplay,start} from './support/permission-replay.js';

interface Frame {
  id:number;choice:string;firstSeenAt:number;available:boolean;held:boolean;owner:string;priority:number;
  quiet:boolean;since:number;hint:string;rows:number;bar:string;doctorError:boolean;
}
const times:Record<string,number>={millisecond:1,beforeFive:299999,fiveMinutes:300000,tenSeconds:10000,beforeHour:3599999,hour:3600000};

async function loadLegacy(t:TestContext,f:ReturnType<typeof permissionReplay>,event:string){
  const {original,final,id}=f.saved()!.choice!;
  const choice:Choice={id,original,final,state:'pending'},record:PermissionState={sessionId:original.sessionId,choice};
  let written=start;
  switch(event){
    case'oldPending':written-=3600000;break;
    case'oldQueue':
      written-=300000;choice.state='restore_pending';
      choice.restore={kind:'queued',requester:{id:f.recipient.id,pairId:f.pair.id,sessionId:f.caller().sessionId!}};break;
    case'oldFailure':written-=3600000;choice.state='failed';choice.error='restore_unconfirmed';break;
    case'oldSubmit':
      written-=10000;choice.state='restoring';choice.submitOffset=final.offset;choice.requestedPairId=f.pair.id;break;
    case'oldChecking':
      written=0;choice.detached=true;
      choice.restore={kind:'checking',intent:{at:start-300000,before:final}};
      delete record.choice;record.carry=choice;break;
    case'earlyReport':
      choice.state='failed';choice.error='restore_unconfirmed';
      delete record.choice;record.inFlight={choice,intent:{at:start-10000,before:final}};break;
    default:assert.fail('未知旧记录 '+event);
  }
  t.mock.timers.setTime(written);f.store.setSetting(f.key,record);t.mock.timers.setTime(start);
  await f.restart();
}

for(const [name,frames] of modelTraces<Frame>('takeoverPermissionStatus'))test('接管权限时钟回放 '+name,async t=>{
  const f=permissionReplay(t),first=await f.change(),ids=[first];
  let order:string|undefined,previous:string|undefined;
  const intent=()=>f.saved()?.inFlight?.choice.id;
  for(const [step,{event,state}] of frames.entries()){
    if(times[event])t.mock.timers.tick(times[event]!);
    else switch(event){
      case'init':break;
      case'oldQueue':case'oldChecking':case'oldPending':case'oldSubmit':case'oldFailure':case'earlyReport':
        await loadLegacy(t,f,event);break;
      case'poll':case'exhausted':case'unreachable':await f.permissions().synchronize(f.id);break;
      case'restart':case'handoff':order=undefined;await f.restart();break;
      case'keep':case'restore':f.decide(event);break;
      case'submit':await f.submit();break;
      case'queuedAck':f.receipt()?.();break;
      case'currentOrder':order=intent();await f.probe(true);break;
      case'windowChanged':
        previous=intent();await f.change(f.current().policy.approval==='B'?'C':'B');order=undefined;break;
      case'oldKeep':f.decide('keep',previous);break;
      case'oldQueuedAck':f.receipt()?.();break;
      case'oldVerified':case'oldFailed':
        order=previous;await f.probe(!!order&&order===intent());break;
      case'oldFreshRead':case'freshRead':
        await f.probe(!!order&&order===intent()&&(event!=='oldFreshRead'||order===previous),f.update());break;
      case'writerExited':case'oldWriterExited':
        if((event==='oldWriterExited')===(!!previous&&previous===intent()&&!!f.saved()?.inFlight?.crossed))await f.writerExited();
        break;
      case'wrongWriter':case'confirmClosed':await f.permissions().synchronize(f.id);break;
      case'failure':case'verified':case'restore_not_applied':case'replacementNotApplied':
        if(event==='replacementNotApplied'){
          f.store.unpair(f.pair.id);f.store.pair(f.recipient.id,f.id);
        }
        await f.probe(true,f.update(event==='failure'?'C':event==='verified'?'A':'B'));break;
      case'alreadyOriginal':case'policy_unverified':
        await f.check();await f.complete(event==='alreadyOriginal'?f.update('A'):new BridgeError(event,'暂时无法核验'));break;
      case'detach':f.promote();break;
      case'unavailable':await f.change('C',true);break;
      case'revoke':case'sameDifference':await f.change();break;
      case'release':f.release();break;
      default:assert.fail('未处理的权限时钟事件 '+event);
    }
    const view=f.view(),hold=f.hold(),{hint,priority}=permissionVisibility(view,hold,Date.now());
    const code='permission_restore_unverified';
    const hosting=hold?{phase:'background',held_unsent:1,delivery_hold:{code,since:hold.at,...codexDeliveryHoldText(code)}}:undefined;
    const {problems,status_bar}=projectStatus({members:[{member_id:f.id,address:'codex',name:'搭档',host:'codex',
      enabled:true,state:'ready',permission_change:view,permission_hold:hold,hosting}]});
    assert.equal(problems.length,state.owner?1:0,step+' '+event+' 权限与投递暂缓只能有一行');
    const row=problems[0],doctor=buildDoctorVerdict({geminiInUse:false,bridge:{problems}});
    if(view&&!ids.includes(view.change_id))ids.push(view.change_id);
    const actual:Frame={id:view?1+ids.indexOf(view.change_id):0,choice:view?.state??'',firstSeenAt:view?.first_seen_at??0,
      available:!!view?.restore_available,held:!!hold,hint,priority,owner:row?.owner??'',quiet:row?.quiet??false,since:row?.since??0,
      rows:visibleStatusProblems(problems).length,bar:Object.keys(status_bar).join(),doctorError:!doctor.ok};
    assert.deepEqual(actual,state,step+' '+event);
  }
});
