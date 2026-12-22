import {DeliveryError} from '../../shared/errors.js';
import type {AgyMemberScope} from './contracts.js';
import {agyHolderLifetime} from './holder-lifetime.js';
import {AgyHolderStream,type AgyHolderLease,type AgyHolderState} from './holder-stream.js';
import type {AgyTransportValue,AgyWireCommand,AgyWireSnapshot} from './holder-transport-channel.js';
import {hasModelResponse,modelProgress,sessionProfileOptions,stopReasonOf,toolActivity} from './protocol.js';
import {agyToolsStatus,updateAgyTool,type AgyTools} from './background-tools.js';
import {AgyRpcError,rpcObject,type AgyInbound,type AgyStdio} from './stdio.js';

function failure(error:unknown,model?:string):AgyTransportValue{
  if(error instanceof DeliveryError)return{error:{code:error.code,uncertain:error.uncertain,
    rpc:error instanceof AgyRpcError?error.classified(model):undefined}};
  return{error:{code:'agy_disconnected',uncertain:true}};
}


export class AgyNativeHolder {
  readonly stream:AgyHolderStream<AgyTransportValue>;
  private session?:string;
  get sessionId(){return this.session;}
  private loading=false;
  private opening?:string;
  private idleProof=true;
  private promptReturned=false;
  private model?:string;
  private tools:AgyTools=new Map();
  private completed=new Set<string>();

  constructor(private wire:AgyStdio,private scope:AgyMemberScope,generation:string,changed:(state:AgyHolderState)=>void){
    this.stream=new AgyHolderStream(generation,{changed});
    wire.onInbound=message=>this.inbound(message);
    wire.onDisconnect=error=>this.stream.exit(failure(error));
    if(wire.closed)this.stream.exit(failure(wire.disconnectError));
  }

  attach(owner:AgyHolderLease,access:AgyHolderState['access'],buildId:string):AgyWireSnapshot|undefined{
    const snapshot=this.stream.attach(owner,access);
    if(!snapshot)return;

    const {events,...state}=snapshot;
    return{...state,sessionId:this.sessionId,nativeNextId:this.wire.nextRequestId,idleProof:this.idleProof,buildId,guardedRearm:true,
      tools:[...this.tools].map(([id,tool])=>({id,...tool})),completedTools:[...this.completed],contained:this.wire.contained,permission:this.wire.permission};
  }

  canRearm({sessionId,ack}:{sessionId:string;ack:number}){
    const state=this.stream.state;
    return sessionId===this.sessionId&&state.issued===ack&&state.ack===ack&&
      !state.permissions&&!state.pending&&!state.writing&&agyToolsStatus(this.tools)?.stale!==false;
  }

  lifetime(stale:boolean,idleExpired=false,removed=false){
    const stream=this.stream.state;
    const route={...this.scope,generation:stream.generation,sessionId:this.sessionId??''};
    const turn=!!this.stream.active;
    return agyHolderLifetime({route,verifiedRoute:route,scope:removed?'removed':'live',build:stale?'stale':'same',
      link:!stream.attached?'away':stream.access==='control'?'owner':'evidence',
      idleExpired,idleProof:this.idleProof,turn,tools:this.tools.size,configuring:false,stream,attempt:turn?'pending':'none'});
  }


  retireEnded(sessionId:string|undefined):boolean{
    const s=this.stream.state;
    return !!sessionId&&sessionId===this.sessionId&&s.access!=='control'&&this.promptReturned&&
      !this.tools.size&&!s.pending&&!s.permissions&&s.ack===s.issued;
  }


  submit(owner:AgyHolderLease,id:number,command:AgyWireCommand,stale:boolean):'accepted'|'refused'|'not_received'|number{
    const state=this.stream.state;
    if(id!==state.lastCommand+1)return'refused';
    if(state.ack<state.issued)return state.issued;
    if(state.closed)return'not_received';
    const proof=this.stream.query(owner,id);
    if(proof.state!=='not_received')return'refused';
    if(command.kind==='withdraw'){

      const {requestSeq}=command,message=this.stream.requestValue(requestSeq)?.inbound;
      if(!message)return'not_received';
      if(message?.id===undefined||!this.sessionId||rpcObject(message.params)?.sessionId!==this.sessionId)return'refused';
      const result=message.method==='session/request_permission'?{outcome:{outcome:'cancelled'}}:
        message.method==='elicitation/create'?{action:'cancel'}:undefined;
      if(!result||!this.stream.begin(proof,{kind:'reply',requestSeq,withdrawal:true}))return'refused';
      command={kind:'reply',nativeId:message.id,requestSeq,result};
    }else if(command.kind==='reply'){
      if(!this.stream.request(command.requestSeq))return'not_received';
      if(this.stream.request(command.requestSeq)?.nativeId!==command.nativeId||
        !this.stream.begin(proof,{kind:'reply',requestSeq:command.requestSeq}))return'refused';
    }else{
      const {method}=command;
      if(stale&&method!=='session/cancel'&&method!=='session/close')return'refused';
      if(command.kind==='request'&&command.handoff&&(method!=='session/close'||!this.sessionId||
        rpcObject(command.params)?.sessionId!==this.sessionId))return'refused';
      const prompt=method==='session/prompt';
      if(prompt&&(command.kind!=='request'||!this.sessionId||
        rpcObject(command.params)?.sessionId!==this.sessionId))return'refused';
      if(prompt&&!this.lifetime(stale).canStart)return'not_received';
      if(!this.stream.begin(proof,{kind:prompt?'prompt':command.kind}))return'refused';
      if(prompt){this.idleProof=false;this.promptReturned=false;this.completed.clear();}
    }
    try{
      const written=this.write(id,command);
      void written.then(()=>this.stream.written(id),error=>this.stream.uncertain(id,failure(error)));
    }catch(error){this.stream.uncertain(id,failure(error));}
    return'accepted';
  }

