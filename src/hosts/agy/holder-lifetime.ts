import type {AgyRoute} from './contracts.js';

export type AgyHolderAccess = 'none' | 'evidence' | 'control';
export type AgyHolderAttempt = 'none' | 'pending' | 'committed' | 'unknown';


export interface AgyHolderSnapshot {
  readonly route:AgyRoute;

  readonly verifiedRoute?:AgyRoute;

  readonly verifiedRecovery?:AgyRoute;
  readonly scope:'live'|'off'|'left'|'removed';

  readonly build:'legacy'|'migrating'|'same'|'stale'|'incompatible';

  readonly link:'owner'|'evidence'|'away'|'lost'|'closing'|'dead';

  readonly idleExpired:boolean;
  readonly idleProof:boolean;
  readonly turn:boolean;
  readonly tools:number;
  readonly configuring:boolean;

  readonly stream?:Readonly<{generation:string;pending:number;permissions:number;writing:number;issued:number;ack:number;closed?:boolean}>;

  readonly attempt:AgyHolderAttempt;
}

export interface AgyHolderPolicy {

  access:AgyHolderAccess;

  attach:AgyHolderAccess;
  idle:boolean;
  canStart:boolean;

  canClose:boolean;
  canRetire:boolean;
  canArchive:boolean;
  retire:'none'|'replace'|'reap';
  canRecover:boolean;
  attempt:AgyHolderAttempt;
}

function sameSession(a:AgyRoute,b:AgyRoute):boolean{
  return a.roomId===b.roomId&&a.memberId===b.memberId&&a.membershipId===b.membershipId&&a.sessionId===b.sessionId;
}


export function agyHolderLifetime(s:AgyHolderSnapshot):AgyHolderPolicy{
  const {route,verifiedRoute,verifiedRecovery,scope,build,link,stream}=s;
  const original=!!verifiedRoute&&sameSession(route,verifiedRoute)&&verifiedRoute.generation===route.generation;
  const verified=original&&stream?.generation===route.generation;
  const permission=scope==='live'&&build!=='incompatible'?'control':'evidence';
  const access=!verified?'none':link==='owner'?permission:link==='evidence'?'evidence':'none';
  const attach=verified&&link==='away'&&build!=='legacy'&&build!=='migrating'?permission:'none';
  const nativeIdle=verified&&(link==='owner'||link==='evidence'||link==='away')&&
    (stream.closed||s.idleProof&&!s.turn&&!s.configuring&&s.tools===0&&!stream.permissions&&!stream.pending&&!stream.writing);
  const idle=nativeIdle&&stream.ack===stream.issued&&s.attempt!=='pending';
  const canStart=idle&&!stream.closed&&access==='control'&&(build==='same'||build==='legacy');
  const canClose=access==='control'&&stream?.closed===true&&stream.ack===stream.issued;
  const canRetire=idle&&access!=='none';
  const canArchive=nativeIdle&&link==='away'&&scope==='removed'&&stream.ack<stream.issued;
  let retire:AgyHolderPolicy['retire']='none';
  if(idle){
    if(scope==='left'||scope==='removed'||build==='incompatible'||link==='away'&&s.idleExpired)retire='reap';
    else if(scope==='live'&&link==='owner'&&(build==='stale'||build==='migrating'))retire='replace';
  }
  const dead=original&&link==='dead'&&(!stream||verified);
  const canRecover=dead&&scope==='live'&&!!verifiedRecovery?.generation&&verifiedRecovery.generation!==route.generation&&
    sameSession(route,verifiedRecovery);
  return {access,attach,idle,canStart,canClose,canRetire,canArchive,retire,canRecover,attempt:dead&&s.attempt==='pending'?'unknown':s.attempt};
}
