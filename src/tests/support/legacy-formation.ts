import type {TestContext} from 'node:test';
import type {RoomFormation,FormationHold} from '../../broker/rooms/formation.js';


export function legacyFormationWait(t:TestContext,formation:RoomFormation,pending=false){
  const target=formation as unknown as Record<'admission'|'commitHold',(...args:unknown[])=>FormationHold|undefined>;
  const phase=pending?'admission':'commitHold',check=target[phase].bind(formation);
  t.mock.method(target,phase,(...args:unknown[])=>check(...args)??(pending?
    {code:'rules_session_unverified'}:{code:'waiting_rules',automatic:true}),{times:1});
}
