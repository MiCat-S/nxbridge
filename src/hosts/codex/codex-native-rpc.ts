import { randomUUID } from 'node:crypto';
import { RpcClient, type RpcMessage, type RpcRequestOptions } from '../../ipc/rpc.js';
import { BridgeError, DeliveryError, RuntimeRecoveryHold, describeError } from '../../shared/errors.js';
import { preSubmitError } from '../../storage/storage-errors.js';
import { loadedCodexThreads } from './codex-runtime-work.js';
import { codexNamespace, type Endpoint, type Peer } from '../../types.js';
import type { CodexFunctionOutput, CodexInjectionGuard } from '../host-contract.js';
import type { CodexSubmission } from './codex-submissions.js';


export function codexPickupInjection(peer:Peer,endpoint:Endpoint,callId:string,output:CodexFunctionOutput){
  const tool={call_id:callId,name:'receive_messages',namespace:codexNamespace(endpoint)};
  return {threadId:peer.sessionId,items:[{type:'function_call',...tool,arguments:'{}'},{type:'function_call_output',...tool,output}]};
}

export async function injectCodexPickup(rpc:RpcClient,peer:Peer,endpoint:Endpoint,callId:string,output:CodexFunctionOutput,
  options:RpcRequestOptions,authorize?:CodexInjectionGuard):Promise<void>{
  const packet=codexPickupInjection(peer,endpoint,callId,output);

  const beforeSend=()=>{
    const replacement=authorize?.();
    if(replacement!==undefined)packet.items=codexPickupInjection(peer,endpoint,callId,replacement).items;
  };
  await rpc.request('thread/inject_items',packet,{...options,beforeSend});
}

interface Waiting {
  since:number;nextAt:number;checking:boolean;wedged:boolean;revision:number;
  batch?:QueueBatch;
  pending:Set<{onWaitSuperseded?:()=>void}>;

  reads?:{count:number};
  daemon?:'waiting'|'active'|'checking'|'cooling';
}

interface QueueBatch {
  id:string;
  current:(sessionId:string,address:string)=>boolean;
  onSettled?:()=>void;
}
export class CodexWedgeHold extends RuntimeRecoveryHold {
  constructor(message:string,readonly batch:QueueBatch){super('native_thread_wedged',message);}
}
export const codexRequestWaiting='Codex 还没回应 nxbridge 对这个会话的请求。消息已保留，nxbridge 会自动重新确认。';


export async function submitCodexMutation<T>(operation:string,submit:(options:RpcRequestOptions)=>Promise<T>,permit?:CodexSubmission):Promise<T>{
  let submitted=false;
  try{return await submit({mutation:true,writeAhead:()=>{permit?.writeAhead();submitted=true;}});}
  catch(error){
    if(submitted)throw error;

    const prior=error as {code?:string;uncertain?:boolean}|undefined;
    if(prior?.uncertain===true)throw Object.assign(new DeliveryError(prior.code??'native_prepare',describeError(error)),{operation,phase:'prepare',cause:error});
    throw preSubmitError(error,operation,'prepare');
  }
}

export function codexStartedTurn(result:{turn?:{id?:unknown}}|undefined,wake=false):string{
  const id=result?.turn?.id;
  if(typeof id!=='string'||!id){
    if(wake)throw new DeliveryError('wake_result_unknown','原生唤醒没有返回可核验的轮次。',true);
    throw new DeliveryError('turn_result_unknown','原生续跑没有返回可核验的轮次。',true);
  }
  return id;
}


function controlThread(method:string,params:unknown):string|undefined{
  const id=(params as {threadId?:unknown}|undefined)?.threadId;
  return typeof id==='string'&&/^(?:turn\/(?:start|steer|interrupt|settings\/update)|thread\/(?:read|resume|unsubscribe|delete|inject_items|name\/set|settings\/update|queue\/[^/]+|backgroundTerminals\/[^/]+))$/.test(method)?id:undefined;
}

export class CodexNativeRpc extends RpcClient {
  private waiting=new Map<string,Waiting>();
  private daemonCurrent?:()=>boolean;
  private sealed=false;
  dedicatedOwner?:(id:string)=>boolean;
  threadGuard?: (method:string,id:string,options:RpcRequestOptions)=>object|true|void;
  beginSessionChange?:(method:string,id:string,options:RpcRequestOptions)=>(()=>void)|undefined;

