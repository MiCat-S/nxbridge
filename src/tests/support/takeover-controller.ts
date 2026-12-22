import assert from 'node:assert/strict';
import type {Broker} from '../../broker/coordinator.js';
import {generationFormat,processIdentity} from '../../process/process.js';
import type {Peer} from '../../types.js';

export async function windowRequest(){
  const own=await processIdentity(process.pid);
  return{controller:{pid:own.pid,procStart:own.startedAt,generationFormat},window_gate:true as const};
}


export async function returnUnstarted(broker:Broker,peer:Pick<Peer,'id'|'sessionId'>,leaseId:string){
  const {controller}=await windowRequest();
  assert.deepEqual(await broker.dispatch('open.return',{peer_id:peer.id,session_id:peer.sessionId,lease_id:leaseId,
    window_report:{controller,outcome:'not_started'}}),{returned:true});
}
