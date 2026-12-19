import assert from 'node:assert/strict';
import {appendFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {HEALTH_UNVERIFIED_MS} from '../broker/health/notice-policy.js';
import {SubagentCompletions} from '../broker/subagent-completions.js';
import {CODEX_WAKE_RETRY_MS,CodexWakeSignals} from '../hosts/codex/codex-wake.js';
import {DeliveryError} from '../shared/errors.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';

interface Frame {due:number;inflight:number;attempts:number;awaiting:number;held:boolean;blocked:boolean}
interface Attempt {authorize():Promise<boolean>;finish(result?:'sent'|'unknown'|'reject'):Promise<void>}
const weights=new Map([['A',1],['B',2],['C',4]]);
const bits=(ids:string[])=>ids.reduce((sum,id)=>sum+weights.get(id)!,0);

function append(file:string,...rows:object[]){
  appendFileSync(file,rows.map(row=>JSON.stringify(row)+'\n').join(''),'utf8');
}

function readA(file:string,session:string){
  append(file,
    {type:'event_msg',payload:{type:'item_completed',thread_id:session,turn_id:'parent',item:{
      type:'SubAgentActivity',kind:'completed',id:'subagent-completed-A',agent_thread_id:'child-A',agent_path:'/root/A'}}},
    {type:'inter_agent_communication_metadata',payload:{trigger_turn:false}},
    {type:'response_item',metadata:{history_sequence:1},payload:{type:'agent_message',author:'/root/A',recipient:'/root',
      content:[{type:'input_text',text:'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/A\nPayload:\n已完成'}],
      internal_chat_message_metadata_passthrough:{turn_id:'parent',content_item_metadata:[{provenance:{type:'tool',namespace:'collaboration'}}]}}},
    {type:'response_item',metadata:{sampled_through_sequence:1,retained_source:{id:{turn_id:'parent'}}},payload:{type:'reasoning'}});
}

for(const [name,frames] of modelTraces<Frame>('childWake'))
for(const route of frames.some(frame=>frame.event==='receive')?['配对直连','配对队列']:['房间'])
test('子结果独立唤醒逐帧对照 Quint '+name+(route==='房间'?'':' '+route),async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {store,broker,c,x}=fixture(t);
  t.mock.method(broker,'pump',async()=>{});
  if(route==='房间')store.rooms.create([x.id,c.id]);
  else{
    store.pair(c.id,x.id);
    if(route==='配对队列')store.saveEndpoint({...store.endpoint(x.id)!,mode:'embedded',address:'',configHome:broker.home});
  }
  const peer=store.updatePeer(x.id,{state:'ready'}),endpoint=store.endpoint(x.id)!;
  const scope=broker.subagentCompletions.context(peer)!;
  const gap=frames.some(frame=>frame.event==='gap');
  const file=gap||frames.some(frame=>frame.event==='readA')?join(broker.home,'child-wake.jsonl'):undefined;
  if(file)append(file,{type:'session_meta',payload:{id:peer.sessionId}},
    {type:'event_msg',payload:{type:'task_started',turn_id:'parent'}});


  let attempts=0,active:Attempt|undefined;
  async function prepare(){
    let entered!:(attempt:Attempt)=>void;
    const preparing=new Promise<Attempt>(resolve=>{entered=resolve;});
    const submit=(authorize:Attempt['authorize'])=>new Promise<string|undefined>((resolve,reject)=>{
      const turn='wake-'+(++attempts);
      entered({authorize,finish:async result=>{
        if(result==='sent')resolve(turn);
        else if(result===undefined)resolve(undefined);
        else if(result==='unknown')reject(new DeliveryError(route==='配对队列'?'queue_result_unknown':'timeout','写入后未收到确认',true));
        else reject(new DeliveryError('wake_route_unverified','确认未写入'));
        await work;
      }});
    });
    if(route==='配对队列'){
      broker.adapters.codex.queueWake=async(_peer,_endpoint,beforeSpawn,onSpawn)=>{
        await submit(async()=>{await beforeSpawn();return true;});
        onSpawn();
      };
    }else broker.adapters.codex.wakeSubagents=(_peer,_endpoint,_signal,authorize)=>submit(authorize);
    const work=route==='配对队列'?broker['signalEmbeddedWake'](peer,endpoint):
      route==='配对直连'?broker['signalCodexWake'](peer,endpoint):broker['signalRoomSubagentWake'](peer,endpoint,()=>true);
    return Promise.race([preparing,work.then(()=>{})]);
  }

  try{
    for(const [index,{event,state}] of frames.entries()){
      const where=name+' 第 '+index+' 帧 '+event;
      switch(event){
        case 'init':break;
        case 'A':case 'B':case 'C':

          broker.subagentCompletions.record(peer,'child-'+event,event,'/root/'+event,gap&&event!=='A'?undefined:file);break;
        case 'prepare':active=await prepare()||active;break;
        case 'authorize':{
          assert.ok(active,where);

          const allowed=await active.authorize();
          assert.equal(allowed,state.inflight!==0,where);
          if(!allowed){await active.finish();active=undefined;}
          break;
        }
        case 'reject':case 'unknown':case 'sent':
          assert.ok(active,where);
          await active.finish(event);active=undefined;break;
        case 'tick':t.mock.timers.tick(CODEX_WAKE_RETRY_MS);break;
        case 'receive':{

          const result=await broker.dispatch('receive',{host:'codex',sessionId:peer.sessionId,callId:'receive-'+index}) as {status:string;messages:unknown[]};
          assert.equal(result.status,'received',where);
          assert.deepEqual(result.messages,[],where);
          break;
        }
        case 'pickup':{
          const context=broker.subagentCompletions.consume(peer,scope);
          assert.equal(context?.match(/"turn":"[ABC]"/g)?.length??0,frames[index-1]!.state.awaiting,where);
          break;
        }
        case 'readA':case 'gap':case 'restore':
          assert.ok(file,where);
          if(event==='readA')readA(file,peer.sessionId!);
          else appendFileSync(file,event==='gap'?'{"type":"event_msg","payload":':'{"type":"token_count","turn_id":"parent"}}\n','utf8');
          do{await broker.subagentCompletions.observe(peer,file);}while(broker.subagentCompletions.scanning(peer));
          if(event==='gap'){
            assert.ok(broker.subagentCompletions.blocked(peer),where);
            t.mock.timers.tick(HEALTH_UNVERIFIED_MS+1);
          }
          break;
        case 'mail':
          await broker['codexWake'].signal(peer.id,scope,'mail',async accepted=>accepted('mail-turn'),0);
          assert.equal(broker['codexWake'].status(peer.id)?.anchor,'mail',where);break;
        case 'returnMail':broker['codexWake'].clear(peer.id);break;
        case 'restart':

          active=undefined;
          Object.assign(broker,{subagentCompletions:new SubagentCompletions(store),codexWake:new CodexWakeSignals(store)});
          broker.subagentCompletions.recoverBatches();
          break;
        default:assert.fail(where);
      }
      const ledger=broker.subagentCompletions,hold=ledger.holdStatus(peer);
      if(event==='sent')assert.equal(hold?.children.wake?.state,route==='配对队列'?'queued':'submitted',where);

      const wake=store.setting<{wake?:{id:string;keys:string[]}}>('subagentCompletions:'+peer.id)?.wake;
      const inflight=wake&&ledger['inFlight'].has(wake.id)?
        bits(wake.keys.map(key=>JSON.parse(key)[1])):0;
      assert.deepEqual({due:bits(ledger.forwardChildren(peer).pending),inflight,attempts,
        awaiting:hold?.children.awaitingContext??0,held:!!hold?.exhausted,blocked:ledger.blocked(peer)},state,where);
    }
  }finally{
    if(active)await active.finish('reject');
  }
});
