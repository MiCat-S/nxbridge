import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {claudeAutoKey,resumeScope,type ClaudeAutoFallback} from '../storage/claude-resume-state.js';
import {claudeResumeFixture} from './support/claude-resume-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

interface Frame {
  addedA:boolean;addedB:boolean;pendingA:boolean;pendingB:boolean;currentA:boolean;currentB:boolean;claimed:string;
}

for(const [scenario,steps] of modelTraces<Frame>('roomManualCopy'))
test('房间手动副本通知逐帧对照 Quint '+scenario,async t=>{
  const f=await claudeResumeFixture(t,{room:!steps.some(step=>step.event==='pairReady')});
  const {store,c,x}=f,room=f.pair.id,kind='room:claude_auto_mode:'+c.id;
  const second=registration('codex','other',{state:'ready'});

  if(scenario==='audience')f.target.name='Target';
  if(scenario==='endpoints')f.target.name=second.name;
  let other:string|undefined,observedAt=4;
  const copy=()=>store.setting<ClaudeAutoFallback>(claudeAutoKey(c.id));
  const rows=(id:string)=>store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room,id))?.notices??[];
  const claims=new Map<string,RuntimeNotice>(),seen=new Set<string>();
  const added=(id:string|undefined,where:string)=>{
    if(!id)return false;
    const matches=rows(id).filter(n=>n.kind===kind);
    assert.ok(matches.length<=1,where);
    const notice=matches[0];
    if(!notice||seen.has(id+':'+notice.id))return false;
    seen.add(id+':'+notice.id);
    assert.equal(notice.source,'claude_auto_mode',where);
    assert.equal(notice.tier,3,where);
    assert.equal(notice.wake,false,where);
    assert.ok(notice.retainUntilReconciled&&notice.factKey&&notice.factKey===copy()?.launch_id,where);
    assert.deepEqual(notice.subjectSession,{id:c.id,sessionId:f.target.sessionId},where);
    assert.equal(notice.recipientSessionId,store.peer(id).sessionId,where);
    assert.ok(notice.message.includes(scenario==='audience'?'Target':c.id),where);
    assert.ok(!notice.message.includes(c.sessionId!)&&!notice.message.includes(f.target.sessionId),where);
    assert.match(notice.message,/auto mode classifier unavailable.*same member.*Manual copy with history.*Agent.*denied and did not run.*Nothing was replayed.*Check progress before sending a new instruction/i,where);
    return true;
  };
  const passive=(id:string|undefined,admit=false)=>{
    if(!id)return;
    const noticeId=rows(id).find(n=>n.kind===kind)?.id??copy()?.notice_id??kind;
    return f.broker['passiveRoomNotices'](store.peer(id),admit,noticeId).find(n=>n.componentIds?.includes(noticeId));
  };
  const current=(id:string|undefined)=>{
    if(!id)return false;
    const claim=claims.get(id);
    if(!claim)return false;
    const view=f.broker['roomNoticeView'](store.peer(id),false);
    return !!view&&f.broker.deliveryHealth.submissionCurrent(room,id,claim.id,claim.attemptId,'submit',view.visible);
  };
  for(const [index,{event,state}] of steps.entries()){
    const where=scenario+' 第 '+index+' 帧 '+event;
    let claimed='';
    switch(event){
      case 'init':break;
      case 'joinB':other=store.register(second).id;store.rooms.join(room,other);break;
      case 'reserveB':other=store.placeholder('codex',x.cwd).id;store.rooms.join(room,other);break;
      case 'bindB':store.adopt(other!,second);break;
      case 'copy':case 'copyUnchecked':case 'pairReady':{
        if(event==='copyUnchecked')delete f.target.endpoint.nativePermission;
        await f.sweep();
        assert.equal(store.peer(c.id).sessionId,f.target.sessionId,where);
        assert.equal(copy()?.mode_checked,event!=='copyUnchecked',where);
        if(event==='pairReady')assert.ok(rows(x.id).some(n=>n.kind==='claude_auto_mode:'+c.id&&n.wake),where);
        break;
      }
      case 'legacyReady':
        store.setSetting(claudeAutoKey(c.id),{
          ...resumeScope(store,c,store.endpoint(c.id)!,store.cooperationFor(c.id)!),
          old_session_id:randomUUID(),launch_id:randomUUID(),session_id:c.sessionId!,phase:'ready',mode_checked:true,
          reason:'classifier_unavailable',tool:'Agent',denied_at:2,
        } satisfies ClaudeAutoFallback);
        break;
      case 'modeDefault':case 'modeOther':{
        const mode=event==='modeDefault'?'default':'auto',before=copy()!;
        store.register({...f.target,endpoint:{...f.target.endpoint,nativePermission:{mode,permission:'prompting',observedAt:++observedAt}}});

        const after=copy()!;
        assert.equal(after.mode_checked,true,where);
        assert.equal(!!after.mode_mismatch,before.mode_checked?!!before.mode_mismatch:mode==='auto',where);
        break;
      }
      case 'sweep':await f.sweep();break;
      case 'restart':await f.restart();break;
      case 'promote':store.rooms.adoptPair(room,store.rooms.room(room)!.revision);break;
      case 'pause':case 'resume':store.rooms.setPaused(room,event==='pause');break;
      case 'disableA':case 'enableA':store.updatePeer(x.id,{enabled:event==='enableA'});break;
      case 'disableSubject':case 'enableSubject':store.updatePeer(c.id,{enabled:event==='enableSubject'});break;
      case 'subjectEndpoint':case 'endpointA':case 'endpointB':{
        const id=event==='subjectEndpoint'?c.id:event==='endpointA'?x.id:other!,ep=store.endpoint(id)!;
        store.deactivate(id);store.saveEndpoint({...ep,epoch:randomUUID(),active:true});
        break;
      }
      case 'subjectSession':case 'sessionB':store.updatePeer(event==='sessionB'?other!:c.id,{sessionId:randomUUID()});break;
      case 'subjectRejoin':case 'rejoinA':{
        const id=event==='rejoinA'?x.id:c.id;
        store.rooms.leave(room,id);store.rooms.join(room,id);
        break;
      }
      case 'wakeA':{
        const n=rows(x.id).find(n=>n.kind===kind)!;
        assert.equal(f.broker.deliveryHealth.prepare(room,x.id,n.id,n.scope,false,true),undefined,where);
        break;
      }
      case 'claimSelf':assert.equal(passive(c.id,true),undefined,where);break;
      case 'claimA':case 'claimB':{
        const id=event==='claimA'?x.id:other!,claim=passive(id,true);
        if(claim){assert.ok(claim.attemptId,where);claims.set(id,claim);claimed=event==='claimA'?'A':'B';}
        break;
      }
      case 'sentA':case 'unsentA':case 'unknownB':{
        const id=event==='unknownB'?other!:x.id,claim=claims.get(id)!;
        const result=event==='sentA'?'submitted':event==='unsentA'?'pending':'unknown';
        f.broker.deliveryHealth.acknowledge(room,id,claim.id,result,undefined,claim.attemptId);
        break;
      }
      default:assert.fail(where);
    }
    assert.ok(!rows(c.id).some(n=>n.kind===kind),where);

    const addedA=added(x.id,where),addedB=added(other,where),currentA=current(x.id),currentB=current(other);
    assert.deepEqual({addedA,addedB,currentA,currentB,pendingA:!!passive(x.id),pendingB:!!passive(other),claimed},state,where);
  }
});
