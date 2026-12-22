import assert from 'node:assert/strict';
import test from 'node:test';
import {AgyHolderStream,type AgyHolderEvent,type AgyHolderLease,type AgyHolderPermit} from '../hosts/agy/holder-stream.js';
import {Store} from '../storage/store.js';
import {modelTraces} from './support/model-traces.js';

type Frame={
  access:'control'|'evidence'|'departed';left:boolean;
  lease:number;closed:boolean;closeState:string;request:string;approval:string;evidence:string;issued:number;applied:number;ack:number;
};
type Stream=AgyHolderStream<string>;

function connect(stream:Stream,owner:AgyHolderLease=stream.state,access:Frame['access']='control'){
  const snapshot=stream.attach(owner,access);
  assert.ok(snapshot);
  return snapshot;
}

function permit(stream:Stream,owner:AgyHolderLease,id:number){
  const proof=stream.query(owner,id);
  assert.ok(proof.state==='not_received');
  return proof;
}

function commit(stream:Stream,owner:AgyHolderLease,seq:number){
  assert.equal(stream.peek(owner)?.seq,seq);
  assert.equal(stream.acknowledge(owner,seq),true);
}

for(const [name,frames] of modelTraces<Frame>('holderStream'))test('ACP 控制流轨迹 '+name,()=>{
  const stream=new AgyHolderStream<string>('generation',{maxEvents:2});
  let owner:AgyHolderLease=connect(stream),proof:AgyHolderPermit|undefined;
  let seq:number|undefined,applied=0;
  let left=false,reserved=false;
  const committed=new Set<number>();
  const result=(event:AgyHolderEvent<string>)=>{
    if(event.kind==='exit'||event.kind==='unknown')return 'unknown';
    assert.equal(event.kind,'result');
    return event.value==='invalid'?'notProcessed':'ended';
  };
  let requestResult:string|undefined,replyResult:string|undefined;
  let closeState='open';
  const stop=(lease:AgyHolderLease,op:{op:'close'}|{op:'retire';ack:number})=>{
    const s=stream.state;
    const decision=stream.stop(lease,op,{canClose:s.closed&&s.issued===s.ack,
      canRetire:!s.pending&&!s.permissions&&(!s.closed?requestResult!=='unknown':true)&&s.issued===s.ack});
    if(decision==='stop')closeState='stopping';
    else if(decision==='interrupt'||decision==='unacked'&&op.op==='close'){
      if(decision==='interrupt')stream.exit('exit');
      closeState='waiting';
    }
  };
  for(const {event,state} of frames){
    const old={...owner,lease:owner.lease-1};
    switch(event){
      case 'init':break;
      case 'oldClose':case 'close':stop(event==='close'?owner:old,{op:'close'});break;
      case 'oldRetire':case 'retire':case 'wrongAck':
        stop(event==='oldRetire'?old:owner,{op:'retire',ack:stream.state.ack-Number(event==='wrongAck')});break;
      case 'oldTimeout':case 'exitTimeout':case 'replayFailed':
        if(stream.detach(event==='oldTimeout'?old:owner))closeState='open';
        break;
      case 'query':{
        const receipt=stream.query(owner,1);
        if(receipt.state==='not_received')proof=receipt;
        break;
      }
      case 'send':case 'oldSend':
        if(proof)stream.begin(event==='send'?proof:{...proof,...old},{kind:'prompt'});
        break;
      case 'written':stream.written(1);break;
      case 'detach':stream.detach(owner);break;
      case 'oldDetach':stream.detach(old);break;
      case 'takeover':case 'attach':case 'observe':case 'depart':{
        const access=event==='depart'?'departed':event==='observe'?'evidence':'control';
        if(left&&access==='control'){assert.equal(stream.attach(owner),undefined);break;}
        const snapshot=connect(stream,owner,access);
        closeState='open';
        left||=access==='departed';
        assert.deepEqual(snapshot.events.map(row=>row.seq),
          Array.from({length:state.issued-state.ack},(_,index)=>index+state.ack+1));
        assert.ok(snapshot.events.every(row=>row.generation===owner.generation));
        owner=snapshot;
        break;
      }
      case 'approve':seq=stream.inbound('permission',{nativeId:'permission'});break;
      case 'reserve':reserved=true;break;
      case 'absent':
        if(stream.query(owner,2).state==='not_received')reserved=false;
        break;
      case 'answer':case 'oldAnswer':case 'withdraw':case 'oldWithdraw':{
        if(reserved)break;
        const current=event.startsWith('old')?old:owner;
        const reply=stream.query(current,2);
        if(reply.state==='not_received'&&seq!==undefined)stream.begin(reply,{kind:'reply',requestSeq:seq,
          withdrawal:event==='withdraw'||event==='oldWithdraw'?true:undefined});
        break;
      }
      case 'answered':stream.written(2);break;
      case 'uncertain':stream.uncertain(2,event);break;
      case 'output':case 'progress':stream.progress(1,event==='output');break;
      case 'refusal':case 'finish':stream.complete(1,event);break;
      case 'invalid':stream.complete(1,event,'before_processing');break;
      case 'failure':case 'image':case 'providerIdle':stream.uncertain(1,event);break;
      case 'exit':stream.exit(event);break;
      case 'replay':case 'rollback':{
        const item=stream.peek(owner);
        if(item&&item.seq===applied+1&&event==='replay'){
          assert.equal(committed.has(item.seq),false);
          committed.add(item.seq);
          applied=item.seq;
        }
        break;
      }
      case 'oldAck':stream.acknowledge(old,applied);break;
      case 'skip':stream.acknowledge(owner,stream.state.ack+2);break;
      case 'duplicate':stream.acknowledge(owner,stream.state.ack);break;
      case 'ack':
        if(stream.acknowledge(owner,applied)&&closeState==='waiting'&&applied===stream.state.issued)stop(owner,{op:'close'});
        break;
      default:assert.fail(event);
    }
    const {attached,lease,closed,issued,ack,writing,pending,permissions,backpressured}=stream.state;
    assert.equal(closeState,state.closeState,event);
    const writingCount=Number(state.request==='writing')+Number(state.approval==='writing');
    const openRequest=['pending','reserved'].includes(state.approval)||state.approval==='writing'&&state.request!=='ended';

    assert.deepEqual({left,access:stream.state.access},{left:state.left,access:state.access},event);
    assert.deepEqual({lease:(attached?1:-1)*Math.min(lease,3),closed,issued,applied,ack,writing,pending,permissions,backpressured},
      {lease:state.lease,closed:state.closed,issued:state.issued,applied:state.applied,ack:state.ack,writing:writingCount,
        pending:writingCount+Number(state.request==='sent'),permissions:Number(openRequest),backpressured:state.issued-state.ack>=2},event);
    if(!attached)continue;
    const query=stream.query(owner,1),reply=stream.query(owner,2);
    if(query.state==='terminal'||query.state==='unknown')
      requestResult=query.event.kind==='unknown'&&query.event.value==='providerIdle'?'providerUnknown':result(query.event);
    if(reply.state==='terminal'||reply.state==='unknown')replyResult=reply.state==='terminal'?'answered':'unknown';
    const request=requestResult??(query.state==='submitted'?'sent':query.state==='writing'?'writing':
      proof?.lease===lease&&!closed?'checked':'unseen');
    const approval:string=replyResult??(reply.state==='writing'?'writing':permissions?reserved?'reserved':'pending':seq?'ended':'none');
    assert.deepEqual({request,approval},{request:state.request,approval:state.approval},event);
    const command='command'in query?query.command:'event'in query&&'command'in query.event?query.event.command:undefined;
    if(command)assert.equal(command.producedOutput?'output':command.activity?'activity':'none',state.evidence,event);
  }
});

