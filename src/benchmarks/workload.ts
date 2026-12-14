import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../storage/store.js';
import type {Pair} from '../types.js';
import {coordinator,seed} from './roster.js';
import {registration} from '../tests/support/registration.js';
import {processIdentity} from '../process/process.js';

type Fixture=ReturnType<typeof coordinator>;
async function scheduled(f:Fixture,work:()=>Promise<void>){
  const scheduler=f.broker as unknown as {scheduling:boolean;armSchedulers():void;timer:NodeJS.Timeout};
  scheduler.scheduling=true;
  try{
    scheduler.armSchedulers();
    await work();
    await drain(f);
  }finally{scheduler.scheduling=false;clearTimeout(scheduler.timer);}
}
async function drain(f:Fixture){
  const deadline=performance.now()+15000;
  while(f.pending()){
    assert.ok(performance.now()<deadline,'后台工作未能排空');
    await delay(5);
  }
  assert.deepEqual(f.broker.store.faults.status(),[]);
}

async function roundTrip(f:Fixture,pairs:Pair[],round:number,explicit=false){
  const {broker,codex}=f,{store}=broker;
  const proof=new Map<string,number>(),previous=store.onDeliveryObserved;
  store.onDeliveryObserved=message=>{
    if(!proof.has(message.id))proof.set(message.id,performance.now());
    previous?.(message);
  };
  try{
    const requests=pairs.map(pair=>{
      const sender=store.peer(pair.claude),start=performance.now();
      const message=store.accept(pair,sender,'请求 '+round,'request-'+round,undefined,undefined,'explicit',true);
      return{pair,id:message.id,start,eligible:performance.now()};
    });

    if(explicit){
      const scheduler=broker as unknown as {wakeScheduledDelivery(id:string,explicit:boolean):void};
      for(const pair of pairs)scheduler.wakeScheduledDelivery(pair.codex,true);
    }else await broker.pump();
    await drain(f);
    const samples=requests.map(({pair,id,start,eligible})=>{
      const request=store.message(id),dispatch=codex.dispatch.get(id),observed=proof.get(id);
      assert.equal(request.state,'contextObserved',JSON.stringify({request,peer:store.peer(pair.codex),endpoint:store.endpoint(pair.codex)}));
      assert.equal(request.attempts,1);
      assert.ok(dispatch&&observed&&dispatch>=eligible&&observed>=dispatch);
      const reply=store.accept(pair,store.peer(pair.codex),'回执','reply-'+round,id);
      const end=performance.now();
      assert.equal(reply.inReplyTo,id);
      assert.equal(store.message(id).state,'responded');
      return{accept:eligible-start,queue:dispatch-eligible,proof:observed-dispatch,reply:end-observed,total:end-start};
    });
    await broker.pump();
    await drain(f);
    return samples;
  }finally{store.onDeliveryObserved=previous;}
}

