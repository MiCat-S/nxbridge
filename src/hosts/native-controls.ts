import {BridgeError} from '../shared/errors.js';

export type NativeOperation='restart'|'launch'|'stop'|'resume'|'settings'|'takeover';
export interface ActiveControl {operation:NativeOperation;memberId?:string;sessionId?:string}


export class NativeControls {
  private readonly active=new Set<ActiveControl>();
  private readonly claims=new Map<string,symbol>();
  private draining=false;
  private generation=0;
  constructor(private readonly idle?:()=>void){}
  get epoch(){return this.generation;}
  get pending():ActiveControl|undefined{return this.active.values().next().value;}
  pendingFor(memberIds:readonly string[]):ActiveControl|undefined{
    for(const control of this.active)if(control.memberId&&memberIds.includes(control.memberId))return control;
  }
  current(epoch=this.epoch){return !this.draining&&epoch===this.epoch;}

  claimed(memberId:string){this.claims.set(memberId,Symbol());}
  observe(memberId:string){
    const epoch=this.epoch,claim=this.claims.get(memberId);
    return()=>this.current(epoch)&&claim===this.claims.get(memberId);
  }
  check(epoch=this.epoch){
    if(!this.current(epoch))throw new BridgeError('handoff_retry','协调器正在交接，尚未提交原生操作。');
  }

  begin(control:ActiveControl,epoch=this.epoch):()=>void{
    this.check(epoch);
    const entry={...control};
    this.active.add(entry);
    return()=>{if(this.active.delete(entry)&&!this.active.size)this.idle?.();};
  }


  async run<T>(control:ActiveControl,work:(commit:()=>void)=>Promise<T>):Promise<T>{
    const epoch=this.epoch;
    let release:(()=>void)|undefined;
    try{return await work(()=>{release??=this.begin(control,epoch);});}
    finally{release?.();}
  }

  tryDrain():boolean{
    if(this.draining||this.active.size)return false;
    this.draining=true;
    this.generation++;
    this.claims.clear();
    return true;
  }
  rollback():void{
    if(this.draining){this.draining=false;this.generation++;}
  }
}
