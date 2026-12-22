import {DeliveryError} from '../../shared/errors.js';
import type {AgyCustodyPort,AgyCustodyPrompt,AgyCustodySnapshot} from './custody.js';
import type {Runtime} from './adapter-runtime.js';
import type {AgyHolderFlight} from './holder-stream.js';
import type {AgyHolderWire,AgyWireEvent} from './holder-wire.js';

export const detached=()=>new DeliveryError('agy_holder_detached','AGY 控制连接已经交给接班者。',true);
export const unverified=()=>new DeliveryError('agy_holder_unverified','无法确认 AGY 持有进程的原始会话及回执。',true);

function barrier(){
  let done!:()=>void;
  const promise=new Promise<void>(resolve=>{done=resolve;});
  return{done,promise};
}


export class AgyAdapterCustody {
  prompt?:AgyCustodyPrompt;
  private ack:number;
  private revoked=false;
  private active=false;
  private recoveryReported=false;
  private registration?:Promise<void>;
  private sequence=Promise.resolve();
  private readonly cancelWaiting=new Set<()=>void>();
  private readonly commits=new Map<number,{written:ReturnType<typeof barrier>;terminal:ReturnType<typeof barrier>}>();
  private missing?:{id:number;settle:(closed:boolean)=>Promise<void>;gate:ReturnType<typeof barrier>;settling?:boolean};

  constructor(readonly wire:AgyHolderWire,private readonly runtime:Runtime,private readonly port:AgyCustodyPort,
    private readonly release:()=>void,private readonly closed:(event:AgyWireEvent)=>void,checkpoint?:AgyCustodySnapshot){
    this.ack=checkpoint?.ack??0;
    this.prompt=checkpoint?.prompt;
    if(this.ack<wire.snapshot.ack||this.ack>wire.snapshot.issued)throw unverified();
  }

  get detached(){return this.revoked||this.wire.detached||!this.port.current();}
  check():void{
    if(this.detached){this.detach();throw detached();}
  }

  get settlingAbsent(){return !!this.missing;}

  private revoke():void{
    this.revoked=true;
    for(const cancel of this.cancelWaiting)cancel();
    for(const {written,terminal} of this.commits.values()){written.done();terminal.done();}
    this.missing?.gate.done();
  }

  detach(error?:unknown):void{
    if(this.revoked)return;
    this.revoke();
    this.wire.detach();
    this.release();
    const {scope,generation}=this.runtime.record;
    this.port.detached(scope,generation,error);
  }

  save(ack=this.ack):void{
    this.check();
    const r=this.runtime,{scope,generation,sessionId}=r.record;

    const requests=[...r.native.values()].flatMap(({request,replyId})=>{
      const {requestKey,requestSeq,receivedAt,origin}=request;
      return requestSeq&&receivedAt!==undefined?[{requestKey,requestSeq,receivedAt,origin,replyId}]:[];
    });
    try{
      this.port.save({scope,generation,holder:this.wire.holder,sessionId,ack,requests,prompt:this.prompt,
        capabilities:r.capabilities,options:r.options,profileOptionsKnown:r.profileOptionsKnown,modelUnverified:r.modelUnverified,
        customProvider:r.configuredBaseUrl===undefined?undefined:true,customLaunch:r.customLaunch,
        expectedNativeImage:r.expectedNativeImage,pinnedAcpHost:r.pinnedAcpHost,
        compactOffered:r.compactOffered,compactUsage:r.compactUsage,turnUsage:r.turnUsage,
        contextOverride:r.contextPreferences.override,recoveryPending:r.recoveryPending});
      this.ack=ack;
    }catch(error){this.detach(error);throw detached();}
  }


  retired():void{
    if(this.revoked||!this.port.current())return;
    this.revoke();
    const {scope,generation}=this.runtime.record;
    this.port.retired(scope,generation);
  }


  private bound<T>(operation:()=>T|Promise<T>):Promise<T>{
    this.check();
    let cancel!:()=>void;
    return new Promise<T>((resolve,reject)=>{
      cancel=()=>reject(detached());
      this.cancelWaiting.add(cancel);
      Promise.resolve(operation()).then(resolve,reject);
    }).finally(()=>this.cancelWaiting.delete(cancel));
  }


  claim<T>(start:(id:number)=>T|Promise<T>):Promise<T>{
    const result=this.sequence.then(()=>this.bound(async()=>{
      if(this.missing)await this.missing.gate.promise;
      await this.wire.accepted();

      await this.commits.get(this.wire.nextId)?.terminal.promise;
      this.check();
      return start(this.wire.nextId);
    }));
    this.sequence=result.then(()=>{},()=>{});
    return result;
  }