export async function runRoster(home:string,trusted:boolean,platform:Parameters<typeof seed>[2],
  phase:(name:string,work:()=>Promise<void>)=>Promise<void>){
  const file=path.join(home,'nxbridge.db'),store=Store.openBroker(file);
  let fixture:Fixture|undefined;
  try{
    const {pairs,unknown,shape,bytes}=await seed(home,store,platform);
    const f=fixture=coordinator(home,store,trusted);
    const samples:Awaited<ReturnType<typeof roundTrip>>=[];
    await phase('cold',async()=>{await f.broker.pump();await drain(f);});
    await phase('idle',()=>scheduled(f,()=>delay(10000)));
    await phase('warm',async()=>{
      for(let i=0;i<3;i++){
        samples.push(...await roundTrip(f,pairs.slice(1),i));
      }
    });
    const explicit:typeof samples=[];
    await phase('ready',async()=>{
      for(let i=0;i<8;i++)explicit.push(...await roundTrip(f,[pairs[1]!],i+3,true));
    });
    assert.ok(f.trustReads()>0,'未执行信任检查');
    await phase('churn',async()=>{
      const pair=pairs[1]!,target=store.peer(pair.codex),ep=store.endpoint(target.id)!;
      const blocked=store.accept(pair,store.peer(pair.claude),'换代后继续','replace');

      const read=f.codex.injectionState.bind(f.codex);
      let revoked=false;
      f.codex.injectionState=async(peer,endpoint)=>{
        const result=await read(peer,endpoint);
        if(peer.id===target.id&&!revoked){revoked=true;store.updatePeer(peer.id,{enabled:false});}
        return result;
      };
      try{await f.broker.pump();await drain(f);}finally{f.codex.injectionState=read;}
      assert.ok(revoked);
      assert.equal(store.message(blocked.id).attempts,0);
      assert.ok(!f.codex.dispatch.has(blocked.id));
      store.deactivate(target.id,ep.epoch);
      store.saveEndpoint({...ep,epoch:'replacement',active:true});
      store.updatePeer(target.id,{enabled:true});
      await scheduled(f,async()=>{
        const deadline=performance.now()+12000;
        while(store.message(blocked.id).state==='accepted'&&performance.now()<deadline)await delay(50);
      });
      assert.equal(store.message(blocked.id).state,'contextObserved',JSON.stringify({queue:store.pendingFacts(target.id),copy:store.rooms.deliveryFor(blocked.id,target.id),pair:store.pairFor(target.id)}));
      assert.equal(store.message(blocked.id).attempts,1);
    });
    if(trusted){

      const root=store.peer(pairs[0]!.codex),address=store.endpoint(root.id)!.address;
      const threads=[root,...store.peers().filter(peer=>peer.parentId===root.sessionId)];
      assert.equal(threads.length,7);
      await phase('hookBurst',async()=>{
        for(let i=0;i<30;i++){
          const threadId=threads[i%threads.length]!.sessionId;
          f.codex.emit('native',{address,message:{method:'hook/completed',params:{threadId,run:{
            source:'plugin',sourcePath:'nxbridge/hooks',eventName:'postToolUse',status:'failed',
            entries:[{kind:'error',text:'plugin contents changed; hook approval required'}],
          }}}});
          if(i%threads.length===threads.length-1)await drain(f);
        }
        await drain(f);
      });
      assert.equal(store.peer(root.id).state,'busy');
      assert.equal(store.endpoint(root.id)?.address,address);
      assert.ok(f.broker.pairAnomalies.evidence(root).hookError);
    }
    await phase('retention',async()=>{

      const now=Date.now();
      for(let hour=1;hour<=10;hour++){
        const pair=pairs[hour%pairs.length]!;
        const msg=store.accept(pair,store.peer(pair.codex),'休眠间隔','hour-'+hour);
        store.transition(msg.id,'contextObserved','已确认');
        store.maintain({},now+hour*3600000);
      }
    });
    for(const id of unknown){
      assert.equal(store.message(id).state,'unknown');
      assert.ok(store.setting('roomBatch:'+id),'过早清除未决批次');
      assert.ok(!f.codex.dispatch.has(id));
    }
    return{shape,bytes,samples,explicit,trustReads:f.trustReads()};
  }finally{
    try{await fixture?.broker.stop();}finally{store.close();}
  }
}

export async function handoffs(root:string){
  const native=await processIdentity(process.pid);
  const fixtures=Array.from({length:12},(_,i)=>{
    const home=path.join(root,'seal-'+i);
    mkdirSync(home);
    const file=path.join(home,'nxbridge.db'),store=Store.openBroker(file);
    const f=coordinator(home,store,true);
    if(i){
      const input=registration('codex','single-'+i,{cwd:home,state:'ready'});
      Object.assign(input.endpoint,{configHome:home,procStart:native.startedAt});
      store.register(input);
    }
    return{...f,store,file};
  });
  try{
    const times:number[]=[];
    const results=await Promise.allSettled(fixtures.map(async({broker,store,file},i)=>{
      assert.equal(store.activeEndpoints().length,i?1:0);
      const start=performance.now();
      let commits=0;
      const active=broker.pump();
      const parked=await broker.sealForHandoff({updateId:'bench-'+i,signal:AbortSignal.timeout(15000),commit:()=>{commits++;}});
      parked.close();await active;
      times.push(performance.now()-start);
      assert.equal(commits,1);
      const reopened=Store.openBroker(file);
      try{assert.equal(reopened.activeEndpoints().length,i?1:0);}finally{reopened.close();}
    }));
    for(const result of results)if(result.status==='rejected')throw result.reason;
    return times;
  }finally{
    for(const {broker,store} of fixtures){await broker.stop();store.close();}
  }
}
