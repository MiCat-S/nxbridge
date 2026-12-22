import type {Store} from '../../storage/store.js';
import type {PatrolReads} from './codex-patrol-reads.js';
import {catchUpCodexTurnEvidence,type WakeScanCheckpoint} from './codex-turn-evidence.js';

type WakeCheck={scope:string;file?:string;turns:readonly string[];state:'scanning'|'closed'|'unverified'};
type Saved={scope:string;checkpoint:WakeScanCheckpoint};


export class CodexWakeHistory {
  private checks=new Map<string,WakeCheck>();
  constructor(private store:Store){}
  state(id:string){return this.checks.get(id)?.state;}
  clear(id:string):void{this.checks.delete(id);}
  prune(peers:ReadonlyMap<string,unknown>):void{for(const id of this.checks.keys())if(!peers.has(id))this.clear(id);}
  async read(id:string,scope:string,file:string|undefined,sessionId:string,turns:readonly string[],current:()=>boolean,
    mode:'verify'|'patrol'|'reconcile',patrol?:PatrolReads){
    const key='codexWakeScan:'+id;
    const prior=this.checks.get(id);
    if(prior&&(prior.scope!==scope||!prior.turns.every(turn=>turns.includes(turn))))this.clear(id);
    if(mode==='verify'&&file)this.checks.set(id,{scope,file,turns,state:'scanning'});
    const check=this.checks.get(id);

    const source=file??check?.file;
    if(!source||!turns.length){
      this.clear(id);
      return catchUpCodexTurnEvidence(source,sessionId,current,undefined,{patrol,singleWindow:mode!=='reconcile'});
    }

    const checkpoint=()=>{
      const saved=this.store.setting<Saved>(key);
      return saved?.scope===scope?saved.checkpoint:undefined;
    };
    const evidence=await catchUpCodexTurnEvidence(source,sessionId,current,turns,{
      requireClosure:!!check?.file,checkpoint,singleWindow:mode!=='reconcile',patrol,
      save:next=>{
        const previous=!next.complete&&checkpoint();
        if(previous&&!previous.complete&&previous.position.dev===next.position.dev&&previous.position.ino===next.position.ino&&
          next.position.offset>=previous.position.offset&&next.position.offset-previous.position.offset<32*1024*1024)return;
        if(current())this.store.setSetting(key,{scope,checkpoint:next});
      },
    });
    if(this.checks.get(id)===check&&current()){
      const scanning=evidence.scanning;
      if(check?.file){
        if(evidence.wakeClosure&&check.turns.every(id=>evidence.wakeClosure!.closed.includes(id)))check.state='closed';
        else check.state=scanning?'scanning':'unverified';
      }else if(scanning){

        this.checks.set(id,{scope,turns,state:'scanning'});
      }else this.clear(id);
    }
    return evidence;
  }
}
