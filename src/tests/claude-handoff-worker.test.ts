import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdirSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {atomicJson} from '../shared/files.js';
import {DeliveryError} from '../shared/errors.js';
import {childHandoff,claudeChild,claudeChildFile,claudeHandoffTarget,claudeWorkerPublication,matchesClaudeHandoff,
  reconcileClaudeHandoff,recordClaudeForeground,stopClaudeChild,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {acceptClaudeHandoff,armClaudeHandoff,finishClaudeHandoff,legacyClaudeRejection} from '../hosts/claude/claude-handoff.js';
import {modelTraces} from './support/model-traces.js';
import {temporary} from './support/temporary.js';

const alive=async()=>'alive' as const,dead=async()=>'dead' as const;
const identity=(pid:number)=>({pid,parentPid:1,name:'测试进程',startedAt:String(pid+100)});
const changed={code:'handoff_changed'};
function fixture(t:TestContext,legacy=false){
  const home=temporary(t);mkdirSync(path.join(home,'run'));
  const record:ClaudeChildRecord={version:1,peerId:randomUUID(),sessionId:randomUUID(),launchId:randomUUID(),address:'本次控制地址',
    cwd:home,configHome:home,phase:'active',worker:identity(10),wrapper:identity(11),native:identity(12),hasSession:true,
    updatedAt:1,...(legacy?{}:{handoffProtocol:1 as const})};
  const file=claudeChildFile(home,record.peerId);
  atomicJson(file,record);
  const publication=claudeWorkerPublication(home,record),target=claudeHandoffTarget(record,randomUUID());
  return{home,record,file,publication,target};
}

test('发送前崩溃和到达前撤销只结清本次请求，另一次受理不能复活旧请求',async t=>{
  const {home,target,publication,record}=fixture(t);
  assert.equal(await reconcileClaudeHandoff(home,target,alive),'cancelled');
  assert.throws(()=>armClaudeHandoff(home,target,publication.guard),changed);
  const delayed=claudeHandoffTarget(record,randomUUID());
  armClaudeHandoff(home,delayed,publication.guard);
  assert.equal(await reconcileClaudeHandoff(home,delayed,alive),'cancelled');
  const next=claudeHandoffTarget(record,randomUUID());
  armClaudeHandoff(home,next,publication.guard);
  acceptClaudeHandoff(home,next,true,publication.current);
  assert.throws(()=>acceptClaudeHandoff(home,delayed,true,publication.current),changed);
  assert.throws(()=>acceptClaudeHandoff(home,next,true,publication.current),changed);
  assert.equal(await reconcileClaudeHandoff(home,next,alive),'pending');
  finishClaudeHandoff(home,next,'final');
  assert.equal(await reconcileClaudeHandoff(home,next,alive),'cancelled');
});

test('已在退出的 worker 持久拒绝并发接管，保留原有错误码',async t=>{
  const {home,target,publication}=fixture(t);
  armClaudeHandoff(home,target,publication.guard);
  assert.throws(()=>acceptClaudeHandoff(home,target,true,publication.current,true),{code:'claude_child_stopping'});
  assert.equal(await reconcileClaudeHandoff(home,target,alive),'cancelled');
  assert.throws(()=>acceptClaudeHandoff(home,target,true,publication.current),changed);
});

test('无进程登记时精确交接文件只能证明本次操作完成，不能据此推断原端点退出',async t=>{
  const {home,record,file}=fixture(t,true);
  delete record.worker;delete record.wrapper;delete record.native;
  atomicJson(file,record);
  const target=claudeHandoffTarget(record,randomUUID()),legacy=claudeHandoffTarget(record,target.handoffId,true);
  assert.equal(await reconcileClaudeHandoff(home,legacy),'pending');
  await stopClaudeChild(home,record,target.handoffId);
  assert.equal(await reconcileClaudeHandoff(home,target),'completed');
  childHandoff(home,record.peerId,'stopped',target.handoffId,undefined,target);
  assert.equal(await reconcileClaudeHandoff(home,legacy),'completed');
  assert.equal(await reconcileClaudeHandoff(home,{...legacy,launchId:randomUUID()}),'pending');
  await assert.rejects(stopClaudeChild(home,record),{code:'process_record_changed'});
  assert.equal(claudeChild(home,record.peerId)?.phase,'stopped');
});

test('旧 worker 明确拒绝可以结清，丢失回执或升级前已在途不会擅自解锁',async t=>{
  const {home,target,publication,record}=fixture(t,true);
  const old=claudeHandoffTarget(record,randomUUID(),true);
  assert.equal(await reconcileClaudeHandoff(home,old,alive),'pending');
  assert.equal(await reconcileClaudeHandoff(home,claudeHandoffTarget(record,randomUUID()),alive),'cancelled');
  armClaudeHandoff(home,target,publication.guard);
  legacyClaudeRejection(home,target,new DeliveryError('disconnected','等待回执中断',true));
  assert.equal(await reconcileClaudeHandoff(home,target,alive),'pending');
  legacyClaudeRejection(home,target,new DeliveryError('claude_control_rejected','明确拒绝'));
  assert.equal(await reconcileClaudeHandoff(home,target,alive),'cancelled');
  assert.equal(await reconcileClaudeHandoff(home,old,dead),'dead');
});

test('旧协调器向新 worker 发送的同代交接也受撤销保护',async t=>{
  const {home,record,publication}=fixture(t);
  const old=claudeHandoffTarget(record,randomUUID(),true);
  assert.equal(await reconcileClaudeHandoff(home,old,alive),'cancelled');
  assert.throws(()=>acceptClaudeHandoff(home,old,false,publication.current),changed);
  const accepted=claudeHandoffTarget(record,randomUUID(),true);
  acceptClaudeHandoff(home,accepted,false,publication.current);
  assert.equal(await reconcileClaudeHandoff(home,accepted,alive),'pending');
});

test('worker 或入口单独退出都不代表整代退出，部分停止必须等剩余代次',async t=>{
  const {home,target,publication}=fixture(t);
  armClaudeHandoff(home,target,publication.guard);
  acceptClaudeHandoff(home,target,true,publication.current);
  finishClaudeHandoff(home,target,'partial');
  for(const remaining of [target.worker!,target.wrapper!,target.native!]){
    for(const state of ['alive','unknown'] as const)
      assert.equal(await reconcileClaudeHandoff(home,target,async v=>v.pid===remaining.pid?state:'dead'),'pending');
  }
  assert.equal(await reconcileClaudeHandoff(home,target,dead),'dead');
});

test('交接期的原生登记、归还及旧 worker 写盘都必须复核共享文件的当前代次',t=>{
  const {home,target,publication,record,file}=fixture(t),{peerId,handoffId}=target;
  atomicJson(file,{...record,native:{...record.native,state:'R'}});
  assert.equal(publication.current(),true);
  record.phase='handoff';record.handoffId=handoffId;assert.equal(publication.save(),true);
  assert.equal(matchesClaudeHandoff(record,{...target,native:{...target.native!,startedAt:'新代次'}}),false);
  assert.equal(matchesClaudeHandoff(record,{...target,configHomeExplicit:true}),false);
  recordClaudeForeground(home,peerId,31,'first',target);
  assert.equal(claudeChild(home,peerId)?.foreground?.pid,31);
  childHandoff(home,peerId,'user',handoffId,undefined,target);
  assert.equal(publication.save(),false);
  const successor={...record,launchId:randomUUID(),worker:identity(15)};
  atomicJson(file,successor);
  assert.equal(matchesClaudeHandoff(successor,target),false);
  recordClaudeForeground(home,peerId,32,'late',target);
  assert.throws(()=>childHandoff(home,peerId,'stopped',handoffId,undefined,target),changed);
  assert.equal(publication.save(),false);
  assert.deepEqual(claudeChild(home,peerId),successor);
});

interface LeaseFrame {phase:string;record:string;origin:string;backendDead:boolean}
test('按 Quint 租约轨迹回放实际 worker 受理、拒绝、迟到、停止结果和代次写入',async t=>{
  const covered=new Set<string>();
  for(const [name,trace] of modelTraces<LeaseFrame>('takeoverLease')){
    if(!trace.some(({event})=>event.startsWith('worker')||event==='cancelStop'))continue;
    const last=trace.at(-1)!.state,legacy=last.origin==='oldWorker';
    const {home,target,record,file,publication}=fixture(t,legacy);
    const operation=legacy?claudeHandoffTarget(record,target.handoffId,true):target;
    for(const {event,state} of trace){
      switch(event){
        case'arm':armClaudeHandoff(home,target,publication.guard);break;
        case'workerAccepted':

          acceptClaudeHandoff(home,target,true,()=>true);break;
        case'workerRejected':assert.throws(()=>acceptClaudeHandoff(home,target,true,()=>false),changed);break;
        case'cancelStop':
          assert.equal(await reconcileClaudeHandoff(home,operation,alive),state.phase==='cancelled'?'cancelled':'pending',name);break;
        case'successor':atomicJson(file,{...record,launchId:randomUUID()});break;
        case'workerSave':
          record.phase='handoff';record.handoffId=target.handoffId;
          assert.equal(publication.save(),state.record==='handoff',name);break;
        case'workerPartial':finishClaudeHandoff(home,target,'partial');break;
        case'wrongFinal':assert.throws(()=>finishClaudeHandoff(home,{...target,handoffId:randomUUID()},'final'),changed);break;
        case'otherWorkerFinal':assert.throws(()=>finishClaudeHandoff(home,{...target,worker:identity(21)},'final'),changed);break;
        case'workerFinal':finishClaudeHandoff(home,target,'final');break;
      }
      covered.add(event);
    }
    const result=await reconcileClaudeHandoff(home,operation,last.backendDead?dead:alive);
    assert.equal(result,last.backendDead?'dead':last.phase==='done'?'cancelled':'pending',name);
    if(last.record==='successor')assert.notEqual(claudeChild(home,record.peerId)?.launchId,record.launchId);
  }
  for(const event of ['workerAccepted','workerRejected','cancelStop','workerSave','workerPartial','workerFinal','importOldWorker'])
    assert.ok(covered.has(event),event);
});
