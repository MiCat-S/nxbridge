import type {AgyReattachOptions,AgyTurnProgress} from './contracts.js';
import type {AgyHolderPolicy} from './holder-lifetime.js';


export interface AgyHolderLease {
  readonly generation:string;
  readonly lease:number;
}

export interface AgyHolderState extends AgyHolderLease {
  readonly attached:boolean;
  readonly closed:boolean;
  readonly access:AgyReattachOptions['access'];
  readonly lastCommand:number;
  readonly issued:number;
  readonly ack:number;
  readonly pending:number;
  readonly writing:number;
  readonly permissions:number;
  readonly backpressured:boolean;
}

export type AgyHolderCommand =
  | {readonly kind:'prompt'|'request'|'notify'}
  | {readonly kind:'reply';readonly requestSeq:number;readonly withdrawal?:true};

export type AgyHolderFlight = AgyHolderCommand & {
  readonly id:number;
  readonly state:'writing'|'submitted';
  readonly activity:boolean;
  readonly producedOutput:boolean;
  readonly modelResponse?:true;
  readonly progress?:AgyTurnProgress;
};

export interface AgyHolderPermission {
  readonly seq:number;
  readonly nativeId:string|number;
  readonly receivedAt:number;
  readonly promptId?:number;
  readonly replying?:number;
}

type Control<T> =
  | {kind:'inbound';value:T;promptId?:number;nativeId?:string|number}
  | {kind:'written';command:AgyHolderFlight}
  | {kind:'result'|'unknown';command:AgyHolderFlight;value:T;closedRequests:readonly number[]}
  | {kind:'exit';commands:readonly AgyHolderFlight[];value:T;closedRequests:readonly number[]};

export type AgyHolderEvent<T> = Readonly<Control<T> & {generation:string;seq:number}>;
export interface AgyHolderSnapshot<T> extends AgyHolderState {
  readonly inFlight:readonly AgyHolderFlight[];
  readonly requests:readonly AgyHolderPermission[];
  readonly events:readonly AgyHolderEvent<T>[];
}

export type AgyHolderPermit = AgyHolderLease & {readonly state:'not_received';readonly id:number;readonly issued:number};
type Outcome<T> = {readonly state:'terminal'|'unknown';readonly event:AgyHolderEvent<T>};
export type AgyHolderQuery<T> = AgyHolderPermit | Outcome<T>
  | {state:'writing'|'submitted';command:AgyHolderFlight}
  | {state:'stale'|'closed'|'unverified'|'released'};

interface StreamOptions<T> {

  maxEvents?:number;
  maxBytes?:number;
  sizeOf?:(value:T)=>number;

  changed?:(state:AgyHolderState)=>void;
}






export class AgyHolderStream<T> {
  private lease=0;
  private attached=false;
  private closed=false;
  private access:AgyHolderState['access']='control';
  private departed=false;
  private lastCommand=0;
  private issued=0;
  private ack=0;
  private bytes=0;
  private notifying=false;
  private prompt?:number;
  private readonly running=new Map<number,AgyHolderFlight>();
  private readonly outcomes=new Map<number,Outcome<T>>();
  private readonly requests=new Map<number,AgyHolderPermission>();
  private readonly inboundRequests=new Map<number,T>();
  private readonly events=new Map<number,{event:AgyHolderEvent<T>;bytes:number}>();

  constructor(readonly generation:string,private readonly options:StreamOptions<T>={}){}

  get state():AgyHolderState{
    let writing=0;
    for(const command of this.running.values())if(command.state==='writing')writing++;
    return{generation:this.generation,lease:this.lease,attached:this.attached,closed:this.closed,access:this.access,
      lastCommand:this.lastCommand,issued:this.issued,ack:this.ack,pending:this.running.size,writing,permissions:this.requests.size,
      backpressured:this.events.size>=(this.options.maxEvents??64)||this.bytes>=(this.options.maxBytes??32*1024*1024)};
  }

  get active():AgyHolderFlight|undefined{
    if(this.prompt!==undefined)return this.running.get(this.prompt);
  }

