import {CodexSubmissionCancelled} from '../../shared/errors.js';

export interface CodexSubmission {
  check():void;
  writeAhead():void;
}


export class CodexSubmissions {
  private paused?:object;
  private preparing=new Set<()=>void>();
  pause():()=>void{
    const generation=this.paused={};
    for(const cancel of this.preparing)cancel();
    this.preparing.clear();
    return ()=>{if(this.paused===generation)this.paused=undefined;};
  }
  async run<T>(work:(permit:CodexSubmission)=>Promise<T>):Promise<T>{
    if(this.paused)throw new CodexSubmissionCancelled();
    let cancel!:()=>void;
    try{return await new Promise<T>((resolve,reject)=>{
      let revoked=false;
      cancel=()=>{revoked=true;reject(new CodexSubmissionCancelled());};
      this.preparing.add(cancel);

      const check=()=>{if(revoked)throw new CodexSubmissionCancelled();};
      work({check,writeAhead:()=>{check();this.preparing.delete(cancel);}}).then(resolve,reject);
    });}finally{this.preparing.delete(cancel);}
  }
}