  constructor(send:(message:RpcMessage)=>void,close:()=>void,endpoint:string,private now=()=>performance.now(),wireGuard?:()=>void){
    super(send,close,endpoint,wireGuard);
    this.on('notification',(message:RpcMessage)=>{
      const id=message.params?.threadId;
      if(typeof id==='string'&&(['thread/unloaded','thread/closed','thread/archived','thread/deleted'].includes(message.method??'')
        ||message.method==='thread/status/changed'&&message.params?.status?.type==='notLoaded'))this.clearAbsentWait(id);
      else if(typeof id==='string'&&(message.method==='turn/started'||message.method==='item/started'||message.method==='item/completed'||
        message.method==='thread/status/changed'&&message.params?.status?.type==='active'))this.daemonActivity(id);
    });
  }


  bindSharedDaemon(current:()=>boolean):void{this.daemonCurrent=current;}
  get hasDaemonWaits(){return this.waiting.size>0&&!!this.daemonCurrent?.();}
  daemonWaitSince(id:string):number|undefined{return this.daemonCurrent?.()?this.waiting.get(id)?.since:undefined;}
  daemonActivity(id:string):void{
    const state=this.waiting.get(id);
    if(state?.daemon==='waiting'&&this.daemonCurrent?.()&&!state.pending.size)state.daemon='active';
  }

  daemonAbsenceCheck(){
    if(!this.daemonCurrent||!this.waiting.size)return;
    const before=Array.from(this.waiting,([id,state])=>({id,state,revision:state.revision}));
    return (listed:ReadonlySet<string>)=>{
      if(!this.daemonCurrent?.())return;
      for(const {id,state,revision} of before)if(!listed.has(id)&&this.waiting.get(id)===state&&state.revision===revision)
        this.confirmThreadAbsent(id);
    };
  }
  private releaseIfSettled(id:string,state:Waiting){
    if(state.pending.size||state.reads?.count||state.daemon==='checking')return;
    this.waiting.delete(id);
    if(state.batch?.onSettled&&this.dedicatedOwner?.(id))state.batch.onSettled();
  }


  seal():void{
    this.sealed=true;
    this.beginSessionChange=undefined;
    this.waiting.clear();
    this.rejectPending('原协调器已封存，已提交的写入仍须核验原生结果。','handoff_sealed');
  }
  canCloseRepair(id:string):boolean{
    const state=this.waiting.get(id);
    return !this.closed&&!this.sealed&&!this.hasPendingRequests&&this.waiting.size===1&&!!state&&!state.checking&&
      state.pending.size===1&&!!state.pending.values().next().value?.onWaitSuperseded;
  }


  resumeForHandoff(args:Record<string,unknown>,options:Required<Pick<RpcRequestOptions,'timeout'|'beforeSend'>>&Pick<RpcRequestOptions,'onResponse'>):Promise<any>{
    if(this.sealed)return Promise.reject(this.sealedError('thread/resume'));
    return super.request('thread/resume',args,{...options,mutation:true});
  }
  private sealedError(operation:string){
    return preSubmitError(new BridgeError('handoff_sealed','原协调器已封存，未向原生连接发送请求。'),operation,'prepare');
  }
  protected override beforeWireSend():void{
    if(this.sealed)throw Object.assign(new BridgeError('handoff_sealed','原协调器已封存，未向原生连接发送请求。'),{phase:'prepare'});
    super.beforeWireSend();
  }


  confirmThreadAbsent(id:string):void{this.clearAbsentWait(id);this.emit('threadAbsent',id);}
  private clearAbsentWait(id:string):void{
    const state=this.waiting.get(id);
    if(!state)return;
    this.waiting.delete(id);
    if(!this.sealed)for(const evidence of state.pending)evidence.onWaitSuperseded?.();
  }

  private hold(id:string,state:Waiting):RuntimeRecoveryHold{
    const message=state.wedged&&this.dedicatedOwner?.(id)
      ?'后台 Codex 的这个会话卡住了：进程还在，但不再响应这个会话的请求。消息已保留；nxbridge 正在核对它是不是还在干活：没在干活就自动结束并按原会话恢复，可能还在干活就交给搭档决定。'
      :codexRequestWaiting;
    if(!state.wedged)return new RuntimeRecoveryHold('native_thread_unconfirmed',message);
    return new CodexWedgeHold(message,state.batch??={
      id:randomUUID(),
      current:(sessionId,address)=>id===sessionId&&address===this.endpoint&&this.waiting.get(id)===state&&!!this.dedicatedOwner?.(id),
    });
  }

  private async independentEvidence(id:string,state:Waiting,timeout=5000):Promise<void>{
    try{
      const budget=Math.max(1,timeout),deadline=performance.now()+budget,revision=state.revision;
      const [loaded,turns]=await Promise.allSettled([
        loadedCodexThreads(this,deadline),
        super.request('thread/turns/list',{threadId:id,limit:1,itemsView:'summary'},{timeout:Math.min(1500,budget)}),
      ]);
      if(this.waiting.get(id)!==state||loaded.status!=='fulfilled')return;
      if(!loaded.value.has(id)){if(state.revision===revision)this.confirmThreadAbsent(id);return;}
      if(turns.status==='fulfilled'&&Array.isArray(turns.value.data))state.wedged=true;
    }catch{                                }
  }

