import {rolloutHeader,ROLLOUT_HEADER_BYTES,type RolloutHeader,type RolloutRead} from './codex-rollout.js';

const chunk=64*1024,windowBytes=6*1024*1024,windowMs=5000;


export class PatrolReads {
  private at=performance.now();
  private remaining=windowBytes;
  private readers=0;
  private share=windowBytes;
  private waiting=new Map<string,number>();
  private reserved=new Map<string,number>();

  get nextWindow():number{return this.at+windowMs;}

  private renew(now:number):void{
    const idle=now-this.at>=windowMs*2;
    this.at=idle?now:this.at+windowMs;
    this.share=idle?windowBytes:Math.max(chunk,Math.floor(windowBytes/Math.max(1,this.readers)));
    this.remaining=windowBytes;this.readers=0;
    this.reserved.clear();
    if(idle)this.waiting.clear();

    for(const [key,bytes] of this.waiting){
      if(bytes>this.remaining)break;
      this.reserved.set(key,bytes);
      this.remaining-=bytes;
      this.waiting.delete(key);
    }
  }

  claim(bytes:number,key?:string,whole=false,restartBytes=bytes):number{
    if(bytes<=0)return 0;
    const now=performance.now();
    if(now-this.at>=windowMs)this.renew(now);
    if(bytes>chunk&&!whole)this.readers++;
    const reserved=key?this.reserved.get(key)??0:0,available=this.remaining+reserved;
    const granted=whole?(bytes<=available?bytes:0):Math.min(bytes,this.share,available);
    if(key){
      if(reserved>granted)this.reserved.set(key,reserved-granted);
      else this.reserved.delete(key);
      if(granted)this.waiting.delete(key);
      else this.waiting.set(key,whole?restartBytes:Math.min(bytes,chunk));
    }
    this.remaining-=Math.max(0,granted-reserved);
    return granted;
  }
}


export async function patrolHeader(read:RolloutRead,size:number,sessionId:string,reads?:Pick<PatrolReads,'claim'>):Promise<RolloutHeader|null|undefined>{
  if(!reads)return rolloutHeader(read,size,sessionId);
  const deferred=Symbol();
  try{
    return await rolloutHeader((start,length,scratch)=>{

      const restart=start?Math.min(size,ROLLOUT_HEADER_BYTES+1,2*(start+length)):length;
      if(reads.claim(length,'header:'+sessionId,true,restart)!==length)throw deferred;
      return read(start,length,scratch);
    },size,sessionId);
  }catch(error){
    if(error===deferred)return null;
    throw error;
  }
}
