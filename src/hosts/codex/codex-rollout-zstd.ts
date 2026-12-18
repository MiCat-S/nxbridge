import {Writable} from 'node:stream';
import {finished,pipeline} from 'node:stream/promises';
import {constants,createZstdDecompress} from 'node:zlib';
import {BridgeError} from '../../shared/errors.js';
import type {RolloutRead} from './codex-rollout.js';

const CHUNK=64*1024,MAX_STREAMS=4;
const invalid=()=>new BridgeError('history_invalid_zstd','原生压缩历史不是完整的单个 Zstandard 帧。');
const decoderStream=()=>createZstdDecompress({chunkSize:CHUNK,params:{[constants.ZSTD_d_windowLogMax]:23}});
const cursor=()=>({start:0,block:0,checksum:0,last:false});
let active=0,patrols=0;



async function* compressedChunks(read:RolloutRead,size:number,check:()=>void,frame=cursor(),claim?:(bytes:number)=>boolean){
  let {start,block,checksum,last}=frame;
  while(start<size){
    check();
    const end=Math.min(size,start+CHUNK);
    if(claim&&!claim(end-start))return;
    const bytes=await read(start,end-start);
    check();
    if(bytes.length!==end-start)throw new BridgeError('history_changed','读取期间原生压缩历史已改变。');
    if(start===0){
      if(bytes.length<9||bytes.readUInt32LE()!==0xfd2fb528)throw invalid();
      const flags=bytes[4]!,single=!!(flags&32),lengthFlag=flags>>>6;
      const dictionary=[0,1,2,4][flags&3]!,contentSize=lengthFlag?1<<lengthFlag:Number(single);
      block=5+Number(!single)+dictionary+contentSize;
      checksum=flags&4;
    }
    while(!last&&block+3<=end){
      const header=bytes.readUIntLE(block-start,3),type=(header>>>1)&3;
      if(type===3)throw invalid();
      last=!!(header&1);
      block+=3+(type===1?1:header>>>3);
    }
    if(last?block+checksum!==size:block+3>size)throw invalid();

    const next=last?end:Math.min(end,block);
    Object.assign(frame,{start:next,block,checksum,last});
    yield bytes.subarray(0,next-start);
    start=next;
  }
  if(!last)throw invalid();
}


export async function decodeZstdRollout(read:RolloutRead,size:number,consume:(bytes:Buffer)=>void,guard?:()=>void):Promise<void>{
  if(active>=MAX_STREAMS)throw new BridgeError('history_read_busy','正在核验其他压缩历史，请稍后重试。');

  const deadline=performance.now()+30000;
  const check=()=>{
    guard?.();
    if(performance.now()>=deadline)throw new BridgeError('history_read_timeout','原生压缩历史未在读取期限内完成核验。');
  };
  active++;
  try{
    const decoder=decoderStream();
    await pipeline(compressedChunks(read,size,check),decoder,new Writable({
      write(bytes,_encoding,done){
        try{check();consume(bytes);done();}catch(error){done(error as Error);}
      },
    }));
    check();
    if(decoder.bytesWritten!==size)throw invalid();
  }finally{active--;}
}


export class PatrolZstdRollout {
  private frame=cursor();
  private decoder?:ReturnType<typeof decoderStream>;
  private idle?:NodeJS.Timeout;
  private fail?:(error:Error)=>void;
  private deadline=0;
  constructor(private size:number,private consume:((bytes:Buffer)=>void)|undefined){}
  get closed(){return !this.consume;}

  close(){
    clearTimeout(this.idle);
    this.consume=undefined;
    if(this.decoder){this.decoder.destroy();this.decoder=undefined;patrols--;}
  }

  private check=()=>{
    if(performance.now()>=this.deadline)throw new BridgeError('timeout','读取原生历史首条身份超时。');
  };

  async step(read:RolloutRead,claim:(bytes:number)=>boolean):Promise<boolean>{
    if(this.closed||active>=MAX_STREAMS||!this.decoder&&patrols>=MAX_STREAMS)return false;
    if(!this.decoder){
      const decoder=this.decoder=decoderStream();
      patrols++;
      decoder.on('data',(bytes:Buffer)=>{
        try{this.check();this.consume!(bytes);}catch(error){decoder.destroy(error as Error);}
      });

      decoder.on('error',error=>this.fail?.(error));
    }
    const decoder=this.decoder,start=this.frame.start;
    this.deadline=performance.now()+4000;
    let paused=false;
    active++;
    try{
      for await(const bytes of compressedChunks(read,this.size,this.check,this.frame,length=>{
        if(!claim(length))return false;
        clearTimeout(this.idle);return true;
      })){
        await new Promise<void>((resolve,reject)=>{
          this.fail=reject;
          decoder.write(bytes,error=>error?reject(error):resolve());
        });
        if(decoder.errored)throw decoder.errored;
      }
      if(this.frame.start<this.size){paused=this.frame.start>0;return false;}
      await finished(decoder.end());
      this.check();
      if(decoder.bytesWritten!==this.size)throw invalid();
      return true;
    }finally{
      active--;this.fail=undefined;
      if(!paused)this.close();
      else if(this.frame.start!==start)this.idle=setTimeout(()=>this.close(),60000).unref();
    }
  }
}
