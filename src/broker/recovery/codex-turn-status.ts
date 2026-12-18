import type {Peer} from '../../types.js';
import type {Store} from '../../storage/store.js';
import {BridgeError} from '../../shared/errors.js';
import {turnTarget,type RecoveryTarget} from './codex-turn-target.js';

export interface CodexTurnStatus {
  thread_id:string;turn_id:string;peer_id:string;kind:Peer['kind'];since:number;
  state:'observing'|'confirming'|'resuming'|'native_retry'|'backoff'|'uncertain'|'blocked';
  resume_at?:number;reason?:string;
}


export class CodexTurnStatuses {
  private rows=new Map<string,{root:string;scope:string;value:CodexTurnStatus}>();
  constructor(private store:Store){}

  set(target:RecoveryTarget,turnId:string,since:number,detail:Pick<CodexTurnStatus,'state'|'reason'|'resume_at'>){
    const {peer,root,scope}=target;
    this.rows.set(peer.id,{root:root.id,scope,value:{
      thread_id:peer.sessionId!,peer_id:peer.id,kind:peer.kind,turn_id:turnId,since,...detail,
    }});
  }

  clear(id:string){this.rows.delete(id);}
  prune(active:ReadonlySet<string>){for(const id of this.rows.keys())if(!active.has(id))this.clear(id);}
  forMember(peer:Peer){
    if(peer.host!=='codex'||!this.rows.size)return;
    const rows:CodexTurnStatus[]=[];
    for(const {root,scope,value} of this.rows.values()){
      if(root!==peer.id)continue;
      const current=this.store.getPeer(value.peer_id);
      if(!current)continue;
      try{if(turnTarget(this.store,current,peer).scope===scope)rows.push(value);}
      catch(error){if(!(error instanceof BridgeError))throw error;}
    }
    if(rows.length)return rows;
  }
}