test('同一代命令乱序完成，提交后丢失确认时保留原序号，释放后拒绝重复执行',()=>{
  const stream=new AgyHolderStream<string>('G'),owner=connect(stream);
  const first=permit(stream,owner,1);
  assert.equal(stream.query(owner,2).state,'unverified');
  assert.ok(stream.begin(first,{kind:'request'}));
  assert.ok(stream.begin(permit(stream,owner,2),{kind:'request'}));
  assert.equal(stream.query(owner,1).state,'writing');
  assert.equal(stream.begin(first,{kind:'request'}),false);
  assert.ok(stream.written(2));
  assert.ok(stream.complete(2,'second'));
  assert.equal(stream.written(2),false);
  assert.equal(stream.query(owner,3).state,'unverified');
  commit(stream,owner,1);
  assert.equal(stream.query(owner,2).state,'terminal');
  const applied=stream.peek(owner)!;
  const next=connect(stream,owner);
  assert.equal(stream.attach(owner),undefined);
  assert.equal(stream.detach(owner),false);
  assert.equal(stream.acknowledge(owner,applied.seq),false);
  assert.deepEqual(next.events,[applied]);
  assert.deepEqual(next.inFlight.map(command=>command.id),[1]);
  commit(stream,next,2);
  assert.equal(stream.query(next,2).state,'released');
  assert.equal(stream.begin({...first,lease:next.lease,issued:2,id:2},{kind:'request'}),false);
  assert.ok(stream.begin(permit(stream,next,3),{kind:'request'}));
  assert.ok(stream.complete(3,'third'));
  assert.ok(stream.complete(1,'first'));
  assert.equal(stream.complete(2,'late'),false);
  assert.deepEqual(connect(stream,next).events.map(row=>'value'in row?row.value:undefined),['third','first']);
});

