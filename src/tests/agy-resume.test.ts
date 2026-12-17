import assert from 'node:assert/strict';
import type {ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {authorizeAgyForegroundResume,canResumeAgyAfterAssertion,resumeAgyAfterAssertion} from '../broker/recovery/agy-resume.js';
import type {Takeover} from '../broker/recovery/takeover.js';
import {AgyRoomRuntime} from '../broker/rooms/agy-runtime.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {AgyOpenInput} from '../hosts/agy/contracts.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import {AgyStdio} from '../hosts/agy/stdio.js';
import {generationFormat,processIdentity} from '../process/process.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

async function setup(t:TestContext){
  const {store,broker,c}=fixture(t,{agyBinary:process.execPath,agyRooms:true}),{home,config}=broker;
  const configHome=path.join(home,'.gemini','antigravity-cli');
  mkdirSync(configHome,{recursive:true});
  const sessionId=randomUUID(),id=store.placeholder('agy',home).id;
  store.updatePeer(id,{sessionId,state:'offline'});
  const room=store.rooms.create([c.id,id]),scope={memberId:id,roomId:room.id,membershipId:store.rooms.membership(room.id,id)!.id};
  const native=await processIdentity(process.pid),foreground={pid:native.pid,procStart:native.startedAt,generationFormat};
  const epoch=randomUUID(),peer=store.adopt(id,registration('agy',sessionId,{cwd:home,endpoint:{
    mode:'agy-foreground',address:'窗口',configHome,epoch,runtimeId:epoch,...foreground,nativeSession:{interactive:true}}}));
  const endpoint=store.endpoint(id)!,binding=store.bindings.current(id)!;
  const records=new AgyRuntimeRecords(home);
  records.set({...records.foreground(scope,peer,endpoint),recoveryUsed:true});
  const record=records.get(scope)!;
  const lease:Takeover={id:randomUUID(),kind:'child',peerId:id,sessionId,pairId:room.id,cooperationKind:'room',
    membershipId:scope.membershipId,startedAt:1,assertedAt:2,foreground,
    agy:{configHome,ready:true,endpointEpoch:epoch,bindingEpoch:binding.epoch}};
  const resumed={leaseId:lease.id,sessionId,configHome};
  store.setSetting('takeover:'+id,lease);
  const canResume=()=>canResumeAgyAfterAssertion(store,home,lease,store.peer(id));
  const resume=()=>store.transaction(()=>{
    resumeAgyAfterAssertion(store,home,lease,store.peer(id));
    store.setSetting('takeoverResumed:'+id,resumed);
    store.deleteSetting('takeover:'+id);
  });
  return{store,home,config,id,sessionId,peer,room,scope,records,record,lease,endpoint,binding,resumed,canResume,resume,sender:c};
}

test('Gemini 声明后只撤原绑定和前台端点，回滚时完整保留原租约，重试不结清旧投递',async t=>{
  const f=await setup(t),{store,peer,room,scope,records,record,lease,id}=f;
  const {message}=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:f.sender.id,
    callId:randomUUID(),body:'旧窗口已领取',addressees:[{peerId:id,replyRequired:true}]});
  const delivery=store.rooms.deliveryFor(message.id,id)!;
  assert.ok(store.rooms.claim(delivery,record.generation));
  assert.ok(store.rooms.transition(delivery,'unknown'));
  assert.equal(f.canResume(),true);
  assert.throws(()=>store.transaction(()=>{f.resume();throw Error('回滚接续');}),/回滚接续/);
  assert.deepEqual(store.setting('takeover:'+id),lease);
  assert.deepEqual(store.bindings.current(id),f.binding);
  assert.deepEqual(store.endpoint(id),f.endpoint);
  assert.equal(store.setting('agyForegroundResume:'+id),undefined);
  f.resume();
  assert.equal(store.bindings.current(id),undefined);
  assert.equal(store.endpoint(id),undefined);
  assert.equal(store.peer(id).owner,'nxbridge');
  assert.equal(store.peer(id).permission,peer.permission);
  assert.equal(store.peer(id).state,'offline');
  assert.deepEqual(records.get(scope),record);
  assert.equal(store.rooms.delivery(delivery)?.state,'unknown');
  assert.equal(store.setting('roomPastDelivery:'+message.id),undefined);
  const guard=authorizeAgyForegroundResume(store,record);
  assert.ok(guard);guard();
  assert.equal(authorizeAgyForegroundResume(store,{...record,generation:randomUUID()}),undefined);
  store.setSetting('takeoverResumed:'+id,{...f.resumed,leaseId:randomUUID()});
  assert.throws(guard,{code:'session_changed'});
});