  request(seq:number):AgyHolderPermission|undefined{return this.requests.get(seq);}

  requestValue(seq:number):T|undefined{return this.inboundRequests.get(seq);}


  *unconfirmed(){for(const {event} of this.events.values())yield event;}

  private finishRequest(seq:number):void{
    this.requests.delete(seq);
    this.inboundRequests.delete(seq);
  }

  private changed():void{
    if(this.notifying||!this.options.changed)return;
    this.notifying=true;
    queueMicrotask(()=>{this.notifying=false;this.options.changed!(this.state);});
  }

  private matches(owner:AgyHolderLease):boolean{
    return owner.generation===this.generation&&owner.lease===this.lease;
  }


  stop(owner:AgyHolderLease,op:{op:'close'}|{op:'retire';ack:number},policy:Pick<AgyHolderPolicy,'canClose'|'canRetire'>){
    if(!this.attached||!this.matches(owner))return 'superseded';
    if(op.op==='retire'){
      if(this.issued!==this.ack||op.ack!==this.ack)return 'unacked';
      return policy.canRetire?'stop':'busy';
    }
    if(this.access!=='control')return 'superseded';
    if(!this.closed)return 'interrupt';
    return policy.canClose?'stop':'unacked';
  }


  attach(expected:AgyHolderLease,access:AgyHolderState['access']='control'):AgyHolderSnapshot<T>|undefined{
    if(!this.matches(expected)||this.departed&&access==='control')return;
    if(access==='departed')this.departed=true;
    this.lease++;
    this.attached=true;
    this.access=access;
    this.changed();
    return{...this.state,inFlight:[...this.running.values()],requests:[...this.requests.values()],
      events:[...this.events.values()].map(item=>item.event)};
  }

  detach(owner:AgyHolderLease):boolean{
    if(!this.attached||!this.matches(owner))return false;
    this.attached=false;
    this.changed();
    return true;
  }


  query(owner:AgyHolderLease,id:number):AgyHolderQuery<T>{
    if(!this.attached||!this.matches(owner))return{state:'stale'};
    if(!Number.isSafeInteger(id)||id<1)return{state:'unverified'};
    const command=this.running.get(id);
    if(command)return{state:command.state,command};
    const outcome=this.outcomes.get(id);
    if(outcome)return outcome;
    if(id<=this.lastCommand)return{state:'released'};
    if(this.closed)return{state:'closed'};
    if(id!==this.lastCommand+1||this.ack!==this.issued)return{state:'unverified'};
    return{state:'not_received',generation:this.generation,lease:this.lease,id,issued:this.issued};
  }


  begin(proof:AgyHolderPermit,command:AgyHolderCommand):boolean{
    const required=command.kind==='reply'&&command.withdrawal?'departed':'control';
    if(this.access!==required||proof.issued!==this.issued||this.query(proof,proof.id).state!=='not_received')return false;
    if(command.kind==='prompt'&&(this.prompt!==undefined||this.requests.size||
      [...this.running.values()].some(item=>item.kind==='reply')))return false;
    if(command.kind==='reply'){
      const request=this.requests.get(command.requestSeq);
      if(!request||request.replying!==undefined)return false;
      this.requests.set(request.seq,{...request,replying:proof.id});
    }
    if(command.kind==='prompt')this.prompt=proof.id;
    this.lastCommand=proof.id;
    this.running.set(proof.id,{...command,id:proof.id,state:'writing',activity:false,producedOutput:false});
    this.changed();
    return true;
  }

  private publish(control:Control<T>):AgyHolderEvent<T>{
    const bytes='value' in control?(this.options.sizeOf?.(control.value)??Buffer.byteLength(JSON.stringify(control.value)??'')):0;
    const event={...control,generation:this.generation,seq:++this.issued};
    this.events.set(event.seq,{event,bytes});
    this.bytes+=bytes;
    this.changed();
    return event;
  }

