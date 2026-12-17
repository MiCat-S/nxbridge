import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import type {Socket} from 'node:net';
import path from 'node:path';
import type {OwnedIdentity} from '../../process/process-stop.js';
import {ownedSocketDirectory} from '../../shared/local-paths.js';
import type {PermissionClass} from '../../types.js';
import type {AgyMemberScope} from './contracts.js';
import type {AgyHolderLease,AgyHolderSnapshot,AgyHolderState} from './holder-stream.js';
import {AGY_MAX_FRAME,AgyFrameReader,type AgyInbound,type AgyRpcFacts} from './stdio.js';

export interface AgyHolderDescriptor {
  home:string;
  generation:string;
  token:string;
  scope:AgyMemberScope;
  buildId:string;
  holder:OwnedIdentity;
  native:OwnedIdentity;
}
export interface AgyBrokerIdentity {pid:number;startedAt:string;generation:string}
export interface AgyAttach {
  broker:AgyBrokerIdentity;
  access:AgyHolderState['access'];
  currentBuildId:string;
  nonce:string;
}

export type AgyTransportValue={
  inbound?:AgyInbound;
  result?:unknown;
  error?:{code:string;uncertain:boolean;rpc?:AgyRpcFacts};
};
export type AgyWireSnapshot=Omit<AgyHolderSnapshot<AgyTransportValue>,'events'> & {
  sessionId?:string;
  nativeNextId:number;
  buildId:string;
  tools:readonly {id:string;state:'pending'|'in_progress';at?:number}[];
  completedTools?:readonly string[];
  idleProof:boolean;
  guardedRearm?:true;
  permission:PermissionClass;
  contained:boolean;
};

export type AgyWireCommand=
  |{kind:'withdraw';requestSeq:number}
  |{kind:'request';method:string;params:unknown;timeout?:number;handoff?:true}
  |{kind:'notify';method:string;params:unknown}
  |{kind:'reply';nativeId:string|number;requestSeq:number;result?:unknown;error?:{code:number;message:string}};
export type AgyHolderOperation=
  |{op:'submit';id:number;command:AgyWireCommand}
  |{op:'query';id:number}
  |{op:'idle';sessionId:string;ack:number}
  |{op:'inbound';seq:number}
  |{op:'confirm';seq:number}
  |{op:'retire';ack:number;endedSession?:string}
  |{op:'close';rearm?:{sessionId:string;ack:number}};

export function agyHolderAddress(home:string,generation:string):string{
  const id=createHash('sha256').update(JSON.stringify([process.platform==='win32'?home.toLowerCase():home,generation])).digest('hex');
  return process.platform==='win32'?'\\\\.\\pipe\\nxb-agy-'+id.slice(0,32):
    path.join(ownedSocketDirectory(home),'a-'+id.slice(0,20)+'.s');
}

export const AGY_HOLDER_PROTOCOL=1;
export interface AgyChallenge extends AgyHolderLease {version:number;nonce:string}


export function agyProof(role:'holder'|'broker',descriptor:AgyHolderDescriptor,challenge:AgyChallenge,attach:AgyAttach):string{
  const {scope,holder,native,generation,buildId,token}=descriptor,{broker,access,currentBuildId,nonce}=attach;
  const fields=[role,AGY_HOLDER_PROTOCOL,generation,challenge.lease,challenge.nonce,nonce,
    scope.roomId,scope.memberId,scope.membershipId,holder.pid,holder.startedAt,native.pid,native.startedAt,buildId,
    broker.pid,broker.startedAt,broker.generation,access,currentBuildId];
  return createHmac('sha256',token).update(JSON.stringify(fields)).digest('hex');
}

export function matchesProof(value:unknown,expected:string):boolean{
  return typeof value==='string'&&/^[0-9a-f]{64}$/.test(value)&&timingSafeEqual(Buffer.from(value),Buffer.from(expected));
}


const ENVELOPE_LIMIT=AGY_MAX_FRAME+64*1024;
export function receiveFrames(socket:Socket,authenticated:()=>boolean,receive:(frame:Record<string,unknown>)=>void):void{
  const reader=new AgyFrameReader(()=>authenticated()?ENVELOPE_LIMIT:8192,frame=>receive(frame as Record<string,unknown>));
  socket.on('data',(chunk:Buffer)=>{
    try{reader.consume(chunk,()=>socket.destroyed);}
    catch{socket.destroy();}
  });
  socket.on('error',()=>socket.destroy());
}

export function sendFrame(socket:Socket,value:unknown):void{
  if(socket.destroyed)return;
  const frame=JSON.stringify(value)+'\n';
  const bytes=Buffer.byteLength(frame);

  if(bytes>ENVELOPE_LIMIT||socket.writableLength+bytes>2*ENVELOPE_LIMIT+64*1024){socket.destroy();return;}


  socket.write(frame);
}