test('Gemini 的原生回执、审批、在途提示和后继登记都阻断静默接续',async t=>{
  const f=await setup(t),{store,id,sessionId,record,records,scope,endpoint}=f;
  const route={...scope,generation:record.generation,sessionId};
  for(const [key,value] of [
    ['agyOpeningReceipt:'+id+':'+scope.membershipId,route],
    ['agyRecreation:'+id+':'+scope.membershipId,{holder:route}],
    ['agyCustody:'+route.generation,{host:{scope}}],
    ['agyPromptCommand:'+route.generation,{route}],
    ['agyNativeRequest:'+JSON.stringify([...Object.values(scope),route.generation])+':1',{route}],
  ] as const){
    store.setSetting(key,value);
    assert.equal(f.canResume(),false,key);
    store.deleteSetting(key);
  }
  store.setSetting('agyPromptCommand:'+route.generation,{route,committed:true});
  assert.equal(f.canResume(),true);
  records.set({...record,process:{...record.process!,startedAt:'另一代进程'}});
  assert.equal(f.canResume(),false);
  records.set({...record,bindingEpoch:undefined});
  assert.equal(f.canResume(),true,'旧版前台记录仍可由原端点和会话沿革核对绑定');
  const successor={...endpoint,epoch:randomUUID()};
  store.saveEndpoint(successor);
  assert.equal(f.canResume(),false);
  assert.throws(f.resume,{code:'session_changed'});
  assert.ok(store.activeEndpoints(id).some(ep=>ep.epoch===successor.epoch));
  store.deactivate(id,successor.epoch);
  store.bindings.save({...f.binding,epoch:randomUUID()});
  assert.equal(f.canResume(),false);
});

test('Gemini 尚未登记前台时只接续已核实关闭的原后台，不签发前台许可',async t=>{
  const f=await setup(t),{store,id,records,record,lease}=f;
  store.deactivate(id,record.generation);
  store.bindings.save({...f.binding,active:false});
  const source={...record,ownerMode:'acp' as const,phase:'closed' as const,generation:randomUUID(),bindingEpoch:undefined};
  lease.agy={configHome:f.resumed.configHome,ready:true};
  lease.endpoint={...f.endpoint,mode:'agy-acp',epoch:source.generation,runtimeId:source.generation,bindingEpoch:undefined};
  store.setSetting('takeover:'+id,lease);
  records.set({...source,generation:randomUUID()});
  assert.equal(f.canResume(),false);
  records.set({...source,process:{...source.process!,startedAt:'另一进程'}});
  assert.equal(f.canResume(),false);
  records.set(source);
  assert.equal(f.canResume(),true);
  f.resume();
  assert.equal(store.setting('agyForegroundResume:'+id),undefined);
});

function adapterFor(home:string,launching:()=>void){
  const frames:{method:string;sessionId?:string}[]=[],closed:string[]=[];
  class LocalAdapter extends AgyAdapter{
    override openOwned(input:AgyOpenInput){
      return super.openOwned({...input,env:{[process.platform==='win32'?'USERPROFILE':'HOME']:home}});
    }
  }
  const adapter=new LocalAdapter(home,{generationClosed:route=>{closed.push(route.generation);}},async()=>{
    launching();

    const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
    const child=Object.assign(new EventEmitter(),{pid:process.pid,stdin,stdout,stderr}) as unknown as ChildProcess;
    const wire=new AgyStdio(child,async()=>{},'prompting');
    stdin.on('data',chunk=>{
      const {id,method,params}=JSON.parse(chunk.toString());
      frames.push({method,sessionId:params.sessionId});
      const result=method==='initialize'?{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}}:{sessionId:params.sessionId};
      queueMicrotask(()=>stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n'));
    });
    return wire;
  });
  return{adapter,frames,closed};
}

test('Gemini 接续后普通巡检直接恢复原 SID，前台无退出证明也不伪造关闭或重放提示',async t=>{
  const f=await setup(t),{store,config,home,id,scope,sessionId,records}=f;
  let launching:ReturnType<typeof records.get>;
  const {adapter,frames,closed}=adapterFor(home,()=>{launching=records.get(scope);});
  const runtime=new AgyRoomRuntime(store,config,adapter,{wake:()=>{},wakeWork:()=>[],render:async()=>assert.fail('不应重发提示')});
  try{
    runtime.poll();
    assert.deepEqual(frames,[]);
    f.resume();
    runtime.poll();
    const end=Date.now()+5000;
    while(!runtime.status(scope.roomId)?.toolActivity&&Date.now()<end)await delay(10);
    assert.equal(runtime.status(scope.roomId)?.state,'ready',runtime.status(scope.roomId)?.code);
    assert.deepEqual(frames,[{method:'initialize',sessionId:undefined},{method:'session/resume',sessionId}]);
    assert.deepEqual(closed,[]);

    const {startFence,...foreground}=launching!;
    assert.deepEqual(foreground,f.record);
    const active=records.get(scope)!;
    assert.equal(active.ownerMode,'acp');
    assert.equal(active.recoveryUsed,true);
    assert.equal(startFence?.generation,active.generation);
    assert.notEqual(active.generation,f.record.generation);
    assert.equal(active.startFence,undefined);
    assert.equal(store.setting('agyForegroundResume:'+id),undefined);
    assert.deepEqual(store.setting('takeoverResumed:'+id),f.resumed);
  }finally{await runtime.stop();}
});

test('Gemini 启动期间另一窗口出现，保留前台记录并在提交恢复请求前停止接续',async t=>{
  const f=await setup(t),{store,home,id,lease,scope,records,record}=f;
  const {adapter,frames,closed}=adapterFor(home,()=>store.setSetting('takeover:'+id,lease));
  f.resume();
  await assert.rejects(adapter.openOwned({scope,cwd:home,executable:process.execPath,intent:'resume',expectedSessionId:f.sessionId,
    authorizeForegroundResume:previous=>authorizeAgyForegroundResume(store,previous)}),{code:'session_changed'});
  assert.deepEqual(frames,[]);
  assert.deepEqual(closed,[]);
  assert.deepEqual(records.get(scope),record);
  assert.ok(store.setting('agyForegroundResume:'+id));
});
