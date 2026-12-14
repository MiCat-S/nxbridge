import assert from 'node:assert/strict';
import {appendFileSync,statSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {readCodexHistory} from '../hosts/codex/codex-history.js';
import {Store} from '../storage/store.js';
import {registration} from '../tests/support/registration.js';
import {temporary,temporaryDirectory} from '../tests/support/temporary.js';
import {measure,percentiles} from './metrics.js';


test('房间突发、离线成员、领取中断、重启与清理',async t=>{
  const scratch=temporaryDirectory(),home=scratch.directory,file=path.join(home,'room.db');
  let store=Store.openBroker(file);
  t.after(()=>{store.close();return scratch.cleanup();});
  const sender=store.register(registration('claude','sender'));
  const targets=Array.from({length:6},(_,i)=>store.register(registration('codex','target-'+i)));
  const room=store.rooms.create([sender.id,...targets.map(p=>p.id)]);
  const author=store.rooms.membership(room.id,sender.id)!;
  const accept=(id:string)=>store.rooms.accept({roomId:room.id,expectedRevision:room.revision,callId:id,senderId:sender.id,body:id,addressees:[]}).message;
  const claim=(id:string,index:number)=>{
    const peer=targets[index]!,copy=store.rooms.deliveryFor(id,peer.id)!;
    assert.ok(store.rooms.claim(copy,peer.sessionId));
    return copy;
  };
  const phase=async(name:string,work:()=>void)=>{
    const metrics=await measure(home,process.env.NXBRIDGE_BENCH==='profile',async()=>work());
    t.diagnostic(JSON.stringify({platform:process.platform,phase:name,metrics}));
  };
  const samples:number[]=[],backlog:string[]=[];
  await phase('burst',()=>{
    for(const peer of targets.slice(2)){store.deactivate(peer.id);store.updatePeer(peer.id,{state:'offline'});}
    for(let i=0;i<100;i++){
      const start=performance.now(),message=accept('burst-'+i);
      backlog.push(message.id);
      for(const index of [0,1])assert.ok(store.rooms.transition(claim(message.id,index),'contextObserved'));
      samples.push(performance.now()-start);
    }
  });
  t.diagnostic(JSON.stringify({latencyMs:percentiles(samples)}));
  await phase('status',()=>{
    for(let i=0;i<40;i++){
      const facts=store.rooms.outboundFacts(room.id,author.id);
      assert.equal(facts.totals.reduce((sum,row)=>sum+row.count,0),400);
    }
  });
  const lost=backlog[0]!;
  await phase('restart',()=>{
    claim(lost,2);
    store.close();store=Store.openBroker(file);store.recover();
    const copy=store.rooms.deliveryFor(lost,targets[2]!.id)!;
    assert.equal(copy.state,'unknown');
    assert.equal(store.rooms.claim(copy,'replacement'),false);
    assert.ok(store.rooms.transition(copy,'contextObserved',{expected:copy}));
  });
  await phase('resume',()=>{
    for(const [index,peer] of targets.entries()){
      if(index<2)continue;
      store.saveEndpoint({...store.endpoints(peer.id)[0]!,active:true});
      store.updatePeer(peer.id,{state:'ready'});
      for(const id of backlog)if(index!==2||id!==lost)assert.ok(store.rooms.transition(claim(id,index),'contextObserved'));
    }
    assert.deepEqual(store.rooms.outboundFacts(room.id,author.id).totals,[]);
  });
  await phase('cleanup',()=>{
    const peer=targets.at(-1)!;
    const left=store.rooms.leave(room.id,peer.id)!;
    const joined=store.rooms.join(room.id,peer.id);
    assert.notEqual(joined.id,left.id);
    store.maintain({historyMaxAgeMs:1,maxMessages:10},Date.now()+10000);
    assert.ok(store.rooms.history(room.id).length<=10);
  });
});

test('大历史追赶、空闲复查和增量回执',async t=>{
  const home=temporary(t),id='long-session',file=path.join(home,id+'.jsonl');
  const line=(type:string,payload:object)=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';
  const block=Buffer.from(line('event_msg',{type:'agent_message',message:'x'.repeat(32768)}).repeat(128));
  writeFileSync(file,line('session_meta',{id,cwd:home}));
  for(let i=0;i<160;i++)appendFileSync(file,block);
  const bytes=statSync(file).size;
  for(const phase of ['cold','idle','append']){
    if(phase==='append')appendFileSync(file,line('response_item',{type:'function_call',call_id:'fetch',name:'nxbridge.receive_messages',arguments:'{}'})+
      line('response_item',{type:'function_call_output',call_id:'fetch',output:JSON.stringify({messages:[{message_id:'proof'}]})}));
    let read=0,passes=0;
    const metrics=await measure(home,process.env.NXBRIDGE_BENCH==='profile',async()=>{
      for(let i=0;i<(phase==='idle'?25:1);i++){
        for(;;){
          const result=await readCodexHistory(file,id);
          assert.equal(result.status,'supported',result.reason);
          read+=result.bytesRead??0;
          assert.ok(++passes<=256);
          if(!result.complete)continue;
          assert.deepEqual(result.receipts.map(item=>item.messageId),phase==='append'?['proof']:[]);
          break;
        }
      }
    });
    t.diagnostic(JSON.stringify({platform:process.platform,phase,bytes,read,passes,metrics}));
  }
});