  override async request<T=any>(method:string,params:unknown={},options:RpcRequestOptions={}):Promise<T>{
    if(this.sealed)throw this.sealedError(method);
    const id=controlThread(method,params);
    if(!id||this.closed)return super.request<T>(method,params,options);
    const permit=this.threadGuard?.(method,id,options);
    const read=method==='thread/read'&&!options.mutation;
    let state=this.waiting.get(id);
    const probe=state?.daemon?state:undefined;
    if(probe){

      if(!read||probe.daemon==='checking'||probe.daemon!=='active'&&this.now()<probe.nextAt||
        probe.pending.size||!this.daemonCurrent?.())throw this.hold(id,probe);
      probe.daemon='checking';
    }else if(state){
      if(!state.checking&&this.now()>=state.nextAt){
        state.checking=true;

        try{await this.independentEvidence(id,state,options.timeout);}
        finally{state.checking=false;state.nextAt=this.now()+30000;}
      }
      throw this.hold(id,state);
    }
    const repair=method==='thread/resume'?options.onLateSuccess:undefined;
    const evidence={onWaitSuperseded:options.onWaitSuperseded};
    let reads:Waiting['reads'];
    const settleWaiting=()=>{
      try{if(this.closed||this.sealed||this.daemonCurrent&&!this.daemonCurrent()||!repair&&this.threadGuard?.(method,id,options)!==permit)return;}catch{return;}
      const current=this.waiting.get(id);
      if(!current)return;
      if(reads){
        if(current.reads!==reads)return;
        reads.count--;
      }else if(!current.pending.delete(evidence))return;
      this.releaseIfSettled(id,current);
      return true;
    };



    const late=method==='thread/settings/update'||method==='thread/unsubscribe'?options.onLateSuccess:repair;
    const tracked=permit||repair||this.daemonCurrent;
    const matches=(result:unknown)=>(result as {thread?:{id?:string}})?.thread?.id===id;
    const onLateSuccess=tracked?(result:unknown)=>{
      if(read&&!matches(result))return;
      if(settleWaiting())late?.(result);
    }:undefined;
    const onLateError:RpcRequestOptions['onLateError']=tracked?error=>{if(settleWaiting())options.onLateError?.(error);}:undefined;

    const change=['thread/resume','thread/settings/update','thread/unsubscribe'].includes(method)?this.beginSessionChange:undefined;
    let finish:(()=>void)|undefined;
    const writeAhead=change?()=>{finish=change(method,id,options);options.writeAhead?.();}:options.writeAhead;
    try{
      const result=await super.request<T>(method,params,{...options,writeAhead,onLateSuccess,onLateError});
      if(method==='thread/delete')this.confirmThreadAbsent(id);
      if(read&&this.daemonCurrent){
        const current=this.waiting.get(id);
        if(!this.daemonCurrent()||!matches(result)||current!==probe)
          throw new RuntimeRecoveryHold('native_thread_unconfirmed',codexRequestWaiting);

        if(probe){
          probe.reads=undefined;
          if(probe.pending.size)throw this.hold(id,probe);
        }
      }
      return result;
    }
    catch(error){
      if(this.sealed||this.closed||(error as BridgeError).code!=='timeout'||(error as {phase?:string}).phase==='prepare')throw error;

      state=this.waiting.get(id);
      if(!state){
        state={since:Date.now(),nextAt:this.now()+30000,checking:!this.daemonCurrent,wedged:false,revision:0,pending:new Set(),
          daemon:this.daemonCurrent?'waiting':undefined};
        this.waiting.set(id,state);
      }
      if(read&&state.daemon){
        reads=state.reads??={count:0};
        reads.count++;
      }else state.pending.add(evidence);
      if(++state.revision===1){
        const current=state;
        if(!this.daemonCurrent)void this.independentEvidence(id,current).finally(()=>{current.checking=false;});
        this.emit('threadUnconfirmed',id);
      }

      if(options.mutation)throw error;
      throw this.hold(id,state);
    }finally{
      if(probe&&this.waiting.get(id)===probe){
        probe.daemon='cooling';probe.nextAt=this.now()+30000;
        this.releaseIfSettled(id,probe);
      }
      finish?.();
    }
  }

  override disconnected(reason?:string,code?:string):void{this.waiting.clear();super.disconnected(reason,code);}
}
