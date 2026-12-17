import type {TestContext} from 'node:test';
import {ConditionClock} from '../../broker/health/condition-clock.js';
import {MemberConditions} from '../../broker/health/member-conditions.js';
import type {TurnHealth} from '../../broker/health/turn-health.js';
import {Store} from '../../storage/store.js';
import {registration} from './registration.js';


export function conditionFixture(t:TestContext,now:number){
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const issuer=store.register(registration('claude','issuer')),peer=store.register(registration('codex','peer'));
  store.pair(issuer.id,peer.id);
  const open=()=>new MemberConditions(store,()=>true,new ConditionClock(store,()=>now,()=>0));
  let source=open();
  const observe=(at:number,health:Pick<TurnHealth,'turnId'|'state'|'lastProgressAt'|'modelRequest'|'progressEvidence'>)=>{
    now=at;
    const observed={tools:[],lastEventAt:at,...health};
    source.observe(peer,observed);
    return source.view(peer,observed);
  };
  return{observe,restart:()=>{source=open();}};
}
