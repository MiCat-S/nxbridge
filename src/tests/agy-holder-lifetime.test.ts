import assert from 'node:assert/strict';
import test from 'node:test';
import type {AgyRoute} from '../hosts/agy/contracts.js';
import {agyHolderLifetime,type AgyHolderPolicy,type AgyHolderSnapshot} from '../hosts/agy/holder-lifetime.js';
import {modelTraces} from './support/model-traces.js';

interface Frame {
  facts:{
    slot:Pick<AgyHolderSnapshot,'scope'|'build'|'link'>&{expired:boolean};
    work:{proof:boolean;turn:boolean;tools:boolean;permissions:boolean;configuring:boolean;pending:boolean;writing:boolean;unacked:boolean};
    attempt:AgyHolderSnapshot['attempt'];
    verified:boolean;
    recovery:boolean;
    exited:boolean;
  };
  policy:AgyHolderPolicy;
}

const route:AgyRoute={roomId:'room',memberId:'member',membershipId:'membership',sessionId:'session',generation:'old'};
const restored={...route,generation:'new'};
const stream={generation:route.generation,pending:0,permissions:0,writing:0,issued:13,ack:13};
const current:AgyHolderSnapshot={
  route,verifiedRoute:route,scope:'live',build:'same',link:'owner',idleExpired:false,idleProof:true,
  turn:false,tools:0,configuring:false,stream,attempt:'none',
};

for(const [name,frames] of modelTraces<Frame>('holderLifetime'))test('AGY 持有进程轨迹 '+name,()=>{
  for(const {event,state:{facts,policy}} of frames){
    const {slot,work}=facts;
    const result=agyHolderLifetime({
      route,verifiedRoute:facts.verified?route:undefined,
      verifiedRecovery:facts.recovery?restored:event==='wrongSession'?{...restored,sessionId:'other'}:undefined,
      build:slot.build,scope:slot.scope,link:slot.link,idleExpired:slot.expired,attempt:facts.attempt,
      idleProof:work.proof,turn:work.turn,tools:Number(work.tools),configuring:work.configuring,
      stream:{...stream,pending:Number(work.pending),permissions:Number(work.permissions),writing:Number(work.writing),
        issued:stream.ack+Number(work.unacked),closed:facts.exited},
    });
    assert.deepEqual(result,policy,event);
  }
});

test('原资格和原生代次须逐项相符，其他资格不能清算或回收',()=>{
  for(const key of Object.keys(route) as (keyof AgyRoute)[]){
    const verifiedRoute={...route,[key]:'other'};
    assert.equal(agyHolderLifetime({...current,verifiedRoute}).access,'none',key);
    const away=agyHolderLifetime({...current,link:'away',scope:'left',verifiedRoute});
    assert.equal(away.attach,'none',key);
    assert.equal(away.retire,'none',key);
    assert.equal(agyHolderLifetime({...current,link:'dead',verifiedRoute,verifiedRecovery:restored}).canRecover,false,key);
  }
  const stale=agyHolderLifetime({...current,build:'stale',stream:{...stream,generation:'other'}});
  assert.equal(stale.access,'none');
  assert.equal(stale.retire,'none');
});

test('断连只能申请新控制权，旧构建接回后只允许结清在途工作',()=>{
  const away=agyHolderLifetime({...current,link:'away'});
  assert.equal(away.access,'none');
  assert.equal(away.attach,'control');
  assert.equal(away.canStart,false);
  const resumed=agyHolderLifetime({...current,build:'stale'});
  assert.equal(resumed.access,'control');
  assert.equal(resumed.attach,'none');
  assert.equal(resumed.canStart,false);
  assert.equal(resumed.retire,'replace');
  assert.equal(agyHolderLifetime({...current,link:'away',build:'migrating'}).attach,'none');
  assert.equal(agyHolderLifetime({...current,link:'lost'}).attach,'none');
  assert.equal(agyHolderLifetime({...current,link:'evidence'}).access,'evidence');
});

test('每一种独立活动都阻止替换和到期回收，静默不能替代空闲证明',()=>{
  const blockers:Partial<AgyHolderSnapshot>[]=[
    {stream:undefined},{idleProof:false},{turn:true},{tools:2},{configuring:true},{attempt:'pending'},
    {stream:{...stream,pending:2}},{stream:{...stream,permissions:2}},{stream:{...stream,writing:2}},
    {stream:{...stream,issued:stream.ack+1}},
  ];
  for(const blocker of blockers){
    assert.equal(agyHolderLifetime({...current,...blocker}).canStart,false);
    assert.equal(agyHolderLifetime({...current,...blocker,build:'stale'}).retire,'none');
    assert.equal(agyHolderLifetime({...current,...blocker,link:'away',idleExpired:true}).retire,'none');
  }
});

test('核实新代次恢复仅允许原会话接新工作，不替原尝试补结论',()=>{
  const dead={...current,stream:undefined,link:'dead',attempt:'pending'} as const;
  for(const verifiedRecovery of [undefined,route,{...restored,generation:''},{...restored,roomId:'other'},
    {...restored,memberId:'other'},{...restored,membershipId:'other'},{...restored,sessionId:'other'}]){
    assert.equal(agyHolderLifetime({...dead,verifiedRecovery}).canRecover,false);
  }
  const missing=agyHolderLifetime({...dead,verifiedRecovery:restored});
  assert.equal(missing.canRecover,true);
  assert.equal(missing.canStart,false);
  assert.equal(missing.attempt,'unknown');
  assert.equal(agyHolderLifetime({...dead,verifiedRecovery:restored,attempt:'committed'}).attempt,'committed');
  const fresh=agyHolderLifetime({...current,route:restored,verifiedRoute:restored,stream:{...stream,generation:restored.generation}});
  assert.equal(fresh.canStart,true);
});
