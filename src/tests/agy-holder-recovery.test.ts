import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import type {Socket} from 'node:net';
import test from 'node:test';
import {setImmediate as flush} from 'node:timers/promises';
import {AgyAdapterCustody} from '../hosts/agy/adapter-custody.js';
import type {Runtime} from '../hosts/agy/adapter-runtime.js';
import {AgyHolderWire} from '../hosts/agy/holder-wire.js';
import {modelTraces} from './support/model-traces.js';

interface Replay {reports:number;missing:boolean;attached:boolean;prefix:boolean;more:boolean}
const generation='同一代',scope={roomId:'r',memberId:'m',membershipId:'a'};


function attach(issued=1){
  const sent:{rpc:number;operation:{op:string;seq?:number}}[]=[];
  const socket=Object.assign(new EventEmitter(),{write:(line:string)=>sent.push(JSON.parse(line)),destroy:()=>{}});
  const wire=new AgyHolderWire(socket as unknown as Socket,{generation,lease:2,attached:true,closed:false,access:'control',
    issued,ack:0,lastCommand:0,permissions:0,pending:0,writing:0,backpressured:false,requests:[],inFlight:[],
    nativeNextId:1,buildId:'test',tools:[],idleProof:true,permission:'bypass',contained:true},1,1000);
  const runtime={record:{scope,generation},native:new Map(),contextPreferences:{},options:[]} as unknown as Runtime;
  let reports=0,settled=0,seq=0;
  const custody=new AgyAdapterCustody(wire,runtime,{
    current:()=>true,save:()=>{},recovered:()=>{reports++;},detached:()=>{},retired:()=>{},
  },()=>{},()=>{});
  custody.verifyAbsent(1,async()=>{settled++;});
  custody.activate();
  const push=async(exit=false)=>{
    wire.receive({type:'event',event:{generation,seq:++seq,...(exit?{kind:'exit',commands:[],closedRequests:[],value:{}}:
      {kind:'inbound',value:{inbound:{method:'session/update',params:{}}}})}});
    await flush();
  };
  const answer=async(op:string,value:unknown)=>{
    const request=sent.shift();
    assert.equal(request?.operation.op,op);
    wire.receive({type:'answer',rpc:request!.rpc,value});
    await flush();
  };
  return{wire,custody,push,answer,get reports(){return reports;},get settled(){return settled;}};
}

for(const [name,frames] of modelTraces<Replay>('holderRecovery'))test('续接事件前缀与缺号核验 '+name,async t=>{
  let f=attach();
  t.after(()=>f.custody.detach());
  let pending=false,more=false;
  for(const {event,state} of frames){
    if(event==='reattach'){f=attach();pending=false;}
    if(event==='event')more=true;
    if(event==='confirm'||event==='closed'&&!state.missing){
      if(pending)await f.answer('query',{state:event==='closed'?'closed':'unverified'});
      await f.push(event==='closed');
      assert.equal(f.reports,event==='closed'?0:state.reports);
      await f.answer('confirm',true);
      pending=state.missing;more=state.more;
    }else if(event==='query'&&state.attached){
      await f.answer('query',{state:more?'unverified':'not_received'});
      pending=false;
    }else if(event==='detach')f.custody.detach();
    assert.equal(f.reports,state.reports,event);
    assert.equal(f.settled,Number(!state.missing),event);
  }
});

test('接班时没有旧事件，新事件抢在缺号证明前到达也只确认一次',async t=>{
  const f=attach(0);t.after(()=>f.custody.detach());
  await f.push();
  await f.answer('query',{state:'unverified'});
  assert.equal(f.reports,0);
  await f.answer('confirm',true);
  await f.answer('query',{state:'not_received'});
  assert.equal(f.reports,1);
  assert.equal(f.settled,1);
});
