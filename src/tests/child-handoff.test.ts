import assert from 'node:assert/strict';
import test from 'node:test';
import {SubagentCompletions} from '../broker/subagent-completions.js';
import {CODEX_WAKE_RETRY_MS,CodexWakeSignals} from '../hosts/codex/codex-wake.js';
import {DeliveryError} from '../shared/errors.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';

interface Frame {due:number;used:number;safe:boolean;spent:boolean;publicPending:boolean;open:boolean;linked:boolean;receiptHold:boolean}

for(const [name,frames] of modelTraces<Frame>('childHandoff'))
for(const lostNative of frames.some(frame=>frame.event==='native')?['','原生回填中断','早到 Hook 后回填中断']:[''])
test('子结果重试与原生回执交接逐帧对照 Quint '+name+' '+lostNative,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  t.mock.method(broker,'pump',async()=>{});
  const peer=store.updatePeer(x.id,{state:'ready',owner:'nxbridge'}),endpoint=store.endpoint(x.id)!;
  const key='subagentCompletions:'+peer.id,scope=broker.subagentCompletions.context(peer)!;
  let children=broker.subagentCompletions,signals=broker['codexWake'],id:string|undefined,anchor:string|undefined;
  const restart=()=>{
    signals=new CodexWakeSignals(store);
    children=new SubagentCompletions(store,undefined,signals);
    Object.assign(broker,{subagentCompletions:children,codexWake:signals});
    children.recoverBatches();
  };
  const record=(turn:string)=>children.record(peer,'child-'+turn,turn,undefined,undefined);
  for(const [index,{event,state}] of frames.entries()){
    const where=name+' 第 '+index+' 帧 '+event;
    switch(event){
      case 'init':record('A');record('B');break;
      case 'single':record('B');break;
      case 'upgrade':

        store.setSetting(key,{scope,seen:[],retry:{scope,anchor:'old',at:Date.now(),attempts:2},
          pending:['A','B'].map(turn=>({key:JSON.stringify(['child-'+turn,turn]),agentId:'child-'+turn,
            childTurnId:turn,notified:turn==='B'}))});
        restart();break;
      case 'restart':restart();break;
      case 'prepareLoss':{
        t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
        const target=children.pairBatch(peer)!;
        await signals.signal(peer.id,scope,target,async()=>{
          assert.ok(children.prepareBatch(peer,anchor!),where);

          restart();
        },'children');
        break;
      }
      case 'queue':case 'native':case 'lostSave':case 'unknown':case 'reject':case 'exhaust':{
        t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
        const subset=event!=='reject'&&event!=='exhaust';
        const candidates=children['wakeCandidates'].bind(children);
        const filter=subset?t.mock.method(children as any,'wakeCandidates',(...args:Parameters<typeof candidates>)=>
          candidates(...args).filter(item=>item.childTurnId==='B')):undefined;
        const save=store.setSetting.bind(store);
        let failed=false;
        const lostState=event==='lostSave'?'queued':lostNative&&event==='native'?'submitted':undefined;
        const fault=lostState?t.mock.method(store,'setSetting',(name:string,value:unknown)=>{
          const draft=value as {wake?:{state:string};unclosed?:{turnId?:string}[]};
          if(!failed&&name===key&&(draft.wake?.state===lostState||draft.unclosed?.some(item=>item.turnId==='B-turn'))){
            failed=true;throw Error('提交后本地回执写入失败');
          }
          save(name,value);
        }):undefined;
        let calls=0;
        broker.adapters.codex.wakeSubagents=async(_peer,_endpoint,_signal,authorize)=>{
          calls++;
          if(event!=='native'&&event!=='reject')throw new DeliveryError('-32601','改用兼容队列');
          assert.ok(await authorize(),where);
          if(event==='reject')throw new DeliveryError('wake_route_unverified','写入前拒绝');
          if(lostNative==='早到 Hook 后回填中断'){
            id=store.setting<{wake:{id:string}}>(key)!.wake.id;
            children.started(peer,true,id);
          }
          return 'B-turn';
        };
        broker.adapters.codex.queueWakeReady=async()=>true;
        broker.adapters.codex.queueWake=async(_peer,_endpoint,beforeSpawn,onSpawn)=>{
          await beforeSpawn();onSpawn();
          if(event==='unknown')throw new DeliveryError('queue_result_unknown','入队结果未知',true);
        };
        try{await broker['signalSubagentWake'](peer,endpoint,scope,()=>true);}
        finally{fault?.mock.restore();filter?.mock.restore();}
        assert.equal(calls,event==='exhaust'?0:1,where);
        assert.equal(failed,!!lostState,where);
        if(subset){id??=store.setting<{wake:{id:string}}>(key)!.wake.id;assert.ok(id,where);}
        break;
      }
      case 'later':{
        t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
        const wake=signals.pending(peer.id)!;
        signals.supersede(peer.id,wake,{turnId:'later',previousAt:Date.now()-1,at:Date.now()},()=>broker['wakeTargetsSettled'](peer,wake));
        break;
      }
      case 'quiesce':
        t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
        assert.equal(broker['restartWakeCandidate'](peer,endpoint),undefined,where);
        assert.equal(signals.restartCandidate(peer.id,scope),undefined,where);
        break;
      case 'start':children.started(peer,true,id,'B-turn');break;
      case 'discard':children.discarded(peer,id!);break;
      case 'foreign':case 'stop':broker['completeCodexWake'](peer,scope,event==='stop'?'B-turn':'foreign');break;
      default:assert.fail(where);
    }

    const current=children.pairBatch(peer),budget=typeof current==='object'?current:undefined;
    const saved=store.setting<{wake?:{own:boolean};unclosed?:unknown[];exhaustedUnverified?:true}>(key)!;
    const spent=!!children.holdStatus(peer)?.exhausted;
    if(state.due){
      assert.ok(current,where);
      const selected=budget?.anchor??current;
      anchor??=typeof selected==='string'?selected:undefined;
      assert.equal(selected,anchor,where);
    }
    if(state.open)assert.throws(()=>broker['restartGuard'](peer,endpoint,pair,false,undefined,
      {beforeWakeVerification:true}),{code:'delivery_unsettled'},where);
    assert.deepEqual({due:children.forwardChildren(peer).pending.length,
      used:spent?signals.status(peer.id)?.attempts:budget?.attempts??0,
      safe:spent?!saved.exhaustedUnverified:!budget||!!budget.notSubmitted,spent,
      publicPending:!!signals.pending(peer.id),open:!!(saved.wake?.own||saved.unclosed?.length),
      linked:children.wakeTurns(peer,scope).includes('B-turn'),
      receiptHold:broker['takeovers'].resumeBlocked!(peer)},state,where);
  }
});