  private write(id:number,command:Exclude<AgyWireCommand,{kind:'withdraw'}>):Promise<void>{
    if(command.kind==='reply')return command.error?
      this.wire.reject(command.nativeId,command.error.code,command.error.message):this.wire.respond(command.nativeId,command.result);
    const {method,params}=command;
    if(command.kind==='notify')return this.wire.notify(method,params);
    const expected=rpcObject(params)?.sessionId,modelId=rpcObject(params)?.modelId;
    if(method==='session/load'||method==='session/resume'){
      this.loading=true;
      if(typeof expected==='string')this.opening=expected;
    }
    const call=this.wire.request(method,params,command.timeout,(result,error)=>{

      if(method==='session/load'||method==='session/resume'){this.loading=false;this.opening=undefined;}
      if(method==='session/prompt'){
        this.finishPrompt(id,result,error);
        return;
      }
      if(!error){
        const response=rpcObject(result);
        if(['session/new','session/resume','session/load'].includes(method)){
          const sid=expected??response?.sessionId;
          if(response&&typeof sid==='string'&&sid&&(response.sessionId===undefined||response.sessionId===sid))this.session=sid;
        }
        if(method==='session/set_model'&&typeof modelId==='string')this.model=modelId;
        this.observeModel(result);
      }
      const confirmed=this.stream.complete(id,error?failure(error,this.model):{result});


      const receipt=command.handoff&&rpcObject(result);
      if(confirmed&&!error&&receipt&&(receipt.sessionId===undefined||receipt.sessionId===expected))

        queueMicrotask(()=>{if(expected===this.sessionId)this.wire.disconnect();});
    });

    void call.response.catch(error=>this.stream.uncertain(id,failure(error)));
    return call.written;
  }

  private finishPrompt(id:number,result:unknown,error?:AgyRpcError):void{
    const active=this.stream.active;
    if(!active||active.id!==id)return;
    this.promptReturned=true;
    const value=error?failure(error,this.model):{result};
    if(stopReasonOf(result)){
      this.idleProof=true;
      this.tools.clear();
      this.stream.complete(id,value);
    }else if(error?.rpcCode===-32601||error?.rpcCode===-32602){
      this.idleProof=!active.activity;
      this.stream.complete(id,value,'before_processing');
    }else{
      this.idleProof=!!error?.providerError&&!this.tools.size&&!this.stream.state.permissions;
      this.stream.uncertain(id,value);
    }
  }

  private observeModel(value:unknown):void{
    const model=sessionProfileOptions(value).find(option=>option.category==='model');
    if(model)this.model=model.current;
  }

  private inbound(message:AgyInbound):void{
    const {id,method}=message,params=rpcObject(message.params),receivedAt=Date.now();
    if(id!==undefined){
      const inbound={...message,receivedAt,requestSeq:this.stream.state.issued+1};
      this.stream.inbound({inbound},{nativeId:id,receivedAt,foreign:params?.sessionId!==this.sessionId});
      return;
    }
    if(method!=='session/update'||typeof params?.sessionId!=='string')return;
    const update=rpcObject(params.update),kind=update?.sessionUpdate;
    if(params.sessionId!==(this.sessionId??this.opening)){
      if(!this.sessionId&&kind==='available_commands_update')this.stream.inbound({inbound:message},{foreign:true});
      return;
    }
    if(kind==='config_option_update')this.observeModel(update);
    const tool=!this.loading?toolActivity(update):undefined;
    const progress=!this.loading?modelProgress(update):undefined;
    const active=this.stream.active;
    if(active&&!tool)this.stream.progress(active.id,progress==='response',progress?{kind:progress,at:receivedAt}:undefined,
      progress==='response'&&!active.modelResponse&&hasModelResponse(update));
    if(tool){
      const {id}=tool;
      if(updateAgyTool(this.tools,this.completed,tool,receivedAt)&&active)
        this.stream.progress(active.id,true,{kind:'tool',at:receivedAt});

      const inbound={method,receivedAt,params:{sessionId:params.sessionId,
        update:{sessionUpdate:kind,toolCallId:id,status:update?.status}}};

      this.stream.inbound({inbound},{producedOutput:kind==='tool_call'});
    }else if(kind==='usage_update'||kind==='config_option_update'||kind==='available_commands_update'){
      this.stream.inbound({inbound:{...message,receivedAt}});
    }
  }
}