  private settle(command:AgyHolderFlight,event:AgyHolderEvent<T>):void{
    this.running.delete(command.id);
    this.outcomes.set(command.id,{state:event.kind==='unknown'||event.kind==='exit'?'unknown':'terminal',event});
    if(command.kind==='prompt')this.prompt=undefined;
    if(command.kind==='reply')this.finishRequest(command.requestSeq);
  }


  written(id:number):boolean{
    const command=this.running.get(id);
    if(command?.state!=='writing')return false;
    const submitted={...command,state:'submitted'} as const;
    const event=this.publish({kind:'written',command:submitted});
    if(command.kind==='reply'||command.kind==='notify')this.settle(submitted,event);
    else this.running.set(id,submitted);
    return true;
  }


  progress(id:number,producedOutput:boolean,progress?:AgyTurnProgress,modelResponse=false):boolean{
    const command=this.running.get(id);
    if(command?.kind!=='prompt')return false;
    if(command.activity&&(!producedOutput||command.producedOutput)&&(!modelResponse||command.modelResponse)&&!progress)return true;
    this.running.set(id,{...command,activity:true,producedOutput:command.producedOutput||producedOutput||modelResponse,
      ...(modelResponse?{modelResponse:true as const}:{}),...(progress?{progress}:{})});
    this.changed();
    return true;
  }


  inbound(value:T,options:{nativeId?:number|string;producedOutput?:boolean;receivedAt?:number;foreign?:boolean}={}):number|undefined{
    if(this.closed)return;
    const {nativeId}=options,promptId=options.foreign?undefined:this.prompt;
    if(nativeId!==undefined)for(const request of this.requests.values()){
      if(request.nativeId===nativeId)throw new Error('ACP 重用了仍待结算的原生请求编号。');
    }
    if(promptId!==undefined)this.progress(promptId,!!options.producedOutput);
    const event=this.publish({kind:'inbound',value,promptId,nativeId});
    if(nativeId!==undefined){
      this.requests.set(event.seq,{seq:event.seq,nativeId,promptId,receivedAt:options.receivedAt??Date.now()});
      this.inboundRequests.set(event.seq,value);
    }
    return event.seq;
  }


  complete(id:number,value:T,authority:'terminal'|'before_processing'='terminal'):boolean{
    const command=this.running.get(id);
    if(!command||command.kind==='reply'||command.kind==='notify')return false;

    if(authority==='before_processing'&&command.activity)return this.uncertain(id,value);
    const closedRequests=command.kind==='prompt'?[...this.requests.values()].filter(row=>row.promptId===id).map(row=>row.seq):[];
    const event=this.publish({kind:'result',command,value,closedRequests});
    for(const seq of closedRequests)this.finishRequest(seq);
    this.settle(command,event);
    return true;
  }

  uncertain(id:number,value:T):boolean{
    const command=this.running.get(id);
    if(!command)return false;
    const event=this.publish({kind:'unknown',command,value,closedRequests:command.kind==='reply'&&this.requests.has(command.requestSeq)?[command.requestSeq]:[]});
    this.settle(command,event);
    return true;
  }


  exit(value:T):void{
    if(this.closed)return;
    const commands=[...this.running.values()];
    const event=this.publish({kind:'exit',commands,value,closedRequests:[...this.requests.keys()]});
    this.closed=true;
    for(const command of commands)this.settle(command,event);
    this.requests.clear();
    this.inboundRequests.clear();
  }

  peek(owner:AgyHolderLease):AgyHolderEvent<T>|undefined{
    if(this.attached&&this.matches(owner))return this.events.get(this.ack+1)?.event;
  }


  acknowledge(owner:AgyHolderLease,seq:number):boolean{
    if(!this.attached||!this.matches(owner)||seq!==this.ack+1)return false;
    const item=this.events.get(seq);
    if(!item)return false;
    const {event,bytes}=item;
    this.events.delete(seq);
    this.bytes-=bytes;
    this.ack=seq;

    if(event.kind==='exit')for(const command of event.commands)this.outcomes.delete(command.id);
    else if(event.kind!=='inbound'&&this.outcomes.get(event.command.id)?.event===event)this.outcomes.delete(event.command.id);
    this.changed();
    return true;
  }
}
