import assert from 'node:assert/strict';
import type {ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import type {Socket} from 'node:net';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {AgyAdapterCustody} from '../hosts/agy/adapter-custody.js';
import type {Runtime} from '../hosts/agy/adapter-runtime.js';
import type {AgyCustodyPort,AgyCustodySnapshot,AgyPromptReceipt,AgyReattachOptions} from '../hosts/agy/contracts.js';
import {agyHolderBuild} from '../hosts/agy/holder-process.js';
import type {AgyHolderOperation} from '../hosts/agy/holder-transport-channel.js';
import {AgyNativeHolder} from '../hosts/agy/holder-transport-native.js';
import {AgyHolderWire} from '../hosts/agy/holder-wire.js';
import {AgyRuntimeRecords,scopeKey} from '../hosts/agy/runtime-record.js';
import {AgyStdio} from '../hosts/agy/stdio.js';
import {modelTraces} from './support/model-traces.js';
import {temporary} from './support/temporary.js';

type View={kind:string;turn:number};
const scope={roomId:'r',memberId:'m',membershipId:'a'},generation='g',sessionId='s';
const route={...scope,generation,sessionId};
const update=(sessionUpdate:string,fields:object={},sid=sessionId)=>({
  method:'session/update',params:{sessionId:sid,update:{sessionUpdate,...fields}},
});
const text=(text:string,sid=sessionId)=>update('agent_message_chunk',{content:{type:'text',text}},sid);
const chunks:Record<string,object>={
  text:text('未公开的回复'),foreign:text('其他会话','other'),empty:text(''),space:text(' \n\t'),
  media:update('agent_message_chunk',{content:{type:'resource',resource:{text:'资源正文'}}}),
  thought:update('agent_thought_chunk',{content:{type:'text',text:'未公开的思考'}}),
  usage:update('usage_update',{used:1,size:100}),
  tool:update('tool_call',{toolCallId:'new',status:'completed'}),
  lateTool:update('tool_call_update',{toolCallId:'old',status:'completed'}),
};


function connect(holder:AgyNativeHolder):AgyHolderWire{
  const {stream}=holder,lease=holder.attach(stream.state,'control',agyHolderBuild())!;
  const socket=Object.assign(new EventEmitter(),{
    destroy:()=>stream.detach(lease),
    write:(line:string)=>{
      const {rpc,operation}=JSON.parse(line) as {rpc:number;operation:AgyHolderOperation};
      const value=operation.op==='query'?stream.query(lease,operation.id):
        operation.op==='submit'?holder.submit(lease,operation.id,operation.command,false):
        operation.op==='confirm'?stream.acknowledge(lease,operation.seq):assert.fail(operation.op);
      wire.receive({type:'answer',rpc,value});
    },
  });
  const wire=new AgyHolderWire(socket as unknown as Socket,lease,1,1000);
  return wire;
}

for(const [name,frames] of modelTraces<View>('roomAgyProvider'))if(name.startsWith('wire'))
test('Gemini 原生正文取证 '+name,async t=>{
  const home=temporary(t),records=new AgyRuntimeRecords(home);
  records.set({version:1,scope,generation,cwd:home,executable:process.execPath,sessionId,ownerMode:'acp',phase:'ready'});
  const stdin=new PassThrough(),stdout=new PassThrough();
  const child=Object.assign(new EventEmitter(),{pid:1,stdin,stdout}) as unknown as ChildProcess;
  const direct=new AgyStdio(child,async()=>{});
  const holder=frames[0]!.event==='holder'?new AgyNativeHolder(direct,scope,generation,()=>{}):undefined;
  const send=(...items:object[])=>stdout.write(items.map(item=>JSON.stringify({jsonrpc:'2.0',...item})+'\n').join(''));
  let id=0,turn=0;
  stdin.on('data',chunk=>{
    const request=JSON.parse(chunk.toString());
    id=request.id;
    if(request.method==='session/prompt')turn++;
  });
  const adapter=new AgyAdapter(home,{},async()=>assert.fail('回放不启动宿主'));
  t.after(()=>adapter.close());
  const owner=adapter as unknown as {
    runtimes:Map<string,Runtime>;bindWire(runtime:Runtime):void;
    custody(runtime:Runtime,wire:AgyHolderWire,port:AgyCustodyPort,snapshot?:AgyCustodySnapshot):AgyAdapterCustody;
    restoreCommands(runtime:Runtime,snapshot:AgyCustodySnapshot,options:AgyReattachOptions):Promise<void>;
  };
  let checkpoint:AgyCustodySnapshot|undefined,task:Promise<AgyPromptReceipt>|undefined;
  let result:Extract<AgyPromptReceipt,{state:'observed'}>|undefined;
  const receipt=async(value:AgyPromptReceipt)=>{
    if(value.state==='submitted')return;
    assert.equal(value.state,'observed');assert.equal(value.stopReason,'end_turn');
    assert.equal(result,undefined);
    result=value;
  };
  const attach=async(saved?:AgyCustodySnapshot)=>{
    const wire=holder?connect(holder):direct;
    const runtime:Runtime={record:records.get(scope)!,wire,transcriptRoot:{rawRoot:home,realRoot:home},
      contextPreferences:{settingsFile:home,override:undefined},state:'ready',native:new Map(),options:[],
      enabled:true,closing:false,configuring:false,cancelling:false,promptSent:false,opening:false,
      replaying:!saved,idleProof:true,backgroundTools:new Map(),completedTools:new Set()};
    owner.runtimes.set(scopeKey(scope),runtime);owner.bindWire(runtime);
    if(wire instanceof AgyHolderWire){
      runtime.custody=owner.custody(runtime,wire,{
        current:()=>true,save:value=>{checkpoint=value;},detached:()=>{},retired:()=>{},
      },saved);
      if(saved)await owner.restoreCommands(runtime,saved,{access:'control',commandId:saved.prompt!.id,receipt});
      else runtime.custody.activate();
    }
    adapter.activateOwned(route);
    return runtime;
  };
  let runtime=await attach();
  const drain=async()=>{
    await tick();
    const wire=runtime.wire;
    if(!holder||!(wire instanceof AgyHolderWire))return;
    for(let event=holder.stream.peek(wire.snapshot);event;event=holder.stream.peek(wire.snapshot)){
      assert.doesNotMatch(JSON.stringify(event),/未公开/);
      wire.receive({type:'event',event});
      await tick();
      assert.equal(holder.stream.state.ack,event.seq);
    }
  };
  const load=runtime.wire.request('session/load',{sessionId},undefined,()=>{runtime.replaying=false;});
  await drain();
  await load.written;
  for(const [index,{event,state}] of frames.entries()){
    if(event==='prompt'){
      if(turn===0){send({id,result:{sessionId}});await drain();await load.response;}
      result=undefined;
      task=adapter.sendOwned(route,{content:[{type:'text',text:'原件'}],
        origin:{messageId:'m'+turn,senderMemberId:'a',senderSessionId:'a'},beforeSubmit:()=>true,receipt});
      await drain();
    }else if(event==='detach'){
      adapter.detachOwned(route);
      await assert.rejects(task!,{code:'agy_holder_detached'});task=undefined;
    }else if(event==='attach'){
      assert.ok(checkpoint?.prompt);
      runtime=await attach(checkpoint);
      assert.equal(runtime.turnModelResponse,holder!.stream.active?.modelResponse);
    }else if(event==='end'){

      send({id,result:{stopReason:'end_turn'}},...(frames[index+1]?.event==='text'?[chunks.text!]:[]));
      if(!holder){assert.deepEqual(await task!,result);assert.ok(result);}
    }else if(event==='drain'){
      await drain();
      if(task)assert.deepEqual(await task,result);
      assert.ok(result);
    }else if(event!=='holder'&&event!=='direct'&&frames[index-1]?.event!=='end'){
      const chunk=chunks[event];
      assert.ok(chunk,event);send(chunk);
    }
    let proof:{producedOutput?:boolean;modelResponse?:true}=result??{
      producedOutput:runtime.turnProducedOutput,modelResponse:runtime.turnModelResponse,
    };
    if(holder&&turn&&!result){
      const terminal=[...holder.stream.unconfirmed()].find(item=>item.kind==='result');
      const command=holder.stream.active??(terminal?.kind==='result'?terminal.command:undefined);
      assert.ok(command);
      assert.doesNotMatch(JSON.stringify(command),/未公开/);
      proof=command;
    }
    assert.ok(!proof.modelResponse||proof.producedOutput);
    assert.deepEqual({kind:proof.modelResponse?'text':proof.producedOutput?'work':'',turn},state,event);
  }
});
