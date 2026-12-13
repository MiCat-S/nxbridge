import {Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {constants,createZstdDecompress} from 'node:zlib';
import {BridgeError} from '../../shared/errors.js';
import type {RolloutRead} from './codex-rollout.js';

const CHUNK=64*1024;
const invalid=()=>new BridgeError('history_invalid_zstd','原生压缩历史不是完整的单个 Zstandard 帧。');
let active=0;



async function* compressedChunks(read:RolloutRead,size:number,check:()=>void){
  let block=0,checksum=0,last=false;
  for(let start=0;start<size;){
    check();
    const end=Math.min(size,start+CHUNK),bytes=await read(start,end-start);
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
    yield bytes.subarray(0,next-start);
    start=next;
  }
  if(!last)throw invalid();
}


export async function decodeZstdRollout(read:RolloutRead,size:number,consume:(bytes:Buffer)=>void,guard?:()=>void):Promise<void>{
  if(active>=4)throw new BridgeError('history_read_busy','正在核验其他压缩历史，请稍后重试。');

  const deadline=performance.now()+30000;
  const check=()=>{
    guard?.();
    if(performance.now()>=deadline)throw new BridgeError('history_read_timeout','原生压缩历史未在读取期限内完成核验。');
  };
  active++;
  try{
    const decoder=createZstdDecompress({chunkSize:CHUNK,params:{[constants.ZSTD_d_windowLogMax]:23}});
    await pipeline(compressedChunks(read,size,check),decoder,new Writable({
      write(bytes,_encoding,done){
        try{check();consume(bytes);done();}catch(error){done(error as Error);}
      },
    }));
    check();
    if(decoder.bytesWritten!==size)throw invalid();
  }finally{active--;}
}