test('换代、失去写入资格和原生退出各自阻断发送，取证租约仍能接收旧回执',()=>{
  const stream=new AgyHolderStream<string>('G'),owner=connect(stream),first=permit(stream,owner,1);
  const other=new AgyHolderStream<string>('H'),another=connect(other);
  assert.equal(another.lease,owner.lease);
  assert.equal(other.query(owner,1).state,'stale');
  assert.equal(other.begin(first,{kind:'notify'}),false);
  assert.ok(stream.begin(first,{kind:'notify'}));
  assert.ok(stream.written(1));
  const evidence=connect(stream,owner,'evidence');
  assert.equal(stream.acknowledge(another,1),false);
  commit(stream,evidence,1);
  const next=permit(stream,evidence,2);
  assert.equal(stream.begin(next,{kind:'notify'}),false);
  stream.exit('eof');
  stream.exit('duplicate');
  assert.equal(stream.query(evidence,2).state,'closed');
  assert.equal(stream.inbound('late'),undefined);
  assert.deepEqual(connect(stream,evidence).events.map(row=>row.kind),['exit']);
});

test('并行权限与表单按签发序号区分数字和字符串编号，迟到的原答复不能代答新请求',()=>{
  const stream=new AgyHolderStream<string>('G'),owner=connect(stream);
  assert.ok(stream.begin(permit(stream,owner,1),{kind:'prompt'}));
  const permission=stream.inbound('permission',{nativeId:1})!;
  const form=stream.inbound('form',{nativeId:'1'})!;
  assert.throws(()=>stream.inbound('conflict',{nativeId:1}),/重用/);
  commit(stream,owner,permission);
  commit(stream,owner,form);
  const next=connect(stream,owner);
  assert.deepEqual(next.requests.map(item=>[item.seq,item.nativeId,item.promptId]),[[1,1,1],[2,'1',1]]);
  assert.ok(stream.begin(permit(stream,next,2),{kind:'reply',requestSeq:form}));
  const attempt=permit(stream,next,3);
  assert.equal(stream.begin(attempt,{kind:'reply',requestSeq:form}),false);
  assert.ok(stream.begin(attempt,{kind:'reply',requestSeq:permission}));
  assert.ok(stream.written(3));
  assert.ok(stream.complete(1,'cancelled'));
  const terminal=connect(stream,next);
  assert.equal(terminal.requests.length,0);
  assert.deepEqual(terminal.inFlight.map(row=>row.id),[2]);
  commit(stream,terminal,3);
  commit(stream,terminal,4);
  assert.equal(stream.begin(permit(stream,terminal,4),{kind:'prompt'}),false);
  const later=stream.inbound('next',{nativeId:'1'})!;
  assert.ok(stream.uncertain(2,'lost'));
  commit(stream,terminal,later);
  commit(stream,terminal,later+1);
  const retry=permit(stream,terminal,4);
  assert.equal(stream.begin(retry,{kind:'reply',requestSeq:form}),false);
  assert.ok(stream.begin(retry,{kind:'reply',requestSeq:later}));
});

