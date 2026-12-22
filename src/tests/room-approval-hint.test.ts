import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import type {RoomSendRequest} from '../broker/rooms/coordinator.js';
import {DeliveryError} from '../shared/errors.js';
import type {Actor,NativeInbound,Peer,PermissionClass} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

interface Frame {lines:number;a:boolean;b:boolean}
interface Receipt {message_id:string;model_text:string;persisted:boolean;reused:boolean}

function setup(t:TestContext,multiple=false){
  const {broker,store,c:a,x}=fixture(t);
  t.mock.method(broker,'pump',async()=>{});
  broker.enableRooms();
  const other=store.placeholder('agy',x.cwd,'Gemini');
  const b=multiple?store.register(registration('claude','second',{state:'ready',endpoint:{
    mode:'claude-inbox',address:'second-inbox',epoch:'second',pid:process.pid+1,procStart:'second',configHome:broker.home,
  }})):undefined;
  const ledger=store.rooms,room=ledger.create([x.id,a.id,other.id,...(b?[b.id]:[])]);
  store.saveEndpoint({...store.endpoint(x.id)!,roomCapability:1});
  store.updatePeer(x.id,{permission:'bypass',state:'ready'});
  store.updatePeer(a.id,{state:'ready'});
  const inbound=(peer:Peer,policy:NativeInbound['policy']='default',permission:PermissionClass='prompting',pendingContext=false)=>{
    const observedAt=Date.now();
    store.saveEndpoint({...store.endpoint(peer.id)!,pendingContext,roomCapability:1,
      nativePermission:{permission,observedAt},nativeInbound:{policy,permission,observedAt}});
  };
  inbound(a);
  if(b)inbound(b);
  const actor=(peer:Peer,callId:string):Actor=>({host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId,
    binding:store.bindings.current(peer.id)});
  const send=async(input:RoomSendRequest)=>await broker.dispatch('send',input) as Receipt;
  return{broker,store,ledger,room,a,b,other,x,inbound,actor,send};
}

for(const [scenario,steps] of modelTraces<Frame>('roomApprovalHint'))
test('Claude 房间发信审批提示逐帧对照 Quint '+scenario,async t=>{
  const multiple=scenario==='multiple',replay=multiple||scenario==='receipt';
  const {broker,store,ledger,a,b,other,x,inbound,actor,send}=setup(t,multiple);
  let topic:string|undefined,saved:string|undefined,missing=false;
  t.mock.method(broker.deletedSessions.availability,'view',(peer:Peer)=>
    missing&&peer.id===a.id?{state:'missing' as const,since:Date.now()}:undefined);
  for(const {event,state} of steps.slice(1)){
    const where=scenario+' '+event,call=replay?'saved':event;
    const input:RoomSendRequest={actor:actor(x,call),to:b?[a.id,b.id]:a.id,message:'核对 '+call};
    const copy=(peer:Peer)=>ledger.deliveryFor(saved!,peer.id)!;
    switch(event){
      case 'named':case 'both':break;
      case 'accept':case 'hold':case 'refuse':inbound(a,event);break;
      case 'unknownPolicy':inbound(a,'unknown');break;
      case 'same':case 'unknownSender':case 'unknownReceiver':case 'reverseClasses':
        store.updatePeer(x.id,{permission:event==='unknownSender'?'unknown':event==='unknownReceiver'?'bypass':'prompting'});
        inbound(a,'default',event==='unknownReceiver'?'unknown':event==='reverseClasses'?'bypass':'prompting');break;
      case 'fromClaude':input.actor=actor(a,call);input.to=x.id;break;
      case 'toOther':input.to=other.id;break;
      case 'topicHeld':input.to=other.id;input.in_reply_to=topic;break;
      case 'all':input.to='all';break;
      case 'implicitBroadcast':delete input.to;break;
      case 'passiveClose':delete input.to;input.in_reply_to=topic;input.close_topic=true;break;
      case 'operator':input.to='op';break;
      case 'disabled':case 'offline':case 'transition':case 'history':case 'restored':
        store.updatePeer(a.id,{enabled:event!=='disabled',state:event==='offline'?'offline':'ready'});
        inbound(a,'default','prompting',event==='transition');
        missing=event==='history';break;
      case 'sending':assert.ok(ledger.claim(copy(a),'current'));break;
      case 'queued':assert.ok(ledger.transition(copy(a),'runtimeQueued'));break;
      case 'read':case 'readA':assert.ok(ledger.transition(copy(a),'contextObserved'));break;
      case 'readBoth':assert.ok(ledger.transition(copy(b!),'contextObserved'));break;
      default:assert.fail(where);
    }
    const result=await send(input);
    assert.ok(result.persisted,where);
    if(event==='toOther')topic=result.message_id;
    if(event==='topicHeld')assert.equal(ledger.deliveryFor(result.message_id,a.id)?.eligibility,'deferred');
    if(event==='history')assert.match(result.model_text,/original session history is missing/);
    if(replay&&saved){assert.ok(result.reused,where);assert.equal(result.message_id,saved,where);}
    saved=result.message_id;
    const lines=result.model_text.split('\n').slice(1);
    assert.equal(lines.length,state.lines,where);
    if(!lines.length)continue;
    const match=/^nxbridge: Claude may ask for approval in (.+) because permission modes differ\. If prompted, have the user review this message there\. Do not resend\.$/.exec(lines[0]!);
    assert.ok(match,where);
    assert.deepEqual(match[1]!.split(', ').sort(),[...(state.a?[a.name]:[]),...(state.b?[b!.name]:[])].sort(),where);
  }
});

test('旧权限观察、启动失败和收件路径缺失不会预测审批，同一回执始终只保留原件',async t=>{
  const {broker,store,room,ledger,a,x,actor,send}=setup(t);
  const input={actor:actor(x,'saved'),to:a.id,message:'请核对'};
  const first=await send(input),endpoint=store.endpoint(a.id)!;
  assert.match(first.model_text,/may ask for approval/);
  const silent=async()=>assert.doesNotMatch((await send(input)).model_text,/may ask for approval/);
  store.saveEndpoint({...endpoint,nativePermission:{...endpoint.nativePermission!,modeObservedAt:0}});
  await silent();
  store.saveEndpoint(endpoint);
  store.updatePeer(a.id,{launchFailure:{at:Date.now(),message:'启动失败'}});
  await silent();
  const peer=store.updatePeer(a.id,{launchFailure:undefined});
  broker.incidents.failed(peer,endpoint,new DeliveryError('claude_inbox_missing','收件路径缺失'));
  await silent();
  assert.equal(ledger.history(room.id).length,1);
  assert.equal(ledger.deliveryFor(first.message_id,a.id)?.state,'accepted');
});
