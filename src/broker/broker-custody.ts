import type {ParkedCustody} from '../hosts/codex/codex-handoff.js';
export type {CustodyAcquisition,CustodyOffer,ParkedCustody} from '../hosts/codex/codex-handoff.js';

export interface CustodySeal {
  updateId:string;
  buildId?:string;
  signal:AbortSignal;

  commit():void;
}


export async function releaseSealedBroker(parked:ParkedCustody,listener:{close():Promise<void>},writer:{release():void}):Promise<ParkedCustody>{
  try{await listener.close();writer.release();return parked;}
  catch(error){parked.close();throw error;}
}