test('同批进度只推送最新显示，活动与产出随终态保留，读取背压仅影响本代',async()=>{
  const changes:boolean[]=[];
  const stream=new AgyHolderStream<string>('G',{maxBytes:6,changed:state=>changes.push(state.backpressured)});
  const other=new AgyHolderStream<string>('H'),peer=connect(other);
  const owner=connect(stream);
  assert.ok(stream.begin(permit(stream,owner,1),{kind:'prompt'}));
  for(let at=0;at<1000;at++)stream.progress(1,at===0,{kind:'thinking',at});
  assert.equal(stream.state.issued,0);
  const next=connect(stream,owner);
  assert.deepEqual(next.inFlight[0]?.progress,{kind:'thinking',at:999});
  assert.ok(next.inFlight[0]?.producedOutput);

  assert.equal(next.inFlight[0]?.modelResponse,undefined);
  stream.progress(1,true,undefined,true);
  stream.detach(next);
  stream.inbound('工具');
  stream.complete(1,'-32602','before_processing');
  await Promise.resolve();
  assert.deepEqual(changes,[true]);
  assert.equal(other.state.backpressured,false);
  assert.ok(other.begin(permit(other,peer,1),{kind:'prompt'}));
  const current=connect(stream,next);
  const event=current.events[1]!;
  assert.equal(event.kind,'unknown');
  assert.equal(event.command.activity,true);
  assert.equal(event.command.producedOutput,true);
  assert.equal(event.command.modelResponse,true);
  assert.equal(stream.progress(1,false),false);
  commit(stream,current,1);
  commit(stream,current,2);
  await Promise.resolve();
  assert.deepEqual(changes,[true,false]);
  assert.equal(stream.query(current,1).state,'released');
});

test('账本回滚不确认，已提交未确认只补原序号，重连不重复结算',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const stream=new AgyHolderStream<string>('G'),owner=connect(stream);
  const key='holder:'+owner.generation;
  stream.inbound('first');
  stream.inbound('second');
  function apply(lease:AgyHolderLease,action:'rollback'|'disconnect'|'commit'){
    const item=stream.peek(lease);
    assert.ok(item&&item.kind==='inbound');
    store.transaction(()=>{
      const previous=store.setting<{seq:number;values:string[]}>(key)??{seq:0,values:[]};
      if(item.seq>previous.seq){
        assert.equal(item.seq,previous.seq+1);
        store.setSetting(key,{seq:item.seq,values:[...previous.values,item.value]});
      }
      store.afterCommit('holder_ack',()=>{
        if(action==='disconnect')stream.detach(lease);
        else stream.acknowledge(lease,item.seq);
      });
      if(action==='rollback')throw new Error('取消本次提交');
    });
  }
  assert.throws(()=>apply(owner,'rollback'),/取消本次提交/);
  assert.equal(stream.state.ack,0);
  assert.equal(store.setting(key),undefined);
  apply(owner,'disconnect');
  assert.equal(stream.state.ack,0);
  assert.deepEqual(store.setting(key),{seq:1,values:['first']});
  const next=connect(stream,owner);
  apply(next,'commit');
  apply(next,'commit');
  assert.deepEqual(store.setting(key),{seq:2,values:['first','second']});
  assert.equal(stream.state.ack,2);
  assert.equal(stream.peek(next),undefined);
});