  registered(value:void|Promise<void>):void{
    if(value)this.registration=Promise.all([this.registration,value]).then(()=>{},error=>this.detach(error));
  }

  track(id:number):void{
    this.commits.set(id,{written:barrier(),terminal:barrier()});
  }


  async commit(id:number,terminal:boolean,operation:()=>void|Promise<void>):Promise<void>{
    this.check();
    try{await this.bound(operation);}
    catch(error){this.detach(error);throw detached();}
    this.check();
    const commit=this.commits.get(id);
    if(terminal){
      if(this.prompt?.id===id)this.prompt=undefined;
      commit?.terminal.done();

      if(id===this.wire.nextId){this.commits.delete(id);this.save();}
    }else{
      if(this.prompt?.id===id)this.prompt={...this.prompt,submitted:true};
      commit?.written.done();
    }
  }


  verifyAbsent(id:number,settle:(closed:boolean)=>Promise<void>):void{
    if(id!==this.wire.nextId||this.missing)throw unverified();
    this.missing={id,settle,gate:barrier()};
  }

  private async checkAbsent(closed=false):Promise<void>{
    const missing=this.missing;
    if(!missing)return;
    if(missing.settling)return missing.gate.promise;
    if(!closed){
      const proof=await this.wire.query(missing.id);
      this.check();

      if(this.missing!==missing||missing.settling||proof.state==='unverified'||proof.state==='closed')return;
      if(proof.state!=='not_received')throw unverified();
    }
    missing.settling=true;
    await missing.settle(closed);
    this.save();
    this.missing=undefined;
    missing.gate.done();
  }

  private progress(flight:AgyHolderFlight):void{
    const r=this.runtime;
    if(!r.promptSent||this.prompt?.id!==flight.id)return;
    r.promptActivity||=flight.activity;
    r.turnProducedOutput||=flight.producedOutput;
    if(flight.modelResponse===true)r.turnModelResponse=true;
    if(flight.progress&&r.turnProgress)r.turnProgress=flight.progress;
  }

  activate():void{
    if(this.active)return;
    this.check();
    this.active=true;
    this.wire.activate({
      onDetached:error=>this.detach(error),
      onProgress:flight=>this.progress(flight),
      onEvent:event=>{
        this.check();
        if(event.seq<=this.ack){

          void this.confirm(event).catch(error=>this.detach(error));
          return false;
        }
        if('command'in event)this.progress(event.command);
        else if(event.kind==='exit')for(const command of event.commands)this.progress(command);
        return this.process(event).catch(error=>this.detach(error));
      },
    });
    if(this.wire.snapshot.ack===this.wire.snapshot.issued){
      if(this.missing)void this.checkAbsent(this.wire.snapshot.closed).then(()=>this.recovered()).catch(error=>this.detach(error));
      else this.recovered();
    }
  }

  private recovered():void{

    if(this.recoveryReported||this.detached||this.missing||!this.wire.prefixConfirmed)return;
    this.recoveryReported=true;
    const {scope,generation}=this.runtime.record;
    this.port.recovered?.(scope,generation);
    this.runtime.reportProfileAfterReplay?.();
    this.runtime.reportProfileAfterReplay=undefined;
  }

  private async confirm(event:AgyWireEvent):Promise<void>{
    await this.wire.confirm(event.seq);
    if(event.kind==='exit'&&this.wire.snapshot.access!=='control'){this.detach();return;}
    if(this.missing)await this.checkAbsent();
    this.recovered();
  }

  private async process(event:AgyWireEvent):Promise<void>{

    await Promise.resolve();
    if(event.kind==='exit'){
      await this.checkAbsent(true);
      await Promise.all([...this.commits.values()].map(commit=>commit.terminal.promise));
      this.commits.clear();
    }else if('command'in event){
      const {id,kind}=event.command,commit=this.commits.get(id);
      if(commit){
        if(event.kind==='written'&&kind==='prompt')await commit.written.promise;
        else{await commit.terminal.promise;this.commits.delete(id);}
      }
    }
    if(this.registration){await this.registration;this.registration=undefined;}
    this.check();
    this.closed(event);
    this.save(event.seq);
    await this.confirm(event);
  }
}

export function issueNative<T>(runtime:Runtime,send:()=>Promise<T>):Promise<T>{
  return runtime.custody?runtime.custody.claim(()=>({written:send()})).then(({written})=>written):send();
}
