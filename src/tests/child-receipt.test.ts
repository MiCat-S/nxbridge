import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {Broker} from '../broker/coordinator.js';
import {CODEX_WAKE_RETRY_MS} from '../hosts/codex/codex-wake.js';
import {wakeReservationId} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';

interface Frame {busy:boolean;publicPending:boolean;pending:boolean}
interface Reservations {wake?:{id:string};unclosed?:{id:string}[]}

for(const [name,frames] of modelTraces<Frame>('childReceipt'))
test('兼容队列子任务唤醒回执逐帧对照 Quint '+name,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {store,broker,c,x}=fixture(t);
  t.mock.method(broker,'pump',async()=>{});
  store.pair(c.id,x.id);
  store.saveEndpoint({...store.endpoint(x.id)!,mode:'embedded',address:'',configHome:broker.home});
  const peer=store.updatePeer(x.id,{state:'ready'}),endpoint=store.endpoint(x.id)!;
  let service=broker,ledger=broker.subagentCompletions,wake=broker['codexWake'],started=false,attempts=0;

  const file=frames.some(({event},i)=>event==='lostSave'||event==='restart'&&frames[i-1]?.event==='ended')?join(broker.home,'parent.jsonl'):undefined;
  const row=(value:object)=>JSON.stringify(value)+'\n';
  if(file)appendFileSync(file,row({type:'session_meta',payload:{id:peer.sessionId}}),'utf8');
  ledger.record(peer,'child','run','/root/child',file);
  const scope=ledger.context(peer),anchor=ledger.batch(peer);
  assert.ok(scope&&anchor);


  let entered!:(id:string|undefined)=>void,release!:()=>void;
  const queued=new Promise<string|undefined>(resolve=>{entered=resolve;});
  const returned=new Promise<void>(resolve=>{release=resolve;});
  let next:Promise<void>|undefined,cancel!:()=>void;
  const cancelled=new Promise<false>(resolve=>{cancel=()=>resolve(false);});
  broker.adapters.codex.queueWake=async(_peer,_endpoint,beforeSpawn,onSpawn,message,marker)=>{
    if(++attempts>1)return;
    await beforeSpawn();
    const id=wakeReservationId(message+'\n'+marker?.());
    onSpawn();
    entered(id);
    await returned;
  };
  const work=broker['signalEmbeddedWake'](peer,endpoint);
  try{
    const id=await Promise.race([queued,work.then(()=>undefined)]);
    assert.ok(id,name+' 未取得兼容队列预约号');
    for(const [index,{event,state}] of frames.entries()){
      const where=name+' 第 '+index+' 帧 '+event;
      switch(event){
        case 'queued':assert.equal(index,0,where);break;
        case 'returned':release();await work;break;
        case 'prepareNext':

          t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
          next=wake.signal(peer.id,scope,'next',()=>cancelled,'children');
          break;
        case 'cancelNext':cancel();await next;next=undefined;break;
        case 'lostSave':{
          const save=store.setSetting.bind(store);
          let failed=false;
          const fault=t.mock.method(store,'setSetting',(key:string,value:unknown)=>{
            if(!failed&&key==='subagentCompletions:'+peer.id){failed=true;throw new Error('入队回执保存失败');}
            save(key,value);
          });
          try{release();await work;}finally{fault.mock.restore();}
          assert.ok(failed,where);
          break;
        }
        case 'restart':

          service=new Broker(store,broker.config,broker.adapters,broker.home);
          t.mock.method(service,'pump',async()=>{});
          ledger=service.subagentCompletions;wake=service['codexWake'];
          ledger.recoverBatches();
          break;
        case 'receive':{
          const result=await service.dispatch('receive',{host:'codex',sessionId:peer.sessionId,callId:'receive-'+index}) as {status:string;messages:unknown[]};
          assert.equal(result.status,'received',where);
          assert.deepEqual(result.messages,[],where);
          break;
        }
        case 'foreign':{
          const other=randomUUID();
          ledger.discarded(peer,other);
          ledger.started(peer,true,other,'other-turn');
          break;
        }
        case 'started':
          ledger.started(peer,true,id,'wake-turn');started=true;
          if(file)assert.ok(ledger.consume(peer,scope),where);
          break;
        case 'missingTurn':ledger.started(peer,true,id);break;
        case 'discarded':ledger.discarded(peer,id);break;
        case 'otherStop':service['completeCodexWake'](peer,scope,'other-turn');break;
        case 'ended':
          if(!file||!started){service['completeCodexWake'](peer,scope,'wake-turn');break;}
          appendFileSync(file,row({type:'event_msg',payload:{type:'task_started',turn_id:'wake-turn'}})+
            row({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',
              text:'<subagent_notification>\n{"agent_path":"child","status":{"completed":"结果"}}\n</subagent_notification>'}],
              internal_chat_message_metadata_passthrough:{content_item_kinds:['multi_agent.subagent_notification']}}})+
            row({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'已读取'}]}}),'utf8');
          await ledger.settle(peer,file,'wake-turn');
          while(ledger.scanning(peer))await ledger.observe(peer,file);
          assert.equal(ledger.status(peer),undefined,where);
          break;
        default:assert.fail(where);
      }

      const common=wake.pending(peer.id),saved:Reservations|undefined=event==='lostSave'?ledger['get'](peer,scope)
        :store.setting<Reservations>('subagentCompletions:'+peer.id);
      const ids:string[]=saved?.unclosed?.map(item=>item.id)??[];
      if(saved?.wake)ids.push(saved.wake.id);
      if(common)assert.deepEqual([common.scope,common.anchor],[scope,next?'next':anchor],where);
      if(ids.length)assert.deepEqual(ids,[id],where);
      assert.equal(ledger['inFlight'].get(id),state.busy&&!next?peer.id:undefined,where);
      assert.deepEqual({busy:wake.inFlight(peer.id,scope),publicPending:!!common,pending:!!ids.length},state,where);
      if(!state.busy||next)assert.deepEqual(ledger.wakeTurns(peer,scope),started&&state.pending?['wake-turn']:[],where);
      if(file&&!state.pending)assert.equal(ledger.requiresSettlement(peer),false,where);
    }

    t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
    assert.deepEqual(ledger.forwardChildren(peer).pending,[],name);
    await service['signalEmbeddedWake'](peer,endpoint);
    assert.equal(attempts,1,name);
  }finally{
    cancel();release();
    try{await Promise.all([next,work]);}finally{if(service!==broker)await service.stop(false,null);}
  }
});
