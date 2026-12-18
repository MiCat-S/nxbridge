import type {Peer,Endpoint} from '../../types.js';
import type {RpcClient} from '../../ipc/rpc.js';
import {BridgeError} from '../../shared/errors.js';
import {catalogCodexThreads,readCodexThread} from './codex-evidence.js';
import {codexParent,codexSubagent} from './codex-lineage.js';
import {loadedCodexThreads} from './codex-runtime-work.js';
import {codexThreadIdle} from './codex-thread-state.js';
import {codexStartedTurn,submitCodexMutation} from './codex-native-rpc.js';
import type {CodexSubmission} from './codex-submissions.js';
import type {CodexTurnOrigin} from './codex-turn-origin.js';
import type {CodexThread} from './adapter.js';

export interface CodexTurnTarget {
  peer:Peer; endpoint:Endpoint; root:Peer; rootEndpoint:Endpoint;

  lineage:string[];
}
export type TurnControlMethod='thread/read'|'turn/start'|'turn/interrupt';
interface Access {
  check:()=>void;
  permit?:CodexSubmission;
  grant?:(method:TurnControlMethod,check:()=>void)=>void;
  origin?:()=>Promise<CodexTurnOrigin|undefined>;
  started?:(turnId:string)=>void;
}

const changed=()=>new BridgeError('session_changed','Codex 线程已卸载或父链发生变化，未继续操作。');


export class CodexTurnControl {
  private readonly id:string;
  private verified=false;
  constructor(private rpc:RpcClient,private target:CodexTurnTarget,private access:Access){
    this.id=target.peer.sessionId!;
  }

  private bound(method:TurnControlMethod,guard?:()=>void){
    const beforeSend=()=>{this.access.check();guard?.();};
    if(this.target.peer.kind==='subagent')this.access.grant?.(method,beforeSend);
    return beforeSend;
  }

  async read(progress=false){
    this.access.check();
    const {lineage}=this.target;
    const child=lineage.length>1;
    if(child&&!this.verified){
      const loaded=await loadedCodexThreads(this.rpc);
      if(!loaded.has(this.id)||!loaded.has(lineage.at(-1)!))throw changed();
      if(lineage.length>2){
        const parents=await catalogCodexThreads(this.rpc,new Set(lineage.slice(1,-1)),{independent:true,ancestorThreadId:lineage.at(-1)});
        for(let i=1;i<lineage.length-1;i++){
          const parent=parents.get(lineage[i]!);
          if(!parent||codexParent(parent)!==lineage[i+1])throw changed();
        }
      }
    }
    const thread=await readCodexThread(this.rpc,this.id,{timeout:3000,requireSummary:true,progress,beforeSend:this.bound('thread/read')});
    this.access.check();
    if(thread.status?.type==='notLoaded'||this.target.endpoint.daemon&&thread.ephemeral||
      (child?codexParent(thread)!==lineage[1]:codexSubagent(thread)))throw changed();
    this.verified=true;
    return thread;
  }

  private async mutate(method:'turn/interrupt'|'turn/start',payload:object,guard:()=>void,record:()=>void){
    if(!this.verified)throw changed();
    const beforeSend=this.bound(method,guard);
    return submitCodexMutation(method,options=>this.rpc.request(method,{threadId:this.id,...payload},{
      ...options,timeout:10000,beforeSend,writeAhead:()=>{options.writeAhead?.();record();},
    }),this.access.permit);
  }

  interrupt(turnId:string,guard:()=>void,record:()=>void){
    return this.mutate('turn/interrupt',{turnId},guard,record);
  }

  async start(text:string,guard:(fresh?:CodexThread)=>void,record:()=>void,expected?:{id:string;status:string}){
    const origin=await this.access.origin?.();
    const fresh=expected?await this.read():undefined;
    if(expected&&fresh){
      const latest=fresh.turns?.at(-1);
      if(!codexThreadIdle(fresh)||latest?.id!==expected.id||latest.status!==expected.status)
        throw new BridgeError('turn_changed','准备续跑时目标线程已有新任务，未追加恢复输入。');
    }
    const result=await this.mutate('turn/start',{input:[{type:'text',text,text_elements:[]}],...origin},()=>guard(fresh),record);
    const id=codexStartedTurn(result,true);
    this.access.started?.(id);
    return id;
  }
}
